import { z } from 'zod'
import { imageByteLength, imageDimensions } from '../acp/image-content.js'
import { isCanonicalBase64 } from '../codex/codex-image-codec.js'

// Go sends the whole prompt as one RPC. Leave room for base64, text and framing.
export const goImageLimits = {
  maxImageBytes: 1024 * 1024,
  maxMessageImageBytes: 1024 * 1024,
  maxImagesPerMessage: 4,
  maxImageDimension: 4096,
  maxImagePixels: 16_000_000,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
} as const

function imageBatch(byteLimit: number) {
  const goImage = z.object({
    mediaType: z.enum(goImageLimits.mediaTypes),
    base64: z.string().min(4).max(Math.ceil(byteLimit / 3) * 4),
    name: z.string().max(256).optional(),
  }).strict()

  return z.array(goImage).min(1).max(goImageLimits.maxImagesPerMessage).refine(images => {
    let total = 0
    for (const { mediaType, base64 } of images) {
      const bytes = imageByteLength(base64)
      total += bytes
      if (bytes > byteLimit || total > byteLimit) return false
      if (!isCanonicalBase64(base64)) return false
      const tail = base64.slice(-4)
      if (btoa(atob(tail)) !== tail) return false
      // Check the complete PNG signature and IHDR length before reading its dimensions.
      if (mediaType === 'image/png' && (bytes < 33 || !base64.startsWith('iVBORw0KGgoAAAAN'))) return false
      const size = imageDimensions(mediaType, base64, byteLimit)
      if (!size || size.width < 1 || size.height < 1 || size.width > goImageLimits.maxImageDimension
        || size.height > goImageLimits.maxImageDimension || size.width * size.height > goImageLimits.maxImagePixels) return false
    }
    return true
  })
}

export const goImages = imageBatch(goImageLimits.maxMessageImageBytes)
// Image reads return a single file within the 4 MiB secure RPC envelope.
export const goPictureBytes = 2 * 1024 * 1024
export const goPictureInput = imageBatch(goPictureBytes)

export function codexInput(text: string, images?: z.infer<typeof goImages>) {
  return [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...(images ?? []).map(({ mediaType, base64 }) => ({ type: 'image' as const, mediaType, data: base64 })),
  ]
}

// Never copy image bytes or client filenames into the conversation feed.
export function promptLabel(text: string, count: number) {
  return count ? `[图片 × ${count}]${text ? '\n' + text : ''}` : text
}
