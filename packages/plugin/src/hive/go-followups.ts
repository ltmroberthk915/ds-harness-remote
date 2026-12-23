import type { z } from 'zod'
import { type goImages, promptLabel } from './go-images.js'

type Input = { clientMessageId: string; text: string; images?: z.infer<typeof goImages> }
interface Waiting {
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

export function pendingEvent(input?: Input) {
  return {
    type: 'pending.changed',
    items: input ? [{ id: input.clientMessageId, placement: 'followup', text: promptLabel(input.text, input.images?.length ?? 0) }] : [],
  }
}
