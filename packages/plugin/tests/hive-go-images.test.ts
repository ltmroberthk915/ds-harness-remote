import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { parseCodexCall } from '../src/codex/method-policy.js'
import { mapCodexImageInputs } from '../src/codex/sanitizers.js'
import { codexInput, goImageLimits, goImages, promptLabel } from '../src/hive/go-images.js'

const png = {
  mediaType: 'image/png', name: '私有.png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}
const webp = { mediaType: 'image/webp', base64: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA' }
// Minimal marker sequence exercising the JPEG SOF reader, without decoding pixels.
const jpeg = { mediaType: 'image/jpeg', base64: Buffer.from('ffd8ffc0000b080002000301011100ffd9', 'hex').toString('base64') }

function resized(width: number, height: number, bytes = 68) {
  const copy = Buffer.alloc(bytes)
  Buffer.from(png.base64, 'base64').copy(copy)
  copy.writeUInt32BE(width, 16)
  copy.writeUInt32BE(height, 20)
  return { ...png, base64: copy.toString('base64') }
}

it('accepts Go images through Codex turn validation without passing filenames or data into the feed', () => {
  const images = goImages.parse([png, jpeg, webp])
  const input = codexInput('look', images)
  const { params } = parseCodexCall('turn/start', { threadId: 'thread', input })
  expect(mapCodexImageInputs(params).input).toEqual([
    { type: 'text', text: 'look' },
    ...images.map(image => ({ type: 'image', url: `data:${image.mediaType};base64,${image.base64}` })),
  ])
  expect(promptLabel('look', images.length)).toBe('[图片 × 3]\nlook')
  expect(codexInput('', [images[0]!])).toEqual([{ type: 'image', mediaType: png.mediaType, data: png.base64 }])
  expect(promptLabel('', 1)).toBe('[图片 × 1]')
  expect(codexInput('plain')).toEqual([{ type: 'text', text: 'plain' }])
  expect(promptLabel('plain', 0)).toBe('plain')
})

it('enforces the advertised count, decoded byte and pixel budgets before sending any part', async () => {
  const limit = goImageLimits.maxImageBytes
  const half = resized(1, 1, limit / 2)
  const cases = [
    ['empty', [], false],
    ['four', [png, jpeg, webp, png], true],
    ['five', Array(5).fill(png), false],
    ['single limit', [resized(1, 1, limit)], true],
    ['single byte over', [resized(1, 1, limit + 1)], false],
    ['aggregate limit', [half, half], true],
    ['aggregate over', [half, half, png], false],
    ['edge limit', [resized(4096, 1)], true],
    ['width over', [resized(4097, 1)], false],
    ['height over', [resized(1, 4097)], false],
    ['zero', [resized(0, 1)], false],
    ['pixel limit', [resized(4000, 4000)], true],
    ['pixels over', [resized(4001, 4000)], false],
  ] as const
  await runScenarios(cases.map(([name, value, ok]) => ({ name, run: () => expect(goImages.safeParse(value).success).toBe(ok) })))
})

it('rejects malformed bytes, format mismatches, external references and noncanonical base64', async () => {
  const cases = {
    base64: { ...png, base64: '!!!!' },
    padding: { ...png, base64: png.base64.slice(0, -2) + 'J=' },
    whitespace: { ...png, base64: png.base64 + '\n' },
    signature: { ...png, base64: png.base64.replace('Rw0K', 'RwAA') },
    truncated: { ...png, base64: png.base64.slice(0, 32) },
    mislabeled: { ...png, mediaType: 'image/jpeg' },
    unsupported: { ...png, mediaType: 'image/gif' },
    reference: { ...png, url: 'https://example.invalid/image.png' },
    path: { ...png, path: 'image.png' },
    oversizedName: { ...png, name: 'x'.repeat(257) },
  }
  await runScenarios(Object.entries(cases).map(([name, value]) => ({
    name, run: () => expect(goImages.safeParse([png, value]).success).toBe(false),
  })))
})
