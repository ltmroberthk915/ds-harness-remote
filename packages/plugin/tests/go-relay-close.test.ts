import { afterEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { SafeLogger } from '../src/logging.js'
import { HostServerConnection, type WebSocketFactory } from '../src/server-connection.js'

afterEach(() => vi.unstubAllEnvs())

it('attributes Relay teardown once and never logs frame, peer or socket details', async () => {
  await runScenarios(['frame-decode', 'frame-dispatch', 'relay-detach', 'socket-close', 'disabled'].map(name => ({
    name, run: async () => {
      vi.stubEnv('DSH_GO_OWNER_WATCH', name === 'disabled' ? '0' : '1')
      const log = vi.fn()
      const socket: ReturnType<WebSocketFactory> = {
        readyState: 1, onclose: null, onmessage: null, onerror: null, onopen: null, send: vi.fn(), close: vi.fn(),
      }
      const closeConnection = vi.fn(async () => true)
      const host = new HostServerConnection({} as never, {} as never, {} as never, {} as never,
        { closeConnection } as never, new SafeLogger({ info: log, debug: log, warn: log, error: log }), () => socket)
      const test = host as unknown as { tunnels: Map<string, unknown>; openDataSocket(tunnel: unknown): Promise<void> }
      const connectionId = 'private-link'
      const tunnel = {
        connectionId, transport: 'relay', channel: {}, goRelayReadyAt: performance.now() - 100,
        relayAssignment: { relayEndpoint: 'private-address', relayTicket: 'private-ticket' },
      }
      test.tunnels.set(connectionId, tunnel)
      const open = test.openDataSocket(tunnel)
      const receive = (type: string) => socket.onmessage!({ data: JSON.stringify({
        v: 1, id: 'private-frame', type, timestamp: Date.now(), payload: { connectionId },
      }) })
      receive('relay.ready')
      await open
      const close = () => socket.onclose!({ code: 1006, reason: 'private-close' })
      if (name === 'frame-decode') socket.onmessage!({ data: 'private-invalid' })
      else if (name === 'frame-dispatch') receive('private-unexpected')
      else if (name === 'relay-detach') receive('relay.detach')
      else close()
      await Promise.resolve()
      expect(closeConnection).toHaveBeenCalledWith(connectionId, 'CONNECTION_FAILED')
      close()
      expect(closeConnection).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledTimes(name === 'disabled' ? 0 : 1)
      if (name === 'disabled') return
      const line = log.mock.calls[0]![0] as string
      expect(line).not.toContain('private')
      expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({
        cause: name, elapsedMs: expect.any(Number), ...(name === 'socket-close' ? { wsCode: 1006 } : {}),
      })
    },
  })))
})
