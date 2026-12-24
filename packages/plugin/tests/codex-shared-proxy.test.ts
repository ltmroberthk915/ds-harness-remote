import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { Duplex, PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { WebSocketServer } from 'ws'
import { afterEach, expect, it, vi } from 'vitest'
import { spawnCommandAsync } from '../src/acp/windows-spawn.js'
import { withSharedProxy } from '../src/codex/shared-proxy.js'

vi.mock('../src/acp/windows-spawn.js', () => ({ spawnCommandAsync: vi.fn() }))

afterEach(() => { vi.clearAllMocks() })

// The fake proxy receives the HTTP Upgrade over pipes. Never listen on TCP.
function proxy(error = false) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const transport = Duplex.from({ readable: stdin, writable: stdout })
  transport.on('error', () => {})
  const kill = vi.fn(() => { transport.destroy(); stderr.destroy(); return true })
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill, exitCode: null, signalCode: null })
  vi.mocked(spawnCommandAsync).mockResolvedValueOnce(child as unknown as ChildProcessWithoutNullStreams)
  const http = createServer()
  const server = new WebSocketServer({ noServer: true })
  const frames: { id?: number; method: string; params?: unknown }[] = []
  http.on('upgrade', (req, socket, head) => server.handleUpgrade(req, socket, head, ws => {
    ws.on('error', () => {})
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString())
      frames.push(frame)
      if (frame.method === 'initialized') return
      const id = frame.id
      const send = (value: unknown) => ws.send(JSON.stringify(value))
      if (frame.method === 'initialize') return send({ id, result: { userAgent: 'test' } })
      send({ id, method: 'item/commandExecution/requestApproval', params: {} })
      if (error) return send({ id, error: { code: -1, message: 'private detail' } })
      send({ id, result: frame.method === 'turn/settings/update' ? { status: 'applied' } : { data: ['thread'] } })
    })
  }))
  http.emit('connection', transport)
  return { frames, kill }
}

it('uses the default stdio proxy, negotiates experimental APIs and never answers server requests', async () => {
  const { frames, kill } = proxy()
  const params = { threadId: 'thread', turnId: 'turn', effort: 'high' }
  const reply = await withSharedProxy('codex', async call => {
    expect(await call('thread/loaded/list', {})).toEqual({ data: ['thread'] })
    await expect(call('thread/resume', {})).rejects.toThrow()
    await expect(call('turn/settings/update', { ...params, approvalPolicy: 'never' })).rejects.toThrow()
    const value = await call('turn/settings/update', params)
    await expect(call('turn/settings/update', params)).rejects.toThrow()
    return value
  })
  expect(reply).toEqual({ status: 'applied' })
  expect(spawnCommandAsync).toHaveBeenCalledWith('codex', ['app-server', 'proxy'],
    expect.objectContaining({ windowsHide: true }), expect.anything())
  expect(frames.map(frame => frame.method)).toEqual(['initialize', 'initialized', 'thread/loaded/list', 'turn/settings/update'])
  expect(frames[0]?.params).toMatchObject({ capabilities: { experimentalApi: true } })
  expect(frames[3]?.params).toEqual(params)
  expect(kill).toHaveBeenCalledOnce()
})

it('redacts upstream errors and closes the proxy without a second request', async () => {
  const { frames, kill } = proxy(true)
  await expect(withSharedProxy('codex', call => call('thread/read', { threadId: 'thread' })))
    .rejects.toThrow(/^Shared Codex operation failed$/)
  expect(frames.map(frame => frame.method)).toEqual(['initialize', 'initialized', 'thread/read'])
  expect(kill).toHaveBeenCalledOnce()
})

it('fails closed if the official proxy cannot start', async () => {
  vi.mocked(spawnCommandAsync).mockRejectedValueOnce(new Error('private path'))
  const run = vi.fn()
  await expect(withSharedProxy('codex', run)).rejects.toThrow(/^Shared Codex proxy unavailable$/)
  expect(run).not.toHaveBeenCalled()
  expect(spawnCommandAsync).toHaveBeenCalledOnce()
})
