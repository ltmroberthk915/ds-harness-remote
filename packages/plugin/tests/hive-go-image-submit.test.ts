import { afterEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { goImageLimits, promptLabel } from '../src/hive/go-images.js'
import { goCodexThreadHistory, type GoCodexHistory, type GoPictureProjector } from '../src/hive/history.js'
import { HiveHost } from '../src/hive/host.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'

const key = 'codex/chat'
const envelope = (request: unknown) => ({ args: { request } })
const create = { op: 'open', backend: 'codex', target: { kind: 'create', cwd: '/project' } }
const attach = { op: 'attach', key, feed: true }
const image = {
  mediaType: 'image/png', name: 'private-file.png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}
const submit = { op: 'submit', key, input: { text: 'look', clientMessageId: 'from-phone', images: [image] } }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.unstubAllEnvs()
})

function fixture(device = 'paired') {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  const codex = {
    readHivePicture: vi.fn(async (_id: string, _cwd: string, read: (path: unknown, check: () => void) => Promise<{ base64: string } | undefined>) =>
      read(undefined, () => {})),
    readHiveHistory: vi.fn(async (): Promise<GoCodexHistory> => ({
      cwd: '/project', events: [], turn: 0, seq: 0, hasEarlier: false,
    })),
    call: vi.fn(async (input: unknown): Promise<unknown> => {
      const { method } = input as { method: string }
      if (method === 'thread/resume' || method === 'thread/start') return { thread: { id: 'chat', cwd: '/project' } }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      throw new Error('unexpected call')
    }),
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const acp = {
    callHive: vi.fn(async (input: unknown) => (input as { method: string }).method === 'session/new' ? { sessionId: 'chat' } : {}),
    hasStreamFor: vi.fn(), call: vi.fn(), openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(codex, () => true, acp, () => ['claude'], undefined, undefined, undefined, device)
  const controller = new AbortController()
  cleanup.push(() => { controller.abort(); host.close() })
  const send = (request: unknown) => host.call(envelope(request))
  const watch = (request: unknown = { key }) => host.pairedWatch(envelope(request), controller.signal)[Symbol.asyncIterator]()
  return { host, codex, acp, send, watch }
}

it('serves an owner photo on demand through the stock Go RPC with a fresh scope check', async () => {
  const { host, codex, watch, send } = fixture()
  const bridge = new HarnessRemoteBridge({} as never, async () => {})
  bridge.setHive(host)
  expect((await send({ ...create, feed: true })).ok).toBe(true)
  expect(await send({ ...submit, input: { clientMessageId: 'only-image', images: [image] } })).toMatchObject({ result: { accepted: true } })
  const view = (await watch().next()).value as { events: { type: string; images?: { id: string }[] }[] }
  const id = view.events.find(e => e.type === 'user.message')?.images?.[0]?.id
  expect(id).toMatch(/^[a-f0-9]{64}$/)
  const request = (args: unknown) => bridge.call({ endpoint: 'agentBackends/image', payload: envelope(args) })
  await expect(request({ key, id })).resolves.toEqual({ ok: true, value: { base64: image.base64 } })
  await expect(request({ key, id, path: 'other.png' })).rejects.toThrow()
  await expect(request({ key: 'codex/other', id })).rejects.toThrow()
  await expect(request({ key, id: '0'.repeat(64) })).rejects.toThrow()
  expect(codex.readHivePicture).toHaveBeenCalledTimes(1)
  codex.readHivePicture.mockRejectedValueOnce(new Error('denied'))
  await expect(request({ key, id })).rejects.toThrow('Image unavailable')
  await watch({ node: 'room', hiveOnly: true }).next()
  await expect(request({ key, id })).rejects.toThrow()
  expect(codex.readHivePicture).toHaveBeenCalledTimes(2)
  bridge.setHive(undefined)
})

it('allows archived pictures only on an active private watch, without enabling input or sharing the folder', async () => {
  vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '1')
  const { host, codex, send, watch } = fixture()
  const archived = 'codex/archived:chat'
  const cwd = '/private/archived-workspace'
  const item = { type: 'userMessage', content: [{ type: 'image', mediaType: image.mediaType, data: image.base64 }] }
  Object.assign(codex, { readHiveHistory: async (threadId: string, _cwd: unknown, _limit: unknown, _prepare: boolean,
    project?: GoPictureProjector) => goCodexThreadHistory({ id: threadId, cwd, archived: true, turns: [
      { id: 't', status: 'completed', items: [item] },
    ] }, threadId, undefined, undefined, true, project) })
  const reader = watch({ key: archived })
  const view = (await reader.next()).value as { events: { images?: { id: string }[] }[] }
  expect(view).not.toHaveProperty('capabilities.images')
  expect(JSON.stringify(view)).not.toContain(cwd)
  const id = view.events.find(e => e.images)?.images?.[0]?.id
  expect(id).toMatch(/^[a-f0-9]{64}$/)
  const request = envelope({ key: archived, id })
  expect(await host.image(request)).toEqual({ base64: image.base64 })
  expect(codex.readHivePicture).toHaveBeenCalledWith('archived:chat', cwd, expect.any(Function))
  expect(await send({ ...submit, key: archived })).toMatchObject({ result: { accepted: false } })
  vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '0')
  expect(await host.image(request)).toBeUndefined()
  vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '1')
  await reader.return?.()
  expect(await host.image(request)).toBeUndefined()
  expect(codex.readHivePicture).toHaveBeenCalledOnce()
  expect(codex.call).not.toHaveBeenCalled()
})

it('accepts images through the private observer and writer, then replays only the prompt label and references', async () => {
  await runScenarios(['observer', 'writer'].map(name => ({ name, run: async () => {
    const { send, watch, codex } = fixture()
    const text = name === 'observer' ? '' : 'look'
    if (name === 'writer') expect(await send(create)).toHaveProperty('result.capabilities.images', goImageLimits)
    expect(await send(attach)).toHaveProperty('result.capabilities.images', goImageLimits)
    const reader = watch()
    expect((await reader.next()).value).toHaveProperty('capabilities.images', goImageLimits)
    if (name === 'observer') expect(codex.call).not.toHaveBeenCalled()
    const request = { ...submit, input: { ...submit.input, text }, ...(text ? { placement: 'turn' } : {}) }
    const reply = await send(request)
    expect(reply).toMatchObject({ ok: true, result: { accepted: true } })
    const input = [...(text ? [{ type: 'text', text }] : []), { type: 'image', mediaType: image.mediaType, data: image.base64 }]
    expect(codex.call).toHaveBeenLastCalledWith({ method: 'turn/start', params: { threadId: 'chat', input } })
    expect(await send(request)).toMatchObject({ result: { accepted: false } })
    expect(codex.call.mock.calls.filter(([call]) => (call as { method: string }).method === 'turn/start')).toHaveLength(1)
    expect(await send(attach)).toHaveProperty('result.capabilities.images', goImageLimits)
    const delta = (await reader.next()).value
    const replay = (await watch().next()).value
    for (const frame of [delta, replay]) {
      expect(frame).toHaveProperty('events', expect.arrayContaining([
        expect.objectContaining({ type: 'user.message', id: 'from-phone', text: promptLabel(text, 1) }),
      ]))
    }
    expect(JSON.stringify([reply, delta, replay])).not.toContain(image.base64)
    expect(JSON.stringify([reply, delta, replay])).not.toContain(image.name)
  } })))
})

it('rejects invalid input before promoting an observer or silently dropping a selected photo', async () => {
  const { send, codex } = fixture()
  expect((await send(attach)).ok).toBe(true)
  await runScenarios([
    { name: 'external file', images: [{ ...image, path: 'private.png' }] },
    { name: 'media mismatch', images: [image, { ...image, mediaType: 'image/jpeg' }] },
    { name: 'bad encoding', images: [{ ...image, base64: 'invalid' }] },
    { name: 'empty', images: [] },
  ].map(({ name, images }) => ({ name, run: async () => {
    const reply = await send({ ...submit, input: { ...submit.input, images } })
    expect(reply.ok).toBe(false)
    expect(JSON.stringify(reply)).not.toContain(image.base64)
  } })))
  expect((await send({ ...submit, input: { clientMessageId: 'empty', text: '' } })).ok).toBe(false)
  expect(codex.call).not.toHaveBeenCalled()
  expect(codex.openStream).not.toHaveBeenCalled()
})

it('keeps photos out of legacy, unpaired, restricted, read-only, room and other backend sessions', async () => {
  await runScenarios(['legacy', 'unpaired', 'restricted', 'read-only', 'room', 'acp'].map(name => ({
    name, run: async () => {
      const { host, send, codex, acp, watch } = fixture(name === 'unpaired' ? 'local' : 'paired')
      const target = name === 'acp' ? 'claude/chat' : key
      if (name === 'read-only') {
        codex.readHiveHistory.mockResolvedValue({ cwd: '~', historyOnly: true, turn: 0, seq: 0, events: [], hasEarlier: false })
        const first = (await watch().next()).value
        expect(first).toHaveProperty('key', key)
        expect(first).not.toHaveProperty('capabilities.images')
      } else if (name === 'room') {
        expect((await send({ op: 'room-open', agents: ['codex'], cwd: '/project', text: 'begin' })).ok).toBe(true)
        host.consume({ streamId: codex.openStream.mock.calls[0]![0].streamId,
          frame: { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } } })
      } else {
        if (name === 'legacy') vi.stubEnv('DSH_GO_OWNER_WATCH', '0')
        const view = await send({ ...create, backend: name === 'acp' ? 'claude' : 'codex', feed: true })
        expect(view.ok).toBe(true)
        if (name === 'restricted') await watch({ node: 'room', hiveOnly: true }).next()
        else expect(view).not.toHaveProperty('result.capabilities.images')
      }
      const view = await send({ ...attach, key: target })
      expect(view).not.toHaveProperty('result.capabilities.images')
      codex.call.mockClear()
      acp.callHive.mockClear()
      const response = await send({ ...submit, key: target })
      if (response.ok) expect(response.result).toMatchObject({ accepted: false })
      expect(codex.call).not.toHaveBeenCalled()
      expect(acp.callHive).not.toHaveBeenCalled()
    },
  })))
})
