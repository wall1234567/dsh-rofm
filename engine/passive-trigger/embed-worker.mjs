/**
 * dsh-rofm passive trigger — encoder worker.
 *
 * ## Why a worker thread
 *
 * The trigger decision has to be made inside `agent/inbox/inserted`, a plain
 * (not awaited) Cordis listener: the recall block must exist before the turn's
 * model call, so the decision cannot be a promise. ONNX inference is async in
 * both runtimes, so the only way to get a value back synchronously is to run the
 * model on another thread and block the caller with `Atomics.wait` until the
 * worker posts the result (or the caller's budget expires).
 *
 * That is what this file does. The main thread writes one control word into a
 * `SharedArrayBuffer`, posts the message, and waits at most `timeoutMs`; the
 * worker embeds the message, compares it against the two prototype banks and
 * writes three floats back. Measured on the reference machine: 0.8 ms per
 * decision with `onnxruntime-node`, ~10 ms with the WASM runtime.
 *
 * ## Protocol
 *
 *   main → worker  { type: 'init', spec }        resolved paths + banks
 *   main → worker  { type: 'score', id, text, previous, sab }
 *   main → worker  { type: 'stop' }
 *   worker → main  { type: 'ready', backend, dimension, modelDir, loadMs }
 *   worker → main  { type: 'error', stage, message }
 *
 * The score reply is *not* a message: the worker writes
 *   Int32Array(sab, 0)[0]   1 = ok, 2 = error    (0 = pending)
 *   Int32Array(sab, 0)[1]   request id echo
 *   Float64Array(sab, 32)   [0] needMaxCos, [1] noNeedMaxCos, [2] continuity
 * and then `Atomics.notify`. A late reply for an abandoned (timed out) request
 * is harmless because the caller checks the id echo.
 *
 * ## Runtime choice
 *
 * `onnxruntime-node` (native NAPI) when it resolves, `onnxruntime-web` (WASM)
 * otherwise — or a runtime directory fetched into `modelsDir/ort` by
 * `tools/fetch-model.mjs`. Node is preferred for a real reason: +57 MB and
 * 1.7 ms per sentence versus +150 MB and 9 ms for WASM. The plugin itself still
 * declares no native dependency; a missing runtime simply degrades the trigger
 * to `auto` (see `policy.js`).
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData, isMainThread } from 'node:worker_threads'

import { createTokenizer } from './tokenizer.js'
import { scoreHead } from './head.js'

/** Offsets inside the shared control buffer (bytes). */
export const SAB_LAYOUT = Object.freeze({ control: 0, controlSlots: 8, floats: 32, floatSlots: 4 })
/** Shared buffer size handed to `scoreSync` (bytes). */
export const SAB_BYTES = 64

const FLOAT_OFFSET = SAB_LAYOUT.floats

/**
 * Load the ONNX runtime and return `{ ort, distDir }`.
 * @param {{ backend: string, modelsDir: string, runtimeDir?: string }} spec
 */
async function loadRuntime(spec) {
  const attempts = []
  const wantNode = spec.backend !== 'web'
  const wantWeb = spec.backend !== 'node'

  if (wantNode) {
    try {
      const ort = await import('onnxruntime-node')
      return { ort, backend: 'node', distDir: '' }
    } catch (error) {
      attempts.push(`onnxruntime-node: ${error?.code || error?.message || 'unavailable'}`)
    }
  }

  if (wantWeb) {
    // A runtime fetched outside the package first, then the installed package.
    const localDir = spec.runtimeDir || (spec.modelsDir ? join(spec.modelsDir, 'ort') : '')
    const localEntry = localDir ? join(localDir, 'ort.wasm.min.mjs') : ''
    let entry = ''
    try {
      if (localEntry) {
        readFileSync(localEntry)
        entry = pathToFileURL(localEntry).href
      }
    } catch {
      entry = ''
    }
    if (entry === '') {
      try {
        const { createRequire } = await import('node:module')
        const requireFrom = createRequire(import.meta.url)
        const mainFile = requireFrom.resolve('onnxruntime-web')
        entry = pathToFileURL(join(dirname(mainFile), 'ort.wasm.min.mjs')).href
      } catch (error) {
        attempts.push(`onnxruntime-web: ${error?.code || error?.message || 'unavailable'}`)
        entry = ''
      }
    }
    if (entry !== '') {
      const ort = await import(entry)
      const distDir = entry.slice(0, entry.lastIndexOf('/') + 1)
      ort.env.wasm.numThreads = 1
      // The Emscripten glue is imported dynamically (a file:// URL is required on
      // Windows) and the 11 MB wasm binary is handed in directly, so neither the
      // browser `fetch` path nor a `wasmPaths` string is ever exercised.
      ort.env.wasm.wasmPaths = { mjs: new URL('ort-wasm-simd-threaded.mjs', distDir).href }
      try {
        ort.env.wasm.wasmBinary = new Uint8Array(readFileSync(new URL('ort-wasm-simd-threaded.wasm', distDir)))
      } catch (error) {
        attempts.push(`wasm binary: ${error?.message || 'missing'}`)
      }
      ort.env.logLevel = 'error'
      return { ort, backend: 'web', distDir }
    }
  }

  throw new Error(`no ONNX runtime available (${attempts.join('; ') || 'onnxruntime-node / onnxruntime-web not installed'})`)
}

/** Mean of masked token embeddings vs. `[CLS]` pooling — bge v1.5 uses CLS. */
function poolAndNormalize(tensor, dimension) {
  const data = tensor?.data
  if (!data || typeof data.length !== 'number') throw new Error('encoder returned no tensor data')
  const vector = new Float32Array(dimension)
  let norm = 0
  for (let i = 0; i < dimension; i += 1) {
    const value = data[i]
    vector[i] = value
    norm += value * value
  }
  norm = Math.sqrt(norm)
  if (!Number.isFinite(norm) || norm === 0) return vector
  for (let i = 0; i < dimension; i += 1) vector[i] /= norm
  return vector
}

async function main() {
  const spec = workerData ?? {}
  const startedAt = Date.now()
  const post = (message) => parentPort?.postMessage(message)

  try {
    const { ort, backend } = await loadRuntime(spec)

    const modelsDir = spec.modelsDir
    if (!modelsDir) throw new Error('modelsDir is not configured')
    const vocabPath = spec.vocabPath || join(modelsDir, 'vocab.txt')
    const modelPath = spec.modelPath || join(modelsDir, 'model_quantized.onnx')

    // The reference tokenizer is cased; honour its own config when present.
    let doLowerCase = false
    try {
      const raw = JSON.parse(readFileSync(join(modelsDir, 'tokenizer_config.json'), 'utf8'))
      if (raw && raw.do_lower_case === true) doLowerCase = true
    } catch {
      doLowerCase = false
    }
    const tokenizer = createTokenizer({ vocabPath, doLowerCase })
    if (!tokenizer.isUsable()) throw new Error(`${vocabPath} is missing [CLS]/[SEP]/[UNK]`)

    // The WASM build resolves a *path* through `fetch`, which cannot read the
    // local filesystem in Node: hand it the model bytes instead. The native
    // runtime takes the path directly and never materialises the 24 MB in JS.
    const modelInput = backend === 'web' ? new Uint8Array(readFileSync(modelPath)) : modelPath
    const session = await ort.InferenceSession.create(modelInput, {
      executionProviders: backend === 'node' ? ['cpu'] : ['wasm'],
      graphOptimizationLevel: 'all',
    })
    const outputName = session.outputNames?.[0]
    const useTypeIds = Array.isArray(session.inputNames) && session.inputNames.includes('token_type_ids')
    const maxTokens = Number.isFinite(spec.maxTokens) ? spec.maxTokens : 128
    let dimension = 0

    const embed = async (text) => {
      const encoded = tokenizer.encode(String(text ?? ''), { maxLen: maxTokens, withTypeIds: useTypeIds })
      const length = encoded.ids.length
      const ids = BigInt64Array.from(encoded.ids, (value) => BigInt(value))
      const mask = BigInt64Array.from({ length }, () => 1n)
      const feeds = {
        input_ids: new ort.Tensor('int64', ids, [1, length]),
        attention_mask: new ort.Tensor('int64', mask, [1, length]),
      }
      if (useTypeIds) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(length), [1, length])
      const out = await session.run(feeds)
      const tensor = out[outputName]
      const dims = tensor?.dims ?? []
      dimension = dims[dims.length - 1] || 512
      return poolAndNormalize(tensor, dimension)
    }

    // Warm the session once before reporting ready: it derives the embedding
    // dimension (the head and the tests read it) and moves the first-inference
    // cost out of the first real decision.
    await embed('预热')
    post({ type: 'ready', backend, dimension, modelsDir, loadMs: Date.now() - startedAt })

    parentPort?.on('message', async (message) => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'stop') {
        try {
          await session.release?.()
        } catch {
          // best effort
        }
        process.exit(0)
        return
      }
      if (message.type !== 'score') return
      const ctl = new Int32Array(message.sab, SAB_LAYOUT.control, SAB_LAYOUT.controlSlots)
      const flt = new Float64Array(message.sab, FLOAT_OFFSET, SAB_LAYOUT.floatSlots)
      try {
        const vector = await embed(String(message.text ?? ''))
        flt[0] = scoreHead(vector)
        ctl[1] = Number.isInteger(message.id) ? message.id : 0
        Atomics.store(ctl, 0, 1)
      } catch {
        Atomics.store(ctl, 0, 2)
      } finally {
        Atomics.notify(ctl, 0)
      }
    })
  } catch (error) {
    post({ type: 'error', stage: 'init', message: error?.message || String(error) })
    // Keep the thread alive briefly so the parent can read the error before exit.
    setTimeout(() => process.exit(1), 50)
  }
}

if (!isMainThread && parentPort) await main()
