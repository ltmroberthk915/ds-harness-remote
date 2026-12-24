import { afterEach, expect, it, vi } from 'vitest'
import { CodexSubmissions } from '../src/hive/codex-submissions.js'
import { HiveHost } from '../src/hive/host.js'
import { RpcError } from '../src/safe-error.js'

const threadId = '01970000-86d1-7ce3-b210-d8ef22e4ca15'
const key = 'codex/' + threadId
const cwd = '/project'
const model = {
  model: 'gpt-test', displayName: 'Test', isDefault: true, defaultReasoningEffort: 'low',
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }],
  serviceTiers: [{ id: 'priority', name: 'Fast' }],
}
const wrap = (request: unknown) => ({ args: { request } })
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  vi.unstubAllEnvs()
})

function phone(ledger = new CodexSubmissions(), device = 'paired') {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  vi.stubEnv('DSH_GO_DESKTOP_QUEUE', '1')
  const peer = {
    tuneHiveTurn: vi.fn(async (): Promise<'applied' | 'unavailable' | 'unknown'> => 'applied'),
    hiveModels: vi.fn(async () => ({ data: [model, { ...model, model: 'hidden', isDefault: false, hidden: true }] })),
    readHiveHistory: vi.fn(async () => ({ cwd, events: [], turn: 0, seq: 0, hasEarlier: false })),
    call: vi.fn(async (raw: unknown) => {
      if ((raw as { method: string }).method === 'thread/resume') return { thread: { id: threadId, cwd } }
      throw new Error('unexpected backend call')
    }),
    startHiveTurn: vi.fn(async (_params: unknown, onDispatch: () => void) => {
      onDispatch()
      return { turn: { id: 'next' } }
    }),
    enqueueHivePrompt: vi.fn(async () => true),
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, ledger, device)
  const controller = new AbortController()
  const close = () => { controller.abort(); host.close() }
  cleanup.push(close)
  const watch = async () => {
    const reader = host.pairedWatch(wrap({ key }), controller.signal)[Symbol.asyncIterator]()
    return ((await reader.next()).value as { capabilities: {
      models: { current: string; options: { id: string }[] }
      effort: { current?: string; levels: { id: string }[] }
    } }).capabilities
  }
  const send = (request: unknown) => host.call(wrap(request))
  const select = (model: string) => send({ op: 'model', key, model })
  const effort = (effort: string | null) => send({ op: 'effort', key, effort })
  const submit = (clientMessageId = 'first') => send({ op: 'submit', key, input: { text: 'hello', clientMessageId } })
  return { peer, host, watch, send, select, effort, submit, close }
}

it('publishes only available options and applies the saved tier and effort to the same paired device after reconnect', async () => {
  const ledger = new CodexSubmissions()
  const first = phone(ledger)
  const caps = await first.watch()
  expect(caps.models.current).toBe('follow')
  expect(caps.models.options).toContainEqual(expect.objectContaining({
    id: 'gpt-test@priority', speedGroup: 'gpt-test', speedLabel: expect.any(String), effortIds: ['low', 'ultra'],
  }))
  const options = caps.models.options.map(item => item.id)
  expect(options).toEqual(expect.arrayContaining(['follow', 'gpt-test@default', 'gpt-test@priority']))
  expect(options.some(id => id.startsWith('hidden@'))).toBe(false)
  expect(caps.effort.levels.map(item => item.id)).toEqual(expect.arrayContaining(['low', 'ultra']))
  expect(await first.select('gpt-test@priority')).toMatchObject({ ok: true, result: { kind: 'switched' } })
  expect(await first.effort('ultra')).toMatchObject({ ok: true })
  expect(first.peer.call).not.toHaveBeenCalled()
  first.close()
  const fresh = phone(ledger)
  expect(await fresh.watch()).toMatchObject({ models: { current: 'gpt-test@priority' }, effort: { current: 'ultra' } })
  expect(await fresh.submit()).toMatchObject({ result: { accepted: true } })
  expect(fresh.peer.startHiveTurn.mock.calls[0]![0]).toMatchObject({
    threadId, model: 'gpt-test', serviceTier: 'priority', effort: 'ultra',
  })
  const other = phone(ledger, 'other')
  expect((await other.watch()).models.current).toBe('follow')
  expect(await other.submit()).toMatchObject({ result: { accepted: true } })
  expect(other.peer.startHiveTurn.mock.calls[0]![0]).toEqual({ threadId, input: [{ type: 'text', text: 'hello' }] })
})

it('sends only a concrete pick to the observed turn, never saves it for later or adds a prompt', async () => {
  vi.stubEnv('DSH_GO_SHARED_TUNING', '1')
  const ledger = new CodexSubmissions()
  const a = phone(ledger)
  const active = { cwd, events: [], turn: 1, seq: 1, hasEarlier: false, activeTurnId: 'desktop' }
  a.peer.readHiveHistory.mockResolvedValue(active)
  await a.watch()
  expect(await a.effort('ultra')).toMatchObject({ ok: true })
  expect(await a.select('gpt-test@default')).toMatchObject({ ok: true })
  expect(a.peer.tuneHiveTurn).toHaveBeenCalledWith(threadId, cwd, 'desktop', { effort: 'ultra' }, expect.any(Function))
  expect(a.peer.tuneHiveTurn).toHaveBeenCalledWith(threadId, cwd, 'desktop', { model: 'gpt-test@default' }, expect.any(Function))
  expect(await a.effort(null)).toMatchObject({ ok: false })
  expect(a.peer.tuneHiveTurn).toHaveBeenCalledTimes(2)
  expect(a.peer.call).not.toHaveBeenCalled()
  expect(a.peer.startHiveTurn).not.toHaveBeenCalled()
  expect(a.peer.enqueueHivePrompt).not.toHaveBeenCalled()
  a.close()
  expect(await phone(ledger).watch()).toMatchObject({ models: { current: 'follow' }, effort: { current: null } })
})

it('rejects a private desktop, a lost receipt and a stale watch without caching success', async () => {
  vi.stubEnv('DSH_GO_SHARED_TUNING', '1')
  const p = phone()
  const active = { cwd, events: [], turn: 1, seq: 1, hasEarlier: false, activeTurnId: 'desktop' }
  p.peer.readHiveHistory.mockResolvedValue(active)
  await p.watch()
  p.peer.tuneHiveTurn.mockResolvedValueOnce('unavailable').mockResolvedValueOnce('unknown')
  expect(await p.select('gpt-test@priority')).toMatchObject({ ok: false, error: { code: 'unsupported' } })
  expect(await p.effort('ultra')).toMatchObject({ ok: false, error: { code: 'unconfirmed' } })
  p.peer.tuneHiveTurn.mockImplementationOnce(async () => { p.close(); return 'applied' })
  expect(await p.effort('low')).toMatchObject({ ok: false })
  expect(p.peer.tuneHiveTurn).toHaveBeenCalledTimes(3)
  expect(p.peer.startHiveTurn).not.toHaveBeenCalled()
})

it('distinguishes an explicit standard tier from following the desktop without overrides', async () => {
  const p = phone()
  await p.watch()
  expect(await p.select('gpt-test@default')).toMatchObject({ result: { kind: 'switched' } })
  expect(await p.effort('low')).toMatchObject({ ok: true })
  expect(await p.submit()).toMatchObject({ result: { accepted: true } })
  expect(p.peer.startHiveTurn.mock.calls[0]![0]).toMatchObject({ model: 'gpt-test', serviceTier: null, effort: 'low' })
  const { streamId } = p.peer.openStream.mock.calls[0]![0]
  p.host.consume({ streamId, frame: { method: 'turn/completed', params: { turn: { id: 'next', status: 'completed' } } } })
  expect(await p.select('follow')).toMatchObject({ result: { kind: 'switched' } })
  expect(await p.effort(null)).toMatchObject({ ok: true })
  expect(await p.submit('second')).toMatchObject({ result: { accepted: true } })
  expect(p.peer.startHiveTurn.mock.calls[1]![0]).toEqual({ threadId, input: [{ type: 'text', text: 'hello' }] })
})

it('rejects an unpaired caller, unlisted choices and unexpected fields before starting a turn', async () => {
  const local = phone(undefined, 'local')
  expect(await local.select('gpt-test@default')).toMatchObject({ ok: false })
  expect(await local.effort('low')).toMatchObject({ ok: false })
  expect(local.peer.hiveModels).not.toHaveBeenCalled()
  const p = phone()
  await p.watch()
  expect(await p.select('hidden@default')).not.toMatchObject({ result: { kind: 'switched' } })
  expect(await p.select('gpt-test@invalid')).not.toMatchObject({ result: { kind: 'switched' } })
  expect(await p.effort('not-supported')).toMatchObject({ ok: false })
  expect(await p.send({ op: 'model', key, model: 'gpt-test@default', serviceTier: 'priority' })).toMatchObject({ ok: false })
  expect(await p.send({ op: 'effort', key, effort: 'low', extra: true })).toMatchObject({ ok: false })
  expect(p.peer.startHiveTurn).not.toHaveBeenCalled()
  expect(await p.submit()).toMatchObject({ result: { accepted: true } })
  expect(p.peer.startHiveTurn.mock.calls[0]![0]).toEqual({ threadId, input: [{ type: 'text', text: 'hello' }] })
  const restricted = phone()
  await restricted.watch()
  restricted.host.watch(wrap({ node: 'room', hiveOnly: true }), new AbortController().signal)
  expect(await restricted.select('gpt-test@priority')).toMatchObject({ ok: false })
  expect(await restricted.effort('low')).toMatchObject({ ok: false })
})

it('refuses a desktop queue that cannot honor a manual override and accepts an explicit retry after reset', async () => {
  const p = phone()
  await p.watch()
  expect(await p.select('gpt-test@priority')).toMatchObject({ result: { kind: 'switched' } })
  p.peer.call.mockRejectedValue(new RpcError('CODEX_THREAD_BUSY', 'busy'))
  expect(await p.submit()).toMatchObject({ result: { accepted: false } })
  expect(p.peer.enqueueHivePrompt).not.toHaveBeenCalled()
  expect(await p.select('follow')).toMatchObject({ result: { kind: 'switched' } })
  expect(await p.effort('ultra')).toMatchObject({ ok: true })
  expect(await p.submit()).toMatchObject({ result: { accepted: false } })
  expect(p.peer.enqueueHivePrompt).not.toHaveBeenCalled()
  expect(await p.effort(null)).toMatchObject({ ok: true })
  expect(await p.submit()).toMatchObject({ result: { accepted: true } })
  expect(p.peer.enqueueHivePrompt).toHaveBeenCalledOnce()
  expect(p.peer.startHiveTurn).not.toHaveBeenCalled()
})
