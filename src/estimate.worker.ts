import { connectPixelPort, type PixelClient } from '@webtiles-viewer/plugin-api'
import {
  estimateStainVectors,
  foregroundLevelCandidates,
  foregroundMask,
  largestForegroundComponent,
  maskOutsidePolygon,
  type ImagePoint,
  type StainCount,
} from './unmixing'

interface EstimateRequest {
  port: MessagePort
  stainCount: StainCount
  region:
    | { kind: 'fov'; points: readonly ImagePoint[] }
    | { kind: 'auto' }
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<EstimateRequest>) => void) | null
  postMessage(message: unknown): void
}

interface RegionBounds {
  x: number
  y: number
  width: number
  height: number
}

declare const self: WorkerScope

const PATCH_GRID = 4
const PATCH_SIZE = 128
const MAX_SAMPLE_PATCHES = PATCH_GRID * PATCH_GRID
const MAX_SAMPLE_PIXELS = MAX_SAMPLE_PATCHES * PATCH_SIZE * PATCH_SIZE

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
    if (data.region.kind === 'fov') validateRegion(data.region.points)
    pixels = await connectPixelPort(data.port)
    const candidates = regionLevelCandidates(pixels)
    let vectors: ReturnType<typeof estimateStainVectors> | undefined
    let lastSampleError: unknown
    let remainingPatches = MAX_SAMPLE_PATCHES
    reportProgress(0)

    for (const [attemptIndex, levelIndex] of candidates.entries()) {
      if (remainingPatches === 0) break
      const patchBudget = Math.ceil(remainingPatches / (candidates.length - attemptIndex))
      const sample = await readRegionSample(
        pixels,
        levelIndex,
        data.region,
        patchBudget,
        (progress) => reportProgress(
          ((attemptIndex + progress) / candidates.length) * 0.8,
        ),
      )
      remainingPatches -= sample.patchesRead
      if (sample.foregroundCount === 0) continue
      try {
        vectors = estimateStainVectors(
          sample.rgba.subarray(0, sample.rgbaLength),
          sample.foreground.subarray(0, sample.foregroundLength),
          data.stainCount,
          (progress) => reportProgress(
            ((attemptIndex + 0.8 + progress * 0.2) / candidates.length) * 0.8,
          ),
        )
        break
      } catch (error) {
        if (!isInsufficientSampleError(error)) throw error
        lastSampleError = error
      }
    }

    if (!vectors) {
      if (lastSampleError) throw lastSampleError
      throw new Error(data.region.kind === 'auto'
        ? 'No tissue foreground was found on the slide.'
        : 'No usable pixels were found in the current field of view.')
    }
    reportProgress(0.99)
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

function regionLevelCandidates(pixels: PixelClient): number[] {
  const candidates = foregroundLevelCandidates(pixels.info.levels, pixels.info.mpp)
  const nextFiner = candidates.at(-1)! - 1
  if (nextFiner >= 0 && !candidates.includes(nextFiner)) candidates.push(nextFiner)
  if (!candidates.includes(0)) candidates.push(0)
  return candidates
}

function isInsufficientSampleError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message.startsWith('Not enough stained pixels were found')
    || error.message.startsWith('The sample does not contain')
    || error.message === 'A stain vector could not be estimated.'
}

async function readRegionSample(
  pixels: PixelClient,
  levelIndex: number,
  region: EstimateRequest['region'],
  patchBudget: number,
  onProgress: (progress: number) => void,
): Promise<{
  rgba: Uint8Array
  rgbaLength: number
  foreground: Uint8Array
  foregroundLength: number
  foregroundCount: number
  patchesRead: number
}> {
  const level = pixels.info.levels[levelIndex]
  if (!level) throw new Error('This slide has no readable pyramid levels.')
  const bounds = regionBoundsAtLevel(pixels, region, levelIndex)
  const maxPatchSide = Math.max(
    1,
    Math.floor(Math.sqrt(Math.min(pixels.limits.maxRegionPixels, PATCH_SIZE * PATCH_SIZE))),
  )
  const patchWidth = Math.min(bounds.width, maxPatchSide)
  const patchHeight = Math.min(bounds.height, maxPatchSide)
  const patches = selectRegionPatches(bounds, patchWidth, patchHeight, patchBudget)
  const rgba = new Uint8Array(MAX_SAMPLE_PIXELS * 4)
  const foreground = new Uint8Array(MAX_SAMPLE_PIXELS)
  let rgbaLength = 0
  let foregroundLength = 0
  let foregroundCount = 0

  for (const [index, patch] of patches.entries()) {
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
    const mask = region.kind === 'auto'
      ? foregroundMask(image.data, patchWidth, patchHeight)
      : new Uint8Array(patchWidth * patchHeight).fill(1)
    if (region.kind === 'fov') {
      maskOutsidePolygon(
        mask,
        patchWidth,
        patchHeight,
        region.points,
        { x: x / level.downsample, y: y / level.downsample },
        level.downsample,
      )
    }
    const component = region.kind === 'auto'
      ? largestForegroundComponent(mask, patchWidth, patchHeight)
      : mask
    const count = component.reduce((sum, pixel) => sum + pixel, 0)
    if (count > 0) {
      rgba.set(image.data, rgbaLength)
      foreground.set(component, foregroundLength)
      rgbaLength += image.data.length
      foregroundLength += component.length
      foregroundCount += count
    }
    onProgress((index + 1) / patches.length)
  }

  return {
    rgba,
    rgbaLength,
    foreground,
    foregroundLength,
    foregroundCount,
    patchesRead: patches.length,
  }
}

function regionBoundsAtLevel(
  pixels: PixelClient,
  region: EstimateRequest['region'],
  levelIndex: number,
): RegionBounds {
  const level = pixels.info.levels[levelIndex]
  if (!level) throw new Error('This slide has no readable pyramid levels.')
  if (region.kind === 'auto') {
    return { x: 0, y: 0, width: level.width, height: level.height }
  }
  const polygon = region.points
  const minX = Math.max(0, Math.min(...polygon.map(({ x }) => x)))
  const minY = Math.max(0, Math.min(...polygon.map(({ y }) => y)))
  const maxX = Math.min(pixels.info.width, Math.max(...polygon.map(({ x }) => x)))
  const maxY = Math.min(pixels.info.height, Math.max(...polygon.map(({ y }) => y)))
  const x = Math.max(0, Math.floor(minX / level.downsample))
  const y = Math.max(0, Math.floor(minY / level.downsample))
  const right = Math.min(level.width, Math.ceil(maxX / level.downsample))
  const bottom = Math.min(level.height, Math.ceil(maxY / level.downsample))
  if (right <= x || bottom <= y) {
    throw new Error('The selected region does not overlap the slide.')
  }
  return { x, y, width: right - x, height: bottom - y }
}

function selectRegionPatches(
  bounds: RegionBounds,
  patchWidth: number,
  patchHeight: number,
  limit: number,
): RegionBounds[] {
  const patches: RegionBounds[] = []
  const seen = new Set<string>()
  for (let gridY = 0; gridY < PATCH_GRID; gridY++) {
    const centerY = bounds.y + bounds.height * (gridY + 0.5) / PATCH_GRID
    const y = Math.max(
      bounds.y,
      Math.min(bounds.y + bounds.height - patchHeight, Math.round(centerY - patchHeight / 2)),
    )
    for (let gridX = 0; gridX < PATCH_GRID; gridX++) {
      const centerX = bounds.x + bounds.width * (gridX + 0.5) / PATCH_GRID
      const x = Math.max(
        bounds.x,
        Math.min(bounds.x + bounds.width - patchWidth, Math.round(centerX - patchWidth / 2)),
      )
      const key = `${x},${y}`
      if (seen.has(key)) continue
      seen.add(key)
      patches.push({ x, y, width: patchWidth, height: patchHeight })
    }
  }
  if (patches.length <= limit) return patches
  if (limit === 1) return [patches[Math.floor((patches.length - 1) / 2)]!]
  return Array.from({ length: limit }, (_, index) =>
    patches[Math.round((index * (patches.length - 1)) / (limit - 1))]!)
}

function validateRegion(polygon: readonly ImagePoint[]): void {
  if (!Array.isArray(polygon) || polygon.length < 3
    || polygon.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) {
    throw new RangeError('The selected region must be a valid polygon.')
  }
}
