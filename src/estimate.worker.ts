import { connectPixelPort, type PixelClient } from '@webtiles-viewer/plugin-api'
import {
  estimateStainVectors,
  foregroundLevelCandidates,
  foregroundMask,
  largestForegroundComponent,
  selectForegroundPatches,
  type StainCount,
  type ForegroundPatch,
} from './unmixing'

interface EstimateRequest {
  port: MessagePort
  stainCount: StainCount
  readConcurrency: number
}

interface ForegroundSelection {
  levelIndex: number
  patchWidth: number
  patchHeight: number
  foreground: Uint8Array
  patches: ForegroundPatch[]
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
  let lastReportedProgress = -1
  const reportProgress = (fraction: number): void => {
    const progress = Math.max(lastReportedProgress, Math.min(99, Math.floor(fraction * 100)))
    if (progress === lastReportedProgress) return
    lastReportedProgress = progress
    self.postMessage({ type: 'progress', progress })
  }

  try {
    pixels = await connectPixelPort(data.port)
    const levelCandidates = foregroundLevelCandidates(pixels.info.levels, pixels.info.mpp)
    const detectionEnd = 0.85
    const firstAttemptEnd = levelCandidates.length === 1 ? detectionEnd : 0.65
    let selection: ForegroundSelection | undefined

    reportProgress(0)
    for (const [attemptIndex, levelIndex] of levelCandidates.entries()) {
      const progressStart = attemptIndex === 0
        ? 0
        : firstAttemptEnd + ((detectionEnd - firstAttemptEnd) * (attemptIndex - 1))
          / (levelCandidates.length - 1)
      const progressEnd = attemptIndex === 0
        ? firstAttemptEnd
        : firstAttemptEnd + ((detectionEnd - firstAttemptEnd) * attemptIndex)
          / (levelCandidates.length - 1)
      const candidate = await findForegroundAtLevel(
        pixels,
        levelIndex,
        data.readConcurrency,
        progressStart,
        progressEnd - progressStart,
        reportProgress,
      )
      if (candidate.patches.length > 0) {
        selection = candidate
        break
      }
    }
    if (!selection) {
      throw new Error(pixels.info.mpp
        ? 'No tissue foreground was found from the coarsest level through 5 µm/px.'
        : 'No tissue foreground was found at the coarsest level.')
    }
    reportProgress(detectionEnd)

    const levelIndex = selection.levelIndex
    const level = pixels.info.levels[levelIndex]!
    const { patchWidth, patchHeight, foreground: slideForeground, patches: foregroundPatches } = selection

    const sample = new Uint8Array(MAX_SAMPLE_PIXELS * 4)
    const foreground = new Uint8Array(MAX_SAMPLE_PIXELS)
    let offset = 0

    for (const [patchIndex, patch] of foregroundPatches.entries()) {
      const x = Math.max(0, Math.min(
        pixels.info.width - Math.ceil(patchWidth * level.downsample),
        Math.round(patch.x * level.downsample),
      ))
      const y = Math.max(0, Math.min(
        pixels.info.height - Math.ceil(patchHeight * level.downsample),
        Math.round(patch.y * level.downsample),
      ))
      const image = await pixels.readRegion({
        x,
        y,
        level: levelIndex,
        width: patchWidth,
        height: patchHeight,
      })
      sample.set(image.data, offset)
      for (let patchY = 0; patchY < patchHeight; patchY++) {
        const slideStart = (patch.y + patchY) * level.width + patch.x
        foreground.set(
          slideForeground.subarray(slideStart, slideStart + patchWidth),
          offset / 4 + patchY * patchWidth,
        )
      }
      offset += image.data.length
      reportProgress(0.9 + (patchIndex + 1) / foregroundPatches.length * 0.07)
    }

    const vectors = estimateStainVectors(
      sample.subarray(0, offset),
      foreground.subarray(0, offset / 4),
      data.stainCount,
      (progress) => reportProgress(0.97 + progress * 0.03),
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

async function findForegroundAtLevel(
  pixels: PixelClient,
  levelIndex: number,
  readConcurrency: number,
  progressStart: number,
  progressSpan: number,
  reportProgress: (progress: number) => void,
): Promise<ForegroundSelection> {
  const level = pixels.info.levels[levelIndex]
  if (!level) throw new Error('This slide has no readable pyramid levels.')
  const side = Math.max(
    1,
    Math.floor(Math.sqrt(Math.min(pixels.limits.maxRegionPixels, PATCH_SIZE * PATCH_SIZE))),
  )
  const patchWidth = Math.min(level.width, side)
  const patchHeight = Math.min(level.height, side)
  const image = await readWholeLevel(
    pixels,
    levelIndex,
    level.width,
    level.height,
    readConcurrency,
    (progress) => reportProgress(progressStart + progressSpan * progress * 0.15),
  )
  const mask = foregroundMask(
    image,
    level.width,
    level.height,
    (progress) => reportProgress(progressStart + progressSpan * (0.15 + progress * 0.66)),
  )
  const foreground = largestForegroundComponent(
    mask,
    level.width,
    level.height,
    (progress) => reportProgress(progressStart + progressSpan * (0.81 + progress * 0.12)),
  )
  const patches = selectForegroundPatches(
    foreground,
    level.width,
    level.height,
    patchWidth,
    patchHeight,
    PATCH_GRID,
    (progress) => reportProgress(progressStart + progressSpan * (0.93 + progress * 0.07)),
  )
  return { levelIndex, patchWidth, patchHeight, foreground, patches }
}

async function readWholeLevel(
  pixels: PixelClient,
  levelIndex: number,
  width: number,
  height: number,
  readConcurrency: number,
  onProgress?: (progress: number) => void,
): Promise<Uint8Array> {
  if (!Number.isInteger(readConcurrency) || readConcurrency < 1) {
    throw new RangeError('Pixel read concurrency must be a positive integer.')
  }
  const image = new Uint8Array(width * height * 4)
  const maxChunkWidth = Math.max(1, Math.floor(Math.sqrt(pixels.limits.maxRegionPixels)))
  const chunkWidth = Math.min(width, maxChunkWidth)
  const chunkHeight = Math.min(
    height,
    Math.max(1, Math.floor(pixels.limits.maxRegionPixels / chunkWidth)),
  )
  const level = pixels.info.levels[levelIndex]!
  const chunksAcross = Math.ceil(width / chunkWidth)
  const chunksDown = Math.ceil(height / chunkHeight)
  const totalChunks = chunksAcross * chunksDown
  let completedChunks = 0

  const readChunk = async (
    x: number,
    y: number,
    regionWidth: number,
    regionHeight: number,
  ): Promise<void> => {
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

  let pendingReads: Promise<void>[] = []
  const flushReads = async (): Promise<void> => {
    if (pendingReads.length === 0) return
    const batch = pendingReads
    await Promise.all(batch)
    completedChunks += batch.length
    pendingReads = []
    onProgress?.(completedChunks / totalChunks)
  }

  for (let y = 0; y < height; y += chunkHeight) {
    const regionHeight = Math.min(chunkHeight, height - y)
    for (let x = 0; x < width; x += chunkWidth) {
      const regionWidth = Math.min(chunkWidth, width - x)
      pendingReads.push(readChunk(x, y, regionWidth, regionHeight))
      if (pendingReads.length === readConcurrency) await flushReads()
    }
  }
  await flushReads()
  return image
}
