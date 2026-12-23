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
const MAX_FIRST_REQUESTS = 4
const MAX_CURSORS = 8
type View = SessionListArchivedFilter | 'plugins' | undefined
interface Snapshot {
  id: string
  view: View
  size: number
  buffer: Buffer
  next: number
  expires: number
  timer?: ReturnType<typeof setTimeout>
}

function busy(): RpcError {
  return new RpcError('RATE_LIMITED', 'Too many pending catalogues.', undefined, true)
}

function tooLarge(): RpcError {
  // The existing read-only transfer fallback can carry larger results.
  return new RpcError('RESPONSE_TOO_LARGE', 'Directory exceeds the compressed catalogue limit.')
}

// Owned by a single authenticated HarnessRemoteBridge. A page is an entire
// RPC, so a probe can run between pages without ever interleaving fragments.
// Keep the *filtered wire value* stable while the underlying directory changes.
export class GoCataloguePages {
  private readonly snapshots = new Map<string, Snapshot>()
  private preparing = 0
  private tail = Promise.resolve()

  constructor(private readonly signal: AbortSignal, private readonly logger?: SafeLogger) {
    signal.addEventListener('abort', () => {
      for (const id of this.snapshots.keys()) this.release(id)
    }, { once: true })
  }

  async first(view: View, result: TypertRpcResult): Promise<TypertRpcResult> {
    this.signal.throwIfAborted()
    if (!result.ok || !result.value || typeof result.value !== 'object' || result.attachments?.length) return result
    // A manual refresh or status edge may overlap the previous read of the
    // same view. Keep independent cursors and never bypass paging under load.
    if (this.preparing >= MAX_FIRST_REQUESTS) throw busy()
    this.preparing++
    const prepare = this.tail.then(async () => {
      this.signal.throwIfAborted()
      const started = performance.now()
      const json = JSON.stringify(result.value)
      const size = Buffer.byteLength(json)
      if (size <= GO_CATALOGUE_PAGE_BYTES) return result
      if (size > GO_CATALOGUE_MAX_BYTES) throw tooLarge()
      if (this.snapshots.size >= MAX_CURSORS) throw busy()
      let available = GO_CATALOGUE_MAX_BYTES
      for (const snapshot of this.snapshots.values()) available -= snapshot.buffer.length
      if (!available) throw busy()
      let buffer: Buffer
      try {
        buffer = await compress(json, { level: 2, maxOutputLength: available })
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ERR_BUFFER_TOO_LARGE') throw error
        throw available < GO_CATALOGUE_MAX_BYTES ? busy() : tooLarge()
      }
      this.signal.throwIfAborted()
      try {
        this.logger?.info('Go catalogue compressed', {
          endpoint: view === 'plugins' ? 'pluginManager/listBundles' : 'session/list',
          rawBytes: size, bytes: buffer.length, count: Math.ceil(buffer.length / GO_CATALOGUE_PAGE_BYTES),
          durationMs: Math.round(performance.now() - started),
        })
      } catch { /* Diagnostics cannot invalidate a prepared response. */ }
      const snapshot = { id: randomUUID(), view, size, buffer, next: 0, expires: 0 }
      return this.page(snapshot)
    })
    this.tail = prepare.then(() => {}, () => {})
    try { return await prepare } finally { this.preparing-- }
  }

  read(view: View, id: string, index: number): TypertRpcResult {
    this.signal.throwIfAborted()
    const snapshot = this.snapshots.get(id)
    if (snapshot && Date.now() >= snapshot.expires) this.release(id)
    if (!snapshot || !this.snapshots.has(id) || snapshot.view !== view) {
      throw new RpcError('TRANSFER_NOT_FOUND', 'Session directory snapshot is unavailable.')
    }
    if (index !== snapshot.next) throw new RpcError('INVALID_MESSAGE', 'Read directory pages in order.')
    return this.page(snapshot)
  }

  private page(snapshot: Snapshot): TypertRpcResult {
    const { id, size, buffer } = snapshot
    const count = Math.ceil(buffer.length / GO_CATALOGUE_PAGE_BYTES)
    const index = snapshot.next++
    const start = index * GO_CATALOGUE_PAGE_BYTES
    const goCatalogue: GoCataloguePage = {
      version: 1, id, index, count, size, bytes: buffer.length,
      data: buffer.toString('base64', start, Math.min(buffer.length, start + GO_CATALOGUE_PAGE_BYTES)),
    }
    this.release(id)
    if (snapshot.next < count) {
      snapshot.expires = Date.now() + IDLE_MS
      snapshot.timer = setTimeout(() => this.release(id), IDLE_MS)
      snapshot.timer.unref?.()
      this.snapshots.set(id, snapshot)
    }
    return { ok: true, value: { goCatalogue } }
  }

  private release(id: string): void {
    clearTimeout(this.snapshots.get(id)?.timer)
    this.snapshots.delete(id)
  }
}
