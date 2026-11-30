export type StainVector = readonly [number, number, number]

export type StainCount = 2 | 3
export type StainVectors =
  | readonly [StainVector, StainVector]
  | readonly [StainVector, StainVector, StainVector]
export type StainSelection = 1 | 2 | 3 | 4 | 5 | 6 | 7
export interface ImagePoint {
  readonly x: number
  readonly y: number
}

const CANNY_LOW_THRESHOLD = 10
const CANNY_HIGH_THRESHOLD = 50
const MORPHOLOGY_SIZE = 9
const MAX_FOREGROUND_AREA = 1_600

export interface ForegroundPatch {
  x: number
  y: number
}

/** Exclude foreground pixels outside a polygon in level-0 image coordinates. */
export function maskOutsidePolygon(
  mask: Uint8Array,
  width: number,
  height: number,
  polygon: readonly ImagePoint[],
  origin: ImagePoint,
  downsample: number,
): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || mask.length !== width * height || polygon.length < 3
    || ![origin.x, origin.y, downsample, ...polygon.flatMap(({ x, y }) => [x, y])]
      .every(Number.isFinite)
    || downsample <= 0) {
    throw new RangeError('Polygon mask dimensions and coordinates must be valid.')
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!pointInPolygon(
        { x: (origin.x + x + 0.5) * downsample, y: (origin.y + y + 0.5) * downsample },
        polygon,
      )) {
        mask[y * width + x] = 0
      }
    }
  }
}

function pointInPolygon(point: ImagePoint, polygon: readonly ImagePoint[]): boolean {
  let inside = false
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const first = polygon[index]!
    const second = polygon[previous]!
    const cross = (point.x - first.x) * (second.y - first.y)
      - (point.y - first.y) * (second.x - first.x)
    const onSegment = Math.abs(cross) < 1e-8
      && point.x >= Math.min(first.x, second.x) && point.x <= Math.max(first.x, second.x)
      && point.y >= Math.min(first.y, second.y) && point.y <= Math.max(first.y, second.y)
    if (onSegment) return true
    if ((first.y > point.y) !== (second.y > point.y)
      && point.x < ((second.x - first.x) * (point.y - first.y)) / (second.y - first.y) + first.x) {
      inside = !inside
    }
  }
  return inside
}

/** Select the native pyramid level whose physical pixel size is closest to the target. */
export function selectLevelForTargetMpp(
  levels: readonly { readonly downsample: number }[],
  mpp: { readonly x: number; readonly y: number } | null,
  targetMpp = 5,
): number {
  if (levels.length === 0) throw new RangeError('The slide has no readable pyramid levels.')
  if (mpp === null) return levels.length - 1
  if (![mpp.x, mpp.y, targetMpp].every(Number.isFinite)
    || mpp.x <= 0 || mpp.y <= 0 || targetMpp <= 0) {
    throw new RangeError('Slide microns-per-pixel values must be positive.')
  }

  let closestIndex = 0
  let closestDistance = Infinity
  for (let index = 0; index < levels.length; index++) {
    const downsample = levels[index]!.downsample
    if (!Number.isFinite(downsample) || downsample <= 0) {
      throw new RangeError('Pyramid downsample values must be positive.')
    }
    const xDistance = Math.log((mpp.x * downsample) / targetMpp)
    const yDistance = Math.log((mpp.y * downsample) / targetMpp)
    const distance = Math.hypot(xDistance, yDistance)
    if (distance < closestDistance) {
      closestIndex = index
      closestDistance = distance
    }
  }
  return closestIndex
}

/** Order foreground detection from coarsest to the 5 µm/px limit. */
export function foregroundLevelCandidates(
  levels: readonly { readonly downsample: number }[],
  mpp: { readonly x: number; readonly y: number } | null,
  targetMpp = 5,
): number[] {
  const finestIndex = selectLevelForTargetMpp(levels, mpp, targetMpp)
  const candidates: number[] = []
  for (let index = levels.length - 1; index >= finestIndex; index--) {
    candidates.push(index)
  }
  return candidates
}

/**
 * Find tissue foreground using Canny edges and the morphology used by the
 * reference WSI background filter.
 */
export function foregroundMask(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  onProgress?: (progress: number) => void,
): Uint8Array {
  const pixelCount = width * height
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || rgba.length !== pixelCount * 4) {
    throw new RangeError('Foreground dimensions must match the RGBA image.')
  }

  let lastProgress = 0
  const reportProgress = (progress: number): void => {
    lastProgress = Math.max(lastProgress, Math.min(1, progress))
    onProgress?.(lastProgress)
  }
  const grayscale = new Uint8Array(pixelCount)
  const grayscaleProgressInterval = Math.max(1, Math.floor(height / 100))
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x
      const offset = pixel * 4
      grayscale[pixel] = Math.round(
        rgba[offset]! * 0.299 + rgba[offset + 1]! * 0.587 + rgba[offset + 2]! * 0.114,
      )
    }
    if (y % grayscaleProgressInterval === 0) reportProgress(0.05 * (y + 1) / height)
  }
  reportProgress(0.05)

  const edgeMask = cannyEdges(
    grayscale,
    width,
    height,
    borderBackgroundValue(grayscale, rgba, width, height),
    (progress) => reportProgress(0.05 + progress * 0.4),
  )
  let mask = binaryMorphology(
    edgeMask,
    width,
    height,
    'dilate',
    (progress) => reportProgress(0.45 + progress * 0.05),
  )
  mask = binaryMorphology(
    mask,
    width,
    height,
    'erode',
    (progress) => reportProgress(0.5 + progress * 0.05),
  )
  fillEnclosedHoles(
    mask,
    width,
    height,
    (progress) => reportProgress(0.55 + progress * 0.12),
  )
  mask = binaryMorphology(
    mask,
    width,
    height,
    'erode',
    (progress) => reportProgress(0.67 + progress * 0.05),
  )
  mask = binaryMorphology(
    mask,
    width,
    height,
    'dilate',
    (progress) => reportProgress(0.72 + progress * 0.05),
  )
  const minForegroundArea = Math.min(MAX_FOREGROUND_AREA, Math.max(16, Math.floor(pixelCount * 0.005)))
  removeSmallObjects(
    mask,
    width,
    height,
    minForegroundArea,
    (progress) => reportProgress(0.77 + progress * 0.18),
  )

  const alphaProgressInterval = Math.max(1, Math.floor(height / 100))
  for (let y = 0; y < height; y++) {
    const rowStart = y * width
    for (let x = 0; x < width; x++) {
      const pixel = rowStart + x
      if (rgba[pixel * 4 + 3]! < 128) mask[pixel] = 0
    }
    if (y % alphaProgressInterval === 0) {
      reportProgress(0.95 + 0.05 * (y + 1) / height)
    }
  }
  reportProgress(1)
  return mask
}

/** Keep only the largest 4-connected foreground component. */
export function largestForegroundComponent(
  mask: ArrayLike<number>,
  width: number,
  height: number,
  onProgress?: (progress: number) => void,
): Uint8Array {
  if (mask.length !== width * height || width < 1 || height < 1) {
    throw new RangeError('Foreground mask dimensions must be valid.')
  }

  const visited = new Uint8Array(mask.length)
  const queue = new Int32Array(mask.length)
  let largestStart = -1
  let largestSize = 0
  let processedForeground = 0
  const progressInterval = Math.max(1, Math.floor(mask.length / 100))
  let nextScanReport = 0
  let nextForegroundReport = progressInterval

  for (let start = 0; start < mask.length; start++) {
    if (start >= nextScanReport) {
      onProgress?.(0.7 * (start + processedForeground) / (2 * mask.length))
      nextScanReport += progressInterval
    }
    if (mask[start] === 0 || visited[start] === 1) continue

    let head = 0
    let tail = 0
    queue[tail++] = start
    visited[start] = 1
    while (head < tail) {
      const pixel = queue[head++]!
      processedForeground++
      const y = Math.floor(pixel / width)
      const neighbors = [pixel - width, pixel + width, pixel - 1, pixel + 1]
      for (const neighbor of neighbors) {
        if (neighbor < 0 || neighbor >= mask.length
          || (Math.abs(neighbor - pixel) === 1 && Math.floor(neighbor / width) !== y)
          || mask[neighbor] === 0 || visited[neighbor] === 1) continue
        visited[neighbor] = 1
        queue[tail++] = neighbor
      }
      if (processedForeground >= nextForegroundReport) {
        onProgress?.(0.7 * (start + processedForeground) / (2 * mask.length))
        nextForegroundReport += progressInterval
      }
    }
    if (tail > largestSize) {
      largestStart = start
      largestSize = tail
    }
  }
  onProgress?.(0.7)

  const largest = new Uint8Array(mask.length)
  if (largestStart < 0) {
    onProgress?.(1)
    return largest
  }

  let head = 0
  let tail = 0
  let nextLargestReport = progressInterval
  queue[tail++] = largestStart
  largest[largestStart] = 1
  while (head < tail) {
    const pixel = queue[head++]!
    if (head >= nextLargestReport) {
      onProgress?.(0.7 + 0.3 * head / largestSize)
      nextLargestReport += progressInterval
    }
    const y = Math.floor(pixel / width)
    const neighbors = [pixel - width, pixel + width, pixel - 1, pixel + 1]
    for (const neighbor of neighbors) {
      if (neighbor < 0 || neighbor >= mask.length
        || (Math.abs(neighbor - pixel) === 1 && Math.floor(neighbor / width) !== y)
        || mask[neighbor] === 0 || largest[neighbor] === 1) continue
      largest[neighbor] = 1
      queue[tail++] = neighbor
    }
  }
  onProgress?.(1)
  return largest
}

/** Select distributed patches only from cells containing slide-wide foreground. */
export function selectForegroundPatches(
  mask: ArrayLike<number>,
  width: number,
  height: number,
  patchWidth: number,
  patchHeight: number,
  gridSize: number,
  onProgress?: (progress: number) => void,
): ForegroundPatch[] {
  if (mask.length !== width * height || patchWidth < 1 || patchWidth > width
    || patchHeight < 1 || patchHeight > height || gridSize < 1) {
    throw new RangeError('Foreground mask and patch dimensions must be valid.')
  }

  const patches: ForegroundPatch[] = []
  const seen = new Set<string>()
  let completedCells = 0
  for (let gridY = 0; gridY < gridSize; gridY++) {
    const top = Math.floor((height * gridY) / gridSize)
    const bottom = Math.floor((height * (gridY + 1)) / gridSize)
    const centerY = (top + bottom) / 2
    for (let gridX = 0; gridX < gridSize; gridX++) {
      const left = Math.floor((width * gridX) / gridSize)
      const right = Math.floor((width * (gridX + 1)) / gridSize)
      const centerX = (left + right) / 2
      let foregroundX = -1
      let foregroundY = -1
      let nearestDistance = Infinity

      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          if (mask[y * width + x] === 0) continue
          const dx = x - centerX
          const dy = y - centerY
          const distance = dx * dx + dy * dy
          if (distance < nearestDistance) {
            nearestDistance = distance
            foregroundX = x
            foregroundY = y
          }
        }
      }

      if (foregroundX < 0) continue
      const x = Math.max(0, Math.min(width - patchWidth, foregroundX - Math.floor(patchWidth / 2)))
      const y = Math.max(0, Math.min(height - patchHeight, foregroundY - Math.floor(patchHeight / 2)))
      const key = `${x},${y}`
      if (!seen.has(key)) {
        seen.add(key)
        patches.push({ x, y })
      }
      completedCells++
      onProgress?.(completedCells / (gridSize * gridSize))
    }
  }
  onProgress?.(1)
  return patches
}

function borderBackgroundValue(
  grayscale: Uint8Array,
  rgba: ArrayLike<number>,
  width: number,
  height: number,
): number {
  const histogram = new Uint32Array(256)
  let count = 0
  const addBorderPixel = (pixel: number): void => {
    if (rgba[pixel * 4 + 3]! < 128) return
    histogram[grayscale[pixel]!] = histogram[grayscale[pixel]!]! + 1
    count++
  }

  for (let x = 0; x < width; x++) {
    addBorderPixel(x)
    if (height > 1) addBorderPixel((height - 1) * width + x)
  }
  for (let y = 1; y < height - 1; y++) {
    addBorderPixel(y * width)
    if (width > 1) addBorderPixel(y * width + width - 1)
  }

  if (count === 0) return 255
  const midpoint = Math.ceil(count / 2)
  let cumulative = 0
  for (let value = 0; value < histogram.length; value++) {
    cumulative += histogram[value]!
    if (cumulative >= midpoint) return value
  }
  return 255
}

function cannyEdges(
  grayscale: Uint8Array,
  width: number,
  height: number,
  borderValue: number,
  onProgress?: (progress: number) => void,
): Uint8Array {
  const paddedWidth = width + 2
  const paddedHeight = height + 2
  const padded = new Uint8Array(paddedWidth * paddedHeight)
  padded.fill(borderValue)
  for (let y = 0; y < height; y++) {
    padded.set(
      grayscale.subarray(y * width, (y + 1) * width),
      (y + 1) * paddedWidth + 1,
    )
  }
  const pixelCount = paddedWidth * paddedHeight
  const gradientsX = new Float32Array(pixelCount)
  const gradientsY = new Float32Array(pixelCount)
  const magnitudes = new Float32Array(pixelCount)

  const rowCount = paddedHeight - 2
  const rowProgressInterval = Math.max(1, Math.floor(rowCount / 100))
  for (let y = 1; y < paddedHeight - 1; y++) {
    for (let x = 1; x < paddedWidth - 1; x++) {
      const topLeft = padded[(y - 1) * paddedWidth + x - 1]!
      const top = padded[(y - 1) * paddedWidth + x]!
      const topRight = padded[(y - 1) * paddedWidth + x + 1]!
      const left = padded[y * paddedWidth + x - 1]!
      const right = padded[y * paddedWidth + x + 1]!
      const bottomLeft = padded[(y + 1) * paddedWidth + x - 1]!
      const bottom = padded[(y + 1) * paddedWidth + x]!
      const bottomRight = padded[(y + 1) * paddedWidth + x + 1]!
      const pixel = y * paddedWidth + x
      const gx = -topLeft + topRight - 2 * left + 2 * right - bottomLeft + bottomRight
      const gy = -topLeft - 2 * top - topRight + bottomLeft + 2 * bottom + bottomRight
      gradientsX[pixel] = gx
      gradientsY[pixel] = gy
      magnitudes[pixel] = Math.abs(gx) + Math.abs(gy)
    }
    if (y % rowProgressInterval === 0) onProgress?.(0.3 * y / rowCount)
  }
  onProgress?.(0.3)

  const weakEdges = new Uint8Array(pixelCount)
  const strongEdges = new Uint8Array(pixelCount)
  const stack = new Int32Array(pixelCount)
  let stackSize = 0
  let candidateCount = 0

  for (let y = 1; y < paddedHeight - 1; y++) {
    for (let x = 1; x < paddedWidth - 1; x++) {
      const pixel = y * paddedWidth + x
      const magnitude = magnitudes[pixel]!
      if (magnitude < CANNY_LOW_THRESHOLD) continue

      const angle = (Math.atan2(gradientsY[pixel]!, gradientsX[pixel]!) * 180) / Math.PI
      let before: number
      let after: number
      if (angle >= -22.5 && angle < 22.5) {
        before = pixel - 1
        after = pixel + 1
      } else if ((angle >= 22.5 && angle < 67.5) || (angle >= -157.5 && angle < -112.5)) {
        before = pixel - paddedWidth + 1
        after = pixel + paddedWidth - 1
      } else if ((angle >= 112.5 && angle < 157.5) || (angle >= -67.5 && angle < -22.5)) {
        before = pixel - paddedWidth - 1
        after = pixel + paddedWidth + 1
      } else if ((angle >= 67.5 && angle < 112.5) || (angle >= -112.5 && angle < -67.5)) {
        before = pixel - paddedWidth
        after = pixel + paddedWidth
      } else {
        before = pixel - 1
        after = pixel + 1
      }
      if (magnitude < magnitudes[before]! || magnitude < magnitudes[after]!) continue

      candidateCount++
      if (magnitude >= CANNY_HIGH_THRESHOLD) {
        strongEdges[pixel] = 1
        stack[stackSize++] = pixel
      } else {
        weakEdges[pixel] = 1
      }
    }
    if (y % rowProgressInterval === 0) {
      onProgress?.(0.3 + 0.3 * y / rowCount)
    }
  }
  onProgress?.(0.6)

  let processedEdges = 0
  const edgeProgressInterval = Math.max(1, Math.floor(candidateCount / 100))
  while (stackSize > 0) {
    const pixel = stack[--stackSize]!
    processedEdges++
    const y = Math.floor(pixel / paddedWidth)
    const x = pixel - y * paddedWidth
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue
        const neighbor = (y + dy) * paddedWidth + x + dx
        if (weakEdges[neighbor] === 1 && strongEdges[neighbor] === 0) {
          weakEdges[neighbor] = 0
          strongEdges[neighbor] = 1
          stack[stackSize++] = neighbor
        }
      }
    }
    if (processedEdges % edgeProgressInterval === 0) {
      onProgress?.(0.6 + 0.3 * Math.min(processedEdges / Math.max(1, candidateCount), 1))
    }
  }
  onProgress?.(0.9)
  const edges = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    edges.set(
      strongEdges.subarray((y + 1) * paddedWidth + 1, (y + 1) * paddedWidth + width + 1),
      y * width,
    )
    if (y % Math.max(1, Math.floor(height / 100)) === 0) {
      onProgress?.(0.9 + 0.1 * (y + 1) / height)
    }
  }
  onProgress?.(1)
  return edges
}

function binaryMorphology(
  source: Uint8Array,
  width: number,
  height: number,
  operation: 'dilate' | 'erode',
  onProgress?: (progress: number) => void,
): Uint8Array {
  const horizontal = new Uint8Array(source.length)
  const result = new Uint8Array(source.length)
  const radius = Math.floor(MORPHOLOGY_SIZE / 2)

  morphologyLinePass(
    source,
    horizontal,
    width,
    height,
    radius,
    operation,
    true,
    (progress) => onProgress?.(progress * 0.5),
  )
  morphologyLinePass(
    horizontal,
    result,
    width,
    height,
    radius,
    operation,
    false,
    (progress) => onProgress?.(0.5 + progress * 0.5),
  )
  return result
}

function morphologyLinePass(
  source: Uint8Array,
  result: Uint8Array,
  width: number,
  height: number,
  radius: number,
  operation: 'dilate' | 'erode',
  horizontal: boolean,
  onProgress?: (progress: number) => void,
): void {
  const lineLength = horizontal ? width : height
  const lineCount = horizontal ? height : width
  const stride = horizontal ? 1 : width
  const progressInterval = Math.max(1, Math.floor(lineCount / 100))

  for (let line = 0; line < lineCount; line++) {
    const lineStart = horizontal ? line * width : line
    let foregroundCount = 0
    const initialEnd = Math.min(radius, lineLength - 1)
    for (let position = 0; position <= initialEnd; position++) {
      foregroundCount += source[lineStart + position * stride]!
    }

    for (let position = 0; position < lineLength; position++) {
      const start = Math.max(0, position - radius)
      const end = Math.min(lineLength - 1, position + radius)
      const windowSize = end - start + 1
      const index = lineStart + position * stride
      if (operation === 'dilate') result[index] = foregroundCount > 0 ? 1 : 0
      else result[index] = foregroundCount === windowSize ? 1 : 0

      const leaving = position - radius
      if (leaving >= 0) foregroundCount -= source[lineStart + leaving * stride]!
      const entering = position + radius + 1
      if (entering < lineLength) foregroundCount += source[lineStart + entering * stride]!
    }
    if (line % progressInterval === 0) onProgress?.((line + 1) / lineCount)
  }
  onProgress?.(1)
}

function fillEnclosedHoles(
  mask: Uint8Array,
  width: number,
  height: number,
  onProgress?: (progress: number) => void,
): void {
  const visited = new Uint8Array(mask.length)
  const queue = new Int32Array(mask.length)
  let processedPixels = 0
  const progressInterval = Math.max(1, Math.floor(mask.length / 100))
  let nextScanReport = 0
  let nextPixelReport = progressInterval
  for (let start = 0; start < mask.length; start++) {
    if (start >= nextScanReport) {
      onProgress?.((start + processedPixels) / (2 * mask.length))
      nextScanReport += progressInterval
    }
    if (mask[start] === 1 || visited[start] === 1) continue

    let head = 0
    let tail = 0
    let touchesBorder = false
    queue[tail++] = start
    visited[start] = 1
    while (head < tail) {
      const pixel = queue[head++]!
      processedPixels++
      const y = Math.floor(pixel / width)
      const x = pixel - y * width
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesBorder = true
      const neighbors = [pixel - width, pixel + width, pixel - 1, pixel + 1]
      for (const neighbor of neighbors) {
        if (neighbor < 0 || neighbor >= mask.length
          || (Math.abs(neighbor - pixel) === 1 && Math.floor(neighbor / width) !== y)
          || mask[neighbor] === 1 || visited[neighbor] === 1) continue
        visited[neighbor] = 1
        queue[tail++] = neighbor
      }
      if (processedPixels >= nextPixelReport) {
        onProgress?.((start + processedPixels) / (2 * mask.length))
        nextPixelReport += progressInterval
      }
    }
    if (!touchesBorder) {
      for (let index = 0; index < tail; index++) mask[queue[index]!] = 1
    }
  }
  onProgress?.(1)
}

function removeSmallObjects(
  mask: Uint8Array,
  width: number,
  height: number,
  minArea: number,
  onProgress?: (progress: number) => void,
): void {
  const visited = new Uint8Array(mask.length)
  const queue = new Int32Array(mask.length)
  let processedPixels = 0
  const progressInterval = Math.max(1, Math.floor(mask.length / 100))
  let nextScanReport = 0
  let nextPixelReport = progressInterval
  for (let start = 0; start < mask.length; start++) {
    if (start >= nextScanReport) {
      onProgress?.((start + processedPixels) / (2 * mask.length))
      nextScanReport += progressInterval
    }
    if (mask[start] === 0 || visited[start] === 1) continue

    let head = 0
    let tail = 0
    queue[tail++] = start
    visited[start] = 1
    while (head < tail) {
      const pixel = queue[head++]!
      processedPixels++
      const y = Math.floor(pixel / width)
      const neighbors = [pixel - width, pixel + width, pixel - 1, pixel + 1]
      for (const neighbor of neighbors) {
        if (neighbor < 0 || neighbor >= mask.length
          || (Math.abs(neighbor - pixel) === 1 && Math.floor(neighbor / width) !== y)
          || mask[neighbor] === 0 || visited[neighbor] === 1) continue
        visited[neighbor] = 1
        queue[tail++] = neighbor
      }
      if (processedPixels >= nextPixelReport) {
        onProgress?.((start + processedPixels) / (2 * mask.length))
        nextPixelReport += progressInterval
      }
    }
    if (tail < minArea) {
      for (let index = 0; index < tail; index++) mask[queue[index]!] = 0
    }
  }
  onProgress?.(1)
}

/**
 * Estimate stain directions by clustering OD chromaticities in the HSD plane.
 * The sample is bounded so this stays suitable for a worker on ordinary hardware.
 */
export function estimateStainVectors(
  rgba: ArrayLike<number>,
  foreground?: ArrayLike<number>,
  stainCount: StainCount = 2,
  onProgress?: (progress: number) => void,
): StainVectors {
  if (stainCount !== 2 && stainCount !== 3) {
    throw new RangeError('The stain count must be two or three.')
  }
  const pixelCount = Math.floor(rgba.length / 4)
  if (foreground && foreground.length !== pixelCount) {
    throw new RangeError('Foreground mask dimensions must match the RGBA image.')
  }
  const stride = Math.max(1, Math.ceil(pixelCount / 100_000))
  const capacity = Math.min(100_000, Math.ceil(pixelCount / stride))
  const xs = new Float32Array(capacity)
  const ys = new Float32Array(capacity)
  const reds = new Float32Array(capacity)
  const greens = new Float32Array(capacity)
  const blues = new Float32Array(capacity)
  const rootThree = Math.sqrt(3)
  const progressInterval = Math.max(1, Math.floor(capacity / 100))
  let count = 0

  for (let pixel = 0; pixel < pixelCount; pixel += stride) {
    if (pixel % (stride * progressInterval) === 0) {
      onProgress?.(0.2 * pixel / pixelCount)
    }
    const offset = pixel * 4
    if (foreground && foreground[pixel] === 0) continue
    if (rgba[offset + 3]! < 128) continue

    const red = -Math.log((rgba[offset]! + 1) / 256)
    const green = -Math.log((rgba[offset + 1]! + 1) / 256)
    const blue = -Math.log((rgba[offset + 2]! + 1) / 256)
    const density = red + green + blue
    if (density < 0.18) continue

    xs[count] = (2 * red - green - blue) / density
    ys[count] = (rootThree * (green - blue)) / density
    reds[count] = red
    greens[count] = green
    blues[count] = blue
    count++
  }
  onProgress?.(0.2)

  if (count < stainCount * 3) {
    const countLabel = stainCount === 2 ? 'two' : 'three'
    throw new Error(`Not enough stained pixels were found to estimate ${countLabel} stains.`)
  }

  let meanX = 0
  let meanY = 0
  for (let i = 0; i < count; i++) {
    meanX += xs[i]!
    meanY += ys[i]!
    if (i % progressInterval === 0) {
      onProgress?.(0.2 + 0.05 * i / count)
    }
  }
  meanX /= count
  meanY /= count

  const centers: { x: number; y: number }[] = []
  let first = 0
  let firstDistance = -1
  for (let i = 0; i < count; i++) {
    const dx = xs[i]! - meanX
    const dy = ys[i]! - meanY
    const distance = dx * dx + dy * dy
    if (distance > firstDistance) {
      firstDistance = distance
      first = i
    }
    if (i % progressInterval === 0) {
      onProgress?.(0.25 + 0.05 * i / count)
    }
  }
  centers.push({ x: xs[first]!, y: ys[first]! })

  while (centers.length < stainCount) {
    let next = -1
    let nextDistance = -1
    for (let i = 0; i < count; i++) {
      let nearestDistance = Infinity
      for (const center of centers) {
        const dx = xs[i]! - center.x
        const dy = ys[i]! - center.y
        nearestDistance = Math.min(nearestDistance, dx * dx + dy * dy)
      }
      if (nearestDistance > nextDistance) {
        nextDistance = nearestDistance
        next = i
      }
      if (i % progressInterval === 0) {
        onProgress?.(0.3 + 0.1 * (centers.length - 1 + i / count) / (stainCount - 1))
      }
    }
    if (next < 0 || nextDistance < 0.0036) {
      const countLabel = stainCount === 2 ? 'two' : 'three'
      throw new Error(`The sample does not contain ${countLabel} distinguishable stain colors.`)
    }
    centers.push({ x: xs[next]!, y: ys[next]! })
  }

  for (let iteration = 0; iteration < 12; iteration++) {
    const sumsX = new Float64Array(stainCount)
    const sumsY = new Float64Array(stainCount)
    const clusterCounts = new Uint32Array(stainCount)
    for (let i = 0; i < count; i++) {
      let nearest = 0
      let nearestDistance = Infinity
      for (let stain = 0; stain < stainCount; stain++) {
        const dx = xs[i]! - centers[stain]!.x
        const dy = ys[i]! - centers[stain]!.y
        const distance = dx * dx + dy * dy
        if (distance < nearestDistance) {
          nearestDistance = distance
          nearest = stain
        }
      }
      sumsX[nearest] = sumsX[nearest]! + xs[i]!
      sumsY[nearest] = sumsY[nearest]! + ys[i]!
      clusterCounts[nearest] = clusterCounts[nearest]! + 1
    }

    for (let stain = 0; stain < stainCount; stain++) {
      if (clusterCounts[stain]! > 0) {
        centers[stain] = {
          x: sumsX[stain]! / clusterCounts[stain]!,
          y: sumsY[stain]! / clusterCounts[stain]!,
        }
      }
      onProgress?.(0.4 + 0.5 * (iteration + 1) / 12)
    }
  }

  const sumsRed = new Float64Array(stainCount)
  const sumsGreen = new Float64Array(stainCount)
  const sumsBlue = new Float64Array(stainCount)
  const clusterCounts = new Uint32Array(stainCount)
  for (let i = 0; i < count; i++) {
    let stain = 0
    let nearestDistance = Infinity
    for (let candidate = 0; candidate < stainCount; candidate++) {
      const dx = xs[i]! - centers[candidate]!.x
      const dy = ys[i]! - centers[candidate]!.y
      const distance = dx * dx + dy * dy
      if (distance < nearestDistance) {
        nearestDistance = distance
        stain = candidate
      }
    }
    sumsRed[stain] = sumsRed[stain]! + reds[i]!
    sumsGreen[stain] = sumsGreen[stain]! + greens[i]!
    sumsBlue[stain] = sumsBlue[stain]! + blues[i]!
    clusterCounts[stain] = clusterCounts[stain]! + 1
    if (i % progressInterval === 0) {
      onProgress?.(0.9 + 0.09 * i / count)
    }
  }

  const vectors: { center: { x: number; y: number }; vector: StainVector }[] = []
  const normalize = (vector: number[]): StainVector => {
    const length = Math.hypot(vector[0]!, vector[1]!, vector[2]!)
    if (length === 0) throw new Error('A stain vector could not be estimated.')
    return [vector[0]! / length, vector[1]! / length, vector[2]! / length]
  }
  for (let stain = 0; stain < stainCount; stain++) {
    if (clusterCounts[stain]! < 3) {
      throw new Error(`The sample does not contain enough pixels for all ${stainCount} stains.`)
    }
    vectors.push({
      center: centers[stain]!,
      vector: normalize([
        sumsRed[stain]! / clusterCounts[stain]!,
        sumsGreen[stain]! / clusterCounts[stain]!,
        sumsBlue[stain]! / clusterCounts[stain]!,
      ]),
    })
  }

  vectors.sort((left, right) =>
    left.center.x - right.center.x || left.center.y - right.center.y)
  for (let firstStain = 0; firstStain < vectors.length; firstStain++) {
    for (let secondStain = firstStain + 1; secondStain < vectors.length; secondStain++) {
      const firstVector = vectors[firstStain]!.vector
      const secondVector = vectors[secondStain]!.vector
      const distance = Math.hypot(
        firstVector[0] - secondVector[0],
        firstVector[1] - secondVector[1],
        firstVector[2] - secondVector[2],
      )
      if (distance < 0.08) {
        const countLabel = stainCount === 2 ? 'two' : 'three'
        throw new Error(`The sample does not contain ${countLabel} distinguishable stain colors.`)
      }
    }
  }

  if (stainCount === 2) {
    onProgress?.(1)
    return [vectors[0]!.vector, vectors[1]!.vector]
  }
  onProgress?.(1)
  return [vectors[0]!.vector, vectors[1]!.vector, vectors[2]!.vector]
}

/** Reconstruct the selected stains using the Beer–Lambert optical-density model. */
export function unmixPixels(
  rgba: Uint8ClampedArray,
  vectors: StainVectors,
  selection: StainSelection,
): void {
  const stainCount = vectors.length
  if (!Number.isInteger(selection) || selection < 1 || selection >= 1 << stainCount) {
    throw new Error('The selected stains were not estimated.')
  }

  const gram = Array.from({ length: stainCount }, (_, row) =>
    Array.from({ length: stainCount }, (_, column) =>
      vectors[row]![0] * vectors[column]![0]
      + vectors[row]![1] * vectors[column]![1]
      + vectors[row]![2] * vectors[column]![2]))
  const augmented = gram.map((row, index) => [
    ...row,
    ...Array.from({ length: stainCount }, (_, column) => Number(index === column)),
  ])
  for (let column = 0; column < stainCount; column++) {
    let pivot = column
    for (let row = column + 1; row < stainCount; row++) {
      if (Math.abs(augmented[row]![column]!) > Math.abs(augmented[pivot]![column]!)) pivot = row
    }
    if (Math.abs(augmented[pivot]![column]!) < 1e-5) {
      throw new Error('The estimated stain vectors cannot be separated.')
    }
    const pivotRow = augmented[pivot]!
    augmented[pivot] = augmented[column]!
    augmented[column] = pivotRow
    const divisor = augmented[column]![column]!
    for (let entry = 0; entry < stainCount * 2; entry++) {
      augmented[column]![entry] = augmented[column]![entry]! / divisor
    }
    for (let row = 0; row < stainCount; row++) {
      if (row === column) continue
      const factor = augmented[row]![column]!
      for (let entry = 0; entry < stainCount * 2; entry++) {
        augmented[row]![entry] = augmented[row]![entry]!
          - factor * augmented[column]![entry]!
      }
    }
  }

  for (let offset = 0; offset < rgba.length; offset += 4) {
    if (rgba[offset + 3] === 0) continue

    const red = -Math.log((rgba[offset]! + 1) / 256)
    const green = -Math.log((rgba[offset + 1]! + 1) / 256)
    const blue = -Math.log((rgba[offset + 2]! + 1) / 256)
    let densityRed = 0
    let densityGreen = 0
    let densityBlue = 0
    for (let stain = 0; stain < stainCount; stain++) {
      let amount = 0
      for (let other = 0; other < stainCount; other++) {
        const vector = vectors[other]!
        const dot = vector[0] * red + vector[1] * green + vector[2] * blue
        amount += augmented[stain]![stainCount + other]! * dot
      }
      if (selection & (1 << stain)) {
        const nonNegativeAmount = Math.max(0, amount)
        densityRed += vectors[stain]![0] * nonNegativeAmount
        densityGreen += vectors[stain]![1] * nonNegativeAmount
        densityBlue += vectors[stain]![2] * nonNegativeAmount
      }
    }

    rgba[offset] = 255 * Math.exp(-densityRed)
    rgba[offset + 1] = 255 * Math.exp(-densityGreen)
    rgba[offset + 2] = 255 * Math.exp(-densityBlue)
  }
}
