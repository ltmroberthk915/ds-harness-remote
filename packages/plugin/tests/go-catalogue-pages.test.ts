import { randomBytes, randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import {
  createRpcRequest, encodeMessage, GO_CATALOGUE_CAPABILITY, GO_CATALOGUE_MAX_BYTES,
  GO_CATALOGUE_PAGE_BYTES, GO_PLUGIN_CATALOGUE_CAPABILITY, type GoCataloguePage, type RemoteMessage, type RpcResponsePayload,
} from '@ds-harness-remote/protocol'
import { SerialSend } from '@ds-harness-remote/webrtc'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GoCataloguePages } from '../src/go-catalogue.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { LocalTypertGateway, TypertRpcResult } from '../src/typert-gateway-contract.js'

const list = { endpoint: 'session/list', payload: { args: { _request: {} } } }
const start = { ...list, goCatalogue: { version: 1 } }
const describe = () => createRpcRequest('harness.transport.describe', {})
const continuation = (first: GoCataloguePage, index: number) => ({
  ...list, goCatalogue: { version: 1, id: first.id, index },
})
const large = (length = 180) => ({
  items: Array.from({ length }, (_, i) => ({
    sessionId: 'fixture-' + i, title: '完整目录', updatedAt: 1000 - i, running: i === 0, cwd: '/work',
    projections: { kind: 'sequenced', asOfSeq: 10,
      values: { title: '完整目录', turnOutline: [{ prompt: '测试', response: randomBytes(1200).toString('base64') }] } },
  })),
})
const readers: RpcRouter[] = []

function fixture(value: unknown, mode = 'Relay') {
  const dispatch = vi.fn(async () => ({ ok: true as const, value }))
  const gateway: LocalTypertGateway = {
    invoke: async () => undefined, dispatch,
    open: async () => (async function* () { return })(),
    failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
    supportsCarrier: true,
  }
  const bridge = new HarnessRemoteBridge(gateway, async () => {}, undefined, '0.3.0',
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { mode: () => mode })
  const router = new RpcRouter({ harnessRemote: bridge, capabilities: () => ['harness.remote.v3'] })
  readers.push(router)
  const capabilities = async () => ((await router.handle(describe())).payload as RpcResponsePayload<{ capabilities: string[] }>).result.capabilities
  return { dispatch, bridge, router, capabilities }
}

function page(result: TypertRpcResult): GoCataloguePage {
  if (!result.ok) throw new Error('directory unavailable')
  const data = (result.value as { goCatalogue: GoCataloguePage }).goCatalogue
  expect(data.version).toBe(1)
  expect(data.count).toBe(Math.ceil(data.bytes / GO_CATALOGUE_PAGE_BYTES))
  return data
}

beforeEach(() => { vi.stubEnv('DSH_GO_OWNER_WATCH', '1') })
afterEach(async () => {
  await Promise.all(readers.splice(0).map(router => router.closePeerStreams()))
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('requires both an offer and an explicit canonical directory read, and leaves ordinary clients untouched', async () => {
  const value = { items: [{ sessionId: 'fixture', title: '多行\n'.repeat(10_000) }] }
  const { bridge, dispatch, capabilities } = fixture(value)
  await expect(bridge.call(start)).rejects.toMatchObject({ code: 'FEATURE_NOT_SUPPORTED' })
  expect(await fixture(value, 'LAN').capabilities()).not.toContain(GO_CATALOGUE_CAPABILITY)
  vi.stubEnv('DSH_GO_OWNER_WATCH', '0')
  expect(await fixture(value).capabilities()).not.toContain(GO_CATALOGUE_CAPABILITY)
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  expect(await capabilities()).toContain(GO_CATALOGUE_CAPABILITY)
  await expect(bridge.call({ ...start, endpoint: 'session/prompt' })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  await expect(bridge.call({ ...start, payload: { args: {} } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  await expect(bridge.call(start, false, { additional: false })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  await expect(bridge.call({ ...start, goCatalogue: { version: 2 } })).rejects.toThrow()
  expect(dispatch).not.toHaveBeenCalled()
  expect(await bridge.call(list)).toEqual({ ok: true, value })
  const first = page(await bridge.call(start))
  expect(first).toMatchObject({ index: 0, count: 1, size: 80_046 })
  expect(gunzipSync(Buffer.from(first.data, 'base64')).toString()).toBe(JSON.stringify(value))
  await expect(bridge.call(continuation(first, 1))).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
})

it('binds snapshots to the reader and filter, enforces order, and frees state on expiry or disconnect', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const value = large()
  const a = fixture(value)
  const b = fixture(value)
  await Promise.all([a.capabilities(), b.capabilities()])
  const first = page(await a.bridge.call(start))
  const next = continuation(first, 1)
  const unavailable = { code: 'TRANSFER_NOT_FOUND' }
  await expect(b.bridge.call(next)).rejects.toMatchObject(unavailable)
  await expect(a.bridge.call({ ...next, archivedFilter: 'all' })).rejects.toMatchObject(unavailable)
  await expect(a.bridge.call(continuation(first, 2))).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  const alternate = page(await a.bridge.call({ ...start, archivedFilter: 'all' }))
  expect(alternate.id).not.toBe(first.id)
  expect(page(await a.bridge.call(next)).index).toBe(1)
  await expect(a.bridge.call(next)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  expect(a.dispatch).toHaveBeenCalledTimes(2)
  expect(b.dispatch).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(30_001)
  await expect(a.bridge.call(continuation(first, 2))).rejects.toMatchObject(unavailable)
  expect(vi.getTimerCount()).toBe(0)
  const active = page(await a.bridge.call(start))
  await a.router.closePeerStreams()
  expect(vi.getTimerCount()).toBe(0)
  await expect(a.bridge.call(continuation(active, 1))).rejects.toThrow()
})

it('interleaves refreshes of the same view without sending a raw list or mixing snapshots', async () => {
  const pages = new GoCataloguePages(new AbortController().signal)
  const values = [large(120), large(190)]
  const starts = await Promise.all(values.map(value => pages.first('active', { ok: true, value })))
  const first = starts.map(page)
  expect(first[0].id).not.toBe(first[1].id)
  expect(first[0].count).toBeGreaterThan(1)
  expect(first[1].count).toBeGreaterThan(first[0].count)
  const chunks = first.map(part => [Buffer.from(part.data, 'base64')])
  for (let index = 1; index < first[1].count; index++) {
    for (const [reader, cursor] of first.entries()) {
      if (index >= cursor.count) continue
      const part = page(pages.read('active', cursor.id, index))
      expect(part).toMatchObject({ id: cursor.id, index })
      chunks[reader].push(Buffer.from(part.data, 'base64'))
    }
  }
  for (const [reader, cursor] of first.entries()) {
    expect(gunzipSync(Buffer.concat(chunks[reader])).toString()).toBe(JSON.stringify(values[reader]))
    expect(() => pages.read('active', cursor.id, cursor.count)).toThrow(/unavailable/)
  }
})

it('expires only the idle cursor when two snapshots have the same filter', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const { bridge, capabilities } = fixture(large())
  await capabilities()
  const a = page(await bridge.call(start))
  const b = page(await bridge.call(start))
  await vi.advanceTimersByTimeAsync(20_000)
  expect(page(await bridge.call(continuation(b, 1))).id).toBe(b.id)
  await vi.advanceTimersByTimeAsync(10_001)
  await expect(bridge.call(continuation(a, 1))).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
  expect(page(await bridge.call(continuation(b, 2))).id).toBe(b.id)
})

it('bounds first-page jobs and live cursors without evicting another reader', async () => {
  const lifetime = new AbortController()
  const pages = new GoCataloguePages(lifetime.signal)
  const value = large(80)
  const open = () => pages.first(undefined, { ok: true, value })
  const busy = { code: 'RATE_LIMITED', retryable: true }
  const pending = Array.from({ length: 4 }, open)
  await expect(open()).rejects.toMatchObject(busy)
  const first = page((await Promise.all(pending))[0])
  for (let i = 0; i < 4; i++) expect(page(await open()).count).toBeGreaterThan(1)
  await expect(open()).rejects.toMatchObject(busy)
  for (let i = 1; i < first.count; i++) expect(page(pages.read(undefined, first.id, i)).id).toBe(first.id)
  expect(page(await open()).count).toBeGreaterThan(1)
  lifetime.abort()
})

it('shares the compressed memory budget across endpoints and recovers after expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const lifetime = new AbortController()
  const pages = new GoCataloguePages(lifetime.signal)
  const text = randomBytes(4_400_000).toString('base64')
  const first = page(await pages.first('plugins', { ok: true, value: [{ text }] }))
  expect(first.bytes).toBeGreaterThan(GO_CATALOGUE_MAX_BYTES / 2)
  const refresh = () => pages.first(undefined, { ok: true, value: { items: [{ text }] } })
  await expect(refresh()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true })
  expect(page(pages.read('plugins', first.id, 1)).index).toBe(1)
  await vi.advanceTimersByTimeAsync(30_001)
  expect(page(await refresh()).count).toBeGreaterThan(1)
  lifetime.abort()
})

it('signals the read-only transfer fallback for an oversized negotiated directory only', async () => {
  const value = { items: [{ sessionId: 'large', title: 'x'.repeat(GO_CATALOGUE_MAX_BYTES) }] }
  const { router, capabilities, bridge } = fixture(value)
  await capabilities()
  const reply = await router.handle(createRpcRequest('harness.remote.call', start))
  expect(reply).toMatchObject({ type: 'rpc.error', payload: { code: 'RESPONSE_TOO_LARGE' } })
  await expect(bridge.call(list)).resolves.toEqual({ ok: true, value })
  // Go retries a read via transfer with the original request, without the
  // catalogue option. The Host must send chunks instead of negotiating again.
  const transferId = randomUUID()
  const bytes = Buffer.from(JSON.stringify(list))
  bridge.openTransfer({ transferId, totalBytes: bytes.length, totalChunks: 1 })
  bridge.appendTransfer({ transferId, index: 0, data: bytes.toString('base64') })
  const result = await bridge.commitTransfer({ transferId })
  expect(result).toMatchObject({ kind: 'chunked', transferId })
  expect(bridge.closeTransfer({ transferId }).closed).toBe(true)
})

it('retains ordinary results for small values and never masks errors or attachment metadata', async () => {
  const pages = new GoCataloguePages(new AbortController().signal)
  const cases: TypertRpcResult[] = [
    { ok: true, value: { items: [] } },
    { ok: false, error: { code: 'failed', message: 'unavailable', details: {} } },
    { ok: true, value: large(), attachments: [{ path: ['file'], bytes: new Uint8Array([1]) }] },
  ]
  for (const result of cases) expect(await pages.first(undefined, result)).toBe(result)
})

it('isolates bundle pages and compresses only the filtered plugin list', async () => {
  const bundles = [
    { name: 'ds-harness-remote', rows: [{ description: 'not exposed' }] },
    { name: 'fixture', rows: [{ description: randomBytes(151_000).toString('base64') }] },
  ]
  const { bridge, capabilities, dispatch } = fixture(bundles)
  expect(await capabilities()).toContain(GO_PLUGIN_CATALOGUE_CAPABILITY)
  const request = { endpoint: 'pluginManager/listBundles', payload: { args: {} }, goCatalogue: { version: 1 } }
  await expect(bridge.call({ ...request, archivedFilter: 'active' })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  await expect(bridge.call({ ...request, payload: list.payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  await expect(bridge.call({ ...request, endpoint: 'pluginManager/updateBundle' })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  const first = page(await bridge.call(request))
  await expect(bridge.call(continuation(first, 1))).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
  const parts = [Buffer.from(first.data, 'base64')]
  for (let index = 1; index < first.count; index++) {
    const other = page(await bridge.call({ ...request, goCatalogue: { ...request.goCatalogue, index, id: first.id } }))
    parts.push(Buffer.from(other.data, 'base64'))
  }
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(gunzipSync(Buffer.concat(parts)).toString()).toBe(JSON.stringify([bundles[1]]))
})

it('delivers probes between complete RPCs on a 64 KiB/s relay and reconstructs the full changing list', async () => {
  const value = large(650)
  const { bridge, router, capabilities, dispatch } = fixture(value)
  await capabilities()
  const legacyValue = await bridge.call(list)
  const original = JSON.stringify(legacyValue.ok && legacyValue.value)
  const rate = 64 * 1024
  // Simulate the Relay Base64 envelope and serialize whole messages, as on
  // the Host. The old response alone would hold the writer for over 20 s.
  const duration = (bytes: number) => Math.ceil(bytes * 4 / 3 * 1000 / rate)
  expect(duration(Buffer.byteLength(original))).toBeGreaterThan(20_000)
  const queue = new SerialSend()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] })
  const send = (message: RemoteMessage) => {
    const bytes = encodeMessage(message).length
    return queue.run(bytes, () => new Promise(resolve => setTimeout(resolve, duration(bytes))),
      bytes <= 32 * 1024 ? 'high' : 'normal')
  }
  const chunks: Buffer[] = []
  let first!: GoCataloguePage
  for (let index = 0; index === 0 || index < first.count; index++) {
    const response = await router.handle(createRpcRequest('harness.remote.call', index ? continuation(first, index) : start))
    const part = page((response.payload as RpcResponsePayload<TypertRpcResult>).result)
    if (!index) {
      first = part
      value.items[0].title = '目录在翻页时更新'
    }
    expect(part).toMatchObject({ id: first.id, size: first.size, bytes: first.bytes, count: first.count, index })
    const data = Buffer.from(part.data, 'base64')
    expect(data.length).toBe(Math.min(GO_CATALOGUE_PAGE_BYTES, part.bytes - index * GO_CATALOGUE_PAGE_BYTES))
    chunks.push(data)
    const directory = send(response)
    await vi.advanceTimersByTimeAsync(1)
    const started = performance.now()
    const probe = send(await router.handle(describe())).then(() => performance.now() - started)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await probe).toBeLessThan(2000)
    await directory
  }
  expect(dispatch).toHaveBeenCalledTimes(2)
  expect(first.count).toBeGreaterThan(10)
  expect(gunzipSync(Buffer.concat(chunks)).toString()).toBe(original)
  expect(vi.getTimerCount()).toBe(0)
  await expect(bridge.call(continuation(first, first.count))).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
})
