import { homedir as codexHistoryHome } from 'node:os'
import { normalizeNativeEventEntry } from '../acp/virtual-history.js'
import { normalizeTime } from '../codex/virtual-values.js'
import { normalizeCodexPathForCompare } from '../codex/workspace-authority.js'
import { isCodexNativeHistoryPage, type NativeEvent } from '../codex/virtual-history.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { promptLabel } from './go-images.js'

export interface GoCodexHistory {
  events: JsonRecord[]
  hasEarlier: boolean
  // Private backfill for a directly attached reader. Not enumerable on the
  // result, so neither JSON nor a spread into a preview exposes the prefix.
  earlierEvents?: JsonRecord[]
  // Private authorization metadata only. Read-only histories still advertise
  // "~" to Go and never grant a writable workspace.
  pictureCwd?: string
  settings?: JsonRecord
  title?: string
  cwd?: string
  turn: number
  seq: number
  activeTurnId?: string
  draft?: import('../codex/visible-drafts.js').DraftSource
  desktopActivity?: import('../codex/desktop-activity.js').DesktopActivity
  historyOnly?: boolean
  revision?: number
  // Internal index only. Never add native turn identifiers to the Go wire events.
  promptTurns?: ReadonlyMap<number, string>
  lastFinishedTurnId?: string
}

// Native-page fallback for peers that lack the dedicated text projection.
// Only project visible conversation text. Never replay tools or approvals.
export function goCodexHistory(page: unknown, threadId: string, cwd?: string, limit?: number): GoCodexHistory {
  if (!isCodexNativeHistoryPage(page, 'codex:' + threadId) ||
    (cwd && cwd !== '~' && page.header.cwd !== cwd)) throw new Error('history-mismatch')
  const history = projectText(page.records, page.hasMore, true, limit)
  return Object.assign(history, { cwd: page.header.cwd, turn: page.nextTurn, seq: page.cursor + 1, activeTurnId: page.activeTurnId })
}

function withEarlier(history: GoCodexHistory, earlier?: JsonRecord[], title?: string, lastFinishedTurnId?: string, pictureCwd?: string): GoCodexHistory {
  if (pictureCwd) Object.defineProperty(history, 'pictureCwd', { value: pictureCwd, enumerable: false })
  if (title) Object.defineProperty(history, 'title', { value: title, enumerable: false })
  if (earlier) Object.defineProperty(history, 'earlierEvents', { value: earlier, enumerable: false })
  if (lastFinishedTurnId) Object.defineProperty(history, 'lastFinishedTurnId', { value: lastFinishedTurnId, enumerable: false })
  return history
}

// Desktop may prefix a prompt with an attachment list or IDE context.
// Use just the request line and never synthesize titles from tool items.
function titleLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  let text = value.slice(0, 8192).trimStart()
  if (/^#{1,3}\s*(?:Files mentioned by the user|Context from my IDE|My request)\b/i.test(text)) {
    const marker = /^#{1,3}[ \t]*My request(?: for Codex)?[ \t]*:[ \t]*/im.exec(text)
    if (!marker) return
    text = text.slice(marker.index + marker[0].length).trimStart()
  }
  const line = text.split(/[\r\n]/, 1)[0]!.replace(/\s+/g, ' ').trim()
  if (!line || /^<|^~~~|^[{[]|<\/?[a-z][\w:-]*\b[^>]*>/i.test(line)) return
  if (/^(?:#{1,3}\s*)?(?:AGENTS\.md\b|Files mentioned\b|Context from\b|Distinguish instructions\b|Automation(?: ID| memory)?\s*:|(?:system|developer|tool|assistant)\s*:)/i.test(line)) return
  return line.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '').trimEnd() || undefined
}

// Only a complete automation control response is non-chat text. Prompts,
// quoted examples, code fences and ordinary replies containing it are retained.
const silentHeartbeat = /^\s*<heartbeat>\s*<automation_id>[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}<\/automation_id>\s*<decision>DONT_NOTIFY<\/decision>\s*<message>[^<]*<\/message>\s*<\/heartbeat>\s*$/u

const replyOpen = '<send_user_message_question_reply>'
const replyClose = '</send_user_message_question_reply>'

// Decode only an entire desktop reply, never a quote or code example.
export function goUserReplyText(text: string): string {
  const envelope = text.trim()
  if (!envelope.startsWith(replyOpen) || !envelope.endsWith(replyClose) ||
    /^(?:[ \t]*\r?\n)*(?: {4}|\t)/u.test(text)) return text
  const payload = envelope.slice(replyOpen.length, -replyClose.length)
  const fallback = '已回复提问'
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    // Separate examples with prose between them are not one control message.
    return payload.includes(replyClose) && payload.includes(replyOpen) ? text : fallback
  }
  if (!Array.isArray(value) || !value.length) return fallback
  return value.map(item => {
    const { question, answer } = record(item)
    const lines: string[] = []
    if (typeof question === 'string' && question.trim()) lines.push('问　' + question)
    if (typeof answer === 'string' && answer.trim()) lines.push('答　' + answer)
    return lines.join('\n') || fallback
  }).join('\n\n')
}

function isPromptImage(value: unknown): boolean {
  const block = record(value)
  if (block.type === 'localImage') return !!string(block.path)
  return (block.type === 'image' || block.type === 'input_image') && !!(
    string(block.url) || string(block.image_url) || string(record(block.image_url).url) ||
    string(block.data) || string(record(block.attachment).attachmentId))
}

function promptText(text: string, content: unknown): string {
  const count = array(content).filter(isPromptImage).length
  if (!count) return text
  // Desktop may duplicate local image paths in its generated attachment preamble.
  // Strip only that envelope, never text that merely mentions an image.
  if (/^\s*#{1,3}[ \t]+Files mentioned by the user:[ \t]*\r?\n/i.test(text)) {
    const marker = /^#{1,3}[ \t]*My request(?: for Codex)?[ \t]*:[ \t]*(?:\r?\n)?/im.exec(text)
    if (marker && /^Image attachment: true\s*$/im.test(text.slice(0, marker.index))) text = text.slice(marker.index + marker[0].length)
  }
  return promptLabel(text, count)
}

function plainText(item: JsonRecord): string {
  if (item.type === 'agentMessage') {
    const moderation = record(item.moderation)
    const display = record(moderation.display)
    if (moderation.moderated === true || moderation.display != null && display.mode !== 'show') return ''
  }
  if (typeof item.text === 'string') return item.text
  const content = item.content ?? item.input
  if (typeof content === 'string') return content
  const parts = array(content)
  const texts = parts.map(part => {
    if (typeof part === 'string') return part
    const block = record(part)
    return block.type === 'text' || block.type === 'input_text' || block.type === 'output_text'
      ? string(block.text) ?? '' : ''
  })
  // Only remove a desktop envelope around an actual image block. Literal
  // examples in a prompt, including a complete <image></image>, are text.
  let leadingImage = false
  let trailingImage = false
  if (item.type === 'userMessage') {
    for (let i = 1; i < parts.length; i++) {
      if (!isPromptImage(parts[i])) continue
      const before = texts[i - 1]!
      const after = texts[i + 1] ?? ''
      const opening = /<image(?: name=(?:"\[Image #\d+\]"|\[Image #\d+\]) path="[^"\r\n]*")?>\s*$/u.exec(before)
      if (!opening || (opening[0].trim() === '<image>' && !/^\s*<\/image>/u.test(after))) continue
      texts[i - 1] = before.slice(0, opening.index)
      if (after) texts[i + 1] = after.replace(/^\s*<\/image>/u, '')
      if (i === 1 && !opening.index) leadingImage = true
      if (i >= parts.length - 2 && !texts[i + 1]) trailingImage = true
    }
  }
  let text = texts.join('')
  if (leadingImage) text = text.trimStart()
  if (trailingImage) text = text.trimEnd()
  return text
}

function visibleText(item: JsonRecord): string {
  const text = plainText(item)
  if (item.type !== 'userMessage' || projectedPrompts.has(item)) return text
  return promptText(goUserReplyText(text), item.content ?? item.input)
}

export type GoPictureProjector = (content: unknown) => JsonRecord[]

// Only this host's projector can attach metadata. Never trust an images
// property from a native item, or retain the image bytes between pages.
// Mark text-only prompts too, so an answer containing a literal envelope
// is never interpreted again when the paged reader builds the transcript.
const projectedPrompts = new WeakMap<JsonRecord, JsonRecord[] | undefined>()

function promptImages(item: JsonRecord, pictures?: GoPictureProjector) {
  if (item.type !== 'userMessage') return
  const content = item.content ?? item.input
  // Array.map(goTextItem) supplies a numeric index as the second argument.
  if (content != null && typeof pictures === 'function') return pictures(content)
  return projectedPrompts.get(item)
}

// Keep item identity and position for writer replay reconciliation.
export function goTextItem(item: JsonRecord): JsonRecord
export function goTextItem(item: JsonRecord, pictures?: GoPictureProjector): JsonRecord
export function goTextItem(item: JsonRecord, pictures?: GoPictureProjector): JsonRecord {
  const { type, id, createdAt } = item
  if (type !== 'agentMessage' && type !== 'userMessage') return { id }
  const text = visibleText(item)
  const projected = { type, id, createdAt, text, phase: item.phase, delivery: item.delivery == null ? null : true }
  const images = promptImages(item, pictures)
  if (type === 'userMessage') projectedPrompts.set(projected, images)
  return projected
}

// A single huge response cannot fit the normal feed. On the direct Go
// reader split only these outliers into valid, independently replayable
// messages. Split at code point boundaries and count escaped JSON bytes.
function messageParts(text: string, splitLarge: boolean): string[] {
  if (!splitLarge || text.length < 120 * 1024 || Buffer.byteLength(JSON.stringify(text)) < 767 * 1024) return [text]
  const parts: string[] = []
  const budget = 40 * 1024
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + budget)
    while (Buffer.byteLength(JSON.stringify(text.slice(start, end))) > budget + 2) end = start + Math.floor((end - start) / 2)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

// Text first, then bound the reply. Tool payloads, reasoning and attachments
// must never crowd visible history out of the budget or appear in the feed.
export function goCodexThreadHistory(
  thread: JsonRecord, threadId: string, cwd?: string, limit?: number, splitLarge = false,
  pictures?: GoPictureProjector,
): GoCodexHistory {
  const path = string(thread.cwd)
  if (thread.id !== threadId || !Array.isArray(thread.turns) || (cwd && cwd !== '~' && path !== cwd)) {
    throw new Error('history-mismatch')
  }
  const historyOnly = thread.archived === true || thread.historyOnly === true || !path ||
    normalizeCodexPathForCompare(path) === normalizeCodexPathForCompare(codexHistoryHome())
  const events: JsonRecord[] = []
  let turn = 0
  let activeTurnId: string | undefined
  let lastFinishedTurnId: string | undefined
  const promptTurns = new Map<number, string>()
  let title = limit === undefined ? titleLine(thread.name) ?? titleLine(thread.preview) : undefined
  for (const rawTurn of thread.turns) {
    const current = record(rawTurn)
    turn++
    const time = normalizeTime(current.createdAt) || normalizeTime(current.startedAt) || normalizeTime(thread.createdAt)
    const running = current.status === 'inProgress' || current.status === 'running'
    const turnId = string(current.id)
    if (running) activeTurnId = turnId
    let sawPrompt = false
    let hasFinal = false
    events.push({ type: 'turn.start', seq: events.length + 1, time, turn, origin: 'user' })
    for (const [index, rawItem] of array(current.items).entries()) {
      const item = record(rawItem)
      const user = item.type === 'userMessage'
      // Only the initial user item can represent turn/start. A steer must
      // not inherit its ID if the initial item is invisible or trimmed.
      const prompt = user && !sawPrompt
      if (user) sawPrompt = true
      if (!user && item.type !== 'agentMessage') continue
      const text = visibleText(item)
      if (!text || (!user && silentHeartbeat.test(text))) continue
      if (!user && item.phase === 'final_answer' && item.delivery == null) hasFinal = true
      if (limit === undefined && user && !title) title = titleLine(text.replace(/^\[图片 × \d+\]\n/, ''))
      const id = string(item.id) || 'history-' + (string(current.id) || turn) + '-' + index
      if (prompt && turnId) promptTurns.set(events.length + 1, turnId)
      const itemTime = normalizeTime(item.createdAt) || time
      const images = promptImages(item, pictures)
      for (const [part, body] of messageParts(text, splitLarge).entries()) {
        const base = { seq: events.length + 1, time: itemTime, turn }
        const event = messageEvent(base, user, part ? id + '-part-' + part : id, body)
        if (!part && images?.length) event.images = images
        events.push(event)
      }
    }
    if (running) continue
    // A separate App Server can report an interrupted turn without a closing
    // timestamp even after its ordinary final answer was persisted.
    if (turn === thread.turns.length && limit === undefined && !historyOnly && !activeTurnId && current.error == null
      && (current.status === 'completed' || (current.status === 'interrupted' && current.completedAt === null
        && current.durationMs == null && hasFinal))) lastFinishedTurnId = turnId
    const kind = current.status === 'failed' || current.error != null ? 'failed'
      : ['interrupted', 'cancelled', 'canceled', 'aborted'].includes(String(current.status)) ? 'cancelled' : 'completed'
    events.push({ type: 'turn.end', seq: events.length + 1, turn, reason: { kind },
      time: normalizeTime(current.updatedAt) || normalizeTime(current.completedAt) || time })
  }
  const bounded = boundedText(events, limit)
  const floor = events.length - bounded.events.length
  if (limit !== undefined && floor) for (const seq of promptTurns.keys()) if (seq <= floor) promptTurns.delete(seq)
  return withEarlier({ ...bounded, promptTurns, cwd: historyOnly ? '~' : path, seq: events.length, turn, activeTurnId,
    ...(typeof thread.updatedAt === 'number' && Number.isFinite(thread.updatedAt) ? { revision: thread.updatedAt } : {}),
    ...(historyOnly ? { historyOnly: true } : {}) }, limit === undefined ? events.slice(0, floor) : undefined, title, lastFinishedTurnId,
    historyOnly && limit === undefined ? path : undefined)
}

// Go clears a pending send only after observing its original ID. Restore it
// on this device's projection without modifying the stored or shared history.
export function restorePromptIds(history: GoCodexHistory, ids: ReadonlyMap<string, string>): GoCodexHistory {
  const turns = history.promptTurns
  if (!turns?.size || !ids.size) return history
  let changed = false
  const restore = (event: JsonRecord) => {
    if (event.type !== 'user.message' || typeof event.seq !== 'number') return event
    const turnId = turns.get(event.seq)
    const id = turnId && ids.get(turnId)
    if (!id || (id === event.id && id === event.anchor)) return event
    changed = true
    return { ...event, id, anchor: id }
  }
  const events = history.events.map(restore)
  const earlier = history.earlierEvents?.map(restore)
  if (!changed) return history
  const bounded = boundedText(events)
  if (earlier && bounded.hasEarlier) earlier.push(...events.slice(0, events.length - bounded.events.length))
  return withEarlier({ ...history, events: bounded.events, hasEarlier: history.hasEarlier || bounded.hasEarlier },
    earlier, history.title, history.lastFinishedTurnId, history.pictureCwd)
}

export function goAcpHistory(value: unknown, cwd: string) {
  const page = record(value)
  if (!Array.isArray(page.events) || typeof page.running !== 'boolean' || typeof page.hasMore !== 'boolean') {
    throw new Error('history-unavailable')
  }
  const entries = page.events.map(value => {
    const entry = normalizeNativeEventEntry(value)
    if (!entry || !Number.isSafeInteger(entry.event.seq) || entry.event.seq < 0) throw new Error('history-invalid')
    return entry
  })
  return { ...projectText(entries, page.hasMore), cwd, running: page.running, activeTurnId: undefined }
}

function projectText(records: readonly { event: NativeEvent }[], hasMore: boolean, codex = false, limit?: number) {
  const events: JsonRecord[] = []
  let seq = 0
  let turn = 0
  for (const { event } of records) {
    seq = Math.max(seq, event.seq + 1)
    const data = record(event.data)
    if (typeof data.turn === 'number') turn = data.turn
    const base = { seq: event.seq + 1, time: event.time, turn }
    if (event.type === 'turn/start') {
      events.push({ ...base, type: 'turn.start', origin: 'user' })
    } else if (event.type === 'turn/end') {
      const reason = record(data.reason).kind
      const kind = reason === 'completed' ? 'completed' : reason === 'interrupted' ? 'cancelled' : 'failed'
      events.push({ ...base, type: 'turn.end', reason: { kind } })
    } else if (event.type === 'user/message' || event.type === 'assistant/message') {
      const user = event.type === 'user/message'
      const message = user ? data : record(data.message)
      const text = codex && user
        ? visibleText({ type: 'userMessage', content: message.content })
        : array(message.content).map(record).filter(block => block.type === 'text')
          .map(block => string(block.text) ?? '').join('')
      if (!text) continue
      const id = string(message.id) || 'history-' + event.seq
      events.push(messageEvent(base, user, id, user && !codex ? goUserReplyText(text) : text))
    }
  }
  const bounded = boundedText(events, limit)
  return withEarlier({ ...bounded, hasEarlier: hasMore || bounded.hasEarlier, turn, seq },
    codex && limit === undefined ? events.slice(0, events.length - bounded.events.length) : undefined)
}

function messageEvent(base: JsonRecord, user: boolean, id: string, text: string): JsonRecord {
  return user
    ? { ...base, type: 'user.message', id, anchor: id, source: 'user', text, blocks: [] }
    : { ...base, type: 'assistant.message', canonical: true, attemptId: id, anchor: id, blocks: [{ type: 'text', text }] }
}

function boundedText(events: JsonRecord[], limit?: number) {
  // Leave room for host.state and feed envelopes in the 1 MiB replay buffer.
  let bytes = 2
  let start = events.length
  let messages = 0
  while (start > 0 && events.length - start < 1000) {
    const event = events[start - 1]!
    const message = event.type === 'assistant.message' || event.type === 'user.message'
    if (message && limit !== undefined && messages >= limit) break
    bytes += Buffer.byteLength(JSON.stringify(event)) + (start === events.length ? 0 : 1)
    if (bytes > 768 * 1024) break
    if (message) messages++
    start--
  }
  if (start > 0 && !messages && events.length - start < 1000) throw new Error('history-too-large')
  return { events: events.slice(start), hasEarlier: start > 0 }
}
