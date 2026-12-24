import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import { WebSocket } from 'ws'
import { z } from 'zod'
import { spawnCommandAsync } from '../acp/windows-spawn.js'
import { PLUGIN_VERSION } from '../version.js'
import { isCanonicalBase64 } from './codex-image-codec.js'

const methods = new Set(['thread/loaded/list', 'thread/read', 'thread/turns/list', 'model/list', 'turn/settings/update', 'turn/steer'])
const fields = new Set(['threadId', 'turnId', 'effort', 'serviceTier'])
const steer = z.object({
  threadId: z.string().min(1).max(256),
  expectedTurnId: z.string().min(1).max(256),
  input: z.array(z.union([
    z.object({ type: z.literal('text'), text: z.string().min(1).max(64 * 1024), text_elements: z.tuple([]) }).strict(),
    z.object({ type: z.literal('image'), url: z.string().refine(url =>
      /^data:image\/(?:png|jpeg|webp);base64,/.test(url) && isCanonicalBase64(url.slice(url.indexOf(',') + 1))) }).strict(),
  ])).min(1).max(5),
}).strict()
export class SharedRejection extends Error {}
const unavailable = () => new Error('Shared Codex proxy unavailable')
type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>

// One bounded transaction against the official CLI's default control socket.
// The URL supplies a WebSocket handshake only. No network fallback, daemon
// startup, discovery, client-chosen socket, or request replay is permitted.
export async function withSharedProxy<T>(binary: string, run: (call: Call) => Promise<T>): Promise<T> {
  const abort = new AbortController()
  let child: ChildProcessWithoutNullStreams | undefined
  let pipe: Duplex | undefined
  let ws: WebSocket | undefined
  let stopped = false
  let next = 0
  let written = false
  let bytes = 0
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  let fail!: (error: Error) => void
  const failed = new Promise<never>((_, reject) => { fail = reject })
  const stop = () => {
    if (stopped) return
    stopped = true
    fail(unavailable())
    for (const item of pending.values()) item.reject(unavailable())
    pending.clear()
  }
  const timer = setTimeout(stop, 8_000)
  const request: Call = async (method, params) => {
    if (stopped || ws?.readyState !== WebSocket.OPEN || next >= 64 || pending.size >= 4) throw unavailable()
    const id = ++next
    const payload = JSON.stringify({ id, method, params })
    // Go's image limit is 1 MiB before base64 encoding. All controls stay small.
    if (Buffer.byteLength(payload) > (method === 'turn/steer' ? 2 * 1024 * 1024 : 16 * 1024)) {
      throw new SharedRejection('Shared request too large')
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      try { ws!.send(payload, error => { if (error) stop() }) } catch { stop() }
    })
  }
  const call: Call = async (method, params) => {
    if (!methods.has(method)) throw new Error('Unsupported shared Codex operation')
    if (method === 'turn/steer') {
      const parsed = steer.safeParse(params)
      if (written || !parsed.success) throw new SharedRejection('Invalid shared Codex input')
      written = true
      return request(method, parsed.data)
    }
    if (method === 'turn/settings/update') {
      if (written || typeof params.threadId !== 'string' || typeof params.turnId !== 'string' ||
        Object.keys(params).length !== 3 || Object.keys(params).some(field => !fields.has(field))) throw new Error('Invalid shared Codex settings')
      written = true
    }
    return request(method, params)
  }

  const connect = async () => {
    try {
      child = await spawnCommandAsync(binary, ['app-server', 'proxy'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }, { signal: abort.signal })
    } catch { throw unavailable() }
    child.on('error', stop)
    child.on('exit', stop)
    child.stderr.on('error', stop)
    child.stderr.resume()
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    if (stopped) { child.kill(); throw unavailable() }
    const transport = Duplex.from({ writable: child.stdin, readable: child.stdout })
    pipe = transport
    transport.on('error', stop)
    const options = {
      createConnection: () => transport as Socket,
      // Fail closed even if a future ws version discards createConnection.
      lookup: (): never => { throw unavailable() },
      followRedirects: false, perMessageDeflate: false, handshakeTimeout: 3_000, maxPayload: 4 * 1024 * 1024,
    }
    const socket = new WebSocket('ws://localhost/', options)
    ws = socket
    socket.on('error', stop)
    socket.on('close', stop)
    socket.on('message', (data, binary) => {
      if (binary || !Buffer.isBuffer(data) || (bytes += data.length) > 12 * 1024 * 1024) return stop()
      let frame: Record<string, unknown>
      try { frame = JSON.parse(data.toString('utf8')) } catch { return stop() }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return stop()
      // Never handle approvals or other server requests, even if ids collide.
      if ('method' in frame || typeof frame.id !== 'number') return
      const item = pending.get(frame.id)
      if (!item) return
      pending.delete(frame.id)
      const error = frame.error as { code?: unknown } | undefined
      if (error && !('result' in frame) && [-32600, -32601, -32602].includes(Number(error.code))) {
        item.reject(new SharedRejection('Shared Codex operation rejected'))
      } else if ('error' in frame || !('result' in frame)) item.reject(new Error('Shared Codex operation failed'))
      else item.resolve(frame.result)
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', () => reject(unavailable()))
      socket.once('close', () => reject(unavailable()))
    })
    const info = await request('initialize', {
      clientInfo: { name: 'deepseek_harness_remote', version: PLUGIN_VERSION },
      capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: false },
    })
    if (!info || typeof info !== 'object' || Array.isArray(info) || stopped) throw unavailable()
    socket.send(JSON.stringify({ method: 'initialized', params: {} }), error => { if (error) stop() })
    return run(call)
  }

  try {
    return await Promise.race([failed, connect()])
  } finally {
    clearTimeout(timer)
    stop()
    abort.abort()
    ws?.terminate()
    pipe?.destroy()
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) child.kill()
  }
}
