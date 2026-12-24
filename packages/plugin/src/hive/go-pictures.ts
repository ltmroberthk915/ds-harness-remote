import { createHash } from 'node:crypto'
import { imageDimensions } from '../acp/image-content.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { goImageLimits, goPictureBytes, goPictureInput } from './go-images.js'

const maxCachedBytes = 24 * 1024 * 1024
const maxEncodedLength = Math.ceil(goPictureBytes / 3) * 4
const dataPrefix = /^data:(image\/(?:png|jpeg|webp));base64,/u

// Both live prompts and restored Codex inputs can carry embedded images. Never
// resolve paths, attachment handles, or remote URLs while projecting history.
function embeddedImage(block: JsonRecord) {
  if (block.type !== 'image' && block.type !== 'input_image') return
  let mediaType = string(block.mediaType) ?? string(block.mimeType)
  let base64 = string(block.data)
  if (base64 === undefined) {
    const url = string(block.url) ?? string(block.image_url) ?? string(record(block.image_url).url)
    if (!url || url.length > maxEncodedLength + 32) return
    const match = dataPrefix.exec(url)
    if (!match || (mediaType !== undefined && mediaType !== match[1])) return
    mediaType = match[1]
    base64 = url.slice(match[0].length)
  }
  if (base64.length > maxEncodedLength) return
  const result = goPictureInput.safeParse([{ mediaType, base64 }])
  return result.success ? result.data[0] : undefined
}

export class GoPictures {
  private readonly entries = new Map<string, { key: string; base64: string }>()
  private bytes = 0

  project(key: string, content: unknown, accept?: (id: string) => boolean): JsonRecord[] {
    const pictures: JsonRecord[] = []
    for (const part of array(content)) {
      const image = embeddedImage(record(part))
      if (!image) continue
      const { mediaType, base64 } = image
      const size = imageDimensions(mediaType, base64, goPictureBytes)
      if (!size) continue
      const id = createHash('sha256').update(JSON.stringify([key, mediaType])).update(base64, 'ascii').digest('hex')
      if (accept && !accept(id)) continue
      if (!this.get(key, id)) {
        // Copy canonical ASCII so a slice cannot retain the whole history buffer.
        this.entries.set(id, { key, base64: Buffer.from(base64, 'ascii').toString('ascii') })
        this.bytes += base64.length
        while (this.bytes > maxCachedBytes) {
          const oldest = this.entries.keys().next().value!
          this.bytes -= this.entries.get(oldest)!.base64.length
          this.entries.delete(oldest)
        }
      }
      pictures.push({ id, width: size.width, height: size.height, mediaType })
      if (pictures.length === goImageLimits.maxImagesPerMessage) break
    }
    return pictures
  }

  get(key: string, id: string): { base64: string } | undefined {
    const entry = this.entries.get(id)
    if (!entry || entry.key !== key) return
    this.entries.delete(id)
    this.entries.set(id, entry)
    return { base64: entry.base64 }
  }

  clear(): void {
    this.entries.clear()
    this.bytes = 0
  }
}
