import { definePlugin, type PluginContext, type SlideSessionApi } from '@webtiles-viewer/plugin-api'
import { unmixPixels, type StainVectors } from './unmixing'
import EstimatorWorker from './estimate.worker?worker&inline'

type Channel = 'stainA' | 'stainB'
type ViewMode = Channel | 'original'
type EstimateWorkerReply =
  | { type: 'result'; vectors: StainVectors }
  | { type: 'error'; message: string }

interface SessionState {
  vectors?: StainVectors
  filter?: ReturnType<SlideSessionApi['registerTileFilter']>
  mode: ViewMode
}

const STAIN_VECTORS_KEY = 'stain-vectors'

const tileFilterWorkerSource = {
  code: `
    const unmixPixels = ${unmixPixels.toString()};
    self.onmessage = ({ data }) => {
      unmixPixels(data.imageData.data, data.params.vectors, data.params.mode);
      self.postMessage({ id: data.id, imageData: data.imageData }, [data.imageData.data.buffer]);
    };
  `,
}

export default definePlugin({
  onload(ctx) {
    const states = new WeakMap<SlideSessionApi, SessionState>()
    const estimates = new Map<string, Promise<StainVectors>>()

    ctx.workspace.onSession((session, scope) => {
      const state: SessionState = { mode: 'original' }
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
        if (state) await estimateStains(ctx, session, state, estimates)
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

    const viewButtons: { mode: ViewMode; id: string; icon: string; title: string }[] = [
      { mode: 'original', id: 'show-original', icon: 'image', title: 'Show original' },
      { mode: 'stainA', id: 'show-stain-a', icon: 'circle-dot', title: 'Show Stain A' },
      { mode: 'stainB', id: 'show-stain-b', icon: 'circle', title: 'Show Stain B' },
    ]
    for (const [index, button] of viewButtons.entries()) {
      ctx.ui.addButton('pane.toolbar', {
        ...button,
        order: index,
        onClick: (session) => {
          if (!session) return
          const state = states.get(session)
          if (!state) return
          if (button.mode === 'original') setView(session, state, button.mode)
          else void estimateStains(ctx, session, state, estimates, button.mode)
        },
        isActive: (session) => {
          const state = session ? states.get(session) : undefined
          return state?.mode === button.mode
        },
      })
    }
  },
})

async function estimateStains(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
  estimates: Map<string, Promise<StainVectors>>,
  mode?: ViewMode,
): Promise<void> {
  try {
    state.vectors = await getOrEstimateVectors(ctx, session, state, estimates)
    if (mode) setView(session, state, mode)
    else {
      ctx.ui.notify('Stain vectors ready.')
      await chooseView(ctx, session, state)
    }
  } catch (error) {
    if (session.scope.signal.aborted) return
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('Could not estimate IHC stain vectors', error)
    ctx.ui.notify(`Could not estimate stain vectors: ${message}`)
  }
}

async function getOrEstimateVectors(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
  estimates: Map<string, Promise<StainVectors>>,
): Promise<StainVectors> {
  if (state.vectors) return state.vectors

  const slideKey = session.info.slideKey
  let estimate = estimates.get(slideKey)
  if (!estimate) {
    const storage = ctx.storage.slide(slideKey)
    estimate = (async () => {
      const stored = parseStoredVectors(await storage.get<unknown>(STAIN_VECTORS_KEY))
      if (stored) return stored

      ctx.ui.notify('Sampling low-resolution slide pixels to estimate stain vectors…')
      const vectors = await estimateForSession(ctx, session)
      try {
        await storage.set(STAIN_VECTORS_KEY, { schemaVersion: 1, vectors }, { tag: session.id })
      } catch (error) {
        ctx.log.error('Could not store IHC stain vectors', error)
        ctx.ui.notify('Stain vectors were estimated but could not be saved for this slide.')
      }
      return vectors
    })()
    estimates.set(slideKey, estimate)
    void estimate.then(
      () => {
        if (estimates.get(slideKey) === estimate) estimates.delete(slideKey)
      },
      () => {
        if (estimates.get(slideKey) === estimate) estimates.delete(slideKey)
      },
    )
  }

  const vectors = await estimate
  state.vectors = vectors
  return vectors
}

function parseStoredVectors(value: unknown): StainVectors | undefined {
  if (typeof value !== 'object' || value === null || !('schemaVersion' in value)
    || value.schemaVersion !== 1 || !('vectors' in value)) return undefined
  const vectors = value.vectors
  if (typeof vectors !== 'object' || vectors === null
    || !('stainA' in vectors) || !('stainB' in vectors)) return undefined

  const stainA = parseStainVector(vectors.stainA)
  const stainB = parseStainVector(vectors.stainB)
  return stainA && stainB ? { stainA, stainB } : undefined
}

function parseStainVector(value: unknown): StainVectors['stainA'] | undefined {
  if (!Array.isArray(value) || value.length !== 3
    || !value.every((component) => typeof component === 'number' && Number.isFinite(component))) {
    return undefined
  }
  return [value[0], value[1], value[2]]
}

async function chooseView(
  ctx: PluginContext,
  session: SlideSessionApi,
  state: SessionState,
): Promise<void> {
  const mode = await ctx.ui.quickPick<ViewMode>(
    [
      { label: 'Original', description: 'Show the unmodified slide.', value: 'original' },
      { label: 'Stain A', description: 'Show the first estimated stain channel.', value: 'stainA' },
      { label: 'Stain B', description: 'Show the second estimated stain channel.', value: 'stainB' },
    ],
    { placeholder: 'Choose a slide view' },
  )
  if (!mode) return
  if (mode !== 'original' && !state.vectors) {
    ctx.ui.notify('Click Show Stain A or Show Stain B to estimate vectors automatically.')
    return
  }
  setView(session, state, mode)
}

async function estimateForSession(ctx: PluginContext, session: SlideSessionApi): Promise<StainVectors> {
  const job = session.scope.createChild()
  try {
    const worker = ctx.workers.create(EstimatorWorker, { name: 'ihc-stain-estimator', scope: job })
    const port = session.slide.createPixelPort({ scope: job })
    const replyPromise = waitForEstimate(worker, port, session.scope.signal)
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
): Promise<EstimateWorkerReply> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    const onMessage = (event: MessageEvent<EstimateWorkerReply>) => {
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
      worker.postMessage({ port }, [port])
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

function setView(session: SlideSessionApi, state: SessionState, mode: ViewMode): void {
  if (mode === 'original') {
    state.filter?.dispose()
    state.filter = undefined
    state.mode = mode
    return
  }
  if (!state.vectors) throw new Error('Stain vectors must be estimated before applying a channel.')

  const params = { vectors: state.vectors, mode }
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
}
