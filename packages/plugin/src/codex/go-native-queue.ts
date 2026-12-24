import { setBoundedLru } from '../attention-tracker/helpers.js'
import { isRecord } from './sanitizers.js'

export interface QueuePreview {
  items: { clientId: string; text: string; imageCount: number }[]
  deleted?: boolean
}

export type NativeQueueCall = (
  method: 'thread/queue/list' | 'thread/queue/add' | 'thread/queue/delete',
  params: Record<string, unknown>,
) => Promise<unknown>

const maxPending = 8
type RecordId = { id: string; clientUserMessageId: string }
type Row = RecordId & { input?: unknown }
type Ledger = ReadonlyMap<string, string>

function identified(value: unknown): value is Row {
  return isRecord(value) && typeof value.id === 'string' && !!value.id.trim() && value.id.length <= 256 &&
    typeof value.clientUserMessageId === 'string' && !!value.clientUserMessageId.trim() && value.clientUserMessageId.length <= 256
}

// Never return a partial list as though it were authoritative. Duplicate keys
// would make a remove ambiguous, even if one of the rows has a known receipt.
async function list(call: NativeQueueCall, limit: number) {
  const page = await call('thread/queue/list', { limit })
  if (!isRecord(page) || !Array.isArray(page.data) || page.data.length > limit || page.nextCursor != null ||
    !page.data.every(identified)) return
  const rows: Row[] = page.data
  if (new Set(rows.map(row => row.id)).size !== rows.length ||
    new Set(rows.map(row => row.clientUserMessageId)).size !== rows.length) return
  return rows
}

function preview(row: Row): QueuePreview['items'][number] {
  let text = ''
  let imageCount = 0
  for (const block of Array.isArray(row.input) ? row.input : []) {
    if (!isRecord(block)) continue
    if (block.type === 'image' || block.type === 'localImage') imageCount++
    if (block.type === 'text' && typeof block.text === 'string' && text.length < 512) {
      text = (text + (text ? '\n' : '') + block.text.slice(0, 512)).slice(0, 512)
    }
  }
  text = text.replace(/data:image\/\S+/gi, '[image]').replace(/[\ud800-\udbff]$/, '')
  return { clientId: row.clientUserMessageId, text, imageCount }
}

// A client id alone proves no ownership. Keep only confirmed identifiers in
// memory and require both the Host's device ledger and this domain's receipt.
export class GoNativeQueue {
  private readonly receipts = new Map<string, { device: string; threadId: string; id?: string; removing?: boolean }>()
  clear() { this.receipts.clear() }

  private owns(device: string, threadId: string, ledger: Ledger, row: RecordId) {
    const receipt = this.receipts.get(row.clientUserMessageId)
    return receipt?.device === device && receipt.threadId === threadId && receipt.id === row.id &&
      ledger.get(row.clientUserMessageId) === row.id
  }

  async add(call: NativeQueueCall, device: string, threadId: string, clientUserMessageId: string,
    input: unknown[], ledger?: Ledger, onReceipt?: (queueId: string) => void) {
    const rows = await list(call, ledger ? maxPending : 2)
    if (!rows) return false
    if (rows.length && !ledger && !onReceipt) {
      const prior = this.receipts.get(clientUserMessageId)
      const only = rows.length === 1 ? rows[0] : undefined
      return only?.clientUserMessageId === clientUserMessageId &&
        (!prior || (prior.device === device && prior.threadId === threadId && prior.id === only.id))
    }
    if (rows.some(row => !ledger || !this.owns(device, threadId, ledger, row))) return false
    const previous = rows.find(row => row.clientUserMessageId === clientUserMessageId)
    if (previous) {
      onReceipt?.(previous.id)
      return true
    }
    // A missing receipt in the live list can indicate dispatch or deletion.
    // Never resubmit a previously acknowledged request.
    if (rows.length >= maxPending || this.receipts.has(clientUserMessageId) || ledger?.has(clientUserMessageId)) return false
    // Reserve the id before dispatch. A lost reply must confer neither the
    // right to read nor permission to repeat the add against an empty queue.
    setBoundedLru(this.receipts, clientUserMessageId, { device, threadId }, 1024)
    const result = await call('thread/queue/add', { clientUserMessageId, input })
    const row = isRecord(result) ? result.queuedSubmission : undefined
    if (!identified(row) || row.clientUserMessageId !== clientUserMessageId || rows.some(item => item.id === row.id)) {
      throw new Error('Unconfirmed queue receipt')
    }
    setBoundedLru(this.receipts, clientUserMessageId, { device, threadId, id: row.id }, 1024)
    onReceipt?.(row.id)
    return true
  }

  async inspect(call: NativeQueueCall, device: string, threadId: string, ledger: Ledger,
    remove?: string): Promise<QueuePreview | undefined> {
    const owned = (row: Row) => this.owns(device, threadId, ledger, row)
    const id = remove !== undefined ? ledger.get(remove) : undefined
    if (remove !== undefined && (!id || !owned({ id, clientUserMessageId: remove }))) return
    if (!Array.from(ledger).some(([clientUserMessageId, id]) => owned({ clientUserMessageId, id }))) return { items: [] }
    const rows = await list(call, 64)
    if (!rows) return
    const visible = rows.filter(owned)
    if (remove === undefined) return { items: visible.map(preview) }
    const item = visible.find(row => row.clientUserMessageId === remove && row.id === id)
    if (!item) return { items: visible.map(preview), deleted: false }
    const receipt = this.receipts.get(remove)
    if (!receipt || receipt.removing) return
    receipt.removing = true
    const result = await call('thread/queue/delete', { queuedSubmissionId: item.id })
    if (!isRecord(result) || typeof result.deleted !== 'boolean') throw new Error('Unconfirmed deletion')
    const after = await list(call, 64)
    if (!after || (result.deleted && after.some(row => row.id === item.id))) throw new Error('Unconfirmed deletion')
    return { items: after.filter(owned).map(preview), deleted: result.deleted }
  }
}
