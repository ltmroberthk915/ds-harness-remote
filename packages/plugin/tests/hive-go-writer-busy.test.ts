import { afterEach, expect, it, vi } from 'vitest'
import { HiveHost } from '../src/hive/host.js'
import { CodexSubmissions } from '../src/hive/codex-submissions.js'
import type { GoCodexHistory } from '../src/hive/history.js'
import { RpcError } from '../src/safe-error.js'

const threadId = '01970000-86d1-7ce3-b210-d8ef22e4ca15'
const key = 'codex/' + threadId
const cwd = '/project'
const clientMessageId = 'mtest123'
const queue = '正常'
const wrap = (request: unknown) => ({ args: { request } })
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  vi.unstubAllEnvs()
})

async function phone(state: Partial<GoCodexHistory> = {}, ledger = new CodexSubmissions()) {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  vi.stubEnv('DSH_GO_DESKTOP_QUEUE', '1')
  const peer = {
    readHiveHistory: vi.fn(async (): Promise<GoCodexHistory> => ({
      cwd, events: [], hasEarlier: false, turn: 1, seq: 0, ...state,
    })),
    call: vi.fn(async (raw: unknown): Promise<unknown> => {
      const { method } = raw as { method: string }
      if (method === 'thread/resume') return { thread: { id: threadId, cwd } }
      if (method === 'turn/start') return { turn: { id: 'new-turn' } }
      throw new Error('unexpected request')
    }),
    enqueueHivePrompt: vi.fn(async (_thread: string, _cwd: string, _id: string, _input: unknown, current: () => boolean) => current()),
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, ledger, 'paired-phone')
  const controller = new AbortController()
  const close = () => { controller.abort(); host.close() }
  cleanup.push(close)
  const reader = host.pairedWatch(wrap({ key }), controller.signal)[Symbol.asyncIterator]()
  const next = async () => (await reader.next()).value as { feed: string; events: { type: string }[] }
  const first = await next()
  const submit = (text: string) => host.call(wrap({ op: 'submit', key, placement: 'followup', input: { text, clientMessageId } }))
  const attach = () => host.call(wrap({ op: 'attach', key, feed: true }))
  return { peer, first, next, submit, attach, close }
}

it('refuses a busy resume before sending and leaves the same observer and message ID usable', async () => {
  const { peer, first, submit, attach } = await phone()
  vi.stubEnv('DSH_GO_DESKTOP_QUEUE', '0')
  peer.call.mockRejectedValueOnce(new RpcError('CODEX_THREAD_BUSY', 'secret'))
  const refusal = await submit('正常')
  expect(refusal).toMatchObject({ ok: true, result: { accepted: false, reason: expect.stringContaining('未发送') } })
  expect(JSON.stringify(refusal)).not.toContain('secret')
  expect(peer.call.mock.calls).toEqual([[{ method: 'thread/resume', params: { threadId } }]])
  expect(peer.openStream).not.toHaveBeenCalled()
  expect(peer.enqueueHivePrompt).not.toHaveBeenCalled()
  expect(first.feed).toBeTruthy()
  expect(await attach()).toMatchObject({ ok: true, result: { feed: first.feed } })
  expect(await submit('正常')).toMatchObject({ ok: true, result: { accepted: true } })
  expect(peer.call).toHaveBeenCalledTimes(3)
  expect(peer.call).toHaveBeenLastCalledWith({ method: 'turn/start', params: { threadId, input: [{ type: 'text', text: '正常' }] } })
})

it('queues an ordinary message exactly once if an idle desktop retains its writer', async () => {
  const { peer, next, submit } = await phone()
  peer.call.mockRejectedValueOnce(new RpcError('CODEX_THREAD_BUSY', 'private'))
  const replies = await Promise.all([submit('正常'), submit('正常')])
  for (const result of replies) expect(result).toMatchObject({ ok: true, result: { accepted: true } })
  expect(peer.call).toHaveBeenCalledOnce()
  expect(peer.enqueueHivePrompt).toHaveBeenCalledOnce()
  expect((await next()).events).toContainEqual(expect.objectContaining({ type: 'pending.changed', claimed: [clientMessageId] }))
  expect(await submit('正常')).toMatchObject({ result: { accepted: true } })
  expect(peer.enqueueHivePrompt).toHaveBeenCalledOnce()
})

it('never queues an ambiguous resume or a failed turn/start', async () => {
  const { peer, submit } = await phone()
  peer.call.mockRejectedValueOnce(new RpcError('CODEX_REQUEST_TIMEOUT', 'private'))
  expect(await submit(queue)).toMatchObject({ result: { accepted: false } })
  peer.call.mockResolvedValueOnce({ thread: { id: threadId, cwd } }).mockRejectedValueOnce(new RpcError('CODEX_THREAD_BUSY', 'private'))
  expect(await submit(queue)).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
  expect(peer.enqueueHivePrompt).not.toHaveBeenCalled()
})

it('acknowledges a desktop queue request without inventing a user turn on the phone', async () => {
  const { peer, next, submit } = await phone({ activeTurnId: 'desktop' })
  expect(await submit(queue)).toMatchObject({ ok: true, result: { accepted: true } })
  expect(peer.enqueueHivePrompt).toHaveBeenCalledOnce()
  expect(peer.enqueueHivePrompt).toHaveBeenCalledWith(threadId, cwd,
    expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u),
    [{ type: 'text', text: '正常' }], expect.any(Function))
  const { events } = await next()
  expect(events).toContainEqual(expect.objectContaining({ type: 'pending.changed', claimed: expect.arrayContaining([clientMessageId]) }))
  expect(events).toContainEqual(expect.objectContaining({ type: 'notice', text: expect.stringContaining('排队') }))
  expect(events.map(event => event.type)).not.toContain('user.message')
  expect(events.map(event => event.type)).not.toContain('turn.start')
  expect(peer.call).not.toHaveBeenCalled()
  await submit(queue)
  expect(peer.enqueueHivePrompt).toHaveBeenCalledOnce()
})

it('does not retry an uncertain queue insertion, including after reconnecting', async () => {
  const ledger = new CodexSubmissions()
  const active = { activeTurnId: 'desktop' }
  const first = await phone(active, ledger)
  first.peer.enqueueHivePrompt.mockRejectedValueOnce(new Error('lost reply'))
  const unknown = { ok: false, error: { code: 'submission-unknown' } }
  expect(await first.submit(queue)).toMatchObject(unknown)
  expect(await first.submit(queue)).toMatchObject(unknown)
  expect(first.peer.enqueueHivePrompt).toHaveBeenCalledOnce()
  expect(first.peer.call).not.toHaveBeenCalled()
  first.close()
  const fresh = await phone(active, ledger)
  expect(await fresh.submit(queue)).toMatchObject(unknown)
  expect(fresh.peer.enqueueHivePrompt).not.toHaveBeenCalled()
  expect(fresh.peer.call).not.toHaveBeenCalled()
})

it('returns a recoverable draft on explicit queue refusal without falling back to a different submission', async () => {
  const { peer, submit } = await phone({ activeTurnId: 'desktop' })
  peer.enqueueHivePrompt.mockResolvedValueOnce(false)
  expect(await submit(queue)).toMatchObject({ ok: true, result: { accepted: false, reason: expect.stringContaining('未发送') } })
  expect(peer.enqueueHivePrompt).toHaveBeenCalledOnce()
  expect(peer.call).not.toHaveBeenCalled()
  expect(await submit(queue)).toMatchObject({ ok: true, result: { accepted: true } })
  expect(peer.enqueueHivePrompt).toHaveBeenCalledTimes(2)
  expect(peer.enqueueHivePrompt.mock.calls[0]![2]).toBe(peer.enqueueHivePrompt.mock.calls[1]![2])
})

it('does not forward queue commands to read-only conversations', async () => {
  const { peer, submit } = await phone({ activeTurnId: 'desktop', historyOnly: true })
  expect(await submit(queue)).toMatchObject({ ok: true, result: { accepted: false } })
  expect(peer.enqueueHivePrompt).not.toHaveBeenCalled()
  expect(peer.call).not.toHaveBeenCalled()
})
