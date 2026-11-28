/**
 * dsh-rofm passive trigger — policy resolution and degradation.
 *
 * `recall.trigger.mode` has three values and exactly one of them changes
 * behaviour:
 *
 *   - `'semantic'` (engine **and** product default since v1.6.0) — the small
 *     encoder decides whether the round is memory-dependent; skipped rounds
 *     inject nothing and advance no lane state. The encoder ships inside the
 *     package, so this works out of the box.
 *   - `'auto'` — the pre-1.6 path: every real user message runs one automatic
 *     recall. Nothing in this directory is loaded, no worker is spawned, no
 *     model file is looked up. Documented rollback.
 *   - `'off'` — no automatic recall at all; only the model-initiated
 *     `memory_recall` tool retrieves.
 *
 * Degradation is deliberately boring: whatever goes wrong (mode not a string, an
 * unknown mode, the model files missing, the runtime absent, the worker failing
 * to start), the plugin resolves to `'auto'` and behaves exactly like v1.5.9 —
 * with one WARN naming the reason, emitted once per process. The trigger is a
 * context-hygiene optimisation; it must never be the reason a user loses memory
 * recall.
 */

import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Encoder shipped inside the package (v1.6.0). Empty when the build stripped it,
 * in which case resolveModelsDir() falls back to $DSH_HOME/rofm/models.
 */
const PACKAGED_MODEL_DIR = fileURLToPath(new URL('./model/', import.meta.url))
const packagedModelsDir = existsSync(path.join(PACKAGED_MODEL_DIR, 'model_quantized.onnx')) ? PACKAGED_MODEL_DIR.replace(/[\\/]+$/, '') : ''

/** Modes a user may configure, in docs order. */
export const TRIGGER_MODES = Object.freeze(['auto', 'semantic', 'off'])

/** Runtime backends the worker can load, in preference order (`auto`). */
export const TRIGGER_BACKENDS = Object.freeze(['auto', 'node', 'web'])

/** Files the encoder needs in `modelsDir` (checked before any worker starts). */
export const MODEL_FILES = Object.freeze(['model_quantized.onnx', 'vocab.txt'])

/** Resolve `$DSH_HOME` the way the rest of the plugin does (`~/.dsh` fallback). */
function dshHome(env) {
  const fromEnv = env !== null && typeof env === 'object' && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (fromEnv.length > 0) return fromEnv
  try {
    return path.join(os.homedir(), '.dsh')
  } catch {
    return ''
  }
}

const expandHome = (value) => {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  if (trimmed === '~') {
    try {
      return os.homedir()
    } catch {
      return ''
    }
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    try {
      return path.join(os.homedir(), ...trimmed.slice(2).split(/[\\/]+/).filter(Boolean))
    } catch {
      return ''
    }
  }
  return trimmed
}

/**
 * Absolute directory holding the encoder weights. Always **outside** the plugin
 * package: the npm tarball ships no model, and a `modelsDir` inside the package
 * would be wiped by an upgrade.
 *
 * @param {object} triggerConfig `cfg.recall.trigger`
 * @param {{ env?: object, pluginDir?: string, cwd?: string }} [context]
 * @returns {string} absolute path ('' when it cannot be resolved)
 */
export function resolveModelsDir(triggerConfig, context = {}) {
  const explicit = expandHome(triggerConfig?.modelsDir)
  if (explicit.length > 0) return path.isAbsolute(explicit) ? explicit : path.resolve(context.pluginDir ?? context.cwd ?? process.cwd(), explicit)
  // v1.6.0 ships the encoder inside the package, so the default install works
  // without any download. `$DSH_HOME/rofm/models` stays as the second choice for
  // people who fetched a newer model with tools/fetch-model.mjs.
  if (packagedModelsDir.length > 0) return packagedModelsDir
  const home = dshHome(context.env ?? process.env)
  return home.length > 0 ? path.join(home, 'rofm', 'models') : ''
}

/**
 * Normalize the raw `recall.trigger` block into the shape the gate consumes.
 * Never throws; every bad value falls back to its default and is reported in
 * `issues` (the caller logs one WARN).
 *
 * @param {object} triggerConfig raw config block (may be undefined)
 * @param {object} defaults `DEFAULT_CONFIG.recall.trigger`
 * @returns {{ policy: object, issues: string[] }}
 */
export function normalizeTriggerConfig(triggerConfig, defaults) {
  const raw = triggerConfig !== null && typeof triggerConfig === 'object' && !Array.isArray(triggerConfig) ? triggerConfig : {}
  const issues = []
  const num = (key, min, max, integer) => {
    const fallback = defaults[key]
    const value = raw[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push(`recall.trigger.${key}: expected a number; using ${fallback}`)
      return fallback
    }
    let out = Math.min(max, Math.max(min, value))
    if (integer) out = Math.trunc(out)
    if (out !== value) issues.push(`recall.trigger.${key}: clamped to ${out}`)
    return out
  }
  const mode = TRIGGER_MODES.includes(raw.mode) ? raw.mode : defaults.mode
  if (raw.mode !== undefined && mode !== raw.mode) issues.push(`recall.trigger.mode: unknown mode ${JSON.stringify(raw.mode)}; using ${defaults.mode}`)
  const backend = TRIGGER_BACKENDS.includes(raw.backend) ? raw.backend : defaults.backend
  if (raw.backend !== undefined && backend !== raw.backend) issues.push(`recall.trigger.backend: unknown backend ${JSON.stringify(raw.backend)}; using ${defaults.backend}`)

  return {
    policy: {
      mode,
      backend,
      threshold: num('threshold', 0, 1, false),
      maxChars: num('maxChars', 16, 512, true),
      maxTokens: num('maxTokens', 16, 512, true),
      timeoutMs: num('timeoutMs', 10, 2000, true),
      maxConsecutiveSkips: num('maxConsecutiveSkips', 0, 1000, true),
      idleUnloadMs: num('idleUnloadMs', 0, 3600000, true),
      modelsDir: typeof raw.modelsDir === 'string' ? raw.modelsDir : defaults.modelsDir,
    },
    issues,
  }
}

/**
 * Apply runtime availability on top of the configured policy.
 *
 * @param {object} policy normalized policy
 * @param {{ available: boolean, reason?: string }} availability model/worker state
 * @returns {object} the policy plus `effectiveMode` and `fallback`
 */
export function applyAvailability(policy, availability) {
  const available = availability?.available === true
  if (policy.mode !== 'semantic') return { ...policy, effectiveMode: policy.mode, fallback: '' }
  if (available) return { ...policy, effectiveMode: 'semantic', fallback: '' }
  return {
    ...policy,
    effectiveMode: 'auto',
    fallback: availability?.reason || 'encoder unavailable',
  }
}

/**
 * Describe a resolved policy in one log line (no secrets, no paths beyond the
 * model directory the user configured).
 *
 * @param {object} policy
 * @returns {string}
 */
export function describePolicy(policy) {
  if (policy.effectiveMode === 'semantic') {
    return `passive trigger: semantic (threshold=${policy.threshold}, backend=${policy.backend}, modelsDir=${policy.modelsDir || 'unresolved'})`
  }
  if (policy.mode === 'semantic') {
    return `passive trigger: semantic requested but unavailable (${policy.fallback}); falling back to auto`
  }
  return `passive trigger: ${policy.effectiveMode}`
}
