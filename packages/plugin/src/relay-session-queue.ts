import { MAX_HARNESS_API_TRANSFER_BYTES, type RemoteMessage } from '@ds-harness-remote/protocol'
import type { AuthenticatedPeerChannel } from './types.js'
import { isRecord, record } from './virtual-harness-core.js'
import { createTransferSchemas } from './virtual-peer-transfer.js'

const MAX_LISTS = 8
const MAX_BYTES = 16 * 1024 * 1024
const MAX_DELAY_MS = 8_000
const READ_TIMEOUT_MS = 5_000
const ROUND_TRIP_MS = 850
const MAX_READS = 8
// A client deadline isn't carried on the wire. Allow for shorter 20s list
// calls and reserve time to send at 256 KiB/s, plus one network round trip.
// This limits voluntary delay only: we never cut off or replay a send.
const DIRECTORY_BUDGET_MS = 20_000
// Go's session/list call defaults to 65s. Preserve a margin for dispatch.
const GO_SESSION_BUDGET_MS = 60_000
const GO_OWNER_LIMIT = 64 // HarnessRemoteBridge.MAX_ACTIVE_STREAMS
const GO_CHUNK_IDLE_MS = 30_000
const SEND_BYTES_PER_MS = 256 * 1024 / 1000
const transferSchemas = createTransferSchemas(MAX_HARNESS_API_TRANSFER_BYTES)
const transferMethod = /^(harness\.remote|agent\.acp|codex\.app)\.transfer\.(commit|read|close)$/

type Complete = (response?: RemoteMessage) => void

interface HistoryRead {
  streamId?: string
  owner?: boolean
  closing?: boolean
  node?: string
  feed?: string
  subscription?: { stream: string; channel: number }
  transfer?: { domain: string; id: string; chunks?: number }
  until: number
}

interface ListReply {
  bytes: number
  receivedAt: number
  earliest: number
  deadline: number
  ready: () => void
}

function successfulResult(response?: RemoteMessage) {
  return response?.type === 'rpc.response' ? record(record(response.payload).result) : undefined
}

function chunks(value: unknown, id: string): number | undefined {
  if (!isRecord(value) || value.kind !== 'chunked' || value.transferId !== id) return
  const count = value.totalChunks
  if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) return count
}

// A Relay send cannot be preempted. Keep only large directory responses
// outside the channel queue, in FIFO order, while the first history frame or
// a scrollback page is being prepared. Requests and streams are never replayed.
export class RelaySessionQueue {
  private readonly lists: ListReply[] = []
  private readonly reads = new Set<HistoryRead>()
  private readonly nodes = new Map<string, string>()
  // Keep each paired Go watch independent, including when two chats restore
  // concurrently or an old close callback races a new watch on the same id.
  private readonly owners = new Map<string, HistoryRead>()
  private goHandoffUntil = 0
  private pages = 0
  private pageUntil = 0
  private handoffUntil = 0
  private bytes = 0
  private sending = false
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly channel: AuthenticatedPeerChannel, private readonly go = false) {}

  waitForList(request: RemoteMessage, bytes: number, receivedAt: number): Promise<void> | 'full' | undefined {
    if (bytes <= 32 * 1024 || request.type !== 'rpc.request' || !isRecord(request.payload)
      || request.payload.method !== 'harness.remote.call' || !isRecord(request.payload.params)
      || (request.payload.params.endpoint !== 'session/list'
        && request.payload.params.endpoint !== 'pluginManager/listBundles'
        && request.payload.params.endpoint !== 'pluginManager/listPlugins')) return
    const { endpoint, goCatalogue } = request.payload.params
    // Negotiated Go pages have a 64 KiB compressed payload.
    if (bytes <= 128 * 1024 && (!this.go || endpoint === 'pluginManager/listPlugins' || goCatalogue === undefined)) return
    if (this.channel.mode !== 'Relay' && !this.lists.length) return
    if (this.lists.length >= MAX_LISTS || this.bytes + bytes > MAX_BYTES) return 'full'
    const earliest = performance.now() + (bytes >= 512 * 1024 ? 160 : 32)
    this.bytes += bytes
    // Charge scanning, encoding and the FIFO backlog against the same budget.
    const budget = this.go && endpoint === 'session/list' ? GO_SESSION_BUDGET_MS : DIRECTORY_BUDGET_MS
    const deadline = receivedAt + Math.min(this.go ? 12_000 : MAX_DELAY_MS, budget - ROUND_TRIP_MS - this.bytes / SEND_BYTES_PER_MS)
    return new Promise(ready => {
      this.lists.push({ bytes, receivedAt, earliest, deadline, ready })
      this.schedule()
    })
  }

  sent(): void {
    const head = this.lists.shift()
    if (!head) return
    this.bytes -= head.bytes
    this.sending = false
    this.schedule()
  }

  transportChanged(): void {
    if (this.channel.mode !== 'Relay' && this.lists.length) this.schedule()
  }

  // The bridge can publish the snapshot before stream.open returns. Register
  // the read before dispatch; a rejected open must release only its own slot.
  beginRequest(message: RemoteMessage): Complete | undefined {
    if (this.channel.mode !== 'Relay') {
      this.transportChanged()
      return
    }
    if (message.type !== 'rpc.request' || !isRecord(message.payload)) return
    const { method, params } = message.payload
    if (typeof method !== 'string' || !isRecord(params)) return
    this.expire(performance.now())
    const transfer = transferMethod.exec(method)
    if (transfer) return this.beginTransfer(transfer[1]!, transfer[2]!, params)
    const request = record(record(record(params.payload).args).request)
    if (method === 'harness.remote.stream.open' || method === 'harness.remote.stream.close') {
      const id = params.streamId
      if (typeof id !== 'string' || !id || id.length > 128) return
      const previous = [...this.reads].find(read => read.streamId === id)
      const existing = this.owners.get(id)
      if (method === 'harness.remote.stream.close') {
        return response => {
          if (!successfulResult(response)) return
          if (existing && this.owners.get(id) === existing) this.owners.delete(id)
          if (previous) this.finish(previous)
        }
      }
      const node = params.endpoint === 'agentBackends/watch' && request.hiveOnly !== true
        && typeof request.node === 'string' && Object.keys(request).every(k => k === 'node' || k === 'hiveOnly')
        ? request.node : undefined
      const owner = this.go && params.endpoint === 'agentBackends/watch' && typeof request.key === 'string'
        && request.key.length > 0 && Object.keys(request).length === 1
      if (params.endpoint !== 'session/follow' && !node && !owner) return
      // A second discovery must not replace an in-progress Go restore.
      if (this.go && node && [...this.reads].some(read => read.owner && !read.closing && read.until > performance.now())) return
      // The Host can reuse an id while its previous close is being sent.
      // Only the actual close frame, not a tentative duplicate open, retires it.
      if (existing || (previous && !previous.closing)) return
      if (previous) this.reads.delete(previous)
      const read = this.reserve({ streamId: id, node, owner })
      if (!read) return
      if (owner && this.owners.size < GO_OWNER_LIMIT) this.owners.set(id, read)
      return response => {
        if (!successfulResult(response)) {
          if (this.owners.get(id) === read) this.owners.delete(id)
          this.finish(read)
        } else if (owner && this.reads.has(read) && !read.closing) this.acceptOwner()
      }
    }

    let awaitingFeed = false
    if (method === 'harness.remote.call' && params.endpoint === 'agentBackends/call') {
      const { op, feed } = request
      if (op === 'frames') return this.beginFeeds(request)
      awaitingFeed = (op === 'open' || op === 'attach') && feed === true
      if (!awaitingFeed && op !== 'preview') return
    } else if (method === 'codex.app.call' || method === 'agent.acp.call') {
      if (params.method !== 'dsh/sessionHistory') return
    } else if (method !== 'harness.remote.call' || params.endpoint !== 'session/page') return
    const read = this.reserve({})
    if (!read) return
    return response => {
      const result = successfulResult(response)
      const business = record(result?.value)
      const feed = record(business.result).feed
      if (awaitingFeed && result?.ok === true && business.ok === true && typeof feed === 'string') {
        read.feed = feed
        this.finish(read, true)
        return
      }
      // Hold one round trip for a client's read-only transfer fallback.
      const code = response?.type === 'rpc.error' ? record(response.payload).code : undefined
      this.finish(read, code === 'RESPONSE_TOO_LARGE' || (method === 'codex.app.call' && code === 'INVALID_MESSAGE'))
    }
  }

  // Go cancels its v:0 probe before watch({ key }). A rejected or duplicate
  // watch must not consume the handoff intended for a valid conversation.
  private acceptOwner(): void {
    this.goHandoffUntil = 0
    for (const read of this.reads) if (read.node && !read.transfer) this.reads.delete(read)
    this.schedule()
  }

  // The real Hive stream multiplexes channels. Only an open for a feed
  // actually returned by this connection may extend the short handoff.
  private beginFeeds(request: Record<string, unknown>): Complete | undefined {
    if (!Array.isArray(request.frames) || request.frames.length > 256) return
    const stream = [...this.nodes].find(([, node]) => node === request.node)?.[0]
    if (!stream) return
    const pending: HistoryRead[] = []
    for (const frame of request.frames) {
      if (!Array.isArray(frame) || frame[0] !== 'open' || !Number.isSafeInteger(frame[1])) continue
      for (const read of this.reads) {
        if (!read.feed || read.subscription || read.feed !== frame[2]) continue
        read.subscription = { stream, channel: frame[1] }
        read.until = performance.now() + READ_TIMEOUT_MS
        pending.push(read)
        break
      }
    }
    if (!pending.length) return
    this.schedule()
    return response => {
      const result = successfulResult(response)
      if (result?.ok !== true || record(result.value).ok !== true) {
        for (const read of pending) this.finish(read)
      }
    }
  }

  // A commit's inner method is opaque at this layer. Protect the commit
  // itself (including inline replies), then follow only its own descriptor.
  private beginTransfer(domain: string, op: string, params: Record<string, unknown>): Complete | undefined {
    const parsed = (op === 'read' ? transferSchemas.read : transferSchemas.id).safeParse(params)
    if (!parsed.success) return
    const id = parsed.data.transferId
    const current = [...this.reads].find(row => row.transfer?.domain === domain && row.transfer.id === id)
    if (op === 'commit') {
      if (current) return
      const read = this.reserve({ transfer: { domain, id } })
      if (!read) return
      return response => {
        const count = chunks(successfulResult(response), id)
        if (count) read.transfer = { domain, id, chunks: count }
        this.finish(read, count !== undefined)
      }
    }
    if (!current?.transfer) return
    const count = current.transfer.chunks
    if (op === 'read' && (count === undefined || (params.index as number) >= count)) return
    current.until = performance.now() + READ_TIMEOUT_MS
    this.schedule()
    return response => {
      const more = op === 'read' && count !== undefined && params.index !== count - 1
      if (current.owner && !more && op === 'read' && successfulResult(response) && this.reads.has(current)) {
        this.pageUntil = performance.now() + 50
      }
      this.finish(current, !!successfulResult(response) && more)
    }
  }

  beginFrame(message: RemoteMessage): (() => void) | undefined {
    if (message.type !== 'event' || !isRecord(message.payload) || !isRecord(message.payload.data)) return
    const { streamId, value, transfer } = message.payload.data
    if (typeof streamId !== 'string') return
    this.expire(performance.now())
    if (message.payload.event === 'harness.remote.stream.closed') {
      this.nodes.delete(streamId)
      this.owners.delete(streamId)
      const closing = [...this.reads].filter(r => r.streamId === streamId || r.subscription?.stream === streamId)
      if (this.go && message.payload.data.reason === 'completed' && closing.some(read => read.node)) {
        this.goHandoffUntil = performance.now() + READ_TIMEOUT_MS
      }
      for (const read of closing) read.closing = true
      return () => { for (const read of closing) this.finish(read) }
    }
    if (message.payload.event !== 'harness.remote.frame') return
    if (this.go && isRecord(value) && Array.isArray(value.events)
      && (value.op === 'events' || typeof value.feed === 'string' || typeof value.key === 'string')) {
      const first = [...this.reads].find(r => r.owner && !r.closing && !r.transfer && r.streamId === streamId)
      this.pages++
      this.schedule()
      return () => {
        this.pages--
        // Go only produces the next page after this send resolves.
        this.pageUntil = performance.now() + 50
        if (first && this.reads.has(first) && !first.closing) {
          this.acceptOwner()
          this.finish(first)
        } else this.schedule()
      }
    }
    // Subsequent pages on an open Go watch can also carry a descriptor.
    if (this.owners.has(streamId) && isRecord(transfer) && typeof transfer.transferId === 'string'
      && chunks(transfer, transfer.transferId) && ![...this.reads].some(r => r.streamId === streamId)) {
      this.reserve({ owner: true, streamId })
    }
    if (!this.reads.size) return
    if (isRecord(value) && Array.isArray(value.frames)) {
      const frames = value.frames
      const delivered = [...this.reads].filter(r => !r.closing && r.subscription?.stream === streamId &&
        frames.some(f => Array.isArray(f) && f[0] === 'data' && f[1] === r.subscription?.channel))
      return () => { for (const read of delivered) this.finish(read) }
    }
    for (const read of this.reads) {
      if (read.streamId !== streamId || read.closing || read.transfer) continue
      if (isRecord(value)) {
        if (this.go && read.node && value.v === 0) return () => {
          if (this.reads.has(read) && !read.closing) this.goHandoffUntil = performance.now() + READ_TIMEOUT_MS
          this.finish(read)
        }
        if (read.node && value.v === 1 && typeof value.node === 'string') return () => {
          if (this.reads.has(read) && !read.closing) {
            if (this.nodes.size < MAX_READS) this.nodes.set(streamId, read.node!)
            this.handoffUntil = performance.now() + ROUND_TRIP_MS
          }
          this.finish(read)
        }
        if (!read.node && !read.owner && value.type === 'snapshot') return () => this.finish(read)
      }
      if (isRecord(transfer) && typeof transfer.transferId === 'string') {
        const id = transfer.transferId
        const count = chunks(transfer, id)
        if (!count) return
        read.transfer = { domain: 'harness.remote', id, chunks: count }
        return () => {
          if (read.owner && this.reads.has(read) && !read.closing) this.acceptOwner()
          this.finish(read, true)
        }
      }
    }
  }

  close(): void {
    clearTimeout(this.timer)
    this.reads.clear()
    this.nodes.clear()
    this.owners.clear()
    this.handoffUntil = 0
    this.goHandoffUntil = 0
    // The controller removes the connection before waking these waiters.
    for (const item of this.lists.splice(0)) item.ready()
    this.bytes = 0
  }

  private reserve(fields: Partial<HistoryRead>): HistoryRead | undefined {
    // Scheduling is advisory. Exhaustion must not reject a read.
    if (this.go && this.reads.size >= MAX_READS) {
      const dormant = [...this.reads].find(r => r.until <= performance.now())
      if (dormant) this.reads.delete(dormant)
    }
    if (this.reads.size >= MAX_READS) return
    const read = { ...fields, until: performance.now() + READ_TIMEOUT_MS }
    this.reads.add(read)
    this.schedule()
    return read
  }

  private finish(read: HistoryRead, more = false): void {
    if (!this.reads.has(read)) return
    if (more) read.until = performance.now() + ROUND_TRIP_MS
    else this.reads.delete(read)
    this.schedule()
  }

  private expire(now: number): void {
    // A slow cellular round trip can outlast the scheduling grace. Keep
    // enough identity to recognise a late transfer.read without delaying
    // any directories while the phone is idle.
    for (const read of this.reads) {
      if (read.until + (read.owner && read.transfer ? GO_CHUNK_IDLE_MS : 0) <= now) this.reads.delete(read)
    }
  }

  private schedule(): void {
    const head = this.lists[0]
    if (!head || this.sending) return
    clearTimeout(this.timer)
    const now = performance.now()
    this.expire(now)
    let until = Math.max(head.earliest, this.handoffUntil, this.goHandoffUntil, this.pageUntil)
    let cap = this.goHandoffUntil > now || this.handoffUntil > now ? 7_000 : 1_200
    for (const read of this.reads) {
      if (read.until <= now) continue
      until = Math.max(until, read.until)
      cap = Math.max(cap, read.transfer ? 12_000 : 7_000)
    }
    const deadline = this.go ? Math.min(head.deadline, head.receivedAt + cap) : head.deadline
    const delay = (this.pages ? deadline : Math.min(deadline, until)) - now
    if (this.channel.mode === 'Relay' && delay > 0) {
      this.timer = setTimeout(() => this.schedule(), Math.ceil(delay))
      return
    }
    this.sending = true
    head.ready()
  }
}
