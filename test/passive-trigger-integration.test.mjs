/**
 * v1.6.0 passive trigger — end-to-end through the real inbox path.
 *
 * `skipPassiveRecall` unit tests prove the gate; this file proves the *wiring*:
 * a real `RofmPlugin.onInboxInserted` call, a real memory store, a real recall.
 *
 * The three properties that matter:
 *
 *   1. `mode='auto'` (default) still injects the recall block for a matching
 *      message — byte-for-byte the v1.5.9 path.
 *   2. `mode='off'` injects nothing, **but every side effect of the message
 *      insert still runs** (the message is de-duplicated as seen and the QQ α
 *      gate is recorded). That is the contract that makes a skipped round safe:
 *      only the lookup is skipped, not the bookkeeping.
 *   3. `mode='semantic'` with a warm encoder triggers on a hard cue and skips a
 *      bare "继续" — the model, the worker and the gate together.
 *
 * The last group needs the pinned encoder; it is skipped when no model
 * directory is available (see `test/passive-trigger-encoder.test.mjs`).
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { RofmPlugin } from '../lib/plugin.js'
import { probeEncoder } from '../engine/passive-trigger/embedder.js'
import { defaultTriggerConfig } from '../engine/passive-trigger/index.js'
import { resolveModelsDir } from '../engine/passive-trigger/policy.js'

const tempDirs = []
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dshr-trigger-e2e-'))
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

const modelsDir = process.env.ROFM_TRIGGER_MODELS || resolveModelsDir(defaultTriggerConfig, {})
const encoderProbe = probeEncoder({ modelsDir })
const modelSkip = encoderProbe.available ? false : encoderProbe.reason

/** Write one scored, recallable memory folder (same shape as the real store). */
function writeMemoryFolder(memoryDir, id, { keywords = [], text = `CONTENT-${id}`, alpha = 0.9 } = {}) {
  const dir = path.join(memoryDir, id)
  mkdirSync(dir, { recursive: true })
  const createdAt = Date.now() - 60_000
  const messages = [{ role: 'user', content: text }]
  const meta = { version: 1, id, createdAt, alpha, beta: 0, keywords, title: text.slice(0, 40), scored: true, stats: { messages: 1, chars: text.length, tokens: 10 } }
  writeFileSync(path.join(dir, 'context.json'), JSON.stringify({ version: 1, id, createdAt, messages }))
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta))
  let index = { version: 1, updatedAt: Date.now(), nextCounter: 1, folders: [] }
  try {
    index = JSON.parse(readFileSync(path.join(memoryDir, 'index.json'), 'utf8'))
  } catch {
    index = { version: 1, updatedAt: Date.now(), nextCounter: 1, folders: [] }
  }
  index.folders = (index.folders ?? []).filter((folder) => folder.id !== id)
  index.folders.push({ id, createdAt, alpha, beta: 0, keywords, chars: text.length, tokens: 10, messageCount: 1, title: text.slice(0, 40), scored: true })
  writeFileSync(path.join(memoryDir, 'index.json'), JSON.stringify(index))
  return id
}

function makeSession(id) {
  return {
    id,
    header: { origin: 'main' },
    windowTokens: 100000,
    deriveMessages: () => [],
    requestContext: () => ({ contextWindow: 100000 }),
  }
}

function makePlugin(memoryDir, triggerConfig) {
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
    storage: { dir: memoryDir, perSession: false },
    recall: { enabled: true, mode: 'fair', firstGenMax: 10, trigger: triggerConfig },
    compress: { enabled: false },
    logging: { enabled: true, verbose: true },
    compat: { qqBots: 'off' },
    time: { mode: 'off' },
    event: { mode: 'off' },
    location: { mode: 'off' },
    person: { mode: 'off' },
    timeTag: { mode: 'off' },
  })
  return { plugin, logs }
}

function userMessage(text, id = 'm-1') {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

test('e2e: mode=auto still injects the recall block', () => {
  const memoryDir = tempDir()
  writeMemoryFolder(memoryDir, 'mem-db', { keywords: ['数据库', '迁移', '方案'], text: '我把数据库迁移到 PostgreSQL 的方案定了' })
  const { plugin } = makePlugin(memoryDir, { mode: 'auto' })
  const session = makeSession('webui:auto-e2e')
  plugin.onInboxInserted({ agent: { session }, message: userMessage('你还记得上次说的数据库迁移方案吗') })
  const state = plugin.sessionState(session)
  assert.ok(state.text.includes('memory-db') || state.additions.length > 0, `expected an injected block, got ${JSON.stringify(state.text)}`)
  assert.equal(state.seenMessages.has('m-1'), true)
  plugin.disposePassiveTrigger()
})

test('e2e: mode=off injects nothing but keeps every side effect', () => {
  const memoryDir = tempDir()
  writeMemoryFolder(memoryDir, 'mem-db', { keywords: ['数据库', '迁移', '方案'], text: '我把数据库迁移到 PostgreSQL 的方案定了' })
  const { plugin, logs } = makePlugin(memoryDir, { mode: 'off' })
  const session = makeSession('group:123456')
  plugin.onInboxInserted({ agent: { session }, message: userMessage('你还记得上次说的数据库迁移方案吗') })
  const state = plugin.sessionState(session)
  assert.equal(state.additions.length, 0)
  assert.equal(state.text, '')
  // Side effects that must survive a skipped round:
  assert.equal(state.seenMessages.has('m-1'), true, 'message de-duplication still runs')
  assert.equal(typeof state.gateMinAlpha, 'number', 'the QQ α gate is still recorded for model-led recalls')
  assert.ok(logs.some((line) => line.includes('passive trigger: skip (mode-off)')), JSON.stringify(logs.slice(-3)))
  // A second delivery of the same message is ignored by de-duplication, not by
  // the trigger (the trigger is not consulted again).
  plugin.onInboxInserted({ agent: { session }, message: userMessage('你还记得上次说的数据库迁移方案吗') })
  assert.equal(state.additions.length, 0)
  plugin.disposePassiveTrigger()
})

test('e2e: mode=semantic without the encoder falls back to auto and recalls', () => {
  const memoryDir = tempDir()
  writeMemoryFolder(memoryDir, 'mem-db', { keywords: ['数据库', '迁移', '方案'], text: '我把数据库迁移到 PostgreSQL 的方案定了' })
  const { plugin, logs } = makePlugin(memoryDir, { mode: 'semantic', modelsDir: path.join(memoryDir, 'no-model-here') })
  const session = makeSession('webui:semantic-fallback')
  plugin.onInboxInserted({ agent: { session }, message: userMessage('你还记得上次说的数据库迁移方案吗') })
  const state = plugin.sessionState(session)
  assert.ok(state.additions.length > 0, 'fail-open must still recall')
  assert.ok(logs.some((line) => line.startsWith('warn:') && line.includes('falling back')), JSON.stringify(logs.slice(0, 3)))
  plugin.disposePassiveTrigger()
})

test('e2e: mode=semantic skips a bare acknowledgement on a warm encoder', { skip: modelSkip }, async () => {
  const memoryDir = tempDir()
  writeMemoryFolder(memoryDir, 'mem-db', { keywords: ['数据库', '迁移', '方案'], text: '我把数据库迁移到 PostgreSQL 的方案定了' })
  const { plugin } = makePlugin(memoryDir, { mode: 'semantic', modelsDir, timeoutMs: 5000 })
  // Warm the encoder before the synchronous inbox path runs (the DSH host does
  // this naturally between turns; a test cannot yield inside onInboxInserted).
  const warmed = await plugin.passiveTriggerFor(plugin.currentConfig()).waitForEncoder(60000)
  assert.equal(warmed, true, 'the encoder must warm up')
  const session = makeSession('webui:semantic-warm')

  plugin.onInboxInserted({ agent: { session }, message: userMessage('继续', 'm-ack') })
  const skippedState = plugin.sessionState(session)
  assert.equal(skippedState.additions.length, 0, 'an acknowledgement must not inject anything')

  plugin.onInboxInserted({ agent: { session }, message: userMessage('你还记得上次说的数据库迁移方案吗', 'm-cue') })
  assert.ok(plugin.sessionState(session).additions.length > 0, 'a hard cue must always recall')
  plugin.disposePassiveTrigger()
})
