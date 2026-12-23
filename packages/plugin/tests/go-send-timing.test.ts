import { createEvent, createRpcRequest, createRpcResponse, encodeMessage, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionController, type RpcRouterFactory } from '../src/connection-controller.js'
import type { IdentityStore } from '../src/identity-store.js'
import { SafeLogger } from '../src/logging.js'
import type { RpcRouter } from '../src/rpc-router.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function fixture(enabled: boolean) {
  vi.stubEnv('DSH_GO_OWNER_WATCH', enabled ? '1' : undefined)
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  const logs: string[] = []
  const noop = () => undefined
  const logger = new SafeLogger({ info: line => { logs.push(line) }, warn: noop, error: noop, debug: noop })
  const response = createRpcResponse('private-request', { text: 'private-body' })
  let receive!: (message: RemoteMessage) => void
  let publish!: Parameters<RpcRouterFactory>[1]
  let lag = 0
  const sent = vi.fn(async () => { clock += lag })
  const channel: AuthenticatedPeerChannel = {
    mode: 'Relay', peerDeviceId: 'private-device', peerIdentityKey: 'private-key',
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: 'private-connection', membershipId: 'private-member' },
    onMessage: callback => { receive = callback; return noop },
    send: sent, sendEncoded: sent, close: async () => undefined,
  }
  const controller = new ConnectionController(
    { isTrusted: () => true } as unknown as IdentityStore,
    (_, send) => {
      publish = send
      return { handle: async () => { clock += 4000; return response }, closePeerStreams: async () => undefined } as unknown as RpcRouter
    }, logger,
  )
  await controller.accept(channel)
  logs.length = 0
  return {
    controller, logs, publish, response, sent,
    delay: (ms: number) => { lag = ms },
    request: async (endpoint: string) => {
      const count = sent.mock.calls.length
      const method = endpoint === 'agentBackends/watch' ? 'harness.remote.stream.open' : 'harness.remote.call'
      receive(createRpcRequest(method, { endpoint, payload: 'private-request-body' }))
      await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(count + 1))
    },
  }
}

describe('Go Host outbound diagnostics', () => {
  it('separates send time from handler time and keeps non-allowlisted data out of logs', async () => {
    const { request, publish, response, logs, delay, controller } = await fixture(true)
    delay(12)
    for (const endpoint of ['session/list', 'session/projections', 'agentBackends/watch', 'agentBackends/call']) {
      await request(endpoint)
      expect(JSON.parse(logs.at(-1)!.split('Go transport sent ')[1]!)).toEqual({
        mode: 'Relay', messageType: 'rpc.response', endpoint, bytes: encodeMessage(response).byteLength, durationMs: 12,
      })
    }
    await request('private-endpoint')
    const frame = createEvent('harness.remote.frame', { streamId: 'private-stream', value: 'private-text' })
    await publish(frame)
    expect(logs).toHaveLength(4)
    delay(1501)
    await request('private-endpoint')
    await publish(frame)
    expect(logs).toHaveLength(6)
    expect(logs[4]).not.toContain('endpoint')
    expect(JSON.parse(logs[5]!.split('Go transport sent ')[1]!)).toEqual({
      mode: 'Relay', messageType: 'event', durationMs: 1501, bytes: encodeMessage(frame).byteLength,
    })
    expect(logs.join(' ')).not.toContain('private-')
    await controller.close()
  })

  it('leaves upstream builds silent even when a send takes longer than the phone timeout', async () => {
    const { request, delay, logs, controller } = await fixture(false)
    delay(16_000)
    await request('agentBackends/watch')
    expect(logs).toEqual([])
    await controller.close()
  })
})
