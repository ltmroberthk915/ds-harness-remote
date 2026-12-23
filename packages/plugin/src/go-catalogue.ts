import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import {
  GO_CATALOGUE_MAX_BYTES,
  GO_CATALOGUE_PAGE_BYTES,
  type GoCataloguePage,
  type SessionListArchivedFilter,
} from '@ds-harness-remote/protocol'
import { RpcError } from './safe-error.js'
import type { SafeLogger } from './logging.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'

const compress = promisify(gzip)
const IDLE_MS = 30_000
type View = SessionListArchivedFilter | 'plugins' | undefined
interface Snapshot {
  id: string
  size: number
  buffer: Buffer
  next: number
  expires: number
  timer?: ReturnType<typeof setTimeout>
}

// Owned by a single authenticated HarnessRemoteBridge. A page is an entire
// RPC, so a probe can run between pages without ever interleaving fragments.
// Keep the *filtered wire value* stable while the underlying directory changes.
export class GoCataloguePages {
  private readonly snapshots = new Map<View, Snapshot>()
  private readonly preparing = new Set<View>()
  private tail = Promise.resolve()

  constructor(private readonly signal: AbortSignal, private readonly logger?: SafeLogger) {
    signal.addEventListener('abort', () => {
      for (const view of this.snapshots.keys()) this.release(view)
    }, { once: true })
  }

  async first(view: View, result: TypertRpcResult): Promise<TypertRpcResult> {
    this.signal.throwIfAborted()
    if (!result.ok || !result.value || typeof result.value !== 'object' || result.attachments?.length) return result
    // Only one compression job and one cursor per view. A concurrent legacy
    // read must never steal a cursor or receive somebody else's first page.
    if (this.preparing.has(view) || this.snapshots.has(view)) return result
    this.preparing.add(view)
    const prepare = this.tail.then(async () => {
      this.signal.throwIfAborted()
      const started = performance.now()
      const json = JSON.stringify(result.value)
      const size = Buffer.byteLength(json)
      if (size <= GO_CATALOGUE_PAGE_BYTES || size > GO_CATALOGUE_MAX_BYTES) return result
      const buffer = await compress(json, { level: 2 })
      this.signal.throwIfAborted()
      let retained = 0
      for (const snapshot of this.snapshots.values()) retained += snapshot.buffer.length
      if (retained + buffer.length > GO_CATALOGUE_MAX_BYTES) return result
      try {
        this.logger?.info('Go catalogue compressed', {
          endpoint: view === 'plugins' ? 'pluginManager/listBundles' : 'session/list',
          rawBytes: size, bytes: buffer.length, count: Math.ceil(buffer.length / GO_CATALOGUE_PAGE_BYTES),
          durationMs: Math.round(performance.now() - started),
        })
      } catch { /* Diagnostics cannot invalidate a prepared response. */ }
      const snapshot = { id: randomUUID(), size, buffer, next: 0, expires: 0 }
      return this.page(view, snapshot)
    })
    this.tail = prepare.then(() => {}, () => {})
    try { return await prepare } finally { this.preparing.delete(view) }
  }

  read(view: View, id: string, index: number): TypertRpcResult {
    this.signal.throwIfAborted()
    const snapshot = this.snapshots.get(view)
    if (snapshot && Date.now() >= snapshot.expires) this.release(view)
    if (!snapshot || !this.snapshots.has(view) || snapshot.id !== id) {
      throw new RpcError('TRANSFER_NOT_FOUND', 'Session directory snapshot is unavailable.')
    }
    if (index !== snapshot.next) throw new RpcError('INVALID_MESSAGE', 'Read directory pages in order.')
    return this.page(view, snapshot)
  }

  private page(view: View, snapshot: Snapshot): TypertRpcResult {
    const { id, size, buffer } = snapshot
    const count = Math.ceil(buffer.length / GO_CATALOGUE_PAGE_BYTES)
    const index = snapshot.next++
    const start = index * GO_CATALOGUE_PAGE_BYTES
    const goCatalogue: GoCataloguePage = {
      version: 1, id, index, count, size, bytes: buffer.length,
      data: buffer.toString('base64', start, Math.min(buffer.length, start + GO_CATALOGUE_PAGE_BYTES)),
    }
    this.release(view)
    if (snapshot.next < count) {
      snapshot.expires = Date.now() + IDLE_MS
      snapshot.timer = setTimeout(() => this.release(view), IDLE_MS)
      snapshot.timer.unref?.()
      this.snapshots.set(view, snapshot)
    }
    return { ok: true, value: { goCatalogue } }
  }

  private release(view: View): void {
    clearTimeout(this.snapshots.get(view)?.timer)
    this.snapshots.delete(view)
  }
}
