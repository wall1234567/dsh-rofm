/**
 * dsh-rofm passive trigger — encoder lifecycle (main-thread side).
 *
 * Owns one worker (`embed-worker.mjs`) and everything that can go wrong around
 * it: the model files are missing, no ONNX runtime resolves, the worker dies, an
 * inference exceeds the budget. Every failure mode resolves to
 * `scoreSync() -> null`, which the gate treats as "trigger" (fail-open), plus a
 * single WARN per reason per process — never a warning per message.
 *
 * Lifecycle:
 *
 *   idle ──start()──▶ starting ──'ready'──▶ ready ──scoreSync()──▶ ready
 *     │                   │                   │
 *     └──── fails ────────┴───────────────────┴──▶ failed (terminal in this process)
 *
 * `probeEncoder()` is synchronous and cheap: it checks the two model files and
 * whether a runtime resolves. `start()` is idempotent and non-blocking — it
 * returns immediately and the model warms up on the worker thread, so the first
 * few rounds of a session simply keep the v1.5.9 behaviour until `ready`.
 *
 * The worker is `unref()`ed so an idle encoder can never keep the DSH host
 * alive. Idle unloading (`idleUnloadMs`) is available but **off by default**:
 * with the native runtime a terminated worker does not necessarily return its
 * native allocation, so respawning it could accumulate; the knob exists for the
 * WASM runtime, where the memory is released with the thread.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { MODEL_FILES } from './policy.js'
import { SAB_BYTES, SAB_LAYOUT } from './embed-worker.mjs'

const WORKER_URL = new URL('./embed-worker.mjs', import.meta.url)
const requireFrom = createRequire(import.meta.url)

/** Consecutive timeouts before the worker is considered broken. */
export const MAX_CONSECUTIVE_TIMEOUTS = 3

/** `createRequire(...).resolve(specifier)` that reports failure instead of throwing. */
function resolves(specifier) {
  try {
    requireFrom.resolve(specifier)
    return true
  } catch {
    return false
  }
}

/**
 * Synchronous availability probe (no I/O beyond two `existsSync`).
 *
 * @param {{ modelsDir?: string, runtimeDir?: string, backend?: string }} options
 * @returns {{ available: boolean, reason: string, missing: string[] }}
 */
export function probeEncoder(options = {}) {
  const modelsDir = typeof options.modelsDir === 'string' ? options.modelsDir : ''
  if (modelsDir.length === 0) return { available: false, reason: 'modelsDir is not configured', missing: [] }
  const missing = MODEL_FILES.filter((file) => !existsSync(join(modelsDir, file)))
  if (missing.length > 0) return { available: false, reason: `encoder files missing (${missing.join(', ')})`, missing }
  const backend = typeof options.backend === 'string' ? options.backend : 'auto'
  const runtimeDir = typeof options.runtimeDir === 'string' ? options.runtimeDir : join(modelsDir, 'ort')
  if (existsSync(join(runtimeDir, 'ort.wasm.min.mjs'))) return { available: true, reason: '', missing: [] }
  if (backend !== 'web' && resolves('onnxruntime-node')) return { available: true, reason: '', missing: [] }
  if (backend !== 'node' && resolves('onnxruntime-web')) return { available: true, reason: '', missing: [] }
  const reason =
    backend === 'node'
      ? 'onnxruntime-node is not installed'
      : backend === 'web'
        ? 'onnxruntime-web is not installed'
        : 'no ONNX runtime installed (onnxruntime-node, onnxruntime-web or modelsDir/ort)'
  return { available: false, reason, missing: [] }
}

/**
 * Create the encoder controller.
 *
 * @param {object} options
 * @param {string} options.modelsDir absolute model directory
 * @param {string} [options.backend='auto'] 'auto' | 'node' | 'web'
 * @param {number} [options.maxTokens=128]
 * @param {number} [options.timeoutMs=250] hard budget for one synchronous decision
 * @param {number} [options.idleUnloadMs=0] 0 = never unload
 * @param {(level: string, message: string) => void} [options.log]
 */
export function createEmbedder(options) {
  const log = typeof options?.log === 'function' ? options.log : () => {}
  const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(10, Math.trunc(options.timeoutMs)) : 250
  const idleUnloadMs = Number.isFinite(options?.idleUnloadMs) ? Math.max(0, Math.trunc(options.idleUnloadMs)) : 0

  /** @type {'idle'|'starting'|'ready'|'failed'|'closed'} */
  let state = 'idle'
  let worker = null
  let workerBackend = ''
  let dimension = 0
  let requestId = 0
  let consecutiveTimeouts = 0
  let idleTimer = null
  let lastScoreAt = 0
  let failureReason = ''
  const logged = new Set()

  /** Log one message per distinct reason (a broken encoder must not spam). */
  const warnOnce = (key, message) => {
    if (logged.has(key)) return
    logged.add(key)
    log('warn', message)
  }

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  const armIdleTimer = () => {
    if (idleUnloadMs <= 0) return
    clearIdleTimer()
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (state !== 'ready') return
      if (Date.now() - lastScoreAt < idleUnloadMs) {
        armIdleTimer()
        return
      }
      close()
      state = 'idle'
      log('debug', 'passive trigger: encoder unloaded after idle')
    }, idleUnloadMs + 50)
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  /** Atomically give up on this worker. */
  const fail = (key, message) => {
    failureReason = message
    warnOnce(key, message)
    state = 'failed'
    close()
  }

  /**
   * Stop the worker. Safe to call in any state.
   * @returns {void}
   */
  function close() {
    clearIdleTimer()
    const current = worker
    worker = null
    // Mark the state before terminating: the worker's 'exit' handler must not
    // report a deliberate shutdown as a crash (it would log a spurious WARN).
    if (state !== 'failed') state = 'closed'
    if (!current) return
    try {
      current.postMessage({ type: 'stop' })
    } catch {
      // the worker may already be gone
    }
    try {
      current.terminate()
    } catch {
      // ignore
    }
  }

  /**
   * Spawn the worker (non-blocking). Idempotent: only the first call starts it.
   * @returns {boolean} whether a start is in flight (or already running)
   */
  function start() {
    if (state === 'ready' || state === 'starting') return true
    if (state === 'failed' || state === 'closed') return false
    const probe = probeEncoder({ modelsDir: options.modelsDir, runtimeDir: options.runtimeDir, backend: options.backend })
    if (!probe.available) {
      fail(`unavailable:${probe.reason}`, `passive trigger: encoder unavailable (${probe.reason}); falling back to every-round recall`)
      return false
    }
    state = 'starting'
    try {
      worker = new Worker(WORKER_URL, {
        workerData: {
          modelsDir: options.modelsDir,
          runtimeDir: options.runtimeDir,
          backend: options.backend ?? 'auto',
          maxTokens: Number.isFinite(options.maxTokens) ? options.maxTokens : 128,
        },
      })
    } catch (error) {
      fail(`spawn:${error?.message}`, `passive trigger: cannot start encoder worker (${error?.message ?? error}); falling back to every-round recall`)
      return false
    }
    worker.on('message', (message) => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'ready') {
        state = 'ready'
        workerBackend = message.backend ?? ''
        dimension = Number.isFinite(message.dimension) ? message.dimension : 0
        log('info', `passive trigger: encoder ready (backend=${workerBackend}, dim=${dimension}, ${Math.round(Number(message.loadMs) || 0)}ms)`)
        return
      }
      if (message.type === 'error') {
        fail(`worker:${message.stage}:${message.message}`, `passive trigger: encoder failed to load (${message.message}); falling back to every-round recall`)
      }
    })
    worker.on('error', (error) => {
      fail(`worker-crash:${error?.message}`, `passive trigger: encoder worker crashed (${error?.message ?? error}); falling back to every-round recall`)
    })
    worker.on('exit', (code) => {
      if (state === 'closed') return
      if (state === 'ready' || state === 'starting') {
        fail(`worker-exit:${code}`, `passive trigger: encoder worker exited (code ${code}); falling back to every-round recall`)
      }
    })
    // `unref()` must come AFTER the listeners: attaching them re-refs the
    // worker handle, so an idle encoder would otherwise keep the process (and
    // every test-runner child) alive forever. Measured with a 3-case matrix.
    worker.unref?.()
    return true
  }

  /**
   * Synchronous decision evidence.
   *
   * Blocks the caller for at most `timeoutMs`. Returns `null` whenever the answer
   * is not available in time (not started, warming up, failed, timeout) — the
   * gate turns that into "trigger".
   *
   * @param {string} text current user message (already bounded)
   * @returns {{ score: number, costMs: number }|null}
   */
  function scoreSync(text) {
    if (state !== 'ready' || !worker) return null
    const sab = new SharedArrayBuffer(SAB_BYTES)
    const ctl = new Int32Array(sab, SAB_LAYOUT.control, SAB_LAYOUT.controlSlots)
    const flt = new Float64Array(sab, SAB_LAYOUT.floats, SAB_LAYOUT.floatSlots)
    requestId += 1
    const id = requestId
    Atomics.store(ctl, 0, 0)
    const startedAt = performance.now()
    try {
      worker.postMessage({ type: 'score', id, text, sab })
    } catch (error) {
      fail(`post:${error?.message}`, `passive trigger: encoder worker is gone (${error?.message ?? error}); falling back to every-round recall`)
      return null
    }
    const wait = Atomics.wait(ctl, 0, 0, timeoutMs)
    const costMs = performance.now() - startedAt
    if (wait === 'timed-out' || Atomics.load(ctl, 0) !== 1 || Atomics.load(ctl, 1) !== id) {
      consecutiveTimeouts += 1
      if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
        fail('timeouts', `passive trigger: encoder timed out ${consecutiveTimeouts} times (budget ${timeoutMs}ms); falling back to every-round recall`)
      }
      return null
    }
    consecutiveTimeouts = 0
    lastScoreAt = Date.now()
    armIdleTimer()
    const score = flt[0]
    if (!Number.isFinite(score)) return null
    return { score, costMs }
  }

  return {
    start,
    scoreSync,
    close,
    get status() {
      return { state, backend: workerBackend, dimension, failureReason }
    },
  }
}
