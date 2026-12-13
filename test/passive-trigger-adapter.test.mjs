/**
 * v1.6.0 passive trigger — adapter integration (`lib/plugin.js`).
 *
 * The trigger is wired into `onInboxInserted` after every side effect and before
 * any index work. These tests drive the adapter half directly (no DSH boot) and
 * pin the properties that make the feature safe to ship:
 *
 *   - `mode='auto'` never skips a round and never builds an encoder;
 *   - `mode='off'` skips (that is the documented meaning of the mode);
 *   - any failure inside the trigger falls back to "do the recall" (fail-open);
 *   - a config change rebuilds the trigger, a dispose tears it down;
 *   - every triggerable message is remembered for the continuity feature,
 *     including the rounds whose recall is skipped.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { RofmPlugin } from '../lib/plugin.js'
import { createGateState } from '../engine/passive-trigger/index.js'

const tempDirs = []
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dshr-trigger-'))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function makePlugin(triggerConfig, { verbose = false } = {}) {
  const logs = []
  const ctx = {
    logger: {
      info: (line) => logs.push(`info:${line}`),
      warn: (line) => logs.push(`warn:${line}`),
      debug: (line) => logs.push(`debug:${line}`),
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    effect(callback) {
      return callback()
    },
  }
  const plugin = new RofmPlugin(ctx, {
    enabled: true,
    storage: { dir: tempDir(), perSession: false },
    recall: { enabled: true, mode: 'fair', trigger: triggerConfig },
    compress: { enabled: false },
    logging: { enabled: true, verbose },
    compat: { qqBots: 'off' },
  })
  return { plugin, logs }
}

const AUTO = { mode: 'auto' }
const OFF = { mode: 'off' }

test('adapter: mode=auto never skips and never starts an encoder', () => {
  const { plugin, logs } = makePlugin(AUTO)
  const cfg = plugin.currentConfig()
  const session = { id: 'webui:auto' }
  const state = plugin.sessionState(session)
  plugin.rememberUserQuery(state, '你还记得上次的方案吗')
  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '你还记得上次的方案吗'), false)
  assert.equal(plugin.passiveTrigger.status().encoder.state, 'idle')
  assert.equal(logs.filter((line) => line.includes('passive trigger')).length, 0)
  plugin.disposePassiveTrigger()
})

test('adapter: mode=off skips every round and logs the decision', () => {
  const { plugin, logs } = makePlugin(OFF, { verbose: true })
  const cfg = plugin.currentConfig()
  const session = { id: 'webui:off' }
  const state = plugin.sessionState(session)
  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '帮我写代码'), true)
  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '再说一次'), true)
  assert.ok(logs.some((line) => line.includes('passive trigger: skip (mode-off)')))
  plugin.disposePassiveTrigger()
})

test('adapter: a missing model fails open (recall still runs) with one warning', () => {
  const { plugin, logs } = makePlugin({ mode: 'semantic', modelsDir: path.join(tempDir(), 'missing') })
  const cfg = plugin.currentConfig()
  const session = { id: 'webui:semantic-missing' }
  const state = plugin.sessionState(session)
  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '帮我写一个快速排序算法'), false)
  const warnings = logs.filter((line) => line.startsWith('warn:') && line.includes('passive trigger'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /falling back/)
  // A second round must not warn again.
  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '还是不行'), false)
  assert.equal(logs.filter((line) => line.startsWith('warn:') && line.includes('passive trigger')).length, 1)
  plugin.disposePassiveTrigger()
})

test('adapter: a skipped round clears the empty-recall hint state', () => {
  // A previous round ran a recall that found nothing, so the system prompt
  // carried EMPTY_RECALL_HINT. The next round is skipped by the trigger: no
  // retrieval happens, so the hint must not survive (it would claim "this turn
  // found nothing" when nothing was even tried).
  const { plugin } = makePlugin(OFF)
  const cfg = plugin.currentConfig()
  const session = { id: 'webui:skip-hint' }
  const state = plugin.sessionState(session)
  state.lastRecallEmpty = true
  state.additions = []
  state.text = ''
  assert.ok(plugin.recallSectionText({ agent: { session } }).includes('本次未自动回忆到相关记忆'))

  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '今天有点累'), true)
  assert.equal(state.lastRecallEmpty, false, 'a skipped round clears the empty-recall flag')
  assert.equal(plugin.recallSectionText({ agent: { session } }), '', 'no hint for a round that never recalled')
  plugin.disposePassiveTrigger()
})

test('adapter: a broken trigger instance never breaks the turn', () => {
  const { plugin } = makePlugin(AUTO)
  const cfg = plugin.currentConfig()
  const session = { id: 'webui:broken' }
  const state = plugin.sessionState(session)
  plugin.passiveTriggerFor(cfg)
  // Simulate a trigger that throws from decide().
  plugin.passiveTrigger = {
    decide() {
      throw new Error('boom')
    },
    dispose() {
      throw new Error('also boom')
    },
    status: () => ({ state: 'ready' }),
  }
  assert.equal(plugin.skipPassiveRecall(session, cfg, state, '随便'), false)
  plugin.disposePassiveTrigger()
  assert.equal(plugin.passiveTrigger, null)
})

test('adapter: the trigger is rebuilt when the trigger config changes', () => {
  const { plugin } = makePlugin(AUTO)
  const first = plugin.passiveTriggerFor(plugin.currentConfig())
  assert.equal(plugin.passiveTriggerFor(plugin.currentConfig()), first)
  // A different block (in-memory here) must produce a different instance.
  const second = plugin.passiveTriggerFor({ recall: { trigger: { mode: 'off' } } })
  assert.notEqual(second, first)
  plugin.disposePassiveTrigger()
})

test('adapter: rememberUserQuery keeps the 4 most recent texts, newest first', () => {
  const { plugin } = makePlugin(AUTO)
  const state = plugin.sessionState({ id: 'webui:recent' })
  for (const text of ['一', '二', '三', '四', '五']) plugin.rememberUserQuery(state, text)
  assert.deepEqual(plugin.passiveTriggerState(state).recent, ['五', '四', '三', '二'])
  plugin.rememberUserQuery(state, '   ')
  assert.deepEqual(plugin.passiveTriggerState(state).recent, ['五', '四', '三', '二'])
  plugin.rememberUserQuery(state, undefined)
  assert.deepEqual(plugin.passiveTriggerState(state).recent, ['五', '四', '三', '二'])
})

test('adapter: the gate state lives on the session state and survives rounds', () => {
  const { plugin } = makePlugin(OFF)
  const cfg = plugin.currentConfig()
  const state = plugin.sessionState({ id: 'webui:gate' })
  assert.deepEqual(plugin.passiveTriggerState(state).gate, createGateState())
  plugin.skipPassiveRecall({ id: 'webui:gate' }, cfg, state, '继续')
  plugin.skipPassiveRecall({ id: 'webui:gate' }, cfg, state, '继续')
  assert.equal(plugin.passiveTriggerState(state).gate.skips, 2)
  plugin.disposePassiveTrigger()
})
