// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { createMockPluginContext, fireSessionOpen } from '@webtiles-viewer/plugin-api/testing'
import manifest from '../manifest.json'
import plugin from '../src/main'
import {
  estimateStainVectors,
  foregroundMask,
  largestForegroundComponent,
  selectForegroundPatches,
  unmixPixels,
} from '../src/unmixing'

function stainedPixels(): Uint8ClampedArray {
  const rgba: number[] = []
  const stains = [
    { vector: [0.8, 0.65, 0.2], amount: [0.7, 0.9, 1.1, 1.4] },
    { vector: [0.2, 0.55, 0.9], amount: [0.7, 0.9, 1.1, 1.4] },
  ]
  for (const stain of stains) {
    for (const amount of stain.amount) {
      for (let repeat = 0; repeat < 8; repeat++) {
        rgba.push(
          Math.round(255 * Math.exp(-stain.vector[0]! * amount)),
          Math.round(255 * Math.exp(-stain.vector[1]! * amount)),
          Math.round(255 * Math.exp(-stain.vector[2]! * amount)),
          255,
        )
      }
    }
  }
  return new Uint8ClampedArray(rgba)
}

class ResultWorker extends EventTarget implements Worker {
  onerror: Worker['onerror'] = null
  onmessage: Worker['onmessage'] = null
  onmessageerror: Worker['onmessageerror'] = null

  constructor(private readonly vectors: { stainA: [number, number, number]; stainB: [number, number, number] }) {
    super()
  }

  postMessage(_message: unknown, _options?: StructuredSerializeOptions | Transferable[]): void {
    queueMicrotask(() => {
      this.dispatchEvent(new MessageEvent('message', { data: { type: 'result', vectors: this.vectors } }))
    })
  }

  terminate(): void {}
}

function resultWorker(vectors: { stainA: [number, number, number]; stainB: [number, number, number] }): Worker {
  return new ResultWorker(vectors)
}

describe('IHC color unmixing', () => {
  it('finds two distinct, normalized stain vectors from low-density variation', () => {
    const vectors = estimateStainVectors(stainedPixels())
    expect(Math.hypot(...vectors.stainA)).toBeCloseTo(1)
    expect(Math.hypot(...vectors.stainB)).toBeCloseTo(1)
    expect(Math.hypot(
      vectors.stainA[0] - vectors.stainB[0],
      vectors.stainA[1] - vectors.stainB[1],
      vectors.stainA[2] - vectors.stainB[2],
    )).toBeGreaterThan(0.08)
  })

  it('rejects samples without two distinguishable stains', () => {
    const singleStain = new Uint8ClampedArray(16 * 4)
    for (let offset = 0; offset < singleStain.length; offset += 4) {
      singleStain.set([80, 100, 180, 255], offset)
    }
    expect(() => estimateStainVectors(singleStain)).toThrow(/two distinguishable stain colors/)
  })

  it('finds tissue foreground while excluding the white slide background', () => {
    const width = 128
    const height = 128
    const image = new Uint8ClampedArray(width * height * 4)
    for (let offset = 0; offset < image.length; offset += 4) image.set([255, 255, 255, 255], offset)
    for (let y = 14; y < 114; y++) {
      for (let x = 14; x < 114; x++) {
        const offset = (y * width + x) * 4
        image.set([120, 70, 150, 255], offset)
      }
    }

    const mask = foregroundMask(image, width, height)

    expect(mask[64 * width + 64]).toBe(1)
    expect(mask[4 * width + 4]).toBe(0)
    expect(mask.reduce((sum, pixel) => sum + pixel, 0)).toBeGreaterThan(8_000)
  })

  it('estimates vectors from foreground pixels only', () => {
    const foreground = stainedPixels()
    const contaminated = new Uint8ClampedArray([...foreground, ...foreground])
    const mask = new Uint8Array(contaminated.length / 4)
    mask.fill(1, 0, foreground.length / 4)

    const expected = estimateStainVectors(foreground)
    const actual = estimateStainVectors(contaminated, mask)

    expect(actual).toEqual(expected)
  })

  it('selects patches only from cells with slide-wide foreground', () => {
    const width = 64
    const height = 64
    const mask = new Uint8Array(width * height)
    for (let y = 4; y < 12; y++) {
      for (let x = 36; x < 44; x++) mask[y * width + x] = 1
    }

    const patches = selectForegroundPatches(mask, width, height, 8, 8, 4)

    expect(patches).toHaveLength(1)
    const patch = patches[0]!
    let hasForeground = false
    for (let y = patch.y; y < patch.y + 8; y++) {
      for (let x = patch.x; x < patch.x + 8; x++) {
        if (mask[y * width + x] === 1) hasForeground = true
      }
    }
    expect(hasForeground).toBe(true)
  })

  it('keeps only the largest connected foreground component for sampling', () => {
    const width = 32
    const height = 32
    const mask = new Uint8Array(width * height)
    for (let y = 2; y < 12; y++) {
      for (let x = 2; x < 12; x++) mask[y * width + x] = 1
    }
    for (let y = 20; y < 24; y++) {
      for (let x = 20; x < 24; x++) mask[y * width + x] = 1
    }

    const largest = largestForegroundComponent(mask, width, height)

    expect(largest.reduce((sum, pixel) => sum + pixel, 0)).toBe(100)
    expect(largest[5 * width + 5]).toBe(1)
    expect(largest[21 * width + 21]).toBe(0)
  })

  it('reconstructs one stain while preserving transparent pixels', () => {
    const vectors = {
      stainA: [0.75, 0.6, 0.25] as [number, number, number],
      stainB: [0.2, 0.55, 0.8] as [number, number, number],
    }
    const hAmount = 0.8
    const stainBAmount = 0.6
    const mixed = vectors.stainA.map((component, index) =>
      component * hAmount + vectors.stainB[index]! * stainBAmount,
    )
    const rgba = new Uint8ClampedArray([
      ...mixed.map((density) => Math.round(255 * Math.exp(-density))),
      255,
      30, 60, 90, 0,
    ])
    const originalTransparentPixel = [...rgba.slice(4)]

    unmixPixels(rgba, vectors, 'stainB')

    expect([...rgba.slice(4)]).toEqual(originalTransparentPixel)
    const expectedStainB = vectors.stainB.map((component) => Math.round(255 * Math.exp(-component * stainBAmount)))
    for (const [index, expected] of expectedStainB.entries()) {
      expect(Math.abs(rgba[index]! - expected)).toBeLessThan(2)
    }
  })

  it('estimates and stores vectors from a stain button, and releases buttons on unload', async () => {
    const storedVectors: { stainA: [number, number, number]; stainB: [number, number, number] } = {
      stainA: [0.75, 0.6, 0.25],
      stainB: [0.2, 0.55, 0.8],
    }
    let workerCreations = 0
    const ctx = createMockPluginContext({
      manifest: { id: manifest.id },
      info: { slideKey: 'mock:slide' },
      answers: { quickPick: (items) => items[0]?.value },
      workers: {
        create: () => {
          workerCreations++
          return resultWorker(storedVectors)
        },
      },
    })
    await plugin.onload(ctx)
    const session = await fireSessionOpen(ctx)

    expect(ctx.mock.commands.map((command) => command.definition.name)).toEqual([
      'Estimate stain vectors',
      'Select stain view',
    ])
    expect(ctx.mock.buttons.map((button) => button.definition.title)).toEqual([
      'Show original',
      'Show Stain A',
      'Show Stain B',
    ])
    expect(ctx.mock.buttons.every((button) => button.slot === 'pane.toolbar')).toBe(true)

    ctx.mock.clickButton('show-original', session)
    expect(ctx.mock.buttons.find((button) => button.definition.id === 'show-original')
      ?.definition.isActive?.(session)).toBe(true)
    ctx.mock.clickButton('show-stain-a', session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.mock.tileFilters).toHaveLength(1)
    expect(session.mock.tileFilters[0]?.params).toEqual({ vectors: storedVectors, mode: 'stainA' })
    expect(ctx.mock.storage.slideData(session.info.slideKey)['stain-vectors'])
      .toEqual({ schemaVersion: 1, vectors: storedVectors })
    expect(workerCreations).toBe(1)
    expect(ctx.mock.buttons.find((button) => button.definition.id === 'show-stain-a')
      ?.definition.isActive?.(session)).toBe(true)
    ctx.mock.clickButton('show-stain-b', session)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.mock.tileFilters[0]?.params).toEqual({ vectors: storedVectors, mode: 'stainB' })
    expect(workerCreations).toBe(1)

    await ctx.commands.execute(`${manifest.id}:select-view`)
    expect(ctx.mock.dialogs.filter((dialog) => dialog.kind === 'quickPick').map(
      (dialog) => dialog.items.map((item) => item.label),
    )).toEqual([['Original', 'Stain A', 'Stain B']])

    ctx.dispose()
    expect(ctx.mock.commands.every((command) => command.disposed)).toBe(true)
    expect(ctx.mock.buttons.every((button) => button.disposed)).toBe(true)
    expect(ctx.mock.errors).toEqual([])
  })
})
