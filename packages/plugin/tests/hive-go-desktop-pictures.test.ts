import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { GoDesktopPictures } from '../src/hive/go-desktop-pictures.js'
import { GoPictures } from '../src/hive/go-pictures.js'
import { goTextItem, goCodexThreadHistory } from '../src/hive/history.js'

const threadId = '11111111-2222-3333-4444-555555555555'
const key = 'codex/' + threadId
const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const path = 'D:/not-a-real-folder/missing.png'
const text = '# Files mentioned by the user:\n## missing.png: ' + path + '\nImage attachment: true\n## My request:\nPlease check'
const content = [{ type: 'text', text }, { type: 'localImage', path: path.replaceAll('/', '\\') }]
const line = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + '\n'
const message = (role: string, prompt: string) => line('response_item', { type: 'message', role, content: [
  { type: 'input_text', text: prompt }, { type: 'input_text', text: '<image name=[Image #1] path="' + path + '">' },
  { type: 'input_image', image_url: 'data:image/png;base64,' + base64 }, { type: 'input_text', text: '</image>' },
] })
let home: string | undefined
afterEach(async () => {
  vi.unstubAllEnvs()
  if (home) await rm(home, { recursive: true, force: true })
  home = undefined
})
async function example(body: string) {
  home = await mkdtemp(join(tmpdir(), 'go-pictures-'))
  vi.stubEnv('CODEX_HOME', home)
  const day = join(home, 'sessions', '2026', '01', '01')
  await mkdir(day, { recursive: true })
  const file = join(day, 'rollout-2026-01-01T10-10-10-' + threadId + '.jsonl')
  await writeFile(file, body)
  return file
}

it('loads only embedded originals of the matching user input after a fresh connection', async () => {
  const file = await example(line('session_meta', { id: threadId }) + line('tool', { output: 'x'.repeat(9 * 1024 * 1024) }) +
    message('user', text))
  const store = new GoDesktopPictures()
  const projected = goTextItem({ type: 'userMessage', content }, c => store.project(key, c))
  const result = goCodexThreadHistory({ id: threadId, cwd: '/project', turns: [
    { id: 'turn', status: 'completed', items: [projected] },
  ] }, threadId)
  const event = result.events.find(e => e.type === 'user.message')!
  const id = (event.images as { id: string }[])[0]!.id
  expect(JSON.stringify(result)).not.toContain('missing.png')
  expect(event.text).toContain('Please check')
  const reopened = new GoDesktopPictures()
  expect(reopened.project(key, content)).toEqual([{ id }])
  const check = vi.fn()
  await expect(Promise.all([0, 1].map(() => reopened.read(key, id, file, check)))).resolves.toEqual([{ base64 }, { base64 }])
  expect(check).toHaveBeenCalled()
  reopened.clear()
  await expect(reopened.read(key, id, file, check)).resolves.toBeUndefined()
})

it('accepts a namespaced Windows rollout under a plain CODEX_HOME and rejects the same name outside sessions', async () => {
  const body = line('session_meta', { id: threadId }) + message('user', text)
  const file = await example(body)
  const outside = join(home!, 'rollout-2026-01-01T10-10-10-' + threadId + '.jsonl')
  await writeFile(outside, body)
  const store = new GoDesktopPictures()
  const id = String(store.project(key, content)[0]!.id)
  await expect(store.read(key, id, toNamespacedPath(outside), vi.fn())).resolves.toBeUndefined()
  await expect(store.read(key, id, toNamespacedPath(file), vi.fn())).resolves.toEqual({ base64 })
})

it('recovers quoted, adjacent desktop image markers at their native ordinal, even on an unterminated last line', async () => {
  const item = { type: 'message', content: [
    { type: 'input_image', image_url: 'not-inline' },
    { type: 'input_text', text: text + '<image name="[Image #2]" path="' + path + '">\n' },
    { type: 'input_image', image_url: 'data:image/png;base64,' + base64 },
    { type: 'input_text', text: '\n</image>suffix' },
  ], role: 'user' }
  const file = await example(line('session_meta', { id: threadId }) + line('response_item', item).trimEnd())
  const store = new GoDesktopPictures()
  const project = (prompt: string) => String(store.project(key, [
    { type: 'image', url: 'not-inline' }, { type: 'text', text: prompt }, { type: 'localImage', path },
  ])[0]!.id)
  const id = project(text + 'suffix')
  const wrong = project('unrelated')
  await expect(store.read(key, id, file, vi.fn())).resolves.toEqual({ base64 })
  await expect(store.read(key, wrong, file, vi.fn())).resolves.toBeUndefined()
})

it('refills an evicted inline hash even when the rollout also contains a desktop path marker', async () => {
  const file = await example(line('session_meta', { id: threadId }) + message('user', text))
  const cache = new GoPictures()
  const store = new GoDesktopPictures(cache)
  const id = String(store.project(key, [{ type: 'image', url: 'data:image/png;base64,' + base64 }])[0]!.id)
  cache.clear()
  await expect(store.read(key, id, file, vi.fn())).resolves.toEqual({ base64 })
  await expect(store.read('codex/other', id, file, vi.fn())).resolves.toBeUndefined()
})

it('retains legal images in a multi-image record over 8 MiB without changing the per-picture budget', async () => {
  const body = [
    { type: 'input_image', image_url: 'x'.repeat(8 * 1024 * 1024) },
    { type: 'input_text', text: '<image name=[Image #2] path="' + path + '">' },
    { type: 'input_image', image_url: 'data:image/png;base64,' + base64 },
    { type: 'input_text', text: '</image>' },
  ]
  const file = await example(line('session_meta', { id: threadId }) +
    line('response_item', { type: 'message', role: 'user', content: body }))
  const store = new GoDesktopPictures()
  const id = String(store.project(key, [{ type: 'image', url: 'unsupported' }, { type: 'localImage', path }])[0]!.id)
  await expect(store.read(key, id, file, vi.fn())).resolves.toEqual({ base64 })
})

it('separates archived rollout files from live conversations with the same native ID', async () => {
  const body = line('session_meta', { id: threadId }) + message('user', text)
  const active = await example(body)
  const folder = join(home!, 'archived_sessions')
  await mkdir(folder)
  const file = join(folder, 'rollout-2026-01-01T10-10-10-' + threadId + '.jsonl')
  await writeFile(file, body)
  const archived = 'codex/archived:' + threadId
  const store = new GoDesktopPictures()
  const id = String(store.project(archived, content)[0]!.id)
  const liveId = String(store.project(key, content)[0]!.id)
  expect(liveId).not.toBe(id)
  await expect(store.read(archived, id, active, vi.fn())).resolves.toBeUndefined()
  await expect(store.read(key, liveId, file, vi.fn())).resolves.toBeUndefined()
  await expect(store.read(archived, id, file, vi.fn())).resolves.toEqual({ base64 })
})

it('rejects arbitrary files, wrong sessions, stale inputs, tool output and interrupted reads', async () => {
  const file = await example(line('session_meta', { id: threadId }) + message('assistant', text) + message('user', 'another request'))
  const store = new GoDesktopPictures()
  const id = String(store.project(key, content)[0]!.id)
  const check = vi.fn()
  await expect(store.read(key, id, path, check)).resolves.toBeUndefined()
  await expect(store.read(key, id, file, check)).resolves.toBeUndefined()
  await writeFile(file, line('session_meta', { id: 'different' }) + message('user', text))
  await expect(store.read(key, id, file, check)).resolves.toBeUndefined()
  await expect(store.read(key, id, file, () => { throw new Error('closed') })).rejects.toThrow('closed')
})
