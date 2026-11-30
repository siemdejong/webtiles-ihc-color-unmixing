// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { createMockPluginContext, fireSessionOpen } from '@webtiles-viewer/plugin-api/testing'
import manifest from '../manifest.json'
import plugin from '../src/main'
import {
  estimateStainVectors,
  foregroundLevelCandidates,
  foregroundMask,
  largestForegroundComponent,
  maskOutsidePolygon,
  selectForegroundPatches,
  selectLevelForTargetMpp,
  unmixPixels,
  type StainVectors,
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

function threeStainedPixels(): Uint8ClampedArray {
  const rgba: number[] = []
  const stains = [
    { vector: [0.8, 0.5, 0.2], amount: [0.7, 0.9, 1.1, 1.4] },
    { vector: [0.2, 0.7, 0.6], amount: [0.7, 0.9, 1.1, 1.4] },
    { vector: [0.1, 0.2, 0.97], amount: [0.7, 0.9, 1.1, 1.4] },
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

  constructor(
    private readonly vectors: StainVectors,
    private readonly resultGate?: Promise<void>,
    private readonly progress?: number,
  ) {
    super()
  }

  readonly postedMessages: unknown[] = []

  postMessage(message: unknown, _options?: StructuredSerializeOptions | Transferable[]): void {
    this.postedMessages.push(message)
    if (this.progress !== undefined) {
      this.dispatchEvent(new MessageEvent('message', {
        data: { type: 'progress', progress: this.progress },
      }))
    }
    const respond = () => {
      this.dispatchEvent(new MessageEvent('message', { data: { type: 'result', vectors: this.vectors } }))
    }
    if (this.resultGate) void this.resultGate.then(respond)
    else queueMicrotask(respond)
  }

  terminate(): void {}
}

function resultWorker(
  vectors: StainVectors,
  resultGate?: Promise<void>,
  progress?: number,
): ResultWorker {
  return new ResultWorker(vectors, resultGate, progress)
}

function toolbarButton(toolbar: HTMLElement, control: string): HTMLButtonElement {
  const button = toolbar.querySelector<HTMLButtonElement>(`[data-wt-control="${control}"]`)
  if (!button) throw new Error(`Missing toolbar control "${control}".`)
  return button
}

describe('IHC color unmixing', () => {
  it('finds two distinct, normalized stain vectors from low-density variation', () => {
    const progress: number[] = []
    const vectors = estimateStainVectors(stainedPixels(), undefined, 2, (value) => progress.push(value))
    expect(vectors).toHaveLength(2)
    expect(Math.hypot(...vectors[0])).toBeCloseTo(1)
    expect(Math.hypot(...vectors[1])).toBeCloseTo(1)
    expect(Math.hypot(
      vectors[0][0] - vectors[1][0],
      vectors[0][1] - vectors[1][1],
      vectors[0][2] - vectors[1][2],
    )).toBeGreaterThan(0.08)
    expect(progress.at(-1)).toBe(1)
    expect(progress.every((value, index) => index === 0 || value >= progress[index - 1]!)).toBe(true)
  })

  it('estimates three distinct normalized stain vectors', () => {
    const vectors = estimateStainVectors(threeStainedPixels(), undefined, 3)
    expect(vectors).toHaveLength(3)
    for (const vector of vectors) expect(Math.hypot(...vector)).toBeCloseTo(1)
    for (let first = 0; first < vectors.length; first++) {
      for (let second = first + 1; second < vectors.length; second++) {
        expect(Math.hypot(
          vectors[first]![0] - vectors[second]![0],
          vectors[first]![1] - vectors[second]![1],
          vectors[first]![2] - vectors[second]![2],
        )).toBeGreaterThan(0.08)
      }
    }
  })

  it('rejects samples without the requested number of distinguishable stains', () => {
    const singleStain = new Uint8ClampedArray(16 * 4)
    for (let offset = 0; offset < singleStain.length; offset += 4) {
      singleStain.set([80, 100, 180, 255], offset)
    }
    expect(() => estimateStainVectors(singleStain)).toThrow(/two distinguishable stain colors/)
    expect(() => estimateStainVectors(stainedPixels(), undefined, 3))
      .toThrow(/three distinguishable stain colors/)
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

  it('finds large light-pink tissue regions on a white background', () => {
    const width = 192
    const height = 192
    const image = new Uint8ClampedArray(width * height * 4)
    for (let offset = 0; offset < image.length; offset += 4) image.set([255, 255, 255, 255], offset)
    for (let y = 16; y < 176; y++) {
      for (let x = 16; x < 176; x++) {
        image.set([255, 225, 235, 255], (y * width + x) * 4)
      }
    }

    const mask = foregroundMask(image, width, height)

    expect(mask[96 * width + 96]).toBe(1)
    expect(mask[4 * width + 4]).toBe(0)
  })

  it('detects pale-pink tissue when grayscale edge contrast is subtle', () => {
    const width = 96
    const height = 96
    const image = new Uint8ClampedArray(width * height * 4)
    for (let offset = 0; offset < image.length; offset += 4) image.set([255, 255, 255, 255], offset)
    for (let y = 16; y < 80; y++) {
      for (let x = 16; x < 80; x++) {
        image.set([255, 240, 245, 255], (y * width + x) * 4)
      }
    }

    const progress: number[] = []
    const mask = foregroundMask(image, width, height, (value) => progress.push(value))

    expect(mask[48 * width + 48]).toBe(1)
    expect(mask[4 * width + 4]).toBe(0)
    expect(progress.at(-1)).toBe(1)
    expect(progress.every((value, index) => index === 0 || value >= progress[index - 1]!)).toBe(true)
  })

  it('detects pale-pink tissue with a rounded boundary', () => {
    const width = 128
    const height = 128
    const image = new Uint8ClampedArray(width * height * 4)
    for (let offset = 0; offset < image.length; offset += 4) image.set([255, 255, 255, 255], offset)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if ((x - 64) ** 2 + (y - 64) ** 2 > 42 ** 2) continue
        image.set([255, 240, 245, 255], (y * width + x) * 4)
      }
    }

    const mask = foregroundMask(image, width, height)

    expect(mask[64 * width + 64]).toBe(1)
  })

  it('detects foreground that reaches the thumbnail edge', () => {
    const width = 192
    const height = 192
    const image = new Uint8ClampedArray(width * height * 4)
    for (let offset = 0; offset < image.length; offset += 4) image.set([255, 255, 255, 255], offset)
    for (let y = 24; y < 168; y++) {
      for (let x = 0; x < 96; x++) {
        image.set([255, 225, 235, 255], (y * width + x) * 4)
      }
    }

    const mask = foregroundMask(image, width, height)

    expect(mask[96 * width + 48]).toBe(1)
  })

  it('does not discard tissue solely because the thumbnail has fewer than 1,600 pixels', () => {
    const width = 96
    const height = 96
    const image = new Uint8ClampedArray(width * height * 4)
    for (let offset = 0; offset < image.length; offset += 4) image.set([255, 255, 255, 255], offset)
    for (let y = 36; y < 60; y++) {
      for (let x = 36; x < 60; x++) {
        image.set([255, 225, 235, 255], (y * width + x) * 4)
      }
    }

    const mask = foregroundMask(image, width, height)

    expect(mask[48 * width + 48]).toBe(1)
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

  it('masks polygon pixels outside the selected image-space region', () => {
    const mask = new Uint8Array(4 * 4)
    mask.fill(1)

    maskOutsidePolygon(
      mask,
      4,
      4,
      [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 3 }, { x: 1, y: 3 }],
      { x: 0, y: 0 },
      1,
    )

    expect(mask.reduce((sum, value) => sum + value, 0)).toBe(4)
    expect(mask[1 * 4 + 1]).toBe(1)
    expect(mask[0]).toBe(0)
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

  it('selects the pyramid level closest to 5 microns per pixel', () => {
    const levels = [1, 2, 4, 8, 16, 32].map((downsample) => ({ downsample }))

    expect(selectLevelForTargetMpp(levels, { x: 0.25, y: 0.25 })).toBe(4)
  })

  it('uses the coarsest pyramid level when MPP metadata is unavailable', () => {
    const levels = [1, 2, 4, 8].map((downsample) => ({ downsample }))

    expect(selectLevelForTargetMpp(levels, null)).toBe(3)
  })

  it('tries foreground detection from coarsest through the 5 µm/px limit', () => {
    const levels = [1, 2, 4, 8, 16, 32].map((downsample) => ({ downsample }))

    expect(foregroundLevelCandidates(levels, { x: 0.25, y: 0.25 })).toEqual([5, 4])
    expect(foregroundLevelCandidates(levels, null)).toEqual([5])
  })

  it('reconstructs one stain while preserving transparent pixels', () => {
    const vectors = [
      [0.75, 0.6, 0.25],
      [0.2, 0.55, 0.8],
    ] as const
    const hAmount = 0.8
    const stainBAmount = 0.6
    const mixed = vectors[0].map((component, index) =>
      component * hAmount + vectors[1][index]! * stainBAmount,
    )
    const rgba = new Uint8ClampedArray([
      ...mixed.map((density) => Math.round(255 * Math.exp(-density))),
      255,
      30, 60, 90, 0,
    ])
    const originalTransparentPixel = [...rgba.slice(4)]

    unmixPixels(rgba, vectors, 2)

    expect([...rgba.slice(4)]).toEqual(originalTransparentPixel)
    const expectedStainB = vectors[1].map((component) => Math.round(255 * Math.exp(-component * stainBAmount)))
    for (const [index, expected] of expectedStainB.entries()) {
      expect(Math.abs(rgba[index]! - expected)).toBeLessThan(2)
    }
  })

  it('reconstructs selected pairs and all three stains', () => {
    const vectors = [
      [0.8, 0.5, 0.2],
      [0.2, 0.7, 0.6],
      [0.1, 0.2, 0.97],
    ] as const
    const amounts = [0.5, 0.7, 0.9]
    const mixed = [0, 1, 2].map((channel) =>
      vectors.reduce((sum, vector, index) => sum + vector[channel]! * amounts[index]!, 0))
    const rgb = mixed.map((density) => Math.round(255 * Math.exp(-density)))
    const pair = new Uint8ClampedArray([...rgb, 255])
    const all = new Uint8ClampedArray([...rgb, 255])

    unmixPixels(pair, vectors, 5)
    unmixPixels(all, vectors, 7)

    const expectedPair = [0, 1, 2].map((channel) => Math.round(255 * Math.exp(
      -vectors[0][channel]! * amounts[0]! - vectors[2][channel]! * amounts[2]!,
    )))
    expect([...pair.slice(0, 3)].every((value, index) =>
      Math.abs(value - expectedPair[index]!) < 3)).toBe(true)
    expect([...all.slice(0, 3)].every((value, index) =>
      Math.abs(value - rgb[index]!) < 3)).toBe(true)
  })

  it('lets the user choose three stains and toggle combinations or all stains', async () => {
    const threeVectors = [
      [0.8, 0.5, 0.2],
      [0.2, 0.7, 0.6],
      [0.1, 0.2, 0.97],
    ] as const
    let workerCreations = 0
    const ctx = createMockPluginContext({
      manifest: { id: manifest.id },
      info: { slideKey: 'mock:three-stain-slide' },
      answers: {
        quickPick: (items) => items[0]?.value === 2 ? items[1]?.value : items[0]?.value,
      },
      workers: {
        create: () => {
          workerCreations++
          return resultWorker(threeVectors)
        },
      },
    })
    await plugin.onload(ctx)
    const session = await fireSessionOpen(ctx)
    const toolbar = document.createElement('div')
    const mountedToolbar = ctx.mock.mountSlot('pane.toolbar', toolbar, session)

    expect(toolbarButton(toolbar, 'stain-count').textContent).toBe('2 stains')
    expect(toolbarButton(toolbar, 'stain-count').getAttribute('aria-label')).toBe('Switch to 3-stain mode')
    expect(toolbarButton(toolbar, 'stain-a').textContent).toBe('Stain A')
    expect(toolbarButton(toolbar, 'stain-a').getAttribute('aria-label')).toBe('Show only Stain A')
    expect(toolbarButton(toolbar, 'stain-c').hidden).toBe(true)
    toolbarButton(toolbar, 'stain-count').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(toolbarButton(toolbar, 'stain-count').textContent).toBe('3 stains')
    expect(toolbarButton(toolbar, 'stain-count').getAttribute('aria-label')).toBe('Switch to 2-stain mode')
    expect(toolbarButton(toolbar, 'stain-a').getAttribute('aria-label')).toBe('Add Stain A')
    expect(toolbarButton(toolbar, 'stain-c').hidden).toBe(false)

    toolbarButton(toolbar, 'auto-estimate').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(workerCreations).toBe(1)
    toolbarButton(toolbar, 'stain-a').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.mock.tileFilters[0]?.params).toEqual({ vectors: threeVectors, selection: 1 })

    toolbarButton(toolbar, 'stain-c').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.mock.tileFilters[0]?.params).toEqual({ vectors: threeVectors, selection: 5 })
    expect(toolbarButton(toolbar, 'original-all').textContent).toBe('Original')
    toolbarButton(toolbar, 'original-all').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(toolbarButton(toolbar, 'original-all').textContent).toBe('Original')
    expect(toolbarButton(toolbar, 'original-all').getAttribute('aria-pressed')).toBe('true')

    toolbarButton(toolbar, 'stain-a').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    toolbarButton(toolbar, 'stain-b').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    toolbarButton(toolbar, 'stain-c').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(toolbarButton(toolbar, 'original-all').getAttribute('aria-pressed')).toBe('true')
    expect(session.mock.tileFilters.at(-1)?.params).toEqual({ vectors: threeVectors, selection: 3 })
    toolbarButton(toolbar, 'original-all').click()
    expect(toolbarButton(toolbar, 'original-all').getAttribute('aria-pressed')).toBe('true')

    mountedToolbar.dispose()
    ctx.dispose()
    expect(ctx.mock.errors).toEqual([])
  })

  it('shows estimation progress while the estimator worker is running', async () => {
    const vectors = [
      [0.75, 0.6, 0.25],
      [0.2, 0.55, 0.8],
    ] as const
    let finishEstimate!: () => void
    const estimateGate = new Promise<void>((resolve) => {
      finishEstimate = resolve
    })
    let workerCreations = 0
    const ctx = createMockPluginContext({
      manifest: { id: manifest.id },
      info: { slideKey: 'mock:progress-slide' },
      workers: {
        create: () => {
          workerCreations++
          return resultWorker(vectors, estimateGate, 37)
        },
      },
    })
    await plugin.onload(ctx)
    const session = await fireSessionOpen(ctx)
    const toolbar = document.createElement('div')
    const mountedToolbar = ctx.mock.mountSlot('pane.toolbar', toolbar, session)
    const progress = toolbar.querySelector<HTMLElement>('[role="status"]')
    if (!progress) throw new Error('Missing foreground progress indicator.')
    const progressBar = progress.querySelector<HTMLElement>('[role="progressbar"]')
    if (!progressBar) throw new Error('Missing foreground progress bar.')
    expect(progressBar.getAttribute('aria-label')).toBe('Estimating stain vectors')
    expect(progressBar.getAttribute('aria-valuenow')).toBe('0')

    expect(progress.hidden).toBe(true)
    toolbarButton(toolbar, 'fov-estimate').click()
    expect(progress.hidden).toBe(false)
    expect(progress.textContent).toContain('Estimating stain vectors')

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(workerCreations).toBe(1)
    expect(progressBar.getAttribute('aria-valuenow')).toBe('37')
    expect(progressBar.getAttribute('aria-valuetext')).toBe('37%')
    expect(progress.querySelector<HTMLElement>('.wt-ihc-color-unmixing-progress-indicator')?.style.width)
      .toBe('37%')
    finishEstimate()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(progress.hidden).toBe(true)
    mountedToolbar.dispose()
    ctx.dispose()
    expect(ctx.mock.errors).toEqual([])
  })

  it('shows only one two-stain channel at a time and releases controls on unload', async () => {
    const storedVectors = [
      [0.75, 0.6, 0.25],
      [0.2, 0.55, 0.8],
    ] as const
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
    const toolbar = document.createElement('div')
    const mountedToolbar = ctx.mock.mountSlot('pane.toolbar', toolbar, session)

    expect(ctx.mock.commands.map((command) => command.definition.name)).toEqual([
      'FOV estimate',
      'Auto estimate',
      'Select stain view',
    ])
    expect(ctx.mock.slots.map((slot) => slot.definition.id)).toEqual(['stain-controls'])
    expect([...toolbar.querySelectorAll<HTMLButtonElement>('[data-wt-control]')]
      .map((button) => button.dataset.wtControl)).toEqual([
      'stain-count',
      'original-all',
      'stain-a',
      'stain-b',
      'stain-c',
      'fov-estimate',
      'auto-estimate',
    ])
    expect(toolbarButton(toolbar, 'stain-count').textContent).toBe('2 stains')
    expect(toolbarButton(toolbar, 'stain-c').hidden).toBe(true)

    toolbarButton(toolbar, 'stain-a').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(workerCreations).toBe(0)
    expect(session.mock.tileFilters).toHaveLength(0)

    toolbarButton(toolbar, 'fov-estimate').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(workerCreations).toBe(1)
    toolbarButton(toolbar, 'stain-a').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.mock.tileFilters).toHaveLength(1)
    expect(session.mock.tileFilters[0]?.params).toEqual({ vectors: storedVectors, selection: 1 })
    expect(ctx.mock.storage.slideData(session.info.slideKey)['stain-vectors'])
      .toMatchObject({
        schemaVersion: 3,
        regionKey: JSON.stringify({
          kind: 'fov',
          points: [
            session.viewport.screenToImage({ x: 0, y: 0 }),
            session.viewport.screenToImage({ x: session.viewport.getSize().width, y: 0 }),
            session.viewport.screenToImage({
              x: session.viewport.getSize().width,
              y: session.viewport.getSize().height,
            }),
            session.viewport.screenToImage({ x: 0, y: session.viewport.getSize().height }),
          ].map(({ x, y }) => [x, y]),
        }),
        models: { 2: storedVectors },
      })
    expect(toolbarButton(toolbar, 'stain-a').getAttribute('aria-pressed')).toBe('true')
    toolbarButton(toolbar, 'stain-b').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.mock.tileFilters[0]?.params).toEqual({ vectors: storedVectors, selection: 2 })
    expect(workerCreations).toBe(1)
    expect(toolbarButton(toolbar, 'stain-a').getAttribute('aria-pressed')).toBe('false')
    expect(toolbarButton(toolbar, 'stain-b').getAttribute('aria-pressed')).toBe('true')
    toolbarButton(toolbar, 'original-all').click()
    expect(toolbarButton(toolbar, 'original-all').textContent).toBe('Original')
    expect(toolbarButton(toolbar, 'original-all').getAttribute('aria-pressed')).toBe('true')

    await ctx.commands.execute(`${manifest.id}:select-view`)
    expect(ctx.mock.dialogs.filter((dialog) => dialog.kind === 'quickPick').map(
      (dialog) => dialog.items.map((item) => item.label),
    )).toEqual([
      ['Original', 'Stain A', 'Stain B'],
    ])

    mountedToolbar.dispose()
    ctx.dispose()
    expect(ctx.mock.commands.every((command) => command.disposed)).toBe(true)
    expect(ctx.mock.slots.every((slot) => slot.disposed)).toBe(true)
    expect(ctx.mock.errors).toEqual([])
  })

  it('uses explicit FOV and Auto estimate modes', async () => {
    const vectors = [
      [0.75, 0.6, 0.25],
      [0.2, 0.55, 0.8],
    ] as const
    const workers: ResultWorker[] = []
    const ctx = createMockPluginContext({
      manifest: { id: manifest.id },
      workers: {
        create: () => {
          const worker = resultWorker(vectors)
          workers.push(worker)
          return worker
        },
      },
    })
    await plugin.onload(ctx)
    const session = await fireSessionOpen(ctx)
    const toolbar = document.createElement('div')
    const mountedToolbar = ctx.mock.mountSlot('pane.toolbar', toolbar, session)
    toolbarButton(toolbar, 'fov-estimate').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    toolbarButton(toolbar, 'auto-estimate').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(workers).toHaveLength(2)

    const size = session.viewport.getSize()
    const visiblePolygon = [
      { x: 0, y: 0 },
      { x: size.width, y: 0 },
      { x: size.width, y: size.height },
      { x: 0, y: size.height },
    ].map((point) => session.viewport.screenToImage(point))
    expect(workers[0]?.postedMessages[0]).toMatchObject({
      region: { kind: 'fov', points: visiblePolygon },
    })
    expect(workers[1]?.postedMessages[0]).toMatchObject({
      region: { kind: 'auto' },
    })

    mountedToolbar.dispose()
    ctx.dispose()
    expect(ctx.mock.errors).toEqual([])
  })
})
