import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CodexAppServerLike } from '../src/codex/app-server.js'
import { CodexApprovalTurnCoordinator } from '../src/codex/approval-turn-coordinator.js'
import * as shared from '../src/codex/shared-turn.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { goCodexHistory, goCodexThreadHistory, goTextItem, restorePromptIds } from '../src/hive/history.js'
import { SafeLogger } from '../src/logging.js'

const cwd = join(tmpdir(), 'go-codex-project')
const project = { id: 'chat', projectId: 'project', cwd, createdAt: 1_700_000_000, updatedAt: 1_700_001_000 }
const legacy = { id: 'legacy', cwd: homedir() }
const scratch = { id: 'scratch', cwd: join(tmpdir(), 'go-codex-scratch') }
const reply = (text: string) => ({ type: 'agentMessage', phase: 'final_answer', delivery: null, text })
const prompt = (text: string) => ({ type: 'userMessage', content: [{ type: 'text', text }] })

class HistoryDomain extends CodexRemoteDomain {
  get owners() { return this.turnOwners }
  get frames() { return this.recentFrames }
}

async function withPeer(
  list: (params: Record<string, unknown>) => Promise<unknown>,
  check: (peer: NonNullable<ReturnType<CodexRemoteDomain['createPeer']>>, methods: string[], domain: HistoryDomain) => Promise<void>,
  queue?: (method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  const methods: string[] = []
  const server: CodexAppServerLike = {
    start: async () => undefined, close: async () => undefined, isReady: () => true,
    respond: async () => undefined, respondError: async () => undefined,
    onInbound: () => () => undefined, onUnavailable: () => () => undefined,
    call: async (method, input) => {
      methods.push(method)
      const params = input as Record<string, unknown>
      if (method === 'account/read') return { account: { type: 'chatgpt' }, requiresOpenaiAuth: false }
      if (method === 'project/list') return { data: [{ id: 'project', name: 'Project', roots: [{ path: cwd }] }] }
      if (queue && (method === 'thread/read' || method.startsWith('thread/queue/'))) return queue(method, params)
      if (method === 'thread/read') {
        const thread = [project, scratch, legacy].find(item => item.id === params.threadId)
        return { thread: thread ?? { ...scratch, id: params.threadId } }
      }
      if (method === 'thread/list') return { data: [project, scratch, legacy] }
      if (method === 'thread/turns/list') return list(params)
      throw new Error('unexpected call ' + method)
    },
  }
  const noop = () => undefined
  vi.stubEnv('DSH_REMOTE_CODEX_INCLUDE_PROJECTLESS', '1')
  const domain = new HistoryDomain(
    { enabled: true, binary: 'codex' },
    new SafeLogger({ info: noop, warn: noop, debug: noop, error: noop }),
    () => server,
  )
  try {
    await domain.start()
    const peer = domain.createPeer({ connectionId: 'go', peerDeviceId: 'device' } as never, async () => undefined)!
    await check(peer, methods, domain)
  } finally {
    vi.unstubAllEnvs()
    await domain.close()
  }
}

describe('private Go handoff to the desktop queue', () => {
  const threadId = '01920001-0abc-7def-9123-abcdef012345'
  const clientUserMessageId = '12345678-1234-4567-89ab-123456789abc'
  const thread = { ...project, id: threadId }
  const input = [{ type: 'text', text: 'hello' }, { type: 'image', mediaType: 'image/png', data: 'AQID' }]
  const normalized = [{ type: 'text', text: 'hello', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,AQID' }]
  const queuedSubmission = { id: 'queue-entry', clientUserMessageId, input: normalized }
  const noTurns = async () => ({ data: [] })
  const current = () => true

  it('binds shared tuning to the paired thread, exact path, live watch and the queue write lock', async () => {
    vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
    vi.stubEnv('DSH_GO_SHARED_TUNING', '1')
    const target = { ...thread, model: 'test', path: join(cwd, 'history') }
    const pick = { effort: 'high' }
    const spy = vi.spyOn(shared, 'applySharedTurn').mockResolvedValue('applied')
    try {
      await withPeer(noTurns, async (peer, methods, domain) => {
        const send = () => peer.tuneHiveTurn(threadId, cwd, clientUserMessageId, pick, current)
        const local = domain.createPeer({ connectionId: 'other', peerDeviceId: 'local' } as never, async () => undefined)!
        expect(await local.tuneHiveTurn(threadId, cwd, clientUserMessageId, pick, current)).toBe('unavailable')
        expect(await peer.tuneHiveTurn(threadId, cwd, clientUserMessageId, pick, () => false)).toBe('unavailable')
        expect(await peer.tuneHiveTurn(threadId, scratch.cwd, clientUserMessageId, pick, current)).toBe('unavailable')
        expect(await peer.tuneHiveTurn(threadId, cwd, 'invalid', pick, current)).toBe('unavailable')
        expect(spy).not.toHaveBeenCalled()
        const first = send()
        expect(await send()).toBe('unavailable')
        expect(await peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)).toBe(false)
        expect(await first).toBe('applied')
        expect(spy).toHaveBeenCalledOnce()
        expect(spy).toHaveBeenCalledWith(expect.any(String), { cwd, threadId, turnId: clientUserMessageId,
          model: target.model, path: target.path }, pick, expect.any(Function))
        expect(methods).not.toContain('thread/resume')
        expect(methods).not.toContain('turn/settings/update')
        await expect(peer.call({ method: 'turn/settings/update', params: { threadId } }))
          .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      }, async () => ({ thread: target }))
    } finally { spy.mockRestore() }
  })

  it('uses only a validated list/add pair and recognizes the same message without adding it twice', async () => {
    const calls: unknown[] = []
    let queued = false
    await withPeer(noTurns, async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const send = () => peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)
      await expect(send()).resolves.toBe(true)
      await expect(send()).resolves.toBe(true)
      expect(calls).toEqual([
        ['thread/queue/list', { threadId, limit: 2 }],
        ['thread/queue/add', { threadId, clientUserMessageId, input: normalized }],
        ['thread/queue/list', { threadId, limit: 2 }],
      ])
      expect(methods.filter(method => method === 'thread/read')).toHaveLength(2)
      for (const method of ['thread/queue/list', 'thread/queue/add', 'thread/queue/start']) {
        await expect(peer.call({ method, params: { threadId } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      }
      expect(methods).not.toContain('thread/resume')
      expect(methods).not.toContain('turn/start')
      expect(methods).not.toContain('thread/queue/start')
    }, async (method, params) => {
      if (method === 'thread/read') return { thread }
      calls.push([method, params])
      if (method === 'thread/queue/list') return { data: queued ? [queuedSubmission] : [], nextCursor: null }
      queued = true
      return { queuedSubmission }
    })
  })

  it('requires a live paired scope, strict UUIDs, validated input and exact writable thread authority', async () => {
    let metadata: Record<string, unknown> = thread
    await withPeer(noTurns, async (peer, methods, domain) => {
      const send = () => peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)
      vi.stubEnv('DSH_GO_OWNER_WATCH', '0')
      await expect(send()).resolves.toBe(false)
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      await expect(peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, () => false)).resolves.toBe(false)
      await expect(peer.enqueueHivePrompt('chat', cwd, clientUserMessageId, input, current)).resolves.toBe(false)
      await expect(peer.enqueueHivePrompt(threadId, cwd, 'unsafe', input, current)).resolves.toBe(false)
      for (const invalid of [[], [{ type: 'localImage', path: 'hidden' }], [{ ...input[0], extra: 'hidden' }]]) {
        await expect(peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, invalid, current)).resolves.toBe(false)
      }
      const local = domain.createPeer({ connectionId: 'local', peerDeviceId: 'local' }, async () => undefined)!
      await expect(local.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)).resolves.toBe(false)
      domain.owners.set(threadId, { connectionId: 'local', peerDeviceId: 'local', turnId: 'running' })
      await expect(send()).resolves.toBe(false)
      domain.owners.delete(threadId)
      const approval = vi.spyOn(CodexApprovalTurnCoordinator.prototype, 'hasPendingApprovalForThread').mockReturnValue(true)
      try { await expect(send()).resolves.toBe(false) } finally { approval.mockRestore() }
      expect(methods).not.toContain('thread/read')
      await expect(peer.enqueueHivePrompt(threadId, scratch.cwd, clientUserMessageId, input, current)).resolves.toBe(false)
      for (const patch of [{ id: 'other' }, { archived: true }, { historyOnly: true }, { readOnly: true }]) {
        metadata = { ...thread, ...patch }
        await expect(send()).resolves.toBe(false)
      }
      await peer.closeAll()
      await expect(send()).resolves.toBe(false)
      expect(methods).not.toContain('thread/queue/list')
      expect(methods).not.toContain('thread/queue/add')
    }, async () => ({ thread: metadata }))
  })

  it('rejects an unavailable, incomplete or occupied queue without attempting a write', async () => {
    let page: unknown
    await withPeer(noTurns, async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const other = { ...queuedSubmission, clientUserMessageId: 'other' }
      for (page of [undefined, {}, { data: [{}] }, { data: [other] }, { data: [queuedSubmission, other] },
        { data: [], nextCursor: 'more' }, { data: [queuedSubmission], nextCursor: 'more' }]) {
        await expect(peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)).resolves.toBe(false)
      }
      expect(methods).not.toContain('thread/queue/add')
    }, async method => {
      if (method === 'thread/read') return { thread }
      if (!page) throw new Error('unsupported')
      return page
    })
  })

  it('guards concurrent list/add pairs and rechecks the connection before adding', async () => {
    let release!: () => void
    let notify!: () => void
    const listing = new Promise<void>(resolve => { notify = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    await withPeer(noTurns, async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const send = () => peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)
      const first = send()
      await listing
      await expect(send()).resolves.toBe(false)
      await peer.closeAll()
      release()
      await expect(first).resolves.toBe(false)
      expect(methods.filter(method => method === 'thread/queue/list')).toHaveLength(1)
      expect(methods).not.toContain('thread/queue/add')
    }, async method => {
      if (method === 'thread/read') return { thread }
      notify()
      await gate
      return { data: [] }
    })
  })

  function liveQueue() {
    const ledger = new Map<string, string>()
    const rows: (typeof queuedSubmission)[] = []
    const deletes: unknown[] = []
    let count = 0
    const serve = async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/read') return { thread }
      if (method === 'thread/queue/list') return { data: rows.slice(), nextCursor: null }
      if (method === 'thread/queue/add') {
        const item = { ...queuedSubmission, id: 'item-' + (++count), clientUserMessageId: String(params.clientUserMessageId) }
        rows.push(item)
        return { queuedSubmission: item }
      }
      if (method === 'thread/queue/delete') {
        deletes.push(params)
        const index = rows.findIndex(row => row.id === params.queuedSubmissionId)
        if (index >= 0) rows.splice(index, 1)
        return { deleted: index >= 0 }
      }
      throw new Error('unexpected method')
    }
    return { ledger, rows, deletes, serve }
  }
  const message = (index: number) => '12345678-1234-4567-89ab-123456789ab' + index

  it('allows eight confirmed items per private queue, deletes the selected id and never re-adds a consumed item', async () => {
    const { ledger, rows, deletes, serve } = liveQueue()
    await withPeer(noTurns, async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const send = (id: string) => peer.enqueueHivePrompt(threadId, cwd, id, input, current, ledger, value => ledger.set(id, value))
      for (let i = 1; i <= 8; i++) expect(await send(message(i))).toBe(true)
      expect(await send(message(3))).toBe(true)
      expect(await send(message(9))).toBe(false)
      expect(ledger.size).toBe(8)
      expect(await peer.hiveQueue(threadId, cwd, ledger, current)).toEqual({
        items: rows.map(row => ({ clientId: row.clientUserMessageId, text: 'hello', imageCount: 1 })),
      })
      const result = await peer.hiveQueue(threadId, cwd, ledger, current, message(4))
      expect(result?.deleted).toBe(true)
      expect(result?.items.map(item => item.clientId)).toEqual([1, 2, 3, 5, 6, 7, 8].map(message))
      expect(deletes).toEqual([{ threadId, queuedSubmissionId: 'item-4' }])
      expect(methods.slice(-2)).toEqual(['thread/queue/delete', 'thread/queue/list'])
      expect(await peer.hiveQueue(threadId, cwd, ledger, current, message(4))).toMatchObject({ deleted: false })
      expect(await send(message(4))).toBe(false)
      expect(await send(message(9))).toBe(true)
      expect(deletes).toHaveLength(1)
      expect(methods.filter(method => method === 'thread/queue/add')).toHaveLength(9)
      await expect(peer.call({ method: 'thread/queue/delete', params: { threadId, queuedSubmissionId: 'item-1' } }))
        .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    }, serve)
  })

  it('keeps receipts bound to one device, thread and queue id, even with copied ledgers or identical prompts', async () => {
    const { ledger, rows, deletes, serve } = liveQueue()
    await withPeer(noTurns, async (peer, methods, domain) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const id = message(1)
      expect(await peer.enqueueHivePrompt(threadId, cwd, id, input, current, ledger, value => ledger.set(id, value))).toBe(true)
      const other = domain.createPeer({ connectionId: 'guest', peerDeviceId: 'other' }, async () => undefined)!
      expect(await other.hiveQueue(threadId, cwd, ledger, current)).toEqual({ items: [] })
      expect(await other.hiveQueue(threadId, cwd, ledger, current, id)).toBeUndefined()
      expect(await other.enqueueHivePrompt(threadId, cwd, message(2), input, current, ledger)).toBe(false)
      expect(await peer.hiveQueue(threadId, cwd, ledger, () => false, id)).toBeUndefined()
      expect(await peer.hiveQueue(threadId, scratch.cwd, ledger, current, id)).toBeUndefined()
      const foreign = { ...queuedSubmission, id: 'elsewhere', clientUserMessageId: message(2) }
      rows.push(foreign)
      ledger.set(message(2), foreign.id)
      expect(await peer.hiveQueue(threadId, cwd, ledger, current)).toEqual({
        items: [{ clientId: id, text: 'hello', imageCount: 1 }],
      })
      expect(await peer.hiveQueue(threadId, cwd, ledger, current, message(2))).toBeUndefined()
      expect(await peer.enqueueHivePrompt(threadId, cwd, message(3), input, current, ledger)).toBe(false)
      rows[0] = { ...rows[0]!, id: 'replaced' }
      expect(await peer.hiveQueue(threadId, cwd, ledger, current, id)).toEqual({ items: [], deleted: false })
      rows.push({ ...rows[0]!, id: 'item-1' })
      expect(await peer.hiveQueue(threadId, cwd, ledger, current, id)).toBeUndefined()
      expect(deletes).toHaveLength(0)
      expect(methods.filter(method => method === 'thread/queue/add')).toHaveLength(1)
    }, serve)
  })

  it.each(['lost', 'revoked', 'stale'])('never retries an uncertain delete after %s', async outcome => {
    const { ledger, rows, serve } = liveQueue()
    let active = true
    await withPeer(noTurns, async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const id = message(1)
      expect(await peer.enqueueHivePrompt(threadId, cwd, id, input, current, ledger, value => ledger.set(id, value))).toBe(true)
      rows[0]!.input = [{ type: 'text', text: 'hello data:image/png;base64,SECRET ' + 'x'.repeat(900), text_elements: [] }]
      const response = await peer.hiveQueue(threadId, cwd, ledger, current)
      expect(response?.items[0]?.text.length).toBeLessThanOrEqual(512)
      expect(JSON.stringify(response)).not.toContain('SECRET')
      const first = peer.hiveQueue(threadId, cwd, ledger, () => active, id)
      expect(await peer.hiveQueue(threadId, cwd, ledger, current, id)).toBeUndefined()
      await expect(first).rejects.toMatchObject({ code: 'CODEX_QUEUE_UNCONFIRMED' })
      expect(await peer.hiveQueue(threadId, cwd, ledger, current, id)).toBeUndefined()
      expect(methods.filter(method => method === 'thread/queue/delete')).toHaveLength(1)
      expect(methods).not.toContain('thread/queue/start')
    }, async (method, params) => {
      if (method !== 'thread/queue/delete') return serve(method, params)
      if (outcome === 'lost') throw new Error('missing receipt')
      if (outcome === 'revoked') active = false
      return { deleted: true }
    })
  })

  it.each(['timeout', 'mismatch', 'revoked'])('never retries an ambiguous add after %s', async outcome => {
    let valid = true
    await withPeer(noTurns, async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      await expect(peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, () => valid)).rejects.toThrow()
      expect(await peer.enqueueHivePrompt(threadId, cwd, clientUserMessageId, input, current)).toBe(false)
      expect(methods.filter(method => method === 'thread/queue/add')).toHaveLength(1)
    }, async method => {
      if (method === 'thread/read') return { thread }
      if (method === 'thread/queue/list') return { data: [] }
      if (outcome === 'timeout') throw new Error('timeout')
      if (outcome === 'revoked') valid = false
      return { queuedSubmission: outcome === 'mismatch' ? { ...queuedSubmission, clientUserMessageId: 'other' } : queuedSubmission }
    })
  })
})

describe('Go Codex text history', () => {
  it('binds an archived picture to the actual archive, workspace and preview opt-in', async () => {
    await withPeer(async () => ({ data: [] }), async (peer, methods) => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '0')
      const read = vi.fn(async () => ({ base64: 'example' }))
      await expect(peer.readHivePicture('archived:chat', cwd, read)).resolves.toBeUndefined()
      vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '1')
      await expect(peer.readHivePicture('chat', cwd, read)).resolves.toBeUndefined()
      await expect(peer.readHivePicture('archived:chat', scratch.cwd, read)).resolves.toBeUndefined()
      await expect(peer.readHivePicture('archived:chat', cwd, read)).resolves.toEqual({ base64: 'example' })
      expect(read).toHaveBeenCalledOnce()
      expect(methods).not.toContain('thread/resume')
    }, async () => ({ thread: { ...project, archived: true } }))
  })

  it('uses chat authority for private pictures in projectless sessions and checks the exact folder', async () => {
    await withPeer(async () => ({ data: [] }), async peer => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
      const read = vi.fn(async () => ({ base64: 'example' }))
      await expect(peer.readHivePicture('scratch', scratch.cwd, read)).resolves.toEqual({ base64: 'example' })
      await expect(peer.readHivePicture('scratch', cwd, read)).resolves.toBeUndefined()
      await expect(peer.readHivePicture('unknown', scratch.cwd, read)).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
      vi.stubEnv('DSH_GO_OWNER_WATCH', '0')
      await expect(peer.readHivePicture('scratch', scratch.cwd, read)).resolves.toBeUndefined()
      expect(read).toHaveBeenCalledTimes(1)
    })
  })

  it('reads an authorized revision without dispatching a resume or touching replay', async () => {
    await withPeer(async () => ({ data: [] }), async (peer, methods, domain) => {
      const frame = { method: 'turn/started', params: { turnId: 'current' } }
      domain.rebufferOpeningFrames('chat', [frame], false)
      await expect(peer.hiveRevision('chat')).resolves.toMatchObject({
        thread: { id: 'chat', cwd, updatedAt: project.updatedAt },
      })
      await expect(peer.hiveRevision('unknown')).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
      expect(domain.frames.get('chat')?.frames).toMatchObject([frame])
      expect(methods).not.toContain('thread/resume')
      expect(methods).not.toContain('thread/turns/list')
    })
  })

  it('keeps the first prompt across pages and hundreds of private items in a running turn', async () => {
    const firstPage = Array.from({ length: 25 }, (_, i) => ({
      id: 't' + i, status: 'completed', items: [prompt('ask ' + i), reply('answer ' + i)],
    }))
    const last = { id: 'live', status: 'inProgress', startedAt: 1_700_001_000, items: [
      { type: 'userMessage', id: 'question', content: [
        { type: 'text', text: 'continue' }, { type: 'image', url: 'private' },
        { type: 'reasoning', text: 'private' }, { type: 'localImage', path: 'private' },
      ] },
      ...Array.from({ length: 400 }, () => ({ type: 'commandExecution', aggregatedOutput: 'private'.repeat(500) })),
      { type: 'reasoning', text: 'private' }, { type: 'plan', text: 'private' },
      { type: 'mcpToolCall', result: { content: 'private' } },
      { ...reply('private'), moderation: { display: { mode: 'hide' } } },
      { ...reply('private'), moderation: { moderated: true } },
      { ...reply('writing'), id: 'answer', phase: 'commentary' },
    ] }
    await withPeer(async params => {
      expect(params).toMatchObject({ threadId: 'chat', sortDirection: 'asc', itemsView: 'full' })
      return params.cursor ? { data: [last] } : { data: firstPage, nextCursor: 'next' }
    }, async (peer, calls) => {
      const history = await peer.readHiveHistory('chat', cwd)
      expect(calls.filter(method => method === 'thread/turns/list')).toHaveLength(2)
      expect(history).toMatchObject({ activeTurnId: 'live', cwd, turn: 26, seq: 103, hasEarlier: false, revision: 1_700_001_000 })
      expect(history.events[1]).toMatchObject({ type: 'user.message', text: 'ask 0', seq: 2, time: 1_700_000_000_000 })
      expect(history.events.at(-2)).toMatchObject({ type: 'user.message', text: '[图片 × 2]\ncontinue', id: 'question' })
      expect(history.events.at(-1)).toMatchObject({
        seq: 103, turn: 26, time: 1_700_001_000_000, anchor: 'answer', blocks: [{ type: 'text', text: 'writing' }],
      })
      expect(JSON.stringify(history)).not.toContain('private')
      const tail = await peer.readHiveHistory('chat', cwd, 2)
      expect(tail).toMatchObject({ hasEarlier: true, seq: 103, turn: 26 })
      expect(tail.events.slice(-3)).toEqual(history.events.slice(-3))
      expect(tail.events.filter(event => event.anchor)).toHaveLength(2)
      expect(calls).not.toContain('thread/resume')
    })
  })

  it('retains image-only prompts through projection and ID restoration without forwarding attachment data', () => {
    const file = { type: 'localImage', path: '/private/photo.png' }
    const image = { type: 'image', url: 'data:image/png;base64,private', text: 'private' }
    const items = [
      { type: 'userMessage', id: 'first', content: [file] },
      { type: 'userMessage', id: 'steer', content: [image, file, {
        type: 'text', text: '# Files mentioned by the user:\n/private/photo.png\nImage attachment: true\n\n## My request:\nLook here',
      }] },
      { type: 'userMessage', id: 'empty', content: [{ type: 'image' }, { type: 'localImage' }] },
      { type: 'userMessage', id: 'other', input: [file, image] },
      { type: 'userMessage', id: 'text', content: [{ type: 'text', text: 'image' }] },
      { type: 'agentMessage', content: [file, image] },
      { type: 'commandExecution', content: [image] },
    ]
    const projected = items.map(goTextItem)
    expect(JSON.stringify(projected)).not.toContain('private')
    const read = (input: unknown[]) => goCodexThreadHistory({ ...project, turns: [{ id: 'turn', items: input }] }, 'chat')
    const history = read(projected)
    expect(history.events).toEqual(read(items).events)
    expect(history.title).toBe('Look here')
    const restored = restorePromptIds(history, new Map([['turn', 'sent-from-phone']]))
    expect(restored.events.map(e => e.type)).toEqual(['turn.start', 'user.message', 'user.message', 'user.message', 'user.message', 'turn.end'])
    expect(restored.events[1]).toMatchObject({ id: 'sent-from-phone', anchor: 'sent-from-phone', text: '[图片 × 1]' })
    expect(restored.events[2]).toMatchObject({ id: 'steer', anchor: 'steer', text: '[图片 × 2]\nLook here' })
    expect(restored.events[3]).toMatchObject({ id: 'other', text: '[图片 × 2]' })
    expect(restored.events[4]).toMatchObject({ id: 'text', text: 'image' })
    expect(JSON.stringify(restored)).not.toContain('private')
  })

  it('projects only user image metadata once across paged and legacy reads, ignoring forged images', () => {
    const image = { type: 'input_image', image_url: 'data:image/png;base64,private' }
    const input = [
      { type: 'input_text', text: '# Files mentioned by the user:\n/private.png\nImage attachment: true\n\n' +
        '## My request:\nLook here\n<image name=[Image #1] path="D:\\private.png">' },
      image, { type: 'input_text', text: '</image><image>' }, image, { type: 'input_text', text: '</image>' },
    ]
    const forged = { images: [{ id: 'private' }] }
    const content = prompt('plain').content
    const items = [
      { type: 'userMessage', id: 'picture', input, ...forged },
      { type: 'userMessage', id: 'normal', content, input, ...forged },
      { type: 'userMessage', id: 'text', text: 'untrusted', ...forged },
      { type: 'agentMessage', id: 'answer', text: 'answer', content: input, ...forged },
      { type: 'commandExecution', content: input, ...forged },
    ]
    const images = [{ id: 'pic-1' }, { id: 'pic-2' }]
    const pictures = vi.fn((content: unknown) => content === input ? images : [])
    const read = (values: unknown[]) => goCodexThreadHistory(
      { ...project, turns: [{ id: 't', items: values }] }, 'chat', cwd, undefined, true, pictures)
    const projected = items.map(item => goTextItem(item, pictures))
    expect(JSON.stringify(projected)).not.toContain('private')
    expect(JSON.stringify(projected)).not.toContain('pic-1')
    const paged = read(projected)
    expect(pictures.mock.calls).toEqual([[input], [content]])
    pictures.mockClear()
    const fallback = read(items)
    expect(pictures.mock.calls).toEqual([[input], [content]])
    expect(fallback.events).toEqual(paged.events)
    const restored = restorePromptIds(paged, new Map([['t', 'sent']]))
    expect(restored.events[1]).toMatchObject({ id: 'sent', type: 'user.message', images, text: '[图片 × 2]\nLook here' })
    expect(restored.events.filter(event => event.images)).toHaveLength(1)
    expect(restored.title).toBe('Look here')
    expect(JSON.stringify(restored)).not.toContain('private')
  })

  it('keeps user markup except actual desktop image delimiters, never treating local paths as text', () => {
    const image = { type: 'localImage', path: 'D:\\private.jpg' }
    const example = 'Do not strip <image></image> or <image>my text</image> from this sentence.'
    const items = [
      { type: 'userMessage', input: ['<image name="[Image #1]" path="D:\\private.jpg">', image, '</image>'] },
      { type: 'userMessage', input: ['<image>', image, '</image>\n' + example] },
      { type: 'userMessage', input: [example, image] },
      { type: 'userMessage', input: ['line one\n<image>', image, '</image>line two'] },
      prompt('Here is the <image></image> example'),
      reply('<image></image>'),
    ]
    const history = goCodexThreadHistory({ ...project, turns: [{ items }] }, 'chat')
    expect(history.events.filter(e => e.type === 'user.message').map(e => e.text)).toEqual([
      '[图片 × 1]', '[图片 × 1]\n' + example, '[图片 × 1]\n' + example,
      '[图片 × 1]\nline one\nline two', 'Here is the <image></image> example',
    ])
    expect(history.events.at(-2)?.blocks).toEqual([{ type: 'text', text: '<image></image>' }])
    expect(JSON.stringify(history)).not.toContain('private')
  })

  it('keeps metadata on the first part when a single long user message spans the replay window', () => {
    const text = 'x'.repeat(800 * 1024)
    const item = { type: 'userMessage', id: 'large', input: [text, { type: 'image', data: 'private' }] }
    const images = [{ id: 'pic' }]
    const history = goCodexThreadHistory({ ...project, turns: [{ items: [item] }] }, 'chat', cwd, undefined, true, () => images)
    expect(history.hasEarlier).toBe(true)
    const messages = [...history.earlierEvents!, ...history.events].filter(e => e.type === 'user.message')
    expect(messages[0]).toMatchObject({ id: 'large', images })
    expect(messages.filter(e => e.images)).toHaveLength(1)
    expect(messages.map(e => e.text).join('')).toBe('[图片 × 1]\n' + text)
  })

  it('counts native Codex user attachments without exposing their payload or promoting assistant images', () => {
    const image = { type: 'image', attachment: { attachmentId: 'private' }, data: 'private' }
    const content = [{ type: 'text', text: '<image name=[Image #1] path="/private.png">' }, image, { type: 'text', text: '</image>' }]
    const records = [
      { event: { type: 'user/message', seq: 1, time: 0, data: { id: 'prompt', content } } },
      { event: { type: 'assistant/message', seq: 2, time: 0, data: { message: { content: [image] } } } },
    ]
    const history = goCodexHistory({ header: { id: 'codex:chat', cwd }, cursor: 2, nextTurn: 1, records, hasMore: false }, 'chat')
    expect(history.events).toHaveLength(1)
    expect(history.events[0]).toMatchObject({ type: 'user.message', id: 'prompt', seq: 2, text: '[图片 × 1]' })
    expect(JSON.stringify(history)).not.toContain('private')
  })

  it('retains the last finished turn only as private metadata for a complete writable read', () => {
    const turn = { id: 'native-private', status: 'completed', items: [
      { ...prompt('ask'), id: 'prompt' }, { ...reply('done'), id: 'answer' },
    ] }
    const thread = { ...project, turns: [turn] }
    const history = goCodexThreadHistory(thread, 'chat')
    const restored = restorePromptIds(history, new Map([[turn.id, 'phone']]))
    for (const value of [history, restored]) {
      expect(value.lastFinishedTurnId).toBe(turn.id)
      expect({ ...value }).not.toHaveProperty('lastFinishedTurnId')
      expect(JSON.stringify(value)).not.toContain('native-private')
    }
    expect(goCodexThreadHistory(thread, 'chat', undefined, 2).lastFinishedTurnId).toBeUndefined()
    expect(goCodexThreadHistory({ ...thread, archived: true }, 'chat').lastFinishedTurnId).toBeUndefined()
    expect(goCodexThreadHistory({ ...thread, cwd: homedir() }, 'chat').lastFinishedTurnId).toBeUndefined()
    const last = { ...turn, id: 'last', status: 'interrupted', completedAt: null, durationMs: null }
    const marker = (patch: Record<string, unknown>) =>
      goCodexThreadHistory({ ...project, turns: [turn, { ...last, ...patch }] }, 'chat').lastFinishedTurnId
    expect(marker({})).toBe(last.id)
    for (const patch of [
      { status: 'inProgress' }, { status: 'running' }, { status: 'failed' }, { error: {} }, { status: undefined },
      { completedAt: 123 }, { durationMs: 0 }, { items: [prompt('ask')] },
      { items: [{ ...reply('progress'), phase: 'commentary' }] },
      { items: [{ ...reply('notice'), delivery: 'immediate' }] },
    ]) expect(marker(patch)).toBeUndefined()
  })

  it('checks the current catalog for non-project chats and masks read-only home history', async () => {
    await withPeer(async () => ({ data: [] }), async (peer, calls) => {
      await expect(peer.readHiveHistory('unknown')).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
      expect(calls).not.toContain('thread/turns/list')
      await expect(peer.readHiveHistory('legacy', '~')).resolves.toMatchObject({ historyOnly: true, cwd: '~' })
      await expect(peer.readHiveHistory('scratch')).resolves.toMatchObject({ cwd: scratch.cwd })
      await expect(peer.readHiveHistory('scratch', cwd)).rejects.toThrow('history-mismatch')
      expect(calls).not.toContain('thread/resume')
    })
  })

  it('preserves a newly accepted turn and buffered frames when observing before persistence', async () => {
    await withPeer(async () => ({ data: [{ id: 'old', status: 'completed', items: [prompt('old')] }] }),
      async (peer, _calls, domain) => {
        domain.rebufferOpeningFrames('chat', [{ method: 'turn/started', params: { turnId: 'new' } }], false)
        domain.owners.set('chat', { connectionId: 'other', peerDeviceId: 'desktop', turnId: 'new' })
        await expect(peer.readHiveHistory('chat')).resolves.toMatchObject({ activeTurnId: 'new' })
        await expect(peer.readHiveHistory('chat', cwd, undefined, true)).resolves.toMatchObject({ activeTurnId: 'new' })
        expect(domain.frames.get('chat')?.frames).toHaveLength(1)
      })
  })

  it('removes only settled replay frames from before a writer read, never while observing', async () => {
    const frame = (turnId: string) => ({ method: 'turn/completed', params: { turnId } })
    let duringRead = () => {}
    await withPeer(async () => {
      duringRead()
      return { data: [{ id: 'old', status: 'completed', items: [reply('done')] }] }
    }, async (peer, _calls, domain) => {
      domain.rebufferOpeningFrames('chat', [frame('old')], false)
      await peer.readHiveHistory('chat')
      expect(domain.frames.get('chat')?.frames).toHaveLength(1)
      domain.rebufferOpeningFrames('legacy', [frame('old')], false)
      await peer.readHiveHistory('legacy', '~', undefined, true)
      expect(domain.frames.get('legacy')?.frames).toHaveLength(1)
      duringRead = () => domain.rebufferOpeningFrames('chat', [frame('new')], false)
      await peer.readHiveHistory('chat', cwd, undefined, true)
      expect(domain.frames.get('chat')?.frames).toMatchObject([frame('new')])
    })
  })

  it('does not deliver late history after the requesting peer closes', async () => {
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const waiting = new Promise<void>(resolve => { started = resolve })
    await withPeer(async () => {
      started()
      await gate
      return { data: [] }
    }, async peer => {
      const pending = peer.readHiveHistory('chat')
      await waiting
      await peer.closeAll()
      release()
      await expect(pending).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
    })
  })

  it('filters only a complete silent automation answer, preserving user and quoted examples', () => {
    const control = '<heartbeat>\n<automation_id>01234567-89ab-cdef-0123-456789abcdef</automation_id>\n'
      + '<decision>DONT_NOTIFY</decision>\n<message>all clear\nno update</message>\n</heartbeat>'
    const items = [
      prompt(control), reply('  ' + control + '\n'), reply('quoted ' + control), reply('~~~\n' + control + '\n~~~'),
      reply(control.replace('DONT_NOTIFY', 'NOTIFY')), reply(control.replace('01234567', 'not-an-id')),
      { ...reply(control), phase: 'commentary' }, { ...reply(control), delivery: 'async' }, reply('end'),
    ]
    const result = goCodexThreadHistory({ ...project, turns: [{ id: 't', items }] }, 'chat')
    expect(result.events.filter(e => e.anchor).map(e => e.anchor)).toEqual([
      'history-t-0', 'history-t-2', 'history-t-3', 'history-t-4', 'history-t-5', 'history-t-8',
    ])
    expect(result.events[1]?.text).toBe(control)
  })

  it('keeps a native archive read-only even when the supplied key has no archive marker', () => {
    const result = goCodexThreadHistory({ ...project, archived: true, turns: [{ id: 't', items: [reply('old')] }] }, 'chat')
    expect(result).toMatchObject({ historyOnly: true, cwd: '~' })
  })

  it('bounds visible events and UTF-8 bytes without renumbering the tail', () => {
    const items = Array.from({ length: 1100 }, (_, i) => reply('answer ' + i))
    const result = goCodexThreadHistory({ ...project, turns: [{ id: 't', items }] }, 'chat')
    expect(result).toMatchObject({ seq: 1102, hasEarlier: true })
    expect(result.events).toHaveLength(1000)
    expect(result.events[0]?.seq).toBe(103)
    const wide = reply('\u4e2d'.repeat(140_000))
    const bytes = goCodexThreadHistory({ ...project, turns: [{ items: [wide, wide] }] }, 'chat')
    expect(bytes.hasEarlier).toBe(true)
    expect(bytes.events[0]?.seq).toBe(3)
    expect(Buffer.byteLength(JSON.stringify(bytes.events))).toBeLessThanOrEqual(768 * 1024)
    const oversized = { ...project, turns: [{ items: [reply('a'.repeat(768 * 1024))] }] }
    expect(() => goCodexThreadHistory(oversized, 'chat')).toThrow('history-too-large')
  })
})
