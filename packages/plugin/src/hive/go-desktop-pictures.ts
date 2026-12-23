import { createHash } from 'node:crypto'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { goImageLimits } from './go-images.js'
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

// Stream bounded lines. Tool output and very large records are discarded
// before parsing. Never hold a whole conversation while loading a picture.
async function *lines(file: FileHandle, check: () => void) {
  const max = 8 * 1024 * 1024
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
        const head = line.subarray(0, 256)
        if (head.includes('"session_meta"') || (head.includes('"response_item"') &&
          head.includes('"user"') && line.includes('"input_image"'))) yield parseLine(line)
      }
      pending = []
      length = 0
      start = end + 1
    }
  }
}

async function rollout(path: unknown, threadId: string) {
  if (typeof path !== 'string' || !/^[a-f0-9-]{36}$/i.test(threadId)) return
  const sessions = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
  const valid = (root: string, target: string) => {
    const name = relative(root, target).replaceAll('\\', '/')
    return /^\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-f0-9-]{36}\.jsonl$/i.test(name) &&
      name.endsWith('-' + threadId + '.jsonl')
  }
  if (!valid(resolve(sessions), resolve(path))) return
  const file = await realpath(path)
  if (!valid(await realpath(sessions), file)) return
  return open(file, 'r')
}

export class GoDesktopPictures {
  private readonly cache = new GoPictures()
  private readonly references = new Map<string, { key: string; embedded?: string }>()
  private readonly scans = new Map<string, Promise<void>>()

  project(key: string, content: unknown) {
    const blocks = array(content).map(record)
    const text = blocks.filter(b => b.type === 'text' || b.type === 'input_text').map(b => string(b.text) ?? '').join('')
    const refs: JsonRecord[] = []
    for (const block of blocks) {
      if (refs.length >= goImageLimits.maxImagesPerMessage) break
      if (block.type === 'localImage' && typeof block.path === 'string' && block.path) {
        const id = marker(key, text, block.path, refs.length)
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
    const threadId = key.slice('codex/'.length)
    const file = await rollout(path, threadId)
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
        const text = blocks.filter(b => b.type === 'input_text' &&
          !/^<image name=\[Image #\d+\] path="[^"\r\n]+">$|^<\/image>$/u.test(String(b.text)))
          .map(b => string(b.text) ?? '').join('')
        let index = 0
        for (const [i, block] of blocks.entries()) {
          if (block.type !== 'input_image') continue
          const ordinal = index++
          const name = /^<image name=\[Image #\d+\] path="([^"\r\n]+)">$/u.exec(String(blocks[i - 1]?.text))?.[1]
          if (name && blocks[i + 1]?.text !== '</image>') continue
          const token = name ? marker(key, text, name, ordinal) : undefined
          if (token && (!this.has(key, token) || (target && target !== token))) continue
          const stored = this.cache.project(key, [block])[0]
          if (!stored) continue
          const id = token ?? String(stored.id)
          const ref = this.references.get(id)
          if (ref?.key === key) ref.embedded = String(stored.id)
          if (id === target) return
        }
      }
    } finally { await file.close() }
  }

  clear() {
    this.references.clear()
    this.cache.clear()
  }
}
