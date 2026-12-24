import { GoChoices } from './go-tuning.js'
import { GoFollowups } from './go-followups.js'

export class SubmissionUnknown extends Error {}

interface Receipt {
  accepted?: boolean
  queued?: { peer: string; key: string; message: string; native?: { clientId: string; queueId: string } }
  prompt?: { peer: string; key: string; turnId: string; message: string }
  expires: number
  pending: Promise<unknown>
}

// One ledger per Host, shared across reconnects. Never retain message text,
// reissue a turn after a timeout, or report a possibly sent turn as not-live.
export class CodexSubmissions {
  readonly choices = new GoChoices()
  readonly followups = new GoFollowups()
  private readonly entries = new Map<string, Receipt>()

  // An acknowledgement from Codex's native queue is not evidence that a
  // turn started. Reconcile the phone's pending bubble without a fake turn.
  confirmQueued(peer: string, key: string, message: string, native?: { clientId: string; queueId: string }) {
    const receipt = this.entries.get(JSON.stringify([peer, key, message]))
    if (receipt) receipt.queued = { peer, key, message, native }
  }

  nativeQueue(peer: string, key: string) {
    const ids = new Map<string, string>()
    for (const receipt of this.entries.values()) {
      const row = receipt.queued
      if (receipt.expires > Date.now() && row?.peer === peer && row.key === key && row.native) {
        ids.set(row.native.clientId, row.native.queueId)
      }
    }
    return ids
  }

  // A list reply may race a new enqueue. Retire only the exact receipts
  // queried, preserving duplicate suppression even after removal.
  reconcileQueue(peer: string, key: string, queried: ReadonlyMap<string, string>, live: Set<string>) {
    for (const receipt of this.entries.values()) {
      const row = receipt.queued
      if (row?.peer !== peer || row.key !== key || !row.native) continue
      const { clientId, queueId } = row.native
      if (queried.get(clientId) === queueId && !live.has(clientId)) delete row.native
    }
  }

  queuedIds(peer: string, key: string): string[] {
    const ids: string[] = []
    const now = Date.now()
    for (const receipt of this.entries.values()) {
      const item = receipt.queued
      if (receipt.expires > now && item?.peer === peer && item.key === key) ids.push(item.message)
    }
    return ids.slice(-16)
  }

  // Only the turn/start reply ties an initiating phone message to a native
  // turn. A desktop notification, matching text or a timeout is insufficient.
  confirm(peer: string, key: string, message: string, turnId: string) {
    const receipt = this.entries.get(JSON.stringify([peer, key, message]))
    if (receipt && !receipt.prompt) receipt.prompt = { peer, key, turnId, message }
  }

  promptIds(peer: string, key: string): ReadonlyMap<string, string> {
    const ids = new Map<string, string>()
    const now = Date.now()
    for (const [id, receipt] of this.entries) {
      if (receipt.expires <= now) { this.entries.delete(id); continue }
      const prompt = receipt.prompt
      if (receipt.accepted && prompt?.peer === peer && prompt.key === key) ids.set(prompt.turnId, prompt.message)
    }
    return ids
  }

  once(peer: string, key: string, message: string, start: () => Promise<unknown>): Promise<unknown> {
    const id = JSON.stringify([peer, key, message])
    const now = Date.now()
    for (const [k, receipt] of this.entries) if (receipt.expires <= now) this.entries.delete(k)
    const existing = this.entries.get(id)
    if (existing) return existing.accepted && !existing.queued ? Promise.resolve({ accepted: false, reason: 'busy' }) : existing.pending
    if (this.entries.size >= 4096) return Promise.resolve({ accepted: false, reason: 'busy' })
    const receipt: Receipt = {
      expires: Infinity,
      pending: Promise.resolve().then(start).then(result => {
        if (result && typeof result === 'object' && 'accepted' in result && result.accepted === true) {
          receipt.accepted = true
          receipt.expires = Date.now() + 30 * 60_000
        } else this.entries.delete(id)
        return result
      }, error => {
        if (error instanceof SubmissionUnknown) receipt.expires = Date.now() + 30 * 60_000
        else this.entries.delete(id)
        throw error
      }),
    }
    this.entries.set(id, receipt)
    return receipt.pending
  }
}
