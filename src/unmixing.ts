export type StainVector = [number, number, number]

export interface StainVectors {
  stainA: StainVector
  stainB: StainVector
}

/**
 * Estimate the two stain directions by clustering OD chromaticities in the HSD plane.
 * The sample is bounded so this stays suitable for a worker on ordinary hardware.
 */
export function estimateStainVectors(rgba: ArrayLike<number>): StainVectors {
  const pixelCount = Math.floor(rgba.length / 4)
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
