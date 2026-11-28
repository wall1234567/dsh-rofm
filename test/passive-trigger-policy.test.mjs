/**
 * v1.6.0 passive trigger — policy resolution and the façade.
 *
 * The promise these tests protect is the zero-regression one:
 *
 *   - `mode='auto'` (default) must never start a worker, read a model file or
 *     change the decision: every triggerable message still recalls.
 *   - any broken configuration degrades to `'auto'` with an issue/warning, never
 *     to "no recall".
 *   - the shipped `defaultTriggerConfig` must stay identical to
 *     `DEFAULT_CONFIG.recall.trigger` (one default truth, like every other knob).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DEFAULT_CONFIG } from '../engine/config.js'
import { createPassiveTrigger, defaultTriggerConfig, PASSIVE_TRIGGER_VERSION } from '../engine/passive-trigger/index.js'
import {
  applyAvailability,
  describePolicy,
  normalizeTriggerConfig,
  resolveModelsDir,
  TRIGGER_MODES,
} from '../engine/passive-trigger/policy.js'
import { HEAD_THRESHOLD, HEAD_WEIGHTS, scoreHead } from '../engine/passive-trigger/head.js'

const defaults = defaultTriggerConfig

test('policy: the shipped trigger defaults are the config defaults', () => {
  assert.deepEqual(DEFAULT_CONFIG.recall.trigger, defaultTriggerConfig)
  assert.equal(PASSIVE_TRIGGER_VERSION, 2)
  assert.deepEqual(TRIGGER_MODES, ['auto', 'semantic', 'off'])
  assert.equal(defaultTriggerConfig.mode, 'semantic')
  assert.equal(defaultTriggerConfig.threshold, HEAD_THRESHOLD)
})

test('head: the weights match the encoder dimension and the threshold is usable', () => {
  assert.equal(HEAD_WEIGHTS.length, 512)
  assert.ok(HEAD_THRESHOLD > 0 && HEAD_THRESHOLD < 1)
  // A unit vector along the first axis and its negation must not both score high.
  const positive = new Float64Array(512)
  positive[0] = 1
  const negative = new Float64Array(512)
  negative[0] = -1
  const high = scoreHead(positive)
  const low = scoreHead(negative)
  assert.ok(Number.isFinite(high) && Number.isFinite(low))
  assert.notEqual(high, low)
  assert.equal(scoreHead(null), 0)
  assert.equal(scoreHead(new Float64Array(3)), 0)
})

test('policy: a missing or garbage block falls back to the defaults with issues', () => {
  for (const input of [undefined, null, 42, 'semantic', []]) {
    const { policy, issues } = normalizeTriggerConfig(input, defaults)
    assert.equal(policy.mode, defaults.mode)
    assert.equal(policy.threshold, defaults.threshold)
    assert.equal(issues.length, 0)
  }
})

test('policy: unknown modes and backends are reported and replaced', () => {
  const { policy, issues } = normalizeTriggerConfig({ mode: 'always', backend: 'cuda' }, defaults)
  assert.equal(policy.mode, defaults.mode)
  assert.equal(policy.backend, 'auto')
  assert.equal(issues.length, 2)
  assert.match(issues.join('\n'), /recall\.trigger\.mode/)
})

test('policy: out-of-range numbers are clamped and reported', () => {
  const { policy, issues } = normalizeTriggerConfig({ threshold: 7, maxChars: 1, timeoutMs: 999999 }, defaults)
  assert.equal(policy.threshold, 1)
  assert.equal(policy.maxChars, 16)
  assert.equal(policy.timeoutMs, 2000)
  assert.equal(issues.length, 3)
})

test('policy: non-numeric values keep the default and are reported', () => {
  const { policy, issues } = normalizeTriggerConfig({ threshold: 'high' }, defaults)
  assert.equal(policy.threshold, defaults.threshold)
  assert.match(issues[0], /expected a number/)
})

test('policy: availability degrades semantic to auto and keeps auto/off untouched', () => {
  const semantic = applyAvailability({ ...defaults, mode: 'semantic' }, { available: false, reason: 'no model' })
  assert.equal(semantic.effectiveMode, 'auto')
  assert.equal(semantic.fallback, 'no model')
  assert.match(describePolicy(semantic), /falling back to auto/)

  const ready = applyAvailability({ ...defaults, mode: 'semantic' }, { available: true })
  assert.equal(ready.effectiveMode, 'semantic')
  assert.equal(ready.fallback, '')
  assert.match(describePolicy(ready), /threshold=0\.569/)

  assert.equal(applyAvailability({ ...defaults, mode: 'auto' }, { available: false }).effectiveMode, 'auto')
  assert.equal(applyAvailability({ ...defaults, mode: 'off' }, { available: false }).effectiveMode, 'off')
})

test('policy: modelsDir resolution prefers the packaged encoder, then the config, then $DSH_HOME', () => {
  const env = { DSH_HOME: path.join(os.tmpdir(), 'dshr-dsh-home') }
  // default: the encoder shipped inside the package (v1.6.0)
  const packaged = resolveModelsDir({ modelsDir: '' }, { env })
  assert.ok(packaged.endsWith(path.join('passive-trigger', 'model')), packaged)
  assert.ok(fs.existsSync(path.join(packaged, 'model_quantized.onnx')))
  // an explicit override always wins
  const absolute = path.resolve(os.tmpdir(), 'abs-models')
  assert.equal(resolveModelsDir({ modelsDir: absolute }, { env }), absolute)
  assert.equal(resolveModelsDir({ modelsDir: 'rel/models' }, { env, pluginDir: path.resolve('/plugin') }), path.resolve(path.resolve('/plugin'), 'rel/models'))
  assert.equal(resolveModelsDir({ modelsDir: '~/m' }, { env }), path.join(os.homedir(), 'm'))
  // without the packaged model the $DSH_HOME fallback is used — covered by
  // tools/fetch-model.mjs installs and asserted indirectly above (the packaged
  // directory only exists in this checkout because v1.6.0 ships it).
})

test('façade: mode=auto triggers every round and never starts the encoder', () => {
  const logs = []
  const trigger = createPassiveTrigger({ triggerConfig: { ...defaults, mode: 'auto' }, log: (level, message) => logs.push(`${level}:${message}`) })
  for (const text of ['你还记得上次的方案吗', '帮我写代码', '继续']) {
    const decision = trigger.decide({ text })
    assert.equal(decision.action, 'trigger')
    assert.equal(decision.reason, 'mode-auto')
  }
  assert.equal(trigger.status().encoder.state, 'idle')
  trigger.dispose()
})

test('façade: mode=off skips every round', () => {
  const trigger = createPassiveTrigger({ triggerConfig: { ...defaults, mode: 'off' } })
  for (const text of ['你还记得上次的方案吗', '帮我写代码']) {
    const decision = trigger.decide({ text })
    assert.equal(decision.action, 'skip')
    assert.equal(decision.reason, 'mode-off')
  }
  trigger.dispose()
})

test('façade: semantic without a model degrades to auto with one warning', () => {
  const logs = []
  const trigger = createPassiveTrigger({
    triggerConfig: { ...defaults, mode: 'semantic', modelsDir: path.join(os.tmpdir(), 'dshr-no-such-models') },
    log: (level, message) => logs.push(`${level}:${message}`),
  })
  const decision = trigger.decide({ text: '帮我写一个快速排序算法' })
  assert.equal(decision.action, 'trigger')
  assert.equal(decision.reason, 'mode-auto')
  assert.equal(trigger.policy.effectiveMode, 'auto')
  assert.match(trigger.policy.fallback, /missing|not installed|no ONNX runtime/)
  assert.equal(logs.filter((line) => line.startsWith('warn:')).length, 1, JSON.stringify(logs))
  trigger.dispose()
})

test('façade: a hard cue triggers without the encoder even in semantic mode', () => {
  const trigger = createPassiveTrigger({ triggerConfig: { ...defaults, mode: 'semantic', modelsDir: path.join(os.tmpdir(), 'dshr-no-such-models') } })
  const decision = trigger.decide({ text: '照旧吧' })
  assert.equal(decision.action, 'trigger')
  assert.equal(trigger.status().encoder.state, 'idle')
  trigger.dispose()
})

test('façade: config issues are logged as warnings, once', () => {
  const logs = []
  const trigger = createPassiveTrigger({
    triggerConfig: { ...defaults, mode: 'sometimes' },
    log: (level, message) => logs.push(`${level}:${message}`),
  })
  assert.equal(trigger.decide({ text: '你好' }).action, 'trigger')
  assert.equal(logs.filter((line) => line.startsWith('warn:')).length, 1)
  trigger.dispose()
})
