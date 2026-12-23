import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HostServerConnection } from '../src/server-connection.js'

it('bounds the mobile Relay burst and drains four directories on a 256 KiB/s link without changing the standard Host', async () => {
  await runScenarios([
    { name: 'standard Host', go: false, capacity: 0 },
    { name: 'Go fast link', go: true, capacity: 0 },
    { name: 'Go slow link', go: true, capacity: 256 * 1024 },
    { name: 'Go first transfer after data 4008', go: true, capacity: 256 * 1024, recovery: 'phone' },
    { name: 'Go another paired device', go: true, capacity: 256 * 1024, recovery: 'another' },
    { name: 'Go recovered link', go: true, capacity: 256 * 1024, recovery: 'expired' },
  ].map(({ name, go, capacity, recovery }) => ({ name, run: async () => {
    vi.stubEnv('DSH_GO_OWNER_WATCH', go ? '1' : undefined)
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'Date'] })
    try {
      const counters: number[] = []
      let queued = 0
      let lastSent = 0
      let peak = 0
      let initial = 0
      const socket = {
        readyState: 1,
        get bufferedAmount() {
          return capacity ? Math.max(0, queued - (performance.now() - lastSent) * capacity / 1000) : 0
        },
        send(data: string) {
          counters.push(JSON.parse(data).payload.counter)
          queued = this.bufferedAmount + Buffer.byteLength(data)
          lastSent = performance.now()
          peak = Math.max(peak, queued)
          if (!lastSent) initial += Buffer.byteLength(data)
        },
      }
      // Exercise the actual socket writer with already-framed, synthetic
      // data. No network, key material or business payloads are needed.
      const tunnel = {
        connectionId: 'test', peer: { deviceId: 'phone' }, channel: {},
        noise: { sendingCounter: () => BigInt(counters.length + 1) },
      }
      const writer = Object.assign(Object.create(HostServerConnection.prototype), {
        tunnels: new Map([['test', tunnel]]), socket,
        goRelayRestarts: recovery && new Map([[recovery === 'another' ? 'other' : 'phone', recovery === 'expired' ? -1 : 45_000]]),
      }) as { sendRelay(target: typeof tunnel, bytes: Uint8Array): Promise<void> }
      const frame = new Uint8Array(48 * 1024 + 33)
      const done = (async () => {
        for (let i = 0; i < 4 * 28; i++) await writer.sendRelay(tunnel, frame)
      })()
      await vi.advanceTimersByTimeAsync(35_000)
      await done
      expect(initial).toBeGreaterThan(go ? 0 : 128 * 1024)
      expect(initial).toBeLessThanOrEqual((go ? 128 : 384) * 1024)
      expect(counters).toEqual(Array.from({ length: 4 * 28 }, (_, i) => i))
      expect(lastSent).toBeLessThan(capacity ? 30_000 : 8_000)
      if (capacity) {
        expect(peak).toBeLessThanOrEqual((recovery === 'phone' ? 72 : 144) * 1024)
        if (recovery !== 'phone') expect(peak).toBeGreaterThan(72 * 1024)
      }
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  } })))
})
