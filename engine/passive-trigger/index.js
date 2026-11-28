/**
 * dsh-rofm passive trigger — façade used by `lib/plugin.js`.
 *
 *   text ──▶ cues (deterministic) ──▶ [force? ──▶ trigger]
 *                                     │
 *                                     ├─ encoder.scoreSync()  (blocking, bounded)
 *                                     ▼
 *                                   gate.decide() ──▶ { action, reason, score, … }
 *
 * The encoder is a frozen bge-small-zh-v1.5 (24 MB int8) followed by the trained
 * head in `head.js`. `mode='auto'` (the default) never loads a worker, never
 * reads a model file and never touches the clock beyond a few regex tests.
 *
 * Public surface (`createPassiveTrigger`, `PASSIVE_TRIGGER_VERSION`,
 * `defaultTriggerConfig`) is the only thing the adapter imports.
 */

import { scoreCues } from './cues.js'
import { createEmbedder, probeEncoder } from './embedder.js'
import { createGateState, decidePassiveRecall, describeDecision } from './gate.js'
import { applyAvailability, describePolicy, normalizeTriggerConfig, resolveModelsDir } from './policy.js'

/** Bumped when the scorer changes in a way that invalidates calibrations. */
export const PASSIVE_TRIGGER_VERSION = 2

/**
 * Process-wide encoder cache.
 *
 * One worker per (modelsDir, backend, limits) instead of one per trigger
 * instance. The plugin creates a trigger per config generation and tests create
 * dozens of plugin instances; without sharing, every one of them would load the
 * 24 MB model (~150 MB RSS each) as soon as `mode='semantic'` became the default.
 * Encoding is stateless, so sharing is safe.
 *
 * @type {Map<string, { refs: number, embedder: ReturnType<typeof createEmbedder> }>}
 */
const EMBEDDER_CACHE = new Map()
const EMBEDDER_CACHE_MAX = 4

const embedderKey = (options) => [
  options.modelsDir,
  options.backend,
  options.maxTokens,
  options.timeoutMs,
  options.idleUnloadMs,
].join('|')

function acquireEmbedder(options) {
  const key = embedderKey(options)
  const cached = EMBEDDER_CACHE.get(key)
  if (cached !== undefined) {
    cached.refs += 1
    return { key, shared: true, entry: cached }
  }
  // Keep the cache bounded: a long-lived process that reloads the config with
  // different limits must not accumulate workers.
  if (EMBEDDER_CACHE.size >= EMBEDDER_CACHE_MAX) {
    const oldestKey = EMBEDDER_CACHE.keys().next().value
    const oldest = EMBEDDER_CACHE.get(oldestKey)
    EMBEDDER_CACHE.delete(oldestKey)
    try {
      oldest?.embedder.close()
    } catch {
      // ignore
    }
  }
  const entry = { refs: 1, embedder: createEmbedder(options) }
  EMBEDDER_CACHE.set(key, entry)
  return { key, shared: true, entry }
}

function releaseEmbedder(key) {
  const entry = EMBEDDER_CACHE.get(key)
  if (entry === undefined) return
  entry.refs -= 1
  if (entry.refs > 0) return
  EMBEDDER_CACHE.delete(key)
  try {
    entry.embedder.close()
  } catch {
    // ignore
  }
}

/**
 * The shipped `recall.trigger` defaults. `engine/config.js`
 * (`DEFAULT_CONFIG.recall.trigger`) must stay byte-identical with this object —
 * `test/config-consistency.test.mjs` enforces it.
 */
export const defaultTriggerConfig = Object.freeze({
  mode: 'semantic',
  backend: 'auto',
  threshold: 0.569,
  maxChars: 120,
  maxTokens: 128,
  timeoutMs: 250,
  maxConsecutiveSkips: 8,
  idleUnloadMs: 0,
  modelsDir: '',
})

/**
 * Create the passive trigger.
 *
 * @param {object} options
 * @param {object} [options.triggerConfig] `cfg.recall.trigger`
 * @param {object} [options.defaults] defaults to merge against
 * @param {string} [options.pluginDir] plugin root (relative `modelsDir` resolution)
 * @param {object} [options.env] environment (tests)
 * @param {(level: string, message: string) => void} [options.log]
 */
export function createPassiveTrigger(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const defaults = options.defaults ?? defaultTriggerConfig
  const { policy: rawPolicy, issues } = normalizeTriggerConfig(options.triggerConfig, defaults)
  for (const issue of issues) log('warn', `passive trigger config: ${issue}`)

  const modelsDir = resolveModelsDir(rawPolicy, { env: options.env ?? process.env, pluginDir: options.pluginDir })
  let availability = null
  let embedder = null
  let embedderKeyInUse = ''
  let policy = { ...rawPolicy, modelsDir, effectiveMode: rawPolicy.mode, fallback: '' }
  let announced = false

  const ensureAvailability = () => {
    if (availability !== null) return availability
    if (rawPolicy.mode !== 'semantic') {
      availability = { available: true, reason: '' }
      policy = applyAvailability(policy, availability)
      return availability
    }
    availability = probeEncoder({ modelsDir, backend: rawPolicy.backend })
    policy = applyAvailability(policy, availability)
    if (!announced) {
      announced = true
      if (policy.effectiveMode === 'semantic') log('info', describePolicy(policy))
      else log('warn', describePolicy(policy))
    }
    return availability
  }

  const ensureEmbedder = () => {
    if (embedder !== null) return embedder
    if (policy.effectiveMode !== 'semantic') return null
    const acquired = acquireEmbedder({
      modelsDir,
      runtimeDir: modelsDir ? `${modelsDir}/ort` : '',
      backend: rawPolicy.backend,
      maxTokens: policy.maxTokens,
      timeoutMs: policy.timeoutMs,
      idleUnloadMs: policy.idleUnloadMs,
      log,
    })
    embedder = acquired.entry.embedder
    embedderKeyInUse = acquired.key
    return embedder
  }

  /**
   * Decide one round.
   *
   * @param {{ text: string, gateState?: object, log?: boolean }} input
   * @returns {object} `decidePassiveRecall` result
   */
  function decide(input) {
    const startedAt = performance.now()
    ensureAvailability()
    const cues = scoreCues(input?.text, { maxChars: policy.maxChars })
    const gateState = input?.gateState ?? createGateState()

    if (policy.effectiveMode !== 'semantic' || cues.force === true) {
      return decidePassiveRecall({ policy, cues, semantic: null, state: gateState })
    }

    const encoder = ensureEmbedder()
    if (encoder === null) return decidePassiveRecall({ policy, cues, semantic: null, state: gateState })
    if (!encoder.start()) return decidePassiveRecall({ policy, cues, semantic: null, state: gateState })

    const text = typeof input?.text === 'string' ? input.text.slice(0, policy.maxChars) : ''
    const semantic = encoder.scoreSync(text)
    const decision = decidePassiveRecall({
      policy,
      cues,
      semantic: semantic === null ? null : { score: semantic.score },
      state: gateState,
      threshold: policy.threshold,
      maxConsecutiveSkips: policy.maxConsecutiveSkips,
    })
    if (input?.log === true) log('debug', describeDecision(decision, performance.now() - startedAt))
    return decision
  }

  return {
    get policy() {
      ensureAvailability()
      return policy
    },
    decide,
    /**
     * Start the encoder and wait until it is ready. `decide()` is synchronous and
     * never yields, so tooling that makes many back-to-back decisions needs this.
     *
     * @param {number} [timeoutMs]
     * @returns {Promise<boolean>}
     */
    async waitForEncoder(timeoutMs = 60000) {
      ensureAvailability()
      const encoder = ensureEmbedder()
      if (encoder === null) return false
      if (!encoder.start()) return false
      const deadline = Date.now() + Math.max(0, timeoutMs)
      while (encoder.status.state === 'starting' || encoder.status.state === 'idle') {
        if (Date.now() > deadline) return false
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      return encoder.status.state === 'ready'
    },
    status: () => ({
      version: PASSIVE_TRIGGER_VERSION,
      policy,
      encoder: embedder === null ? { state: 'idle' } : embedder.status,
    }),
    dispose: () => {
      const key = embedderKeyInUse
      embedder = null
      embedderKeyInUse = ''
      if (key !== '') releaseEmbedder(key)
    },
  }
}

export { createGateState, scoreCues, describeDecision }
