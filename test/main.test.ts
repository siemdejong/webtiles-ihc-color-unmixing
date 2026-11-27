// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { createMockPluginContext, fireSessionOpen } from '@webtiles-viewer/plugin-api/testing'
import manifest from '../manifest.json'
import plugin from '../src/main'
import { estimateStainVectors, unmixPixels } from '../src/unmixing'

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

  it('offers original and both stain views, and releases commands on unload', async () => {
    const ctx = createMockPluginContext({
      manifest: { id: manifest.id },
      answers: { quickPick: (items) => items[0]?.value },
    })
    await plugin.onload(ctx)
    await fireSessionOpen(ctx)

    expect(ctx.mock.commands.map((command) => command.definition.name)).toEqual([
      'Estimate stain vectors',
      'Select stain view',
    ])
    await ctx.commands.execute(`${manifest.id}:select-view`)
    expect(ctx.mock.dialogs.filter((dialog) => dialog.kind === 'quickPick').map(
      (dialog) => dialog.items.map((item) => item.label),
    )).toEqual([['Original', 'Stain A', 'Stain B']])

    ctx.dispose()
    expect(ctx.mock.commands.every((command) => command.disposed)).toBe(true)
    expect(ctx.mock.errors).toEqual([])
  })
})
