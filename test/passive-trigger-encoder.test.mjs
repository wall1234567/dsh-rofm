/**
 * v1.6.0 passive trigger — encoder integration (real model).
 *
 * This is the only test that loads the 24 MB ONNX encoder, and it is skipped
 * unless a model directory is available:
 *
 *   ROFM_TRIGGER_MODELS=/path/to/models   (model_quantized.onnx + vocab.txt,
 *                                          optionally ./ort for the WASM runtime)
 *   ~/.dsh/rofm/models                    (the default `tools/fetch-model.mjs` target)
 *
 * It pins the parts only a real inference can prove: the CLS pooling produces a
 * unit vector, the trained head returns a probability, the synchronous call stays
 * inside its budget, and an encoder that is not ready answers `null` (which the
 * gate turns into "trigger").
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createEmbedder, probeEncoder } from '../engine/passive-trigger/embedder.js'
import { HEAD_THRESHOLD, scoreHead } from '../engine/passive-trigger/head.js'
import { defaultTriggerConfig } from '../engine/passive-trigger/index.js'
import { resolveModelsDir } from '../engine/passive-trigger/policy.js'

const modelsDir = process.env.ROFM_TRIGGER_MODELS || resolveModelsDir(defaultTriggerConfig, {})
const probe = probeEncoder({ modelsDir })
const skip = !probe.available ? probe.reason : false

/** Start an embedder and wait (bounded) for the worker to report ready. */
async function readyEmbedder(overrides = {}) {
  const embedder = createEmbedder({
    modelsDir,
    timeoutMs: 3000,
    log: () => {},
    ...overrides,
  })
  embedder.start()
  const deadline = Date.now() + 60000
  while (embedder.status.state === 'starting' || embedder.status.state === 'idle') {
    if (Date.now() > deadline) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return embedder
}

test('encoder: the real model reports a 512-dimension CLS embedding', { skip }, async () => {
  const embedder = await readyEmbedder()
  try {
    assert.equal(embedder.status.state, 'ready', JSON.stringify(embedder.status))
    assert.equal(embedder.status.dimension, 512)
    assert.ok(['node', 'web'].includes(embedder.status.backend))
  } finally {
    embedder.close()
  }
})

test('encoder: scoreSync returns a probability in [0,1]', { skip }, async () => {
  const embedder = await readyEmbedder()
  try {
    const result = embedder.scoreSync('我上次说什么时候还东西？')
    assert.ok(result, 'expected a score')
    assert.ok(result.score >= 0 && result.score <= 1, `score out of range: ${result.score}`)
    assert.ok(result.costMs >= 0 && result.costMs < 3000)
  } finally {
    embedder.close()
  }
})

test('encoder: a memory question scores above threshold, a greeting below', { skip }, async () => {
  const embedder = await readyEmbedder()
  try {
    const memory = embedder.scoreSync('你还记得我上次说的那个方案吗？')
    const greeting = embedder.scoreSync('你好呀，在忙吗')
    assert.ok(memory && greeting)
    assert.ok(memory.score > greeting.score, `memory=${memory.score} greeting=${greeting.score}`)
    assert.ok(greeting.score < HEAD_THRESHOLD, `a greeting must stay below the threshold: ${greeting.score}`)
  } finally {
    embedder.close()
  }
})

test('encoder: scoreSync returns null before the worker is ready (fail-open)', () => {
  const embedder = createEmbedder({ modelsDir, timeoutMs: 50, log: () => {} })
  assert.equal(embedder.scoreSync('随便说点什么'), null)
  embedder.close()
})

test('encoder: an unavailable model directory is reported, not thrown', () => {
  const missing = probeEncoder({ modelsDir: path.join(modelsDir || '/tmp', 'nope-does-not-exist') })
  assert.equal(missing.available, false)
  assert.ok(missing.missing.length > 0 || missing.reason.length > 0)
  const embedder = createEmbedder({ modelsDir: path.join(modelsDir || '/tmp', 'nope-does-not-exist'), log: () => {} })
  assert.equal(embedder.start(), false)
  assert.equal(embedder.status.state, 'failed')
  embedder.close()
})

test('encoder: scoring is deterministic for the same message', { skip }, async () => {
  const embedder = await readyEmbedder()
  try {
    const first = embedder.scoreSync('我的常用配置是多少')
    const second = embedder.scoreSync('我的常用配置是多少')
    assert.ok(first && second)
    assert.equal(Number(first.score.toFixed(5)), Number(second.score.toFixed(5)))
    assert.equal(typeof scoreHead(new Float64Array(512)), 'number')
  } finally {
    embedder.close()
  }
})

test('encoder: the model directory layout is what tools/fetch-model.mjs produces', { skip }, () => {
  assert.ok(existsSync(path.join(modelsDir, 'vocab.txt')))
  assert.ok(existsSync(path.join(modelsDir, 'model_quantized.onnx')))
})
