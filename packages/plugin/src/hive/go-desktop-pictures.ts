import { createHash } from 'node:crypto'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve, toNamespacedPath } from 'node:path'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { archivedCodexPrefix } from './codex-observers.js'
import { goImageLimits, goPictureBytes } from './go-images.js'
import { GoPictures } from './go-pictures.js'

// The desktop App Server returns localImage markers on thread/turns/list.
// Never open a marker path. Match the user input to the immutable inline
// copy in that same authorized thread. Paths are only input to a digest.
function marker(key: string, text: string, path: string, ordinal: number) {
  return createHash('sha256').update(JSON.stringify([key, text.replace(/\r\n/g, '\n'),
    path.replaceAll('\\', '/'), ordinal])).digest('hex')
}

function parseLine(line: Buffer) {
  try { return record(JSON.parse(line.toString('utf8'))) } catch { return {} }
}

// Codex can append the opening marker to a text block and prepend the
// closing marker to the next one. Never strip a literal example or use a
// path as a file name. Only a complete pair around an actual image counts.
function promptParts(blocks: JsonRecord[]) {
  const text = blocks.map(b => b.type === 'text' || b.type === 'input_text' ? string(b.text) ?? '' : '')
  const names = new Map<number, string>()
  for (const [i, block] of blocks.entries()) {
    if (block.type !== 'input_image' && block.type !== 'localImage' && block.type !== 'image') continue
    const before = text[i - 1] ?? ''
    const after = text[i + 1] ?? ''
    const start = /<image(?: name=(?:"\[Image #\d+\]"|\[Image #\d+\]) path="([^"\r\n]+)")?>\s*$/u.exec(before)
    const end = /^\s*<\/image>/u.exec(after)
    if (!start || !end) continue
    text[i - 1] = before.slice(0, start.index)
    text[i + 1] = after.slice(end[0].length)
    if (start[1]) names.set(i, start[1])
  }
  return { text: text.join(''), names }
}

function candidate(line: Buffer) {
  const head = line.subarray(0, 256)
  return head.includes('"session_meta"') || (head.includes('"response_item"') &&
    line.includes('"input_image"') && line.includes('"user"'))
}

// Stream bounded lines. Tool output and very large records are discarded
// before parsing. Never hold a whole conversation while loading a picture.
async function *lines(file: FileHandle, check: () => void) {
  // Four valid 2 MiB thumbnails can exceed 8 MiB when base64 encoded.
  const max = goImageLimits.maxImagesPerMessage * Math.ceil(goPictureBytes / 3) * 4 + 1024 * 1024
  const buffer = Buffer.alloc(512 * 1024)
  let pending: Buffer[] = []
  let length = 0
  const { size } = await file.stat()
  for (let pos = 0; pos < size;) {
    check()
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - pos), pos)
    if (!bytesRead) return
    pos += bytesRead
    const chunk = buffer.subarray(0, bytesRead)
    for (let start = 0; start < bytesRead;) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? bytesRead : end)
      length += part.length
      if (end < 0) {
        if (length <= max) pending.push(Buffer.from(part))
        break
      }
      if (length <= max) {
        const line = pending.length ? Buffer.concat([...pending, part], length) : part
        if (candidate(line)) yield parseLine(line)
      }
      pending = []
      length = 0
      start = end + 1
    }
  }
  if (length && length <= max) {
    const line = Buffer.concat(pending, length)
    if (candidate(line)) yield parseLine(line)
  }
}

async function rollout(path: unknown, threadId: string, archived: boolean) {
  if (typeof path !== 'string' || !/^[a-f0-9-]{36}$/i.test(threadId)) return
  const sessions = join(process.env.CODEX_HOME || join(homedir(), '.codex'), archived ? 'archived_sessions' : 'sessions')
  const valid = (root: string, target: string) => {
    // Windows App Server may return a namespaced drive path while CODEX_HOME
    // uses ordinary drive syntax. Apply the same comparison before and after
    // realpath; never drop the root, filename, or session identity checks.
    const name = relative(toNamespacedPath(root), toNamespacedPath(target)).replaceAll('\\', '/')
    const leaf = archived ? name : name.replace(/^\d{4}\/\d{2}\/\d{2}\//u, '')
    return (archived || leaf !== name) && /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-f0-9-]{36}\.jsonl$/i.test(leaf)
      && leaf.endsWith('-' + threadId + '.jsonl')
  }
  if (!valid(resolve(sessions), resolve(path))) return
  const file = await realpath(path)
  if (!valid(await realpath(sessions), file)) return
  return open(file, 'r')
}

export class GoDesktopPictures {
  private readonly references = new Map<string, { key: string; embedded?: string }>()
  private readonly scans = new Map<string, Promise<void>>()

  constructor(private readonly cache = new GoPictures()) {}

  project(key: string, content: unknown) {
    const blocks = array(content).map(record)
    const { text } = promptParts(blocks)
    const refs: JsonRecord[] = []
    let index = 0
    for (const block of blocks) {
      if (refs.length >= goImageLimits.maxImagesPerMessage) break
      if (block.type !== 'localImage' && block.type !== 'input_image' && block.type !== 'image') continue
      const ordinal = index++
      if (block.type === 'localImage' && typeof block.path === 'string' && block.path) {
        const id = marker(key, text, block.path, ordinal)
        if (!this.references.has(id)) this.references.set(id, { key })
        refs.push({ id })
      } else {
        for (const ref of this.cache.project(key, [block])) {
          const id = String(ref.id)
          this.references.set(id, { key, embedded: id })
          refs.push(ref)
        }
      }
    }
    return refs
  }

  has(key: string, id: string) { return this.references.get(id)?.key === key }

  async read(key: string, id: string, path: unknown, check: () => void) {
    const ref = this.references.get(id)
    if (!ref || ref.key !== key) return
    const cached = ref.embedded && this.cache.get(key, ref.embedded)
    if (cached) return cached
    // Coalesce concurrent thumbnails. A very long chat can evict a picture
    // during a full pass, so allow one targeted refill on demand.
    let scan = this.scans.get(key)
    if (!scan) {
      scan = this.scan(key, path, check).finally(() => this.scans.delete(key))
      this.scans.set(key, scan)
    }
    await scan
    check()
    if (!ref.embedded) return
    const result = this.cache.get(key, ref.embedded)
    if (result) return result
    await this.scan(key, path, check, id)
    return this.cache.get(key, ref.embedded)
  }

  private async scan(key: string, path: unknown, check: () => void, target?: string) {
    const alias = key.slice('codex/'.length)
    const archived = alias.startsWith(archivedCodexPrefix)
    const threadId = archived ? alias.slice(archivedCodexPrefix.length) : alias
    const file = await rollout(path, threadId, archived)
    if (!file) return
    try {
      let authorized = false
      for await (const line of lines(file, check)) {
        const payload = record(line.payload)
        if (line.type === 'session_meta') {
          if (payload.id !== threadId) return
          authorized = true
          continue
        }
        if (!authorized || line.type !== 'response_item' || payload.type !== 'message' || payload.role !== 'user') continue
        const blocks = array(payload.content).map(record)
        const { text, names } = promptParts(blocks)
        let index = 0
        for (const [i, block] of blocks.entries()) {
          if (block.type !== 'input_image') continue
          const ordinal = index++
          const name = names.get(i)
          const token = name ? marker(key, text, name, ordinal) : undefined
          const local = token && this.has(key, token) && (!target || target === token)
          // A paged App Server may return inline data for an image that
          // also has a path marker on disk. Refill by its exact scoped hash.
          const stored = this.cache.project(key, [block], hash =>
            !!local || ((!target || target === hash) && this.has(key, hash)))[0]
          if (!stored) continue
          const ref = local && token ? this.references.get(token) : undefined
          if (ref?.key === key) ref.embedded = String(stored.id)
          if (target && (token === target || stored.id === target)) return
        }
      }
    } finally { await file.close() }
  }

  clear() {
    this.references.clear()
    this.cache.clear()
  }
}
