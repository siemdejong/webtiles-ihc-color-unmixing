import { connectPixelPort, type PixelClient } from '@webtiles-viewer/plugin-api'
import { estimateStainVectors } from './unmixing'

interface EstimateRequest {
  port: MessagePort
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<EstimateRequest>) => void) | null
  postMessage(message: unknown): void
}

declare const self: WorkerScope

const PATCH_GRID = 4
const PATCH_SIZE = 128
const MAX_SAMPLE_PIXELS = PATCH_GRID * PATCH_GRID * PATCH_SIZE * PATCH_SIZE

self.onmessage = async ({ data }) => {
  let pixels: PixelClient | undefined
  try {
    pixels = await connectPixelPort(data.port)
    const levelIndex = pixels.info.levels.length - 1
    const level = pixels.info.levels[levelIndex]
    if (!level) throw new Error('This slide has no readable pyramid levels.')

    const side = Math.max(
      1,
      Math.floor(Math.sqrt(Math.min(pixels.limits.maxRegionPixels, PATCH_SIZE * PATCH_SIZE))),
    )
    const width = Math.min(level.width, side)
    const height = Math.min(level.height, side)
    const positions = (length: number, patch: number) => {
      const extent = Math.max(0, length - patch)
      return Array.from({ length: PATCH_GRID }, (_, index) =>
        Math.round((extent * index) / (PATCH_GRID - 1)),
      ).filter((position, index, all) => all.indexOf(position) === index)
    }
    const columns = positions(level.width, width)
    const rows = positions(level.height, height)
    const sample = new Uint8Array(MAX_SAMPLE_PIXELS * 4)
    let offset = 0

    for (const row of rows) {
      for (const column of columns) {
        const downsample = level.downsample
        const x = Math.max(0, Math.min(
          pixels.info.width - Math.ceil(width * downsample),
          Math.round(column * downsample),
        ))
        const y = Math.max(0, Math.min(
          pixels.info.height - Math.ceil(height * downsample),
          Math.round(row * downsample),
        ))
        const image = await pixels.readRegion({
          x,
          y,
          level: levelIndex,
          width,
          height,
        })
        sample.set(image.data, offset)
        offset += image.data.length
      }
    }

    const vectors = estimateStainVectors(sample.subarray(0, offset))
    self.postMessage({ type: 'result', vectors })
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    pixels?.close()
  }
}
