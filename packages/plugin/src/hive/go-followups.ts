import type { z } from 'zod'
import { type goImages, promptLabel } from './go-images.js'

type Input = { clientMessageId: string; text: string; images?: z.infer<typeof goImages> }
interface Waiting {
  moving?: boolean
  after: string
  cwd: string
  input: Input
  expires: ReturnType<typeof setTimeout>
  listeners: Map<symbol, () => void>
}

// Shared with the per-device submission ledger, not with Hive rooms. Retain
// at most one explicit follow-up per thread. The old transport must never
// own a callback which can submit after the phone reconnects.
export class GoFollowups {
  private readonly waiting = new Map<string, Waiting>()

  get(peer: string, key: string) {
    return this.waiting.get(JSON.stringify([peer, key]))
  }

  // Bind a private reader only to the current entry. Its disposer never
  // retains the prompt, or the connection callback once taken or expired.
  notifyExpiry(peer: string, key: string, onExpire: () => void): () => void {
    const listeners = this.get(peer, key)?.listeners
    if (!listeners) return () => {}
    const token = Symbol()
    listeners.set(token, onExpire)
    return () => { listeners.delete(token) }
  }

  put(peer: string, key: string, cwd: string, after: string, input: Input) {
    const id = JSON.stringify([peer, key])
    if (this.waiting.size >= 16 || this.waiting.has(id)) return false
    const listeners = new Map<symbol, () => void>()
    const expires = setTimeout(() => {
      if (this.waiting.get(id)?.listeners !== listeners) return
      this.waiting.delete(id)
      for (const notify of listeners.values()) {
        try { notify() } catch { /* A closed reader cannot block another one. */ }
      }
      listeners.clear()
    }, 15 * 60_000)
    expires.unref?.()
    this.waiting.set(id, { after, cwd, input, expires, listeners })
    return true
  }

  take(peer: string, key: string, entry: Waiting) {
    const id = JSON.stringify([peer, key])
    if (this.waiting.get(id) !== entry) return false
    this.waiting.delete(id)
    clearTimeout(entry.expires)
    entry.listeners.clear()
    return true
  }
}

export function pendingEvent(input?: Input, canSteer?: boolean, desktop: readonly DesktopRow[] = []) {
  const actions = canSteer === undefined ? {} : { canDelete: true, canSteer, imageCount: input?.images?.length ?? 0 }
  return {
    type: 'pending.changed',
    items: [
      ...(input ? [{ id: input.clientMessageId, placement: 'followup', text: promptLabel(input.text, input.images?.length ?? 0), ...actions }] : []),
      ...desktop.map(({ clientId, text, imageCount }) => ({
        id: 'desktop:' + clientId, placement: 'followup', text: promptLabel(text, imageCount), imageCount,
        canDelete: true, canSteer: false,
      })),
    ],
  }
}

type DesktopRow = { clientId: string; text: string; imageCount: number }

// Queue reads run beside transcript delivery. No queue work until this
// device has a receipt. Cancel polling promptly when no receipt remains.
export class DesktopQueueWatch {
  private timer?: ReturnType<typeof setTimeout>
  private reading = false
  private stopped = false
  private rows: DesktopRow[] = []
  private revision = ''
  private changed = false

  constructor(private readonly ledger: () => Map<string, string>,
    private readonly read: (ids: Map<string, string>) => Promise<DesktopRow[] | undefined>,
    private readonly wake: () => void) {}

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.rows = []
  }

  snapshot() {
    const ids = this.ledger()
    const revision = JSON.stringify(Array.from(ids))
    if (this.revision !== revision) {
      this.revision = revision
      this.update(this.rows.filter(row => ids.has(row.clientId)))
      void this.refresh()
    }
    const changed = this.changed
    this.changed = false
    return { changed, rows: this.rows }
  }

  private update(rows: DesktopRow[]) {
    if (JSON.stringify(this.rows) === JSON.stringify(rows)) return
    this.changed = true
    this.rows = rows
  }

  private async refresh() {
    if (this.reading || this.stopped) return
    clearTimeout(this.timer)
    const ids = this.ledger()
    if (!ids.size) {
      this.update([])
      if (this.changed) this.wake()
      return
    }
    this.reading = true
    try {
      const rows = await this.read(ids)
      if (this.stopped) return
      if (rows) {
        const latest = this.ledger()
        this.update(rows.filter(row => ids.has(row.clientId) && ids.get(row.clientId) === latest.get(row.clientId)))
        if (this.changed) this.wake()
      }
    } catch { /* An unavailable list must never consume a receipt. */ }
    finally {
      this.reading = false
      if (!this.stopped && this.ledger().size) {
        this.timer = setTimeout(() => { void this.refresh() }, 4000)
        this.timer.unref?.()
      }
    }
  }
}
