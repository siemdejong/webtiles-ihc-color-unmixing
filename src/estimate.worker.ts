import { connectPixelPort, type PixelClient } from '@webtiles-viewer/plugin-api'
import {
  estimateStainVectors,
  foregroundMask,
  largestForegroundComponent,
  selectForegroundPatches,
  type StainCount,
} from './unmixing'

interface EstimateRequest {
  port: MessagePort
  stainCount: StainCount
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
    const slideForeground = largestForegroundComponent(
      foregroundMask(
        await readWholeLevel(pixels, levelIndex, level.width, level.height),
        level.width,
        level.height,
      ),
      level.width,
      level.height,
    )
    const foregroundPatches = selectForegroundPatches(
      slideForeground,
      level.width,
      level.height,
      width,
      height,
      PATCH_GRID,
    )
    if (foregroundPatches.length === 0) {
      throw new Error('No tissue foreground was found on the slide.')
    }

    const sample = new Uint8Array(MAX_SAMPLE_PIXELS * 4)
    const foreground = new Uint8Array(MAX_SAMPLE_PIXELS)
    let offset = 0

    for (const patch of foregroundPatches) {
      const x = Math.max(0, Math.min(
        pixels.info.width - Math.ceil(width * level.downsample),
        Math.round(patch.x * level.downsample),
      ))
      const y = Math.max(0, Math.min(
        pixels.info.height - Math.ceil(height * level.downsample),
        Math.round(patch.y * level.downsample),
      ))
      const image = await pixels.readRegion({
        x,
        y,
        level: levelIndex,
        width,
        height,
      })
      sample.set(image.data, offset)
      for (let patchY = 0; patchY < height; patchY++) {
        const slideStart = (patch.y + patchY) * level.width + patch.x
        foreground.set(
          slideForeground.subarray(slideStart, slideStart + width),
          offset / 4 + patchY * width,
        )
      }
      offset += image.data.length
    }

    const vectors = estimateStainVectors(
      sample.subarray(0, offset),
      foreground.subarray(0, offset / 4),
      data.stainCount,
    )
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

async function readWholeLevel(
  pixels: PixelClient,
  levelIndex: number,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const image = new Uint8Array(width * height * 4)
  const maxChunkWidth = Math.max(1, Math.floor(Math.sqrt(pixels.limits.maxRegionPixels)))
  const chunkWidth = Math.min(width, maxChunkWidth)
  const chunkHeight = Math.min(
    height,
    Math.max(1, Math.floor(pixels.limits.maxRegionPixels / chunkWidth)),
  )
  const level = pixels.info.levels[levelIndex]!

  for (let y = 0; y < height; y += chunkHeight) {
    const regionHeight = Math.min(chunkHeight, height - y)
    for (let x = 0; x < width; x += chunkWidth) {
      const regionWidth = Math.min(chunkWidth, width - x)
      const originX = Math.max(0, Math.min(
        pixels.info.width - Math.ceil(regionWidth * level.downsample),
        Math.round(x * level.downsample),
      ))
      const originY = Math.max(0, Math.min(
        pixels.info.height - Math.ceil(regionHeight * level.downsample),
        Math.round(y * level.downsample),
      ))
      const region = await pixels.readRegion({
        x: originX,
        y: originY,
        level: levelIndex,
        width: regionWidth,
        height: regionHeight,
      })
      for (let row = 0; row < regionHeight; row++) {
        const sourceStart = row * regionWidth * 4
        const targetStart = ((y + row) * width + x) * 4
        image.set(region.data.subarray(sourceStart, sourceStart + regionWidth * 4), targetStart)
      }
    }
  }
  return image
}
