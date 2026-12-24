import { afterEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HiveHost } from '../src/hive/host.js'
import { CodexSubmissions } from '../src/hive/codex-submissions.js'
import type { GoCodexHistory } from '../src/hive/history.js'

const key = 'codex/chat'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const input = { text: '', images: [{ mediaType: 'image/png' as const, base64: png }], clientMessageId: 'queued' }
const request = { op: 'submit', placement: 'followup', key, input }
const wrap = (request: unknown) => ({ args: { request } })
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

function phone(ledger: CodexSubmissions, state: Partial<GoCodexHistory>, device = 'mine') {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  const read = vi.fn(async (): Promise<GoCodexHistory> => ({
    cwd: '/project', events: [], hasEarlier: false, turn: 1, seq: 0, ...state,
  }))
  const peer = {
    readHiveHistory: read,
    call: vi.fn(async (raw: unknown): Promise<unknown> => {
      const { method } = raw as { method: string }
      if (method === 'thread/resume' || method === 'thread/start') return { thread: { id: 'chat', cwd: '/project' } }
      if (method === 'turn/start') return { turn: { id: 'next' } }
      throw new Error('unexpected request')
    }),
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, ledger, device)
  const signal = new AbortController()
  const close = () => { signal.abort(); host.close() }
  cleanup.push(close)
  const reader = host.pairedWatch(wrap({ key }), signal.signal)[Symbol.asyncIterator]()
  const submit = (message: unknown = request) => host.call(wrap(message))
  const next = async () => (await reader.next()).value as { events: unknown[] }
  return { peer, submit, close, next, host }
}

it('waits for the exact desktop turn, survives a fresh transport and sends the image once', async () => {
  const ledger = new CodexSubmissions()
  const first = phone(ledger, { activeTurnId: 'desktop' })
  await first.next()
  expect(await first.submit()).toMatchObject({ result: { accepted: true } })
  const pending = await first.next()
  expect(pending.events).toContainEqual({ type: 'pending.changed', items: [{ id: 'queued', text: '[图片 × 1]', placement: 'followup' }] })
  expect(JSON.stringify(pending)).not.toContain(png)
  expect(await first.submit({ ...request, input: { ...input, clientMessageId: 'other' } })).toMatchObject({ result: { accepted: false } })
  expect(first.peer.call).not.toHaveBeenCalled()
  first.close()
  const stranger = phone(ledger, { lastFinishedTurnId: 'desktop' }, 'other')
  expect(JSON.stringify(await stranger.next())).not.toContain('queued')
  expect(stranger.peer.call).not.toHaveBeenCalled()
  const fresh = phone(ledger, { lastFinishedTurnId: 'desktop' })
  const begin = vi.fn(async (params: unknown, dispatch: () => void) => {
    dispatch()
    return fresh.peer.call({ method: 'turn/start', params })
  })
  Object.assign(fresh.peer, { startHiveTurn: begin })
  expect(JSON.stringify(await fresh.next())).toContain('queued')
  await vi.waitFor(() => expect(fresh.peer.call).toHaveBeenCalledTimes(2))
  expect(begin).toHaveBeenCalledOnce()
  expect(fresh.peer.call).toHaveBeenLastCalledWith({ method: 'turn/start', params: {
    threadId: 'chat', input: [{ type: 'image', mediaType: 'image/png', data: png }],
  } })
  const frame = await fresh.next()
  expect(frame.events).toContainEqual({ type: 'pending.changed', items: [] })
  expect(frame.events).toContainEqual(expect.objectContaining({ type: 'user.message', id: 'queued', text: '[图片 × 1]' }))
  expect(await fresh.submit()).toMatchObject({ result: { accepted: false } })
  expect(fresh.peer.call).toHaveBeenCalledTimes(2)
})

it('does not send queued images when the owner loses the private role during Codex authorization', async () => {
  const ledger = new CodexSubmissions()
  const first = phone(ledger, { activeTurnId: 'desktop' })
  await first.next()
  expect(await first.submit()).toMatchObject({ result: { accepted: true } })
  first.close()
  const fresh = phone(ledger, { lastFinishedTurnId: 'desktop' })
  const sent = vi.fn()
  const begin = vi.fn(async (_params: unknown, dispatch: () => void) => {
    fresh.host.watch(wrap({ node: 'room', hiveOnly: true }), new AbortController().signal)
    dispatch()
    sent()
    return { turn: { id: 'unexpected' } }
  })
  Object.assign(fresh.peer, { startHiveTurn: begin })
  await fresh.next()
  await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce())
  expect(sent).not.toHaveBeenCalled()
  expect(fresh.peer.call.mock.calls).toEqual([[{ method: 'thread/resume', params: { threadId: 'chat' } }]])
  expect(ledger.promptIds('mine', key).size).toBe(0)
})

it('refuses to promote on timeout, mismatch, revoked scope or a replacement while preparing the writer', async () => {
  await runScenarios(['timeout', 'different turn', 'different root', 'read only', 'race'].map(name => ({ name, run: async () => {
    const ledger = new CodexSubmissions()
    const first = phone(ledger, { activeTurnId: 'desktop' })
    await first.next()
    expect(await first.submit()).toMatchObject({ result: { accepted: true } })
    first.close()
    const fresh = phone(ledger, { lastFinishedTurnId: name === 'timeout' ? undefined : name === 'different turn' ? 'another' : 'desktop',
      cwd: name === 'different root' ? '/elsewhere' : '/project', historyOnly: name === 'read only' })
    if (name === 'race') fresh.peer.readHiveHistory.mockResolvedValueOnce({ cwd: '/project', events: [], turn: 1, seq: 0,
      hasEarlier: false, lastFinishedTurnId: 'desktop' }).mockResolvedValue({ cwd: '/project', events: [], turn: 2, seq: 0,
      hasEarlier: false, lastFinishedTurnId: 'other' })
    const initial = await fresh.next()
    if (name === 'read only' || name === 'different root') expect(JSON.stringify(initial)).not.toContain('queued')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(fresh.peer.call).not.toHaveBeenCalled()
    expect(fresh.peer.openStream).not.toHaveBeenCalled()
  } })))
})

it('drains on a live completion and never steers an active writer', async () => {
  const client = phone(new CodexSubmissions(), {})
  await client.submit({ op: 'open', backend: 'codex', target: { kind: 'create', cwd: '/project' } })
  await client.next()
  expect(await client.submit({ op: 'submit', key, input: { text: 'first', clientMessageId: 'start' } })).toMatchObject({ result: { accepted: true } })
  await client.next()
  expect(await client.submit({ ...request, placement: 'steer' })).toMatchObject({ ok: false })
  expect(await client.submit()).toMatchObject({ result: { accepted: true } })
  expect(JSON.stringify(await client.next())).toContain('pending.changed')
  expect(client.peer.call).toHaveBeenCalledTimes(2)
  const { streamId } = client.peer.openStream.mock.calls[0]![0]
  client.host.consume({ streamId, frame: { method: 'turn/completed', params: { turn: { id: 'next', status: 'completed' } } } } as never)
  await client.next()
  await vi.waitFor(() => expect(client.peer.call).toHaveBeenCalledTimes(3))
  expect(client.peer.call.mock.calls[2]![0]).toMatchObject({ method: 'turn/start', params: { input: [{ type: 'image', data: png }] } })
})

it('bounds retained follow-ups and releases expired image bytes', () => {
  vi.useFakeTimers()
  const { followups } = new CodexSubmissions()
  for (let i = 0; i < 16; ++i) expect(followups.put('p' + i, key, '/folder', 'a', input)).toBe(true)
  expect(followups.put('other', key, '/folder', 'a', input)).toBe(false)
  vi.advanceTimersByTime(15 * 60_000)
  expect(followups.get('p1', key)).toBeUndefined()
  expect(followups.put('other', key, '/folder', 'a', input)).toBe(true)
})

it('notifies subscribed readers only after expiry and isolates revoked, missing and other scopes', () => {
  vi.useFakeTimers()
  const { followups } = new CodexSubmissions()
  const stale = vi.fn()
  const absent = followups.notifyExpiry('mine', key, stale)
  expect(followups.put('mine', key, '/folder', 'a', input)).toBe(true)
  followups.notifyExpiry('other', key, stale)
  followups.notifyExpiry('mine', 'codex/other', stale)
  const cancel = followups.notifyExpiry('mine', key, stale)
  cancel()
  cancel()
  const expired = vi.fn(() => followups.get('mine', key))
  followups.notifyExpiry('mine', key, () => { throw new Error('closed') })
  const unsubscribe = followups.notifyExpiry('mine', key, expired)
  followups.notifyExpiry('mine', key, expired)
  unsubscribe()
  vi.advanceTimersByTime(15 * 60_000 - 1)
  expect(expired).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(expired).toHaveBeenCalledOnce()
  expect(expired).toHaveReturnedWith(undefined)
  expect(stale).not.toHaveBeenCalled()
  absent()
})

it('silently takes an entry without cancelling expiry for a replacement', () => {
  vi.useFakeTimers()
  const { followups } = new CodexSubmissions()
  const notify = vi.fn()
  expect(followups.put('mine', key, '/folder', 'a', input)).toBe(true)
  const entry = followups.get('mine', key)!
  const unsubscribe = followups.notifyExpiry('mine', key, notify)
  expect(followups.take('mine', key, entry)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  expect(followups.put('mine', key, '/folder', 'b', input)).toBe(true)
  followups.notifyExpiry('mine', key, notify)
  unsubscribe()
  expect(followups.take('mine', key, entry)).toBe(false)
  expect(notify).not.toHaveBeenCalled()
  vi.advanceTimersByTime(15 * 60_000)
  expect(notify).toHaveBeenCalledOnce()
})

const queueAction = (action: 'steer' | 'delete', itemId = 'queued') => ({ op: 'queue-action', key, itemId, action })

async function runningWriter() {
  vi.stubEnv('DSH_GO_DESKTOP_QUEUE', '1')
  const client = phone(new CodexSubmissions(), {})
  await client.submit({ op: 'open', backend: 'codex', target: { kind: 'create', cwd: '/project' } })
  await client.next()
  await client.submit({ op: 'submit', key, input: { text: 'first', clientMessageId: 'opening' } })
  await client.next()
  expect(await client.submit()).toMatchObject({ result: { accepted: true } })
  expect((await client.next()).events).toContainEqual({ type: 'pending.changed', items: [
    { id: 'queued', text: '[图片 × 1]', placement: 'followup', imageCount: 1, canDelete: true, canSteer: true },
  ] })
  return client
}

it('steers a specific pending message at most once, including its original image, without starting a new turn', async () => {
  const client = await runningWriter()
  const { peer, submit, next } = client
  peer.call.mockResolvedValueOnce({ turnId: 'next' })
  const results = await Promise.all([submit(queueAction('steer')), submit(queueAction('delete'))])
  expect(results.map(reply => reply.result)).toMatchObject([{ accepted: true }, { accepted: false }])
  expect(peer.call).toHaveBeenLastCalledWith({ method: 'turn/steer', params: {
    threadId: 'chat', expectedTurnId: 'next', input: [{ type: 'image', mediaType: 'image/png', data: png }],
  } })
  const frame = await next()
  expect(frame.events).toContainEqual({ type: 'pending.changed', items: [] })
  expect(frame.events).toContainEqual(expect.objectContaining({ type: 'user.message', id: 'queued' }))
  expect(JSON.stringify(frame)).not.toContain('turn.start')
  expect(await submit(queueAction('steer'))).toMatchObject({ result: { accepted: false } })
  expect(peer.call).toHaveBeenCalledTimes(3)
})

it('removes only the matching private followup and never dispatches a deletion to Codex', async () => {
  const { submit, next, peer } = await runningWriter()
  expect(await submit(queueAction('delete', 'other'))).toMatchObject({ result: { accepted: false } })
  expect(await submit({ ...queueAction('delete'), threadId: 'other' })).toMatchObject({ ok: false })
  expect(await submit(queueAction('delete'))).toMatchObject({ result: { accepted: true } })
  expect((await next()).events).toContainEqual({ type: 'pending.changed', items: [] })
  expect(await submit(queueAction('delete'))).toMatchObject({ result: { accepted: false } })
  expect(peer.call).toHaveBeenCalledTimes(2)
})

it('never auto-drains a steer that lost its acknowledgement, even while the turn completes', async () => {
  const { submit, host, peer, next } = await runningWriter()
  const { streamId } = peer.openStream.mock.calls[0]![0]
  peer.call.mockImplementationOnce(async () => {
    host.consume({ streamId, frame: { method: 'turn/completed', params: { turn: { id: 'next', status: 'completed' } } } } as never)
    throw new Error('transport lost')
  })
  expect(await submit(queueAction('steer'))).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
  expect((await next()).events).toContainEqual({ type: 'pending.changed', items: [] })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(await submit()).toMatchObject({ result: { accepted: false } })
  expect(peer.call).toHaveBeenCalledTimes(3)
})

it('keeps desktop receipts scoped to the sending device, retires its row and never steers a native queue item', async () => {
  vi.stubEnv('DSH_GO_DESKTOP_QUEUE', '1')
  const ledger = new CodexSubmissions()
  const { peer, next, submit } = phone(ledger, { activeTurnId: 'desktop' })
  const preview = vi.fn(async (_id: string, _cwd: string, ids: Map<string, string>, current: () => boolean, remove?: string) => {
    if (!current()) return
    return remove ? { items: [], deleted: true } : {
      items: [...ids.keys()].map(clientId => ({ clientId, text: 'preview', imageCount: 1 })),
    }
  })
  const add = vi.fn(async (_id: string, _cwd: string, _client: string, _input: unknown, current: () => boolean,
    _ids: unknown, ack: (id: string) => void) => { ack('native-row'); return current() })
  Object.assign(peer, { hiveQueue: preview, enqueueHivePrompt: add })
  await next()
  expect(preview).not.toHaveBeenCalled()
  expect(await submit()).toMatchObject({ result: { accepted: true } })
  expect((await next()).events).toContainEqual(expect.objectContaining({ type: 'pending.changed', claimed: ['queued'] }))
  const id = add.mock.calls[0]![2]
  const item = 'desktop:' + id
  expect(ledger.nativeQueue('other', key).size).toBe(0)
  const shown = await next()
  expect(shown.events).toContainEqual(expect.objectContaining({ type: 'pending.changed', items: [
    expect.objectContaining({ id: item, imageCount: 1, canDelete: true, canSteer: false }),
  ] }))
  expect(JSON.stringify(shown)).not.toContain('native-row')
  expect(await submit(queueAction('delete', 'desktop:unknown'))).toMatchObject({ result: { accepted: false } })
  expect(await submit(queueAction('steer', item))).toMatchObject({ result: { accepted: false } })
  expect(await submit(queueAction('delete', item))).toMatchObject({ result: { accepted: true } })
  expect((await next()).events).toContainEqual(expect.objectContaining({ type: 'pending.changed', items: [] }))
  expect(ledger.nativeQueue('mine', key).size).toBe(0)
  expect(await submit(queueAction('delete', item))).toMatchObject({ result: { accepted: false } })
  expect(preview.mock.calls.filter(call => call[4])).toHaveLength(1)
  await submit()
  expect(add).toHaveBeenCalledOnce()
  expect(peer.call).not.toHaveBeenCalled()
})

it('only steers an exact shared turn and never converts unavailable or unknown into a followup', async () => {
  vi.stubEnv('DSH_GO_DESKTOP_QUEUE', '1')
  const { peer, next, submit } = phone(new CodexSubmissions(), { activeTurnId: 'desktop' })
  const steer = vi.fn().mockResolvedValueOnce('unavailable').mockResolvedValueOnce('applied').mockResolvedValueOnce('unknown')
  const add = vi.fn()
  Object.assign(peer, { steerHiveTurn: steer, enqueueHivePrompt: add })
  await next()
  const send = (id: string) => submit({ ...request, placement: 'steer', input: { ...input, clientMessageId: id } })
  expect(await send('1')).toMatchObject({ result: { accepted: false } })
  expect(await send('2')).toMatchObject({ result: { accepted: true } })
  for (let i = 0; i < 2; i++) expect(await send('3')).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
  expect(steer).toHaveBeenCalledTimes(3)
  expect(steer).toHaveBeenCalledWith('chat', '/project', 'desktop', expect.any(Array), expect.any(Function))
  expect(add).not.toHaveBeenCalled()
  expect(peer.call).not.toHaveBeenCalled()
})
