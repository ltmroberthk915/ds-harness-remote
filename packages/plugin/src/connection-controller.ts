import {
  MAX_SECURE_MESSAGE_BYTES,
  createRpcError,
  encodeMessage,
  errorCodes,
  type RemoteMessage,
} from '@ds-harness-remote/protocol'
import type { IdentityStore } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import type { RpcRouter } from './rpc-router.js'
import type { AuthenticatedPeerChannel } from './types.js'

interface ActiveConnection {
  channel: AuthenticatedPeerChannel
  router: RpcRouter
  unsubscribe: () => void
  catalogues?: RelayCatalogues
}

interface SessionRead {
  streamId?: string
  until: number
  transfer?: { id: string; chunks: number }
}

// Keep large directory replies outside the encrypted send queue until due.
// The next page of a chat is only produced after the preceding send resolves.
// Each caller retains its own RPC response and never replays the request.
class RelayCatalogues {
  private readonly pending: Array<{ bytes: number; ready: () => void }> = []
  private readonly sessionReads = new Set<SessionRead>()
  private bytes = 0
  private timer?: ReturnType<typeof setTimeout>
  private sending = false
  private headSince = 0
  private chatUntil = 0
  private awaitingSnapshot = false
  private chatStream?: string
  private probe = false
  private chatTransfer?: { id: string; chunks: number }
  private pages = 0

  constructor(private readonly channel: AuthenticatedPeerChannel) {}

  get active(): boolean {
    // After a live upgrade, drain the old Relay backlog in order without
    // applying a priority delay to the new direct transport.
    return this.channel.mode === 'Relay' || this.pending.length > 0
  }

  wait(bytes: number): Promise<void> | undefined {
    if (this.pending.length >= 8 || this.bytes + bytes > 16 * 1024 * 1024) return undefined
    this.bytes += bytes
    return new Promise(resolve => {
      this.pending.push({ bytes, ready: resolve })
      if (this.pending.length === 1) this.next()
      else if (this.channel.mode !== 'Relay') this.schedule()
    })
  }

  sent(): void {
    const item = this.pending.shift()
    if (!item) return
    this.bytes -= item.bytes
    this.sending = false
    this.next()
  }

  private openingChat(streamId: string, probe: boolean): void {
    // After a fresh link Go probes a node first. The actual key watch may
    // arrive seconds later, followed by a slow desktop read. Do not start a
    // multi-megabyte, non-preemptible directory send between those steps.
    this.awaitingSnapshot = true
    this.chatStream = streamId
    this.probe = probe
    this.chatTransfer = undefined
    this.chatUntil = performance.now() + 5_000
    this.schedule()
  }

  private releaseChat(streamId: string): void {
    if (this.chatStream !== streamId) return
    this.awaitingSnapshot = false
    this.chatStream = undefined
    this.chatTransfer = undefined
    this.chatUntil = 0
    this.schedule()
  }

  // Both pumps can start before stream.open returns. Reserve before dispatch
  // so a directory cannot enter the send queue during an asynchronous open.
  beginSessionRead(message: RemoteMessage): ((ok: boolean) => void) | undefined {
    if (this.channel.mode !== 'Relay' || message.type !== 'rpc.request' || !isRecord(message.payload)) return
    const { method, params } = message.payload
    if (!isRecord(params)) return
    const now = performance.now()
    this.expireReads(now)
    if (method === 'harness.remote.stream.open' && params.endpoint === 'agentBackends/watch') {
      const { streamId, payload } = params
      if (typeof streamId !== 'string' || !streamId || streamId.length > 128 || streamId === this.chatStream
        || !isRecord(payload) || !isRecord(payload.args) || !isRecord(payload.args.request)) return
      const { hiveOnly, key, node } = payload.args.request
      if (hiveOnly === true || (typeof key !== 'string' && typeof node !== 'string')) return
      // A separate discovery may overlap the restored private subscription.
      if (typeof key !== 'string' && !this.probe && this.awaitingSnapshot && this.chatUntil > now) return
      this.openingChat(streamId, typeof key !== 'string')
      return ok => { if (!ok) this.releaseChat(streamId) }
    }
    if (method === 'harness.remote.transfer.read' || method === 'harness.remote.transfer.close') {
      for (const read of this.sessionReads) {
        if (!read.transfer || read.transfer.id !== params.transferId) continue
        const last = method === 'harness.remote.transfer.close' || params.index === read.transfer.chunks - 1
        read.until = now + 5_000
        this.schedule()
        return ok => this.finishRead(read, ok && !last)
      }
      return
    }
    const follow = method === 'harness.remote.stream.open' && params.endpoint === 'session/follow'
    const close = method === 'harness.remote.stream.close'
    if (follow || close) {
      if (typeof params.streamId !== 'string' || !params.streamId || params.streamId.length > 128) return
      const streamId = params.streamId
      // Go cancels the node probe before it opens the actual conversation.
      if (close && !this.probe && streamId === this.chatStream) return ok => { if (ok) this.releaseChat(streamId) }
      for (const read of this.sessionReads) {
        if (read.streamId === params.streamId) return close ? ok => { if (ok) this.finishRead(read) } : undefined
      }
      if (close) return
    } else if (method !== 'harness.remote.call' || params.endpoint !== 'session/page') return
    // These are scheduling hints only. Exhaustion must never reject a read.
    if (this.sessionReads.size >= 8) return
    const read: SessionRead = { until: now + 5_000 }
    if (follow && typeof params.streamId === 'string') read.streamId = params.streamId
    this.sessionReads.add(read)
    this.schedule()
    return ok => { if (!ok || !follow) this.finishRead(read) }
  }

  private expireReads(now: number): void {
    for (const read of this.sessionReads) if (read.until <= now) this.sessionReads.delete(read)
  }

  private finishRead(read: SessionRead, more = false): void {
    if (more) read.until = performance.now() + 850
    else this.sessionReads.delete(read)
    this.schedule()
  }

  beginFrame(message: RemoteMessage): (() => void) | undefined {
    if (message.type !== 'event' || !isRecord(message.payload) || !isRecord(message.payload.data)) return
    const { streamId, value, transfer } = message.payload.data
    if (message.payload.event === 'harness.remote.stream.closed' && typeof streamId === 'string'
      && streamId === this.chatStream && !this.probe) return () => this.releaseChat(streamId)
    if (typeof streamId === 'string' && this.sessionReads.size) {
      this.expireReads(performance.now())
      for (const read of this.sessionReads) {
        if (streamId !== read.streamId) continue
        if (message.payload.event === 'harness.remote.stream.closed') return () => this.finishRead(read)
        if (message.payload.event !== 'harness.remote.frame' || read.transfer) return
        if (isRecord(value) && value.type === 'snapshot') return () => this.finishRead(read)
        if (isRecord(transfer) && transfer.kind === 'chunked'
          && typeof transfer.transferId === 'string' && typeof transfer.totalChunks === 'number') {
          read.transfer = { id: transfer.transferId, chunks: transfer.totalChunks }
          return () => this.finishRead(read, true)
        }
        return
      }
    }
    if (message.payload.event !== 'harness.remote.frame') return
    if (this.chatStream && streamId !== this.chatStream) return
    if (isRecord(value) && Array.isArray(value.events) && (value.op === 'events' || typeof value.feed === 'string')) {
      return this.beginPage()
    }
    // Large snapshots publish a descriptor rather than an inline event. Only
    // the transfer issued on this connection's own chat stream gets priority.
    if (this.chatStream && isRecord(transfer) && transfer.kind === 'chunked'
      && typeof transfer.transferId === 'string' && typeof transfer.totalChunks === 'number') {
      this.chatTransfer = { id: transfer.transferId, chunks: transfer.totalChunks }
      return this.beginPage()
    }
  }

  beginTransferReply(request: RemoteMessage): (() => void) | undefined {
    if (!this.chatTransfer || request.type !== 'rpc.request' || !isRecord(request.payload)) return
    const { method, params } = request.payload
    if (!isRecord(params) || params.transferId !== this.chatTransfer.id) return
    if (method !== 'harness.remote.transfer.read' && method !== 'harness.remote.transfer.close') return
    return this.beginPage(method === 'harness.remote.transfer.close' || params.index === this.chatTransfer.chunks - 1)
  }

  private beginPage(lastChunk = false): () => void {
    const stream = this.chatStream
    const transfer = this.chatTransfer
    this.awaitingSnapshot = this.chatTransfer !== undefined
    this.pages++
    this.schedule()
    return () => {
      this.pages--
      // Each transfer.read arrives after a full round trip. Release the
      // directory if the phone stops reading or the head's deadline expires.
      if (stream === this.chatStream && transfer === this.chatTransfer) {
        if (lastChunk) {
          this.chatTransfer = undefined
          this.awaitingSnapshot = false
        }
        this.chatUntil = performance.now() + (this.chatTransfer ? 850 : 50)
      }
      this.schedule()
    }
  }

  close(): void {
    clearTimeout(this.timer)
    this.sessionReads.clear()
    // Wake all waiters so they observe the disconnected ActiveConnection.
    for (const item of this.pending.splice(0)) item.ready()
    this.bytes = 0
  }

  private next(): void {
    this.headSince = performance.now()
    this.schedule()
  }

  private schedule(): void {
    const head = this.pending[0]
    if (!head || this.sending) return
    clearTimeout(this.timer)
    this.expireReads(performance.now())
    let until = this.chatUntil
    let transfer = !!this.chatTransfer
    for (const read of this.sessionReads) {
      until = Math.max(until, read.until)
      transfer ||= !!read.transfer
    }
    const deadline = this.headSince + (transfer ? 12_000 : this.awaitingSnapshot || this.sessionReads.size ? 7_000 : 1_200)
    // Give a co-started chat request one mobile RTT to arrive before a large
    // non-preemptible send. Already queued replies remain ordered and bounded.
    const grace = head.bytes >= 512 * 1024 ? 160 : 32
    const due = this.pages ? deadline : Math.min(deadline, Math.max(until, this.headSince + grace))
    const delay = due - performance.now()
    if (this.channel.mode === 'Relay' && delay > 0) {
      this.timer = setTimeout(() => this.schedule(), Math.ceil(delay))
      return
    }
    this.sending = true
    head.ready()
  }
}

export interface PeerConnectionContext {
  peerIdentityKey?: string
  sameLinkIpv6Endpoints?: AuthenticatedPeerChannel['sameLinkIpv6Endpoints']
  lanWebAddress?: AuthenticatedPeerChannel['lanWebAddress']
  memberRelayUpload?: () => boolean
  transportMode?: () => AuthenticatedPeerChannel['mode']
  enableLargeSecureMessages?: () => void
  maxSecureMessageBytes?: () => number
  createTransportUpgradeHost?: AuthenticatedPeerChannel['createTransportUpgradeHost']
  connectionId: string
  peerDeviceId: string
}

export interface ConnectedPeer {
  deviceId: string
  mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
}

/**
 * Who closed the logical peer connection. `CONNECTION_FAILED` exists as both
 * a Server-issued code and a Host fallback, so the disconnect log must name the
 * source or operators cannot tell the two paths apart.
 */
export interface ConnectionCloseDetail {
  closedBy: 'server' | 'host'
  retryable?: boolean
}

export type RpcRouterFactory = (
  context: PeerConnectionContext,
  send: (message: RemoteMessage, encoded?: Uint8Array) => Promise<void>,
) => RpcRouter

export class ConnectionController {
  private readonly active = new Map<string, ActiveConnection>()
  private acceptQueue: Promise<void> = Promise.resolve()
  private closeEpoch = 0

  constructor(
    private readonly identities: IdentityStore,
    private readonly createRouter: RpcRouterFactory,
    private readonly logger?: SafeLogger,
  ) {}

  accept(channel: AuthenticatedPeerChannel): Promise<void> {
    const epoch = this.closeEpoch
    const operation = this.acceptQueue.then(() => this.acceptOne(channel, epoch))
    this.acceptQueue = operation.catch(() => undefined)
    return operation
  }

  private async acceptOne(channel: AuthenticatedPeerChannel, epoch: number): Promise<void> {
    if (this.closeEpoch !== epoch) {
      await channel.close('CONNECTION_CLOSED')
      throw new ConnectionRejectedError('CONNECTION_CLOSED', 'The connection controller was closed.')
    }
    if (channel.security?.protocol !== 'Noise_IK_25519_ChaChaPoly_SHA256'
      || channel.security.connectionId === ''
      || channel.security.membershipId === '') {
      await channel.close('SECURE_CHANNEL_FAILED')
      throw new ConnectionRejectedError('SECURE_CHANNEL_FAILED', 'The channel is missing its authenticated Noise or membership context.')
    }
    if (!this.identities.isTrusted(channel.peerDeviceId, channel.peerIdentityKey)) {
      await channel.close('PEER_IDENTITY_MISMATCH')
      throw new ConnectionRejectedError('PEER_IDENTITY_MISMATCH', 'The peer identity does not match local trust.')
    }
    const connectionId = channel.security.connectionId
    const connectionConflict = this.active.get(connectionId)
    if (connectionConflict !== undefined && connectionConflict.channel.peerDeviceId !== channel.peerDeviceId) {
      await channel.close('SECURE_CHANNEL_FAILED')
      throw new ConnectionRejectedError('SECURE_CHANNEL_FAILED', 'The connection id is already bound to another peer.')
    }

    // Browser tabs share a trusted device identity but own independent channels.
    if (connectionConflict !== undefined) {
      await this.disconnect(connectionConflict, 'CONNECTION_REPLACED')
    }
    if (this.closeEpoch !== epoch) {
      await channel.close('CONNECTION_CLOSED')
      throw new ConnectionRejectedError('CONNECTION_CLOSED', 'The connection controller was closed.')
    }
    if (!this.identities.isTrusted(channel.peerDeviceId, channel.peerIdentityKey)) {
      await channel.close('PEER_IDENTITY_MISMATCH')
      throw new ConnectionRejectedError('PEER_IDENTITY_MISMATCH', 'The peer identity does not match local trust.')
    }

    const router = this.createRouter(
      { connectionId, peerDeviceId: channel.peerDeviceId, peerIdentityKey: channel.peerIdentityKey, memberRelayUpload: () => channel.memberRelayUpload === true, transportMode: () => channel.mode, enableLargeSecureMessages: channel.enableLargeSecureMessages?.bind(channel), maxSecureMessageBytes: () => channel.maxSecureMessageBytes ?? MAX_SECURE_MESSAGE_BYTES, sameLinkIpv6Endpoints: channel.sameLinkIpv6Endpoints?.bind(channel), lanWebAddress: channel.lanWebAddress?.bind(channel), createTransportUpgradeHost: channel.createTransportUpgradeHost?.bind(channel) },
      (message, encoded) => this.sendTo(connectionId, channel, message, encoded),
    )
    const connection: ActiveConnection = {
      channel,
      router,
      unsubscribe: () => undefined,
      catalogues: process.env.DSH_GO_OWNER_WATCH === '1' ? new RelayCatalogues(channel) : undefined,
    }
    this.active.set(connectionId, connection)
    try {
      connection.unsubscribe = channel.onMessage(message => { void this.handle(connection, message) })
    } catch (error) {
      await this.disconnect(connection)
      throw error
    }
    this.logger?.info('peer connection accepted', {
      peerDeviceId: shortId(channel.peerDeviceId),
      connectionId: shortId(connectionId),
      mode: channel.mode,
    })
  }

  isOnline(): boolean { return this.active.size > 0 }

  connectionCount(): number { return this.active.size }

  peerDeviceIds(): string[] {
    return this.connectedPeers().map(peer => peer.deviceId)
  }

  connectedPeers(): ConnectedPeer[] {
    const peers: ConnectedPeer[] = []
    const seen = new Set<string>()
    for (const connection of this.active.values()) {
      const deviceId = connection.channel.peerDeviceId
      if (seen.has(deviceId)) continue
      seen.add(deviceId)
      peers.push({
        deviceId,
        ...(connection.channel.mode === undefined ? {} : { mode: connection.channel.mode }),
      })
    }
    return peers
  }

  peerDeviceId(): string | undefined {
    const peers = this.peerDeviceIds()
    return peers.length === 1 ? peers[0] : undefined
  }

  connectionMode(): 'LAN' | 'P2P' | 'TURN' | 'Relay' | 'Disconnected' {
    const connection = this.active.values().next().value as ActiveConnection | undefined
    return connection?.channel.mode ?? (connection === undefined ? 'Disconnected' : 'Relay')
  }

  async send(message: RemoteMessage): Promise<void> {
    if (this.active.size === 0) return
    const encoded = encodeMessage(message)
    await Promise.all([...this.active.values()].map(connection => this.sendConnection(connection, message, encoded)))
  }

  revoke(deviceId: string): Promise<void> {
    const operation = this.acceptQueue.then(async () => {
      const revoked = [...this.active.values()].filter(connection => connection.channel.peerDeviceId === deviceId)
      await Promise.all(revoked.map(connection => this.disconnect(connection, 'DEVICE_REVOKED')))
    })
    this.acceptQueue = operation.catch(() => undefined)
    return operation
  }

  async closeConnection(connectionId: string, code?: string, detail?: ConnectionCloseDetail): Promise<boolean> {
    const connection = this.active.get(connectionId)
    if (connection === undefined) return false
    await this.disconnect(connection, code, detail)
    return true
  }

  close(): Promise<void> {
    this.closeEpoch += 1
    const operation = this.acceptQueue.then(async () => {
      await Promise.all([...this.active.values()].map(connection => this.disconnect(connection)))
    })
    this.acceptQueue = operation.catch(() => undefined)
    return operation
  }

  private async handle(connection: ActiveConnection, message: RemoteMessage): Promise<void> {
    if (!this.isActive(connection)) return
    const finishRead = connection.catalogues?.beginSessionRead(message)
    let replied = false
    try {
      const response = await connection.router.handle(message)
      if (!this.isActive(connection)) return
      const encodedResponse = encodeMessage(response)
      const limit = connection.channel.maxSecureMessageBytes ?? MAX_SECURE_MESSAGE_BYTES
      if (encodedResponse.byteLength <= limit) {
        const queue = connection.catalogues
        const catalogue = queue?.active && response.type === 'rpc.response' && isLargeCatalogue(message, encodedResponse.byteLength)
        if (catalogue) {
          const ready = queue.wait(encodedResponse.byteLength)
          if (!ready) {
            const refused = createRpcError(message.id, 'RATE_LIMITED', 'Too many pending catalogues.', undefined, true)
            await this.deliverToChannel(connection.channel, refused, undefined, message)
            return
          }
          await ready
          if (!this.isActive(connection)) return
        }
        const finish = queue?.active && response.type === 'rpc.response' ? queue.beginTransferReply(message) : undefined
        try {
          await this.deliverToChannel(connection.channel, response, encodedResponse, message)
          replied = response.type === 'rpc.response'
        } finally {
          finish?.()
        }
        if (catalogue) queue.sent()
      } else {
        const endpoint = extractEndpoint(message)
        this.logger?.warn('host response exceeds secure channel', {
          endpoint,
          bytes: encodedResponse.byteLength,
          limit,
        })
        const outbound = createRpcError(
          message.id,
          'RESPONSE_TOO_LARGE',
          'The Host response is too large for the secure Remote channel. Request a smaller page.',
          { maxBytes: limit },
          true,
        )
        await this.deliverToChannel(connection.channel, outbound, undefined, message)
      }
    } catch (error) {
      this.logger?.warn('peer message handling failed; disconnecting', {
        peerDeviceId: shortId(connection.channel.peerDeviceId),
        reason: diagnosticReason(error),
      })
      await this.disconnect(connection)
    } finally {
      finishRead?.(replied)
    }
  }

  private async sendTo(
    connectionId: string,
    channel: AuthenticatedPeerChannel,
    message: RemoteMessage,
    encoded?: Uint8Array,
  ): Promise<void> {
    const connection = this.active.get(connectionId)
    if (connection === undefined || connection.channel !== channel) {
      throw new Error('peer channel is not active')
    }
    await this.sendConnection(connection, message, encoded)
  }

  private async deliverToChannel(
    channel: AuthenticatedPeerChannel, message: RemoteMessage, encoded?: Uint8Array, request?: RemoteMessage,
  ): Promise<void> {
    // This measures the Host send queue and transport, not the RPC handler or
    // a phone ACK. Slow events must never include identifiers or body fields.
    const trace = process.env.DSH_GO_OWNER_WATCH === '1' && this.logger
    const endpoint = trace && request ? goTimingEndpoint(request) : undefined
    const mode = trace ? channel.mode : undefined
    const start = trace ? performance.now() : 0
    let sent = false
    try {
      if (encoded !== undefined && channel.sendEncoded !== undefined) {
        await channel.sendEncoded(message, encoded)
      } else {
        await channel.send(message)
      }
      sent = true
    } finally {
      if (trace) {
        const durationMs = Math.round(performance.now() - start)
        if (endpoint || durationMs >= 1000) {
          try {
            trace.info(sent ? 'Go transport sent' : 'Go transport send failed', {
              mode, messageType: message.type, durationMs, bytes: (encoded ?? encodeMessage(message)).byteLength,
              ...(endpoint ? { endpoint } : {}),
            })
          } catch { /* Diagnostics must not change delivery or disconnect a working channel. */ }
        }
      }
    }
  }

  private async sendConnection(connection: ActiveConnection, message: RemoteMessage, encoded?: Uint8Array): Promise<void> {
    if (!this.isActive(connection)) {
      throw new Error('peer channel is not active')
    }
    const finishPage = connection.channel.mode === 'Relay' ? connection.catalogues?.beginFrame(message) : undefined
    try {
      await this.deliverToChannel(connection.channel, message, encoded)
    } catch (error) {
      this.logger?.warn('peer send failed; disconnecting', {
        peerDeviceId: shortId(connection.channel.peerDeviceId),
        messageType: message.type,
        reason: diagnosticReason(error),
      })
      await this.disconnect(connection)
      throw error instanceof Error ? error : new Error('peer send failed', { cause: error })
    } finally {
      finishPage?.()
    }
  }

  private async disconnect(
    connection: ActiveConnection,
    code?: string,
    detail?: ConnectionCloseDetail,
  ): Promise<void> {
    if (!this.isActive(connection)) return
    this.active.delete(connection.channel.security.connectionId)
    connection.catalogues?.close()
    connection.unsubscribe()
    try {
      await connection.router.closePeerStreams()
    } finally {
      await connection.channel.close(code)
    }
    this.logger?.info('peer connection disconnected', {
      peerDeviceId: shortId(connection.channel.peerDeviceId),
      connectionId: shortId(connection.channel.security.connectionId),
      code: code === undefined ? 'closed' : safeControlLogCode(code),
      closedBy: detail?.closedBy ?? 'host',
      ...(detail?.retryable === undefined ? {} : { retryable: detail.retryable }),
    })
  }

  private isActive(connection: ActiveConnection): boolean {
    return this.active.get(connection.channel.security.connectionId) === connection
  }
}

export class ConnectionRejectedError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

function diagnosticReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').slice(0, 160) || 'Unknown peer connection failure.'
}

const GO_TIMING_ENDPOINTS = new Set([
  'session/list', 'session/projections', 'agentBackends/watch', 'agentBackends/call', 'agentBackends/image',
  'workspace/follow', 'session/control', 'pluginManager/listPlugins', 'pluginManager/listBundles', 'settings/describe', '$events',
])

function goTimingEndpoint(request: RemoteMessage): string | undefined {
  if (request.type !== 'rpc.request' || !isRecord(request.payload)) return undefined
  const { method, params } = request.payload
  if (method === 'harness.transport.describe' || method === 'harness.remote.stream.close') return method
  if (method !== 'harness.remote.call' && method !== 'harness.remote.stream.open') return undefined
  const endpoint = isRecord(params) ? params.endpoint : undefined
  return typeof endpoint === 'string' && GO_TIMING_ENDPOINTS.has(endpoint) ? endpoint : undefined
}

function extractEndpoint(message: RemoteMessage): string | undefined {
  if (!isRecord(message) || !isRecord(message.payload)) return undefined
  const payload = message.payload
  if (isRecord(payload.params)) {
    if (typeof payload.params.endpoint === 'string') return payload.params.endpoint
    if (typeof payload.params.method === 'string') return payload.params.method
  }
  if (typeof payload.endpoint === 'string') return payload.endpoint
  if (typeof payload.method === 'string') return payload.method
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLargeCatalogue(request: RemoteMessage, bytes: number): boolean {
  if (bytes <= 32 * 1024 || request.type !== 'rpc.request' || !isRecord(request.payload)) return false
  const { method, params } = request.payload
  if (method !== 'harness.remote.call' || !isRecord(params)) return false
  // 64 KiB compressed pages are smaller than the legacy directory cutoff.
  // Keep them out of the send queue during a chat restore, one RPC at a time.
  if ((params.endpoint === 'session/list' || params.endpoint === 'pluginManager/listBundles') && params.goCatalogue !== undefined) return true
  return bytes > 128 * 1024 && (params.endpoint === 'session/list' || params.endpoint === 'pluginManager/listBundles'
    || params.endpoint === 'pluginManager/listPlugins')
}

const ALLOWED_CONTROL_LOG_CODES = new Set<string>([
  ...errorCodes,
  'REQUEST_REJECTED',
  'IDENTITY_INVALID',
  'IDENTITY_LOCKED',
  'STORAGE_CONFLICT',
  'SERVER_CREDENTIALS_INVALID',
  'SERVER_CREDENTIALS_BUSY',
  'SERVER_CREDENTIALS_LOCK_DIRECTORY',
  'SERVER_CREDENTIALS_LOCK_UNSUPPORTED',
  'CREDENTIALS_REFRESHED',
])

export function safeControlLogCode(code: string, fallback = 'CONNECTION_FAILED'): string {
  return ALLOWED_CONTROL_LOG_CODES.has(code) ? code : fallback
}

function shortId(value: string): string { return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}` }
