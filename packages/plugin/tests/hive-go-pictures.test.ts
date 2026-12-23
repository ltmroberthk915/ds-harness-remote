import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { codexInput, goPictureBytes, goImages } from '../src/hive/go-images.js'
import { GoPictures } from '../src/hive/go-pictures.js'

const png = {
  mediaType: 'image/png', name: 'local.png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}
const webp = { mediaType: 'image/webp', base64: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA' }
const url = 'data:image/png;base64,' + png.base64
const input = codexInput('example', goImages.parse([png]))

function paddedPng(length: number) {
  const bytes = Buffer.alloc(length)
  Buffer.from(png.base64, 'base64').copy(bytes)
  return { type: 'image', mediaType: png.mediaType, data: bytes.toString('base64') }
}

it('exposes only metadata and resolves the original bytes by session and stable picture id', () => {
  const pictures = new GoPictures()
  const projected = pictures.project('first', input)
  const id = projected[0]!.id as string
  expect(id).toMatch(/^[0-9a-f]{64}$/u)
  expect(projected).toEqual([{ id, mediaType: 'image/png', width: 1, height: 1 }])
  expect(pictures.get('first', id)).toEqual({ base64: png.base64 })
  expect(pictures.project('second', input)[0]!.id).not.toBe(id)
  expect(pictures.get('second', id)).toBeUndefined()
  expect(pictures.get('first', 'unknown')).toBeUndefined()
  pictures.clear()
  expect(pictures.get('first', id)).toBeUndefined()
  expect(pictures.project('first', [{ type: 'image', url }])).toEqual(projected)
  expect(pictures.get('first', id)).toEqual({ base64: png.base64 })
})

it('preserves image order and duplicates across native formats, up to four images', () => {
  const pictures = new GoPictures()
  const result = pictures.project('key', [
    ...input, ...codexInput('', goImages.parse([webp])),
    { type: 'input_image', image_url: url },
    { type: 'input_image', image_url: { url } },
    { type: 'image', url },
  ])
  expect(result).toEqual([result[0], result[1], result[0], result[0]])
  expect(result[1]!.id).not.toBe(result[0]!.id)
  expect(pictures.get('key', result[1]!.id as string)).toEqual({ base64: webp.base64 })
})

it('skips non-embedded, malformed and oversized inputs without losing valid neighbors', async () => {
  const pictures = new GoPictures()
  const expected = pictures.project('key', input)
  const cases = {
    remote: { type: 'image', url: 'https://example.org/image.png' },
    path: { type: 'image', url: 'file:///private/image.png' },
    local: { type: 'localImage', path: '/tmp/image.png' },
    attachment: { type: 'image', attachment: expected[0] },
    unrelated: { type: 'text', url },
    malformed: { type: 'image', url: url + '!' },
    mismatch: { type: 'image', mediaType: 'image/webp', data: png.base64 },
    oversize: paddedPng(goPictureBytes + 1),
  }
  await runScenarios(Object.entries(cases).map(([name, block]) => ({
    name, run: () => expect(pictures.project('key', [block, ...input])).toEqual(expected),
  })))
  expect(pictures.project('key', url)).toEqual([])
})

it('reads larger historical screenshots without raising the prompt upload budget', () => {
  const block = paddedPng(1536 * 1024)
  expect(new GoPictures().project('key', [block])).toHaveLength(1)
  expect(goImages.safeParse([{ mediaType: block.mediaType, base64: block.data }]).success).toBe(false)
})

it('evicts by least recent access at 24 MiB of base64, charging duplicates only once', () => {
  const pictures = new GoPictures()
  const block = paddedPng(768 * 1024)
  const add = (key: string) => pictures.project(key, [block, block])[0]!.id as string
  const first = add('first')
  const second = add('second')
  const third = add('third')
  for (let i = 3; i < 24; i++) add(String(i))
  expect(pictures.get('first', first)?.base64.length).toBe(1024 * 1024)
  add('overflow')
  expect(pictures.get('first', first)).toBeDefined()
  expect(pictures.get('second', second)).toBeUndefined()
  expect(pictures.get('third', third)).toBeDefined()
})
