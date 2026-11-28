/**
 * v1.6.0 passive trigger — gate rules.
 *
 * The gate turns one probability into the yes/no `lib/plugin.js` acts on. Its
 * contract is asymmetric on purpose:
 *
 *   - a hard cue triggers (the encoder may never veto "你还记得…");
 *   - a missing/timed-out encoder triggers (fail-open);
 *   - `mode='auto'` is the pre-1.6 behaviour and returns `trigger` without any
 *     evidence;
 *   - `mode='off'` returns `skip` with no evidence either.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { scoreCues } from '../engine/passive-trigger/cues.js'
import { cosine, createGateState, decidePassiveRecall, describeDecision, maxCosine } from '../engine/passive-trigger/gate.js'

const POLICY = { mode: 'semantic', effectiveMode: 'semantic', threshold: 0.5, maxConsecutiveSkips: 0 }
const AUTO = { mode: 'auto', effectiveMode: 'auto', threshold: 0.5, maxConsecutiveSkips: 0 }
const OFF = { mode: 'off', effectiveMode: 'off', threshold: 0.5, maxConsecutiveSkips: 0 }
const NEUTRAL = scoreCues('帮我写一个快速排序算法')

test('gate: cosine and maxCosine are well behaved', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1)
  assert.equal(cosine([1, 0], [0, 1]), 0)
  assert.equal(cosine([1, 0], [-1, 0]), -1)
  assert.equal(cosine([0, 0], [0, 1]), 0)
  assert.equal(cosine([1, 0], [1]), 0)
  assert.equal(maxCosine([1, 0], [[0, 1], [1, 0]]), 1)
  assert.equal(maxCosine([1, 0], []), -1)
})

test('gate: mode=auto triggers without any evidence', () => {
  const decision = decidePassiveRecall({ policy: AUTO, cues: NEUTRAL, semantic: null })
  assert.equal(decision.action, 'trigger')
  assert.equal(decision.reason, 'mode-auto')
})

test('gate: mode=off skips without any evidence', () => {
  const decision = decidePassiveRecall({ policy: OFF, cues: NEUTRAL, semantic: { score: 1 } })
  assert.equal(decision.action, 'skip')
  assert.equal(decision.reason, 'mode-off')
})

test('gate: a hard cue triggers even when the head would say no', () => {
  const cues = scoreCues('你还记得我们上次说的那个方案吗')
  const decision = decidePassiveRecall({ policy: POLICY, cues, semantic: { score: 0.01 } })
  assert.equal(decision.action, 'trigger')
  assert.equal(decision.reason, 'cue')
})

test('gate: a missing or non-finite score fails open', () => {
  for (const semantic of [null, undefined, {}, { score: Number.NaN }, { score: 'high' }]) {
    const decision = decidePassiveRecall({ policy: POLICY, cues: NEUTRAL, semantic })
    assert.equal(decision.action, 'trigger')
    assert.equal(decision.reason, 'no-model')
  }
})

test('gate: the score decides between trigger and skip', () => {
  const strong = decidePassiveRecall({ policy: POLICY, cues: NEUTRAL, semantic: { score: 0.9 } })
  assert.equal(strong.action, 'trigger')
  assert.equal(strong.reason, 'score')

  const weak = decidePassiveRecall({ policy: POLICY, cues: NEUTRAL, semantic: { score: 0.2 } })
  assert.equal(weak.action, 'skip')
  assert.equal(weak.reason, 'score-below')
  assert.equal(weak.score, 0.2)
})

test('gate: the threshold is read from the policy unless overridden', () => {
  const lenient = decidePassiveRecall({ policy: { ...POLICY, threshold: 0.1 }, cues: NEUTRAL, semantic: { score: 0.6 } })
  const strict = decidePassiveRecall({ policy: { ...POLICY, threshold: 0.9 }, cues: NEUTRAL, semantic: { score: 0.6 } })
  assert.equal(lenient.action, 'trigger')
  assert.equal(strict.action, 'skip')
  assert.equal(decidePassiveRecall({ policy: POLICY, cues: NEUTRAL, semantic: { score: 0.6 }, threshold: 0.1 }).action, 'trigger')
})

test('gate: hysteresis triggers after maxConsecutiveSkips skips', () => {
  const state = createGateState()
  const policy = { ...POLICY, threshold: 0.99, maxConsecutiveSkips: 3 }
  const actions = []
  for (let i = 0; i < 5; i += 1) actions.push(decidePassiveRecall({ policy, cues: NEUTRAL, semantic: { score: 0.5 }, state }))
  assert.deepEqual(actions.map((d) => d.action), ['skip', 'skip', 'skip', 'trigger', 'skip'])
  assert.equal(actions[3].reason, 'hysteresis')
})

test('gate: a trigger resets the skip counter and counters are tracked', () => {
  const state = createGateState()
  const policy = { ...POLICY, threshold: 0.99, maxConsecutiveSkips: 2 }
  decidePassiveRecall({ policy, cues: NEUTRAL, semantic: { score: 0.5 }, state })
  decidePassiveRecall({ policy, cues: NEUTRAL, semantic: { score: 0.5 }, state })
  assert.equal(state.skips, 2)
  const triggered = decidePassiveRecall({ policy: { ...policy, threshold: 0.5 }, cues: NEUTRAL, semantic: { score: 0.9 }, state })
  assert.equal(triggered.action, 'trigger')
  assert.equal(state.skips, 0)
  assert.equal(state.triggers, 1)
  assert.equal(state.lastReason, 'score')
  assert.equal(state.lastScore, 0.9)
})

test('gate: describeDecision summarises reason, score and cues', () => {
  const cues = scoreCues('照旧')
  const decision = decidePassiveRecall({ policy: POLICY, cues, semantic: null })
  const line = describeDecision(decision, 1.5)
  assert.match(line, /passive trigger: trigger \(cue\)/)
  assert.match(line, /cues=explicit:照旧/)
  assert.match(line, /1\.5ms/)

  const scored = decidePassiveRecall({ policy: POLICY, cues: NEUTRAL, semantic: { score: 0.1234 } })
  assert.match(describeDecision(scored), /score=0\.123/)
})
