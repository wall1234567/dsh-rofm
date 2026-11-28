/**
 * dsh-rofm passive trigger — gate.
 *
 * The gate turns one number into the yes/no that `lib/plugin.js` acts on. It is
 * pure: no I/O, no timers, no model, so every branch is unit-testable.
 *
 * The number comes from `head.js` (a logistic head on top of the frozen
 * bge-small-zh encoder) and is already a probability in [0, 1]; the gate only
 * compares it with the configured threshold. It deliberately does **not** mix in
 * deterministic cue weights any more: the head was fitted on messages that
 * include the cue-bearing phrasings, and adding hand-tuned logits on top would
 * double-count them and invalidate the calibrated threshold.
 *
 * Rules, in order:
 *
 *   1. `mode='off'` → skip. Nothing else runs.
 *   2. `mode='auto'` (and the semantic fallback) → trigger, exactly as before.
 *   3. A hard cue (`cues.force`, e.g. "你还记得…", "照旧") → trigger without an
 *      embedding. The encoder is never allowed to veto an explicit reference.
 *   4. No score (worker warming up, model missing, timeout) → trigger. Fail-open:
 *      a slow or broken encoder must never cost a memory lookup.
 *   5. `score >= threshold` → trigger.
 *   6. `skips >= maxConsecutiveSkips` (when non-zero) → trigger. Hysteresis for
 *      long sessions: even a gate that keeps saying "no" hands the model some
 *      recalled context every so often.
 *   7. Otherwise → skip.
 */

/**
 * Fresh per-session gate state.
 *
 * @returns {{ skips: number, triggers: number, lastAction: string, lastReason: string, lastScore: number|null }}
 */
export function createGateState() {
  return { skips: 0, triggers: 0, lastAction: '', lastReason: '', lastScore: null }
}

/**
 * Cosine similarity of two equal-length vectors (kept for the evaluation tools
 * and the encoder tests; the gate itself no longer uses it).
 *
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number} 0 for a missing/mismatched pair
 */
export function cosine(a, b) {
  if (!a || !b || typeof a.length !== 'number' || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na <= 0 || nb <= 0) return 0
  return dot / Math.sqrt(na * nb)
}

/**
 * Maximum cosine between one vector and a bank of vectors.
 * @param {ArrayLike<number>} vector
 * @param {ArrayLike<ArrayLike<number>>} bank
 * @returns {number} −1 when the bank is empty
 */
export function maxCosine(vector, bank) {
  let best = -1
  if (!bank || typeof bank.length !== 'number') return best
  for (let i = 0; i < bank.length; i += 1) {
    const value = cosine(vector, bank[i])
    if (value > best) best = value
  }
  return best
}

/**
 * Decide whether this round runs the automatic recall.
 *
 * @param {object} input
 * @param {object} input.policy resolved policy (`effectiveMode` included)
 * @param {ReturnType<import('./cues.js').scoreCues>} input.cues
 * @param {{ score: number }|null} input.semantic head score, or null when unavailable
 * @param {object} [input.state] `createGateState()` value (mutated)
 * @param {number} [input.threshold] overrides `policy.threshold`
 * @param {number} [input.maxConsecutiveSkips] overrides `policy.maxConsecutiveSkips`
 * @returns {{
 *   action: 'trigger'|'skip',
 *   reason: 'mode-off'|'mode-auto'|'cue'|'no-model'|'score'|'hysteresis'|'score-below',
 *   score: number|null,
 *   cues: object,
 * }}
 */
export function decidePassiveRecall(input) {
  const policy = input?.policy ?? {}
  const cues = input?.cues ?? { force: false, z: 0, suppress: false, reasons: [], evidence: {} }
  const state = input?.state
  const mode = policy.effectiveMode ?? policy.mode ?? 'auto'
  const record = (action, reason, extra = {}) => {
    if (state) {
      state.lastAction = action
      state.lastReason = reason
      state.lastScore = Number.isFinite(extra.score) ? extra.score : null
      if (action === 'trigger') {
        state.triggers += 1
        state.skips = 0
      } else {
        state.skips += 1
      }
    }
    return { action, reason, score: Number.isFinite(extra.score) ? extra.score : null, cues, ...extra }
  }

  if (mode === 'off') return record('skip', 'mode-off')
  if (mode !== 'semantic') return record('trigger', 'mode-auto')
  if (cues.force === true) return record('trigger', 'cue')

  const semantic = input?.semantic ?? null
  if (semantic === null || semantic === undefined || !Number.isFinite(semantic.score)) return record('trigger', 'no-model')

  const threshold = Number.isFinite(input?.threshold) ? input.threshold : policy.threshold
  const score = semantic.score
  const evidence = { score }
  if (score >= threshold) return record('trigger', 'score', evidence)

  const maxSkips = Number.isFinite(input?.maxConsecutiveSkips) ? input.maxConsecutiveSkips : policy.maxConsecutiveSkips
  if (Number.isFinite(maxSkips) && maxSkips > 0 && state && state.skips >= maxSkips) {
    return record('trigger', 'hysteresis', evidence)
  }
  return record('skip', 'score-below', evidence)
}

/**
 * One-line decision summary for the plugin log (debug level).
 *
 * @param {ReturnType<typeof decidePassiveRecall>} decision
 * @param {number} [costMs]
 * @returns {string}
 */
export function describeDecision(decision, costMs) {
  const parts = [`passive trigger: ${decision.action} (${decision.reason})`]
  if (decision.score !== null && decision.score !== undefined) parts.push(`score=${decision.score.toFixed(3)}`)
  const reasons = Array.isArray(decision.cues?.reasons) ? decision.cues.reasons : []
  if (reasons.length > 0) parts.push(`cues=${reasons.join(',')}`)
  if (Number.isFinite(costMs)) parts.push(`${costMs.toFixed(1)}ms`)
  return parts.join(' ')
}
