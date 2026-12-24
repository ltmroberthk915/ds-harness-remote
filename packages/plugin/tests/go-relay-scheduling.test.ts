import { createEvent, createRpcError, createRpcRequest, createRpcResponse, encodeMessage, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ConnectionController } from '../src/connection-controller.js'
import type { IdentityStore } from '../src/identity-store.js'
import type { RpcRouter } from '../src/rpc-router.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

const list = (id: string, endpoint = 'session/list') => createRpcRequest('harness.remote.call', { endpoint }, id)
const watch = (streamId = 'chat', id = 'watch') => createRpcRequest('harness.remote.stream.open', {
  endpoint: 'agentBackends/watch', streamId, payload: { args: { request: { key: 'local-' + streamId } } },
}, id)
const page = (seq: number, streamId = 'chat') => createEvent('harness.remote.frame', {
  streamId, hasValue: true, value: { ...(seq === 1 ? { feed: streamId } : { op: 'events' }), events: [{ seq }] },
})
const transferId = '77891648-6e4e-4a1b-a8b4-05f2560af50a'
const transfer = (totalChunks: number, streamId = 'chat') => createEvent('harness.remote.frame', {
  streamId, hasValue: true, transfer: { kind: 'chunked', transferId, totalChunks, totalBytes: totalChunks * 512 * 1024 },
})
const read = (index: number) => createRpcRequest('harness.remote.transfer.read', { transferId, index }, 'chunk-' + index)
const follow = (streamId = 'dsh') => createRpcRequest('harness.remote.stream.open', {
  endpoint: 'session/follow', streamId, payload: { args: { request: { address: { sessionId: 's' } } } },
}, 'open-' + streamId)
const snapshot = (streamId = 'dsh') => createEvent('harness.remote.frame', {
  streamId, hasValue: true, value: { type: 'snapshot', header: { sessionId: 's' }, events: [{ seq: 99 }] },
})

function fixture(custom?: (message: RemoteMessage) => Promise<RemoteMessage> | undefined) {
  const publishers = new Map<string, (message: RemoteMessage) => Promise<void>>()
  const controller = new ConnectionController(
    { isTrusted: () => true } as unknown as IdentityStore,
    (context, publish) => {
      publishers.set(context.connectionId, publish)
      return {
        closePeerStreams: async () => {},
        handle: async (message: RemoteMessage) => {
          const reply = custom?.(message)
          if (reply) return reply
          const size = message.id.startsWith('huge') ? 3 * 1024 * 1024
            : message.id === 'watch' || message.id.startsWith('tiny') ? 1 : 160 * 1024
          return createRpcResponse(message.id, { value: { items: [{ sessionId: message.id, title: 'x'.repeat(size) }] } })
        },
      } as unknown as RpcRouter
    },
  )
  return {
    controller,
    async connect(id = 'phone', mode: AuthenticatedPeerChannel['mode'] = 'Relay') {
      const sent: RemoteMessage[] = []
      let push!: (message: RemoteMessage) => void
      const transport = vi.fn(async (message: RemoteMessage, encoded?: Uint8Array) => {
        sent.push(message)
        if (encoded) expect(Buffer.compare(encoded, encodeMessage(message))).toBe(0)
      })
      const channel = {
        security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: id, membershipId: 'trusted' },
        peerDeviceId: 'owner', peerIdentityKey: 'trusted', mode,
        onMessage: handler => { push = handler; return () => {} },
        sendEncoded: transport, send: transport, close: vi.fn(async () => {}),
      } satisfies AuthenticatedPeerChannel
      await controller.accept(channel)
      const order = () => sent.map(({ payload }) => {
        const row = payload as { requestId?: string; data: { value: { events: Array<{ seq: number }> } } }
        return row.requestId ?? row.data.value.events[0].seq
      })
      return { channel, push, transport, sent, order, publish: publishers.get(id)! }
    },
  }
}

beforeEach(() => {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('holds both plugin directories and the session list while a key watch is opening', async () => {
  let acknowledge!: () => void
  const phone = await fixture(message => message.id === 'watch'
    ? new Promise(resolve => { acknowledge = () => resolve(createRpcResponse(message.id, { opened: true, streamId: 'chat' })) })
    : undefined).connect()
  phone.push(watch())
  await vi.advanceTimersByTimeAsync(466)
  phone.push(list('huge-bundles', 'pluginManager/listBundles'))
  phone.push(list('plugins', 'pluginManager/listPlugins'))
  phone.push(list('sessions'))
  await vi.advanceTimersByTimeAsync(229)
  expect(phone.sent).toHaveLength(0)
  // The stream pump can publish before the open reply. A late open ACK
  // must not start another five-second wait after that first snapshot.
  await phone.publish(page(1))
  acknowledge()
  await vi.advanceTimersByTimeAsync(200)
  expect(phone.order()).toEqual([1, 'watch', 'huge-bundles', 'plugins', 'sessions'])
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps the restored session in front when a separate node probe arrives late', async () => {
  const phone = await fixture().connect()
  phone.push(watch())
  await vi.advanceTimersByTimeAsync(50)
  phone.push(list('plugins', 'pluginManager/listBundles'))
  phone.push(createRpcRequest('harness.remote.stream.open', {
    endpoint: 'agentBackends/watch', streamId: 'discovery', payload: { args: { request: { node: 'phone' } } },
  }, 'probe'))
  await vi.advanceTimersByTimeAsync(500)
  expect(phone.order()).toEqual(['watch', 'probe'])
  await phone.publish(page(1))
  await vi.advanceTimersByTimeAsync(300)
  expect(phone.order()).toEqual(['watch', 'probe', 1, 'plugins'])
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps concurrent Go watches independent when the newer stream finishes before the first', async () => {
  const phone = await fixture().connect()
  phone.push(watch())
  phone.push(watch('second', 'watch-2'))
  phone.push(list('directory'))
  await vi.advanceTimersByTimeAsync(100)
  await phone.publish(page(1, 'second'))
  phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'second' }, 'close-2'))
  await vi.advanceTimersByTimeAsync(1_000)
  expect(phone.order()).toEqual(['watch', 'watch-2', 1, 'close-2'])
  await phone.publish(page(1))
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.order()).toEqual(['watch', 'watch-2', 1, 'close-2', 1, 'directory'])
  expect(vi.getTimerCount()).toBe(0)
})

it('protects negotiated 64 KiB pages across a v:0 probe, a rejected key and a valid Go restore', async () => {
  const phone = await fixture(message => {
    if (message.id === 'rejected') return Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'invalid'))
    if (message.id === 'compressed') return Promise.resolve(createRpcResponse(message.id,
      { value: { goCatalogue: { version: 1, data: 'x'.repeat(64 * 1024) } } }))
  }).connect()
  phone.push(createRpcRequest('harness.remote.stream.open', {
    endpoint: 'agentBackends/watch', streamId: 'probe', payload: { args: { request: { node: 'phone' } } },
  }, 'probe'))
  phone.push(createRpcRequest('harness.remote.call', {
    endpoint: 'session/list', goCatalogue: { version: 1 },
  }, 'compressed'))
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.sent).toHaveLength(1)
  await phone.publish(createEvent('harness.remote.frame', { streamId: 'probe', hasValue: true, value: { v: 0 } }))
  phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'probe' }, 'close'))
  phone.push(watch('bad', 'rejected'))
  await vi.advanceTimersByTimeAsync(1_250)
  expect(phone.sent).toHaveLength(4)
  phone.push(watch())
  await vi.advanceTimersByTimeAsync(750)
  await phone.publish(page(1))
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.sent.at(-1)).toMatchObject({ type: 'rpc.response', payload: { requestId: 'compressed' } })
  expect(vi.getTimerCount()).toBe(0)
})

it('releases large plugin replies on failed or cancelled chats but retains the node-to-key handoff', async () => {
  await runScenarios(['rejected', 'cancelled', 'closed', 'probe'].map(name => ({
    name, run: async () => {
      const phone = await fixture(message => name === 'rejected' && message.id === 'watch'
        ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'invalid')) : undefined).connect()
      const probe = name === 'probe'
      phone.push(probe ? createRpcRequest('harness.remote.stream.open', {
        endpoint: 'agentBackends/watch', streamId: 'probe', payload: { args: { request: { node: 'phone' } } },
      }, 'probe') : watch())
      phone.push(list('plugins', 'pluginManager/listPlugins'))
      await vi.advanceTimersByTimeAsync(100)
      if (name !== 'rejected') expect(phone.sent).toHaveLength(1)
      if (name === 'cancelled') phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'chat' }, 'close'))
      if (name === 'closed' || probe) {
        await phone.publish(createEvent('harness.remote.stream.closed', {
          streamId: probe ? 'probe' : 'chat', reason: probe ? 'completed' : 'failed',
        }))
      }
      if (probe) {
        phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'probe' }, 'close'))
        await vi.advanceTimersByTimeAsync(1_000)
        expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'close' } })
        phone.push(watch())
        await vi.advanceTimersByTimeAsync(100)
        await phone.publish(page(1))
      }
      await vi.advanceTimersByTimeAsync(100)
      expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'plugins' } })
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('protects native follow, delayed scrollback and Codex independently before four complete directory replies', async () => {
  let release!: () => void
  const phone = await fixture(message => message.id === 'older'
    ? new Promise(resolve => { release = () => resolve(createRpcResponse(message.id, { records: [] })) })
    : undefined).connect()
  for (const id of ['a', 'b', 'c', 'd']) phone.push(list(id))
  phone.push(watch())
  phone.push(follow())
  await vi.advanceTimersByTimeAsync(100)
  await phone.publish(page(1))
  await vi.advanceTimersByTimeAsync(800)
  expect(phone.order()).toEqual(['watch', 'open-dsh', 1])
  phone.push(list('older', 'session/page'))
  await phone.publish(snapshot())
  await vi.advanceTimersByTimeAsync(1_000)
  expect(phone.order()).toEqual(['watch', 'open-dsh', 1, 99])
  release()
  await vi.advanceTimersByTimeAsync(200)
  expect(phone.order()).toEqual(['watch', 'open-dsh', 1, 99, 'older', 'a', 'b', 'c', 'd'])
})

it('holds only the matching DSH transfer across read round trips and releases it on the final chunk', async () => {
  const phone = await fixture().connect()
  phone.push(follow())
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(100)
  await phone.publish(transfer(3, 'dsh'))
  for (let index = 0; index < 3; index++) {
    await vi.advanceTimersByTimeAsync(650)
    phone.push(read(index))
  }
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.sent.filter(message => message.type === 'rpc.response').map(message =>
    (message.payload as { requestId: string }).requestId))
    .toEqual(['open-dsh', 'chunk-0', 'chunk-1', 'chunk-2', 'catalogue'])
})

it('releases DSH reservations on refusal, cancellation, stream termination and missing first frames', async () => {
  await runScenarios(['refused', 'cancelled', 'closed', 'timeout', 'transfer-error', 'abandoned'].map(name => ({
    name, run: async () => {
      const phone = await fixture(message => (name === 'refused' && message.id === 'open-dsh')
        || (name === 'transfer-error' && message.id === 'chunk-0')
        ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'invalid')) : undefined).connect()
      phone.push(follow())
      phone.push(list('directory'))
      await vi.advanceTimersByTimeAsync(100)
      if (name !== 'refused') expect(phone.sent).toHaveLength(1)
      if (name === 'cancelled') phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'dsh' }, 'close'))
      if (name === 'closed') await phone.publish(createEvent('harness.remote.stream.closed', { streamId: 'dsh', reason: 'failed' }))
      if (name === 'timeout') await vi.advanceTimersByTimeAsync(5_000)
      if (name === 'transfer-error' || name === 'abandoned') {
        await phone.publish(transfer(10, 'dsh'))
        if (name === 'transfer-error') phone.push(read(0))
        else await vi.advanceTimersByTimeAsync(900)
      }
      await vi.advanceTimersByTimeAsync(100)
      expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'directory' } })
      expect(phone.channel.close).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('never starves the queue head under overlapping follows, or sends queued work after disconnect', async () => {
  const setup = fixture()
  const phone = await setup.connect()
  phone.push(list('bounded'))
  for (let i = 0; i < 7; i++) {
    phone.push(follow('dsh-' + i))
    await vi.advanceTimersByTimeAsync(1_000)
  }
  expect(phone.order().at(-1)).toBe('bounded')
  phone.push(list('stale'))
  await vi.advanceTimersByTimeAsync(100)
  await setup.controller.close()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(phone.order()).not.toContain('stale')
  expect(vi.getTimerCount()).toBe(0)
})

it('protects the static history through a slow node probe, key watch and native read', async () => {
  const phone = await fixture().connect()
  phone.push(createRpcRequest('harness.remote.stream.open', {
    endpoint: 'agentBackends/watch', streamId: 'probe', payload: { args: { request: { node: 'phone' } } },
  }, 'probe'))
  await vi.advanceTimersByTimeAsync(500)
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(2700)
  phone.push(watch())
  await vi.advanceTimersByTimeAsync(1800)
  expect(phone.order()).toEqual(['probe', 'watch'])
  await phone.publish(page(1))
  await vi.advanceTimersByTimeAsync(110)
  expect(phone.order()).toEqual(['probe', 'watch', 1, 'catalogue'])
})

it('lets a co-started watch and all transfer reads finish ahead of a large catalogue even after the initial grace', async () => {
  const phone = await fixture().connect()
  phone.push(list('huge-directory'))
  await vi.advanceTimersByTimeAsync(110)
  phone.push(watch())
  await vi.advanceTimersByTimeAsync(1_800)
  await phone.publish(transfer(9))
  for (let index = 0; index < 9; index++) {
    await vi.advanceTimersByTimeAsync(650)
    phone.push(read(index))
  }
  await vi.advanceTimersByTimeAsync(100)
  const replies = phone.sent.filter(message => message.type === 'rpc.response')
  expect(replies.map(message => (message.payload as { requestId: string }).requestId))
    .toEqual(['watch', ...Array.from({ length: 9 }, (_, i) => 'chunk-' + i), 'huge-directory'])
  expect(phone.channel.close).not.toHaveBeenCalled()
})

it('unblocks the queue on abandoned, closed and unrelated transfers without confusing a Hive-only watch with a chat', async () => {
  const phone = await fixture().connect()
  phone.push(createRpcRequest('harness.remote.stream.open', {
    endpoint: 'agentBackends/watch', streamId: 'hive', payload: { args: { request: { node: 'phone', hiveOnly: true } } },
  }, 'hive'))
  phone.push(list('first'))
  await vi.advanceTimersByTimeAsync(10)
  await phone.publish(transfer(12, 'hive'))
  await vi.advanceTimersByTimeAsync(90)
  expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'first' } })
  phone.push(watch())
  phone.push(list('abandoned'))
  await vi.advanceTimersByTimeAsync(10)
  await phone.publish(transfer(12))
  await vi.advanceTimersByTimeAsync(900)
  expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'abandoned' } })
  phone.push(list('cancelled'))
  phone.push(read(0))
  await vi.advanceTimersByTimeAsync(90)
  expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'chunk-0' } })
  phone.push(createRpcRequest('harness.remote.transfer.close', { transferId }, 'close'))
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'cancelled' } })
})

it('releases a catalogue when the client probes without opening any chat', async () => {
  const phone = await fixture().connect()
  phone.push(watch())
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(5100)
  expect(phone.order()).toEqual(['watch', 'catalogue'])
})

it('keeps one large Relay list in flight and lets all five chat pages run before the remaining three lists', async () => {
  const phone = await fixture().connect()
  let release!: () => void
  phone.transport.mockImplementationOnce(async message => {
    phone.sent.push(message)
    await new Promise<void>(resolve => { release = resolve })
  })
  for (let i = 1; i <= 4; i++) phone.push(list('list-' + i))
  await vi.advanceTimersByTimeAsync(500)
  expect(phone.order()).toEqual(['list-1'])
  phone.push(watch())
  await vi.advanceTimersByTimeAsync(1)
  release()
  await vi.advanceTimersByTimeAsync(150)
  expect(phone.order()).toEqual(['list-1', 'watch'])
  for (let seq = 1; seq <= 5; seq++) {
    await phone.publish(page(seq))
    await vi.advanceTimersByTimeAsync(35)
  }
  expect(phone.order()).toEqual(['list-1', 'watch', 1, 2, 3, 4, 5])
  await vi.advanceTimersByTimeAsync(200)
  expect(phone.order()).toEqual(['list-1', 'watch', 1, 2, 3, 4, 5, 'list-2', 'list-3', 'list-4'])
  expect(phone.channel.close).not.toHaveBeenCalled()
})

it('protects a slow in-flight page and bounds the extra wait under continuous streaming', async () => {
  const phone = await fixture().connect()
  phone.push(list('A'))
  let unblock!: () => void
  phone.transport.mockImplementationOnce(async message => {
    phone.sent.push(message)
    await new Promise<void>(resolve => { unblock = resolve })
  })
  const sent = phone.publish(page(1))
  await vi.advanceTimersByTimeAsync(500)
  expect(phone.order()).toEqual([1])
  unblock()
  await sent
  for (let i = 2; i < 20; i++) {
    await phone.publish(page(i))
    await vi.advanceTimersByTimeAsync(35)
  }
  expect(phone.order()).not.toContain('A')
  await phone.publish(page(20))
  await vi.advanceTimersByTimeAsync(80)
  expect(phone.order().at(-1)).toBe('A')
})

it('releases stale waiters on replacement, disconnect and failure without sending on a different connection', async () => {
  const test = fixture()
  const old = await test.connect()
  old.push(list('stale'))
  await vi.advanceTimersByTimeAsync(1)
  const current = await test.connect()
  current.transport.mockRejectedValueOnce(new Error('closed'))
  current.push(list('failed'))
  current.push(list('waiting'))
  const other = await test.connect('other')
  other.push(list('healthy'))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(old.transport).not.toHaveBeenCalled()
  expect(current.transport).toHaveBeenCalledOnce()
  expect(current.channel.close).toHaveBeenCalledOnce()
  expect(other.order()).toEqual(['healthy'])
  await test.controller.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('refuses excess pending bytes or requests with one explicit RPC error, without truncating accepted replies', async () => {
  await runScenarios([{ prefix: 'normal', accepted: 8 }, { prefix: 'huge', accepted: 5 }].map(({ prefix, accepted }) => ({
    name: prefix, run: async () => {
      const phone = await fixture().connect()
      const ids = Array.from({ length: accepted }, (_, i) => prefix + i)
      for (const id of [...ids, prefix + 'excess']) phone.push(list(id))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(phone.sent[0]).toMatchObject({ type: 'rpc.error', payload: { requestId: prefix + 'excess', code: 'RATE_LIMITED' } })
      expect(phone.order().slice(1)).toEqual(ids)
      expect(phone.channel.close).not.toHaveBeenCalled()
    },
  })))
})

it('keeps other endpoints, small responses, other modes and unmodified Hosts on the direct path', async () => {
  const setup = fixture()
  const relay = await setup.connect()
  const lan = await setup.connect('lan', 'LAN')
  vi.stubEnv('DSH_GO_OWNER_WATCH', '0')
  const upstream = await setup.connect('upstream')
  relay.push(list('large'))
  relay.push(list('tiny'))
  relay.push(list('tiny-bundles', 'pluginManager/listBundles'))
  relay.push(list('detail', 'session/projections'))
  lan.push(list('lan'))
  lan.push(list('plugins', 'pluginManager/listPlugins'))
  upstream.push(list('upstream'))
  await vi.advanceTimersByTimeAsync(1)
  expect(relay.order()).toEqual(['tiny', 'tiny-bundles', 'detail'])
  expect(lan.order()).toEqual(['lan', 'plugins'])
  expect(upstream.order()).toEqual(['upstream'])
  relay.channel.mode = 'P2P'
  relay.push(list('upgraded'))
  await vi.advanceTimersByTimeAsync(1)
  expect(relay.order()).toEqual(['tiny', 'tiny-bundles', 'detail', 'large', 'upgraded'])
})
