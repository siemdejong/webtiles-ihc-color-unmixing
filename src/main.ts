import { definePlugin, type PluginContext, type SlideSessionApi } from '@webtiles-viewer/plugin-api'
import {
  unmixPixels,
  type StainCount,
  type StainSelection,
  type StainVectors,
} from './unmixing'
import EstimatorWorker from './estimate.worker?worker&inline'

type ViewMode = StainSelection | 'original'
type StoredStainModels = Partial<Record<StainCount, StainVectors>>
type EstimateWorkerReply =
  | { type: 'progress'; progress: number }
  | { type: 'result'; vectors: StainVectors }
  | { type: 'error'; message: string }

interface EstimateTask {
  promise: Promise<StainVectors>
  progress: number
  listeners: Set<(progress: number) => void>
}

interface SessionState {
  vectors?: StainVectors
  filter?: ReturnType<SlideSessionApi['registerTileFilter']>
  mode: ViewMode
  stainCount: StainCount
  operation: number
  foregroundCalculations: number
  foregroundProgress: number
  render?: () => void
}

const STAIN_VECTORS_KEY = 'stain-vectors'
const PIXEL_READ_CONCURRENCY = 4

const tileFilterWorkerSource = {
  code: `
    const unmixPixels = ${unmixPixels.toString()};
    self.onmessage = ({ data }) => {
      unmixPixels(data.imageData.data, data.params.vectors, data.params.selection);
      self.postMessage({ id: data.id, imageData: data.imageData }, [data.imageData.data.buffer]);
    };
  `,
}

export default definePlugin({
  onload(ctx) {
    const states = new WeakMap<SlideSessionApi, SessionState>()
    const estimates = new Map<string, EstimateTask>()

    ctx.workspace.onSession((session, scope) => {
      const state: SessionState = {
        mode: 'original',
        stainCount: 2,
        operation: 0,
        foregroundCalculations: 0,
        foregroundProgress: 0,
      }
      states.set(session, state)
      scope.register(() => states.delete(session))
    })

    ctx.commands.register({
      id: 'estimate-stains',
      name: 'Estimate stain vectors',
      scope: 'pane',
      isEnabled: (session) => session !== undefined,
      run: async (session) => {
        if (!session) return
        const state = states.get(session)
        if (!state) return
        await estimateStains(ctx, session, state, estimates)
      },
    })

    ctx.commands.register({
      id: 'select-view',
      name: 'Select stain view',
      scope: 'pane',
      isEnabled: (session) => session !== undefined,
      run: async (session) => {
        if (!session) return
        const state = states.get(session)
        if (state) await chooseView(ctx, session, state)
      },
    })

    ctx.ui.addToSlot('pane.toolbar', {
      id: 'stain-controls',
      order: 0,
      mount(el, host) {
        const session = host.session
        const state = session ? states.get(session) : undefined
        if (!session || !state) return

        const toolbar = el.ownerDocument.createElement('div')
        toolbar.className = 'wt-ihc-color-unmixing-toolbar'
        const originalAllButton = createToolbarButton(el, 'all', 'wt-ihc-color-unmixing-action')
        const countButton = createToolbarButton(el, '2 stains', 'wt-ihc-color-unmixing-action')
        const stainButtons = [
          createToolbarButton(el, 'Stain A', 'wt-ihc-color-unmixing-stain'),
          createToolbarButton(el, 'Stain B', 'wt-ihc-color-unmixing-stain'),
          createToolbarButton(el, 'Stain C', 'wt-ihc-color-unmixing-stain'),
        ]
        originalAllButton.dataset.wtControl = 'original-all'
        countButton.dataset.wtControl = 'stain-count'
        for (const [index, button] of stainButtons.entries()) {
          button.dataset.wtControl = `stain-${'abc'[index]}`
        }
        const progress = el.ownerDocument.createElement('span')
        progress.className = 'wt-ihc-color-unmixing-progress'
        progress.setAttribute('role', 'status')
        progress.setAttribute('aria-live', 'polite')
        progress.hidden = true
        const progressBar = el.ownerDocument.createElement('span')
        progressBar.className = 'wt-ihc-color-unmixing-progress-bar'
        progressBar.setAttribute('role', 'progressbar')
        progressBar.setAttribute('aria-label', 'Calculating foreground')
        progressBar.setAttribute('aria-valuetext', 'In progress')
        progressBar.setAttribute('aria-valuemin', '0')
        progressBar.setAttribute('aria-valuemax', '100')
        const progressIndicator = el.ownerDocument.createElement('span')
        progressIndicator.className = 'wt-ihc-color-unmixing-progress-indicator'
        progressIndicator.setAttribute('aria-hidden', 'true')
        const progressLabel = el.ownerDocument.createElement('span')
        progressLabel.textContent = 'Calculating foreground…'
        progressBar.append(progressIndicator)
        progress.append(progressBar, progressLabel)
        toolbar.append(originalAllButton, countButton, ...stainButtons, progress)
        el.append(toolbar)

        const render = () => {
          const current = states.get(session)
          if (!current) return
          progress.hidden = current.foregroundCalculations === 0
          const progressPercent = Math.round(current.foregroundProgress)
          progressBar.setAttribute('aria-valuenow', String(progressPercent))
          progressBar.setAttribute('aria-valuetext', `${progressPercent}%`)
          progressIndicator.style.width = `${progressPercent}%`
          progressLabel.textContent = `Calculating foreground… ${progressPercent}%`
          const selection = typeof current.mode === 'number' ? current.mode : 0
          const showingOriginal = current.mode === 'original'
          originalAllButton.textContent = 'Original'
          originalAllButton.title = 'Show original slide'
          originalAllButton.setAttribute('aria-label', 'Show original slide')
          originalAllButton.setAttribute('aria-pressed', String(showingOriginal))
          const nextStainCount = current.stainCount === 2 ? 3 : 2
          countButton.textContent = `${current.stainCount} stains`
          countButton.title = `Using ${current.stainCount} stains; click to use ${nextStainCount}`
          countButton.setAttribute('aria-label', `Switch to ${nextStainCount}-stain mode`)
          countButton.setAttribute('aria-pressed', String(current.stainCount === 3))
          stainButtons[2]!.hidden = current.stainCount === 2
          for (let index = 0; index < stainButtons.length; index++) {
            const button = stainButtons[index]!
            const selected = Boolean(selection & (1 << index))
            button.setAttribute('aria-pressed', String(selected))
            button.setAttribute(
              'aria-label',
              current.stainCount === 2
                ? `Show only Stain ${'ABC'[index]}`
                : `${selected ? 'Remove' : 'Add'} Stain ${'ABC'[index]}`,
            )
            button.title = current.stainCount === 2
              ? `Show only Stain ${'ABC'[index]}`
              : `${selected ? 'Remove' : 'Add'} Stain ${'ABC'[index]}`
          }
        }

        state.render = render
        render()
        host.scope.register(() => {
          if (state.render === render) state.render = undefined
          toolbar.remove()
        })

        host.scope.registerDomEvent(originalAllButton, 'click', () => {
          state.operation++
          setView(session, state, 'original')
        })
        host.scope.registerDomEvent(countButton, 'click', () => {
          void toggleStainCount(ctx, session, state, estimates)
        })
        for (const [index, button] of stainButtons.entries()) {
          host.scope.registerDomEvent(button, 'click', () => {
            void updateSelection(
              ctx,
              session,
              state,
              estimates,
              (1 << index) as StainSelection,
              state.stainCount === 3,
            )
          })
        }
      },
    })
  },
})

async function estimateStains(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
  estimates: Map<string, EstimateTask>,
): Promise<void> {
  const operation = ++state.operation
  try {
    const stainCount = state.stainCount
    if (operation !== state.operation) return
    const vectors = await getOrEstimateVectors(ctx, session, state, estimates, stainCount)
    if (operation !== state.operation) return
    state.vectors = vectors
    ctx.ui.notify('Stain vectors ready.')
    await chooseView(ctx, session, state)
  } catch (error) {
    if (session.scope.signal.aborted || operation !== state.operation) return
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('Could not estimate IHC stain vectors', error)
    ctx.ui.notify(`Could not estimate stain vectors: ${message}`)
  }
}

async function getOrEstimateVectors(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
  estimates: Map<string, EstimateTask>,
  stainCount: StainCount,
): Promise<StainVectors> {
  if (state.vectors?.length === stainCount) return state.vectors

  const slideKey = session.info.slideKey
  const estimateKey = `${slideKey}:${stainCount}`
  let task = estimates.get(estimateKey)
  if (!task) {
    let resolveEstimate!: (vectors: StainVectors) => void
    let rejectEstimate!: (error: unknown) => void
    task = {
      promise: new Promise<StainVectors>((resolve, reject) => {
        resolveEstimate = resolve
        rejectEstimate = reject
      }),
      progress: 0,
      listeners: new Set(),
    }
    estimates.set(estimateKey, task)
    const createdTask = task
    void (async () => {
      const storage = ctx.storage.slide(slideKey)
      const stored = parseStoredVectors(await storage.get<unknown>(STAIN_VECTORS_KEY))
      if (stored[stainCount]) return stored[stainCount]!

      ctx.ui.notify(session.info.mpp
        ? 'Sampling slide pixels near 5 µm/px to estimate stain vectors…'
        : 'Sampling low-resolution slide pixels to estimate stain vectors (slide MPP unavailable)…')
      const vectors = await estimateForSession(ctx, session, stainCount, (progress) => {
        createdTask.progress = progress
        for (const listener of createdTask.listeners) listener(progress)
      })
      try {
        const models = { ...stored, [stainCount]: vectors }
        await storage.set(STAIN_VECTORS_KEY, { schemaVersion: 2, models }, { tag: session.id })
      } catch (error) {
        ctx.log.error('Could not store IHC stain vectors', error)
        ctx.ui.notify('Stain vectors were estimated but could not be saved for this slide.')
      }
      return vectors
    })().then(resolveEstimate, rejectEstimate)
    void task.promise.then(
      () => {
        if (estimates.get(estimateKey) === task) estimates.delete(estimateKey)
      },
      () => {
        if (estimates.get(estimateKey) === task) estimates.delete(estimateKey)
      },
    )
  }

  const estimateTask = task
  const updateProgress = (progress: number): void => {
    state.foregroundProgress = Math.max(
      state.foregroundProgress,
      Math.max(0, Math.min(99, progress)),
    )
    state.render?.()
  }
  estimateTask.listeners.add(updateProgress)
  state.foregroundCalculations++
  updateProgress(estimateTask.progress)
  try {
    return await estimateTask.promise
  } finally {
    estimateTask.listeners.delete(updateProgress)
    state.foregroundCalculations--
    if (state.foregroundCalculations === 0) state.foregroundProgress = 0
    state.render?.()
  }
}

function parseStoredVectors(value: unknown): StoredStainModels {
  if (typeof value !== 'object' || value === null || !('schemaVersion' in value)) return {}
  if (value.schemaVersion === 1 && 'vectors' in value) {
    const vectors = value.vectors
    if (typeof vectors !== 'object' || vectors === null
      || !('stainA' in vectors) || !('stainB' in vectors)) return {}
    const stainA = parseStainVector(vectors.stainA)
    const stainB = parseStainVector(vectors.stainB)
    return stainA && stainB ? { 2: [stainA, stainB] } : {}
  }
  if (value.schemaVersion !== 2 || !('models' in value)
    || typeof value.models !== 'object' || value.models === null) return {}
  const models = value.models
  const twoStains = '2' in models ? parseStainVectors(models['2'], 2) : undefined
  const threeStains = '3' in models ? parseStainVectors(models['3'], 3) : undefined
  return {
    ...(twoStains ? { 2: twoStains } : {}),
    ...(threeStains ? { 3: threeStains } : {}),
  }
}

function parseStainVectors(value: unknown, stainCount: StainCount): StainVectors | undefined {
  if (!Array.isArray(value) || value.length !== stainCount) return undefined
  const vectors = value.map(parseStainVector)
  if (vectors.some((vector) => !vector)) return undefined
  if (stainCount === 2) return [vectors[0]!, vectors[1]!]
  return [vectors[0]!, vectors[1]!, vectors[2]!]
}

function parseStainVector(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 3
    || !value.every((component) => typeof component === 'number' && Number.isFinite(component))) {
    return undefined
  }
  return [value[0], value[1], value[2]]
}

function createToolbarButton(document: HTMLElement, label: string, className: string): HTMLButtonElement {
  const button = document.ownerDocument.createElement('button')
  button.type = 'button'
  button.className = className
  button.textContent = label
  return button
}

async function chooseView(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
): Promise<void> {
  const operation = ++state.operation
  const channelCount = state.vectors?.length ?? 0
  const selections: { label: string; description: string; value: StainSelection }[] = []
  for (let selection = 1; selection < 1 << channelCount; selection++) {
    if (channelCount === 2 && selection === 3) continue
    selections.push({
      label: stainSelectionLabel(selection),
      description: `Show ${stainSelectionLabel(selection).toLowerCase()}.`,
      value: selection as StainSelection,
    })
  }
  const mode = await ctx.ui.quickPick<ViewMode>(
    [
      { label: 'Original', description: 'Show the unmodified slide.', value: 'original' },
      ...selections,
    ],
    { placeholder: 'Choose a slide view' },
  )
  if (!mode || operation !== state.operation) return
  setView(session, state, mode)
}

function stainSelectionLabel(selection: number): string {
  const names = ['A', 'B', 'C']
  const selected = names.filter((_, index) => selection & (1 << index))
  if (selected.length === 3) return 'All stains'
  return `Stain${selected.length === 1 ? '' : 's'} ${selected.join(' + ')}`
}

async function updateSelection(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
  estimates: Map<string, EstimateTask>,
  selection: StainSelection,
  toggle: boolean,
): Promise<void> {
  const operation = ++state.operation
  const current = typeof state.mode === 'number' ? state.mode : 0
  const next = toggle && state.stainCount === 3 ? current ^ selection : selection
  if (next === 0) {
    setView(session, state, 'original')
    return
  }

  try {
    const vectors = await getOrEstimateVectors(ctx, session, state, estimates, state.stainCount)
    if (operation !== state.operation) return
    state.vectors = vectors
    if (next >= 1 << vectors.length) {
      throw new Error('The selected stains were not estimated.')
    }
    setView(session, state, next as StainSelection)
  } catch (error) {
    if (session.scope.signal.aborted || operation !== state.operation) return
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('Could not estimate IHC stain vectors', error)
    ctx.ui.notify(`Could not estimate stain vectors: ${message}`)
  }
}

async function toggleStainCount(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
  estimates: Map<string, EstimateTask>,
): Promise<void> {
  const stainCount: StainCount = state.stainCount === 2 ? 3 : 2
  const operation = ++state.operation
  try {
    const vectors = await getOrEstimateVectors(ctx, session, state, estimates, stainCount)
    if (operation !== state.operation) return
    state.stainCount = stainCount
    state.vectors = vectors
    const selection = typeof state.mode === 'number' ? state.mode : 0
    let compatibleSelection = selection
    if (stainCount === 2) {
      if (selection & 1) compatibleSelection = 1
      else if (selection & 2) compatibleSelection = 2
      else compatibleSelection = 0
    }
    if (compatibleSelection === 0) setView(session, state, 'original')
    else setView(session, state, compatibleSelection as StainSelection)
  } catch (error) {
    if (session.scope.signal.aborted || operation !== state.operation) return
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('Could not estimate IHC stain vectors', error)
    ctx.ui.notify(`Could not estimate stain vectors: ${message}`)
  }
}

async function estimateForSession(
  ctx: PluginContext,
  session: SlideSessionApi,
  stainCount: StainCount,
  onProgress: (progress: number) => void,
): Promise<StainVectors> {
  const job = session.scope.createChild()
  try {
    const worker = ctx.workers.create(EstimatorWorker, { name: 'ihc-stain-estimator', scope: job })
    const port = session.slide.createPixelPort({
      scope: job,
      maxConcurrency: PIXEL_READ_CONCURRENCY,
    })
    const replyPromise = waitForEstimate(worker, port, session.scope.signal, stainCount, onProgress)
    const reply = await replyPromise
    if (reply.type !== 'result') throw new Error('The stain estimator returned an invalid response.')
    return reply.vectors
  } finally {
    job.dispose()
  }
}

function waitForEstimate(
  worker: Worker,
  port: MessagePort,
  signal: AbortSignal,
  stainCount: StainCount,
  onProgress: (progress: number) => void,
): Promise<EstimateWorkerReply> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    const onMessage = (event: MessageEvent<EstimateWorkerReply>) => {
      if (event.data.type === 'progress') {
        onProgress(event.data.progress)
        return
      }
      if (event.data.type === 'error') {
        cleanup()
        reject(new Error(event.data.message))
      } else {
        cleanup()
        resolve(event.data)
      }
    }
    const onError = (event: ErrorEvent) => {
      cleanup()
      reject(new Error(event.message || 'The stain estimation worker failed.'))
    }
    const onAbort = () => {
      cleanup()
      reject(new DOMException('Slide session closed', 'AbortError'))
    }

    if (signal.aborted) {
      onAbort()
      return
    }

    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      worker.postMessage({ port, stainCount, readConcurrency: PIXEL_READ_CONCURRENCY }, [port])
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

function setView(session: SlideSessionApi, state: SessionState, mode: ViewMode): void {
  const allStains = (1 << state.stainCount) - 1
  if (state.stainCount === 3 && mode === allStains) mode = 'original'
  if (mode === 'original') {
    state.filter?.dispose()
    state.filter = undefined
    state.mode = mode
    state.render?.()
    return
  }
  if (!state.vectors) throw new Error('Stain vectors must be estimated before applying a channel.')

  if (state.stainCount === 2 && mode === 3) {
    throw new Error('Two-stain mode shows one unmixed stain at a time.')
  }
  if (mode >= 1 << state.vectors.length) throw new Error('The selected stains were not estimated.')

  const params = { vectors: state.vectors, selection: mode }
  if (state.filter) {
    state.filter.setParams(params)
  } else {
    const filter = session.registerTileFilter({
      id: 'unmix-channel',
      order: 0,
      worker: tileFilterWorkerSource,
      params,
    })
    state.filter = filter
    session.scope.register(filter)
  }
  state.mode = mode
  state.render?.()
}
