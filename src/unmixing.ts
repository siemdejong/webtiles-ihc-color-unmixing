export type StainVector = [number, number, number]

export interface StainVectors {
  stainA: StainVector
  stainB: StainVector
}

const CANNY_LOW_THRESHOLD = 10
const CANNY_HIGH_THRESHOLD = 50
const MORPHOLOGY_SIZE = 9
const MIN_BACKGROUND_HOLE_AREA = 10_000
const MIN_FOREGROUND_AREA = 1_600

export interface ForegroundPatch {
  x: number
  y: number
}

/**
 * Find tissue foreground using Canny edges and the morphology used by the
 * reference WSI background filter.
 */
export function foregroundMask(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
): Uint8Array {
  const pixelCount = width * height
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || rgba.length !== pixelCount * 4) {
    throw new RangeError('Foreground dimensions must match the RGBA image.')
  }

  const grayscale = new Uint8Array(pixelCount)
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    const offset = pixel * 4
    grayscale[pixel] = Math.round(
      rgba[offset]! * 0.299 + rgba[offset + 1]! * 0.587 + rgba[offset + 2]! * 0.114,
    )
  }

  const edgeMask = cannyEdges(grayscale, width, height)
  let mask = binaryMorphology(edgeMask, width, height, 'dilate')
  mask = binaryMorphology(mask, width, height, 'erode')
  fillSmallHoles(mask, width, height, MIN_BACKGROUND_HOLE_AREA)
  mask = binaryMorphology(mask, width, height, 'erode')
  mask = binaryMorphology(mask, width, height, 'dilate')
  removeSmallObjects(mask, width, height, MIN_FOREGROUND_AREA)

  for (let pixel = 0; pixel < pixelCount; pixel++) {
    if (rgba[pixel * 4 + 3]! < 128) mask[pixel] = 0
  }
  return mask
}

/** Keep only the largest 4-connected foreground component. */
export function largestForegroundComponent(
  mask: ArrayLike<number>,
  width: number,
  height: number,
): Uint8Array {
  if (mask.length !== width * height || width < 1 || height < 1) {
    throw new RangeError('Foreground mask dimensions must be valid.')
  }

  const visited = new Uint8Array(mask.length)
  const queue = new Int32Array(mask.length)
  let largestStart = -1
  let largestSize = 0

  for (let start = 0; start < mask.length; start++) {
    if (mask[start] === 0 || visited[start] === 1) continue

    let head = 0
    let tail = 0
    queue[tail++] = start
    visited[start] = 1
    while (head < tail) {
      const pixel = queue[head++]!
      const y = Math.floor(pixel / width)
      const neighbors = [pixel - width, pixel + width, pixel - 1, pixel + 1]
      for (const neighbor of neighbors) {
        if (neighbor < 0 || neighbor >= mask.length
          || (Math.abs(neighbor - pixel) === 1 && Math.floor(neighbor / width) !== y)
          || mask[neighbor] === 0 || visited[neighbor] === 1) continue
        visited[neighbor] = 1
        queue[tail++] = neighbor
      }
    }
    if (tail > largestSize) {
      largestStart = start
      largestSize = tail
    }
  }

  const largest = new Uint8Array(mask.length)
  if (largestStart < 0) return largest

  let head = 0
  let tail = 0
  queue[tail++] = largestStart
  largest[largestStart] = 1
  while (head < tail) {
    const pixel = queue[head++]!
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
): ForegroundPatch[] {
  if (mask.length !== width * height || patchWidth < 1 || patchWidth > width
    || patchHeight < 1 || patchHeight > height || gridSize < 1) {
    throw new RangeError('Foreground mask and patch dimensions must be valid.')
  }

  const patches: ForegroundPatch[] = []
  const seen = new Set<string>()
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
    }
  }
  return patches
}

function cannyEdges(grayscale: Uint8Array, width: number, height: number): Uint8Array {
  const pixelCount = width * height
  const gradientsX = new Float32Array(pixelCount)
  const gradientsY = new Float32Array(pixelCount)
  const magnitudes = new Float32Array(pixelCount)

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const topLeft = grayscale[(y - 1) * width + x - 1]!
      const top = grayscale[(y - 1) * width + x]!
      const topRight = grayscale[(y - 1) * width + x + 1]!
      const left = grayscale[y * width + x - 1]!
      const right = grayscale[y * width + x + 1]!
      const bottomLeft = grayscale[(y + 1) * width + x - 1]!
      const bottom = grayscale[(y + 1) * width + x]!
      const bottomRight = grayscale[(y + 1) * width + x + 1]!
      const pixel = y * width + x
      const gx = -topLeft + topRight - 2 * left + 2 * right - bottomLeft + bottomRight
      const gy = -topLeft - 2 * top - topRight + bottomLeft + 2 * bottom + bottomRight
      gradientsX[pixel] = gx
      gradientsY[pixel] = gy
      magnitudes[pixel] = Math.abs(gx) + Math.abs(gy)
    }
  }

  const weakEdges = new Uint8Array(pixelCount)
  const strongEdges = new Uint8Array(pixelCount)
  const stack = new Int32Array(pixelCount)
  let stackSize = 0

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const pixel = y * width + x
      const magnitude = magnitudes[pixel]!
      if (magnitude < CANNY_LOW_THRESHOLD) continue

      const angle = (Math.atan2(gradientsY[pixel]!, gradientsX[pixel]!) * 180) / Math.PI
      let before: number
      let after: number
      if (angle >= -22.5 && angle < 22.5) {
        before = pixel - 1
        after = pixel + 1
      } else if ((angle >= 22.5 && angle < 67.5) || (angle >= -157.5 && angle < -112.5)) {
        before = pixel - width + 1
        after = pixel + width - 1
      } else if ((angle >= 112.5 && angle < 157.5) || (angle >= -67.5 && angle < -22.5)) {
        before = pixel - width - 1
        after = pixel + width + 1
      } else if ((angle >= 67.5 && angle < 112.5) || (angle >= -112.5 && angle < -67.5)) {
        before = pixel - width
        after = pixel + width
      } else {
        before = pixel - 1
        after = pixel + 1
      }
      if (magnitude < magnitudes[before]! || magnitude < magnitudes[after]!) continue

      if (magnitude >= CANNY_HIGH_THRESHOLD) {
        strongEdges[pixel] = 1
        stack[stackSize++] = pixel
      } else {
        weakEdges[pixel] = 1
      }
    }
  }

  while (stackSize > 0) {
    const pixel = stack[--stackSize]!
    const y = Math.floor(pixel / width)
    const x = pixel - y * width
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue
        const neighbor = (y + dy) * width + x + dx
        if (weakEdges[neighbor] === 1 && strongEdges[neighbor] === 0) {
          weakEdges[neighbor] = 0
          strongEdges[neighbor] = 1
          stack[stackSize++] = neighbor
        }
      }
    }
  }
  return strongEdges
}

function binaryMorphology(
  source: Uint8Array,
  width: number,
  height: number,
  operation: 'dilate' | 'erode',
): Uint8Array {
  const result = new Uint8Array(source.length)
  const radius = Math.floor(MORPHOLOGY_SIZE / 2)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let value = operation === 'erode' ? 1 : 0
      for (let dy = -radius; dy <= radius && (operation === 'erode' ? value === 1 : value === 0); dy++) {
        const neighborY = y + dy
        if (neighborY < 0 || neighborY >= height) continue
        for (let dx = -radius; dx <= radius; dx++) {
          const neighborX = x + dx
          if (neighborX < 0 || neighborX >= width) continue
          const neighbor = source[neighborY * width + neighborX]!
          if (operation === 'dilate' && neighbor === 1) {
            value = 1
            break
          }
          if (operation === 'erode' && neighbor === 0) {
            value = 0
            break
          }
        }
      }
      result[y * width + x] = value
    }
  }
  return result
}

function fillSmallHoles(mask: Uint8Array, width: number, height: number, maxArea: number): void {
  const visited = new Uint8Array(mask.length)
  const queue = new Int32Array(mask.length)
  for (let start = 0; start < mask.length; start++) {
    if (mask[start] === 1 || visited[start] === 1) continue

    let head = 0
    let tail = 0
    let touchesBorder = false
    queue[tail++] = start
    visited[start] = 1
    while (head < tail) {
      const pixel = queue[head++]!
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
    }
    if (!touchesBorder && tail < maxArea) {
      for (let index = 0; index < tail; index++) mask[queue[index]!] = 1
    }
  }
}

function removeSmallObjects(mask: Uint8Array, width: number, height: number, minArea: number): void {
  const visited = new Uint8Array(mask.length)
  const queue = new Int32Array(mask.length)
  for (let start = 0; start < mask.length; start++) {
    if (mask[start] === 0 || visited[start] === 1) continue

    let head = 0
    let tail = 0
    queue[tail++] = start
    visited[start] = 1
    while (head < tail) {
      const pixel = queue[head++]!
      const y = Math.floor(pixel / width)
      const neighbors = [pixel - width, pixel + width, pixel - 1, pixel + 1]
      for (const neighbor of neighbors) {
        if (neighbor < 0 || neighbor >= mask.length
          || (Math.abs(neighbor - pixel) === 1 && Math.floor(neighbor / width) !== y)
          || mask[neighbor] === 0 || visited[neighbor] === 1) continue
        visited[neighbor] = 1
        queue[tail++] = neighbor
      }
    }
    if (tail < minArea) {
      for (let index = 0; index < tail; index++) mask[queue[index]!] = 0
    }
  }
}

/**
 * Estimate the two stain directions by clustering OD chromaticities in the HSD plane.
 * The sample is bounded so this stays suitable for a worker on ordinary hardware.
 */
export function estimateStainVectors(rgba: ArrayLike<number>, foreground?: ArrayLike<number>): StainVectors {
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
  let count = 0

  for (let pixel = 0; pixel < pixelCount; pixel += stride) {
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

  if (count < 6) throw new Error('Not enough stained pixels were found in the low-resolution sample.')

  let meanX = 0
  let meanY = 0
  for (let i = 0; i < count; i++) {
    meanX += xs[i]!
    meanY += ys[i]!
  }
  meanX /= count
  meanY /= count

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
  }

  let centerX0 = xs[first]!
  let centerY0 = ys[first]!
  let second = 0
  let secondDistance = -1
  for (let i = 0; i < count; i++) {
    const dx = xs[i]! - centerX0
    const dy = ys[i]! - centerY0
    const distance = dx * dx + dy * dy
    if (distance > secondDistance) {
      secondDistance = distance
      second = i
    }
  }
  let centerX1 = xs[second]!
  let centerY1 = ys[second]!

  if (secondDistance < 0.0036) {
    throw new Error('The sample does not contain two distinguishable stain colors.')
  }

  for (let iteration = 0; iteration < 8; iteration++) {
    let sumX0 = 0
    let sumY0 = 0
    let count0 = 0
    let sumX1 = 0
    let sumY1 = 0
    let count1 = 0

    for (let i = 0; i < count; i++) {
      const dx0 = xs[i]! - centerX0
      const dy0 = ys[i]! - centerY0
      const dx1 = xs[i]! - centerX1
      const dy1 = ys[i]! - centerY1
      if (dx0 * dx0 + dy0 * dy0 <= dx1 * dx1 + dy1 * dy1) {
        sumX0 += xs[i]!
        sumY0 += ys[i]!
        count0++
      } else {
        sumX1 += xs[i]!
        sumY1 += ys[i]!
        count1++
      }
    }

    if (count0 > 0) {
      centerX0 = sumX0 / count0
      centerY0 = sumY0 / count0
    }
    if (count1 > 0) {
      centerX1 = sumX1 / count1
      centerY1 = sumY1 / count1
    }
  }

  let red0 = 0
  let green0 = 0
  let blue0 = 0
  let count0 = 0
  let red1 = 0
  let green1 = 0
  let blue1 = 0
  let count1 = 0

  for (let i = 0; i < count; i++) {
    const dx0 = xs[i]! - centerX0
    const dy0 = ys[i]! - centerY0
    const dx1 = xs[i]! - centerX1
    const dy1 = ys[i]! - centerY1
    if (dx0 * dx0 + dy0 * dy0 <= dx1 * dx1 + dy1 * dy1) {
      red0 += reds[i]!
      green0 += greens[i]!
      blue0 += blues[i]!
      count0++
    } else {
      red1 += reds[i]!
      green1 += greens[i]!
      blue1 += blues[i]!
      count1++
    }
  }

  if (count0 < 3 || count1 < 3) {
    throw new Error('The sample does not contain enough pixels for both stain colors.')
  }

  const vector0 = [red0 / count0, green0 / count0, blue0 / count0]
  const vector1 = [red1 / count1, green1 / count1, blue1 / count1]
  const normalize = (vector: number[]): StainVector => {
    const length = Math.hypot(vector[0]!, vector[1]!, vector[2]!)
    return [vector[0]! / length, vector[1]! / length, vector[2]! / length]
  }
  const normalized0 = normalize(vector0)
  const normalized1 = normalize(vector1)
  const distance = Math.hypot(
    normalized0[0] - normalized1[0],
    normalized0[1] - normalized1[1],
    normalized0[2] - normalized1[2],
  )
  if (distance < 0.08) throw new Error('The sample does not contain two distinguishable stain colors.')

  const cluster0First = centerX0 < centerX1 || (centerX0 === centerX1 && centerY0 <= centerY1)
  return cluster0First
    ? { stainA: normalized0, stainB: normalized1 }
    : { stainA: normalized1, stainB: normalized0 }
}

/** Reconstruct one unmixed stain using the Beer–Lambert optical-density model. */
export function unmixPixels(
  rgba: Uint8ClampedArray,
  vectors: StainVectors,
  mode: 'stainA' | 'stainB',
): void {
  const a = vectors.stainA
  const b = vectors.stainB
  const aa = a[0] * a[0] + a[1] * a[1] + a[2] * a[2]
  const bb = b[0] * b[0] + b[1] * b[1] + b[2] * b[2]
  const ab = a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const determinant = aa * bb - ab * ab
  if (determinant < 1e-6) throw new Error('The estimated stain vectors cannot be separated.')

  const selected = mode === 'stainA' ? a : b
  for (let offset = 0; offset < rgba.length; offset += 4) {
    if (rgba[offset + 3] === 0) continue

    const red = -Math.log((rgba[offset]! + 1) / 256)
    const green = -Math.log((rgba[offset + 1]! + 1) / 256)
    const blue = -Math.log((rgba[offset + 2]! + 1) / 256)
    const aDot = a[0] * red + a[1] * green + a[2] * blue
    const bDot = b[0] * red + b[1] * green + b[2] * blue
    const aAmount = Math.max(0, (aDot * bb - bDot * ab) / determinant)
    const bAmount = Math.max(0, (bDot * aa - aDot * ab) / determinant)
    const amount = mode === 'stainA' ? aAmount : bAmount

    rgba[offset] = 255 * Math.exp(-selected[0] * amount)
    rgba[offset + 1] = 255 * Math.exp(-selected[1] * amount)
    rgba[offset + 2] = 255 * Math.exp(-selected[2] * amount)
  }
}
