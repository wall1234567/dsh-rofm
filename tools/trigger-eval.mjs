#!/usr/bin/env node
/**
 * dsh-rofm — passive-recall trigger evaluation (v1.6.0).
 *
 * This is the data-side gate for `recall.trigger.mode='semantic'`. It replays the
 * machine's own DSH session logs through the real trigger and answers three
 * questions:
 *
 *   1. **Trigger rate** — what share of real user rounds would still run the
 *      automatic recall? The design target is 40–60 % (down from 100 %).
 *   2. **Coverage** — of the rounds where the *main model* later called
 *      `memory_recall` itself (the passive recall did not carry the round; the
 *      handoff calls these the failure samples), how many does the trigger keep?
 *      The quality line is: coverage must not drop.
 *   3. **Cost** — the wall time the synchronous decision adds to the turn.
 *
 * How a round is recovered from a session log:
 *
 *   - `turn/start` opens a turn;
 *   - `user/message` with `source.kind === 'user'` is one real user round (the
 *     same filter as `recall.triggerSourceKinds`, so QQ/wake shells and
 *     approvals never count);
 *   - `tool/call` named `memory_recall` in that turn marks it as a positive.
 *
 * Caveat this tool prints on purpose: a handful of positives is not a
 * statistically meaningful coverage number. Run it on a machine with real usage
 * before enabling the feature; `--sweep` shows the whole trade-off curve so the
 * threshold can be chosen from data instead of taste.
 *
 * Usage:
 *   node tools/trigger-eval.mjs                     # current config, all logs
 *   node tools/trigger-eval.mjs --sweep             # threshold trade-off table
 *   node tools/trigger-eval.mjs --no-model          # cue-only floor, no encoder
 *   node tools/trigger-eval.mjs --limit 20 --json
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_CONFIG, loadConfig } from '../engine/config.js'
import { createPassiveTrigger, defaultTriggerConfig } from '../engine/passive-trigger/index.js'
import { scoreCues } from '../engine/passive-trigger/cues.js'
import { invokedAsMain } from './main-module.mjs'
import { decodeJournal } from './repair-session-log.mjs'

const USAGE = `dsh-rofm passive-trigger evaluation (zero dependencies)

Usage:
  node tools/trigger-eval.mjs [options]

Options:
  --sessions <dir>   session log root (default $DSH_HOME/sessions, i.e.
                     ~/.dsh/sessions)
  --models <dir>     encoder model directory (default: the config's modelsDir,
                     else $DSH_HOME/rofm/models)
  --config <file>    config.json to read the recall.trigger block from
                     (default: ./config.json when present)
  --mode <name>      force the trigger mode for this run: semantic (default) |
                     auto (measures the 100 % baseline) | off
  --threshold <n>    override the configured threshold for the single run
  --sweep            additionally print the trigger-rate/coverage curve
  --no-model         do not load the encoder (shows the cue-only floor)
  --limit <n>        only the newest N session logs
  --json             machine-readable summary on stdout
  --help             this text

Exit codes: 0 = report produced, 1 = cannot produce a report (bad arguments,
no session logs). A poor trigger rate is data, not an error.
`

/** Default DSH home (`$DSH_HOME`, else `~/.dsh`). */
function dshHome(env) {
  const explicit = env?.DSH_HOME?.trim?.() ?? ''
  if (explicit) return explicit
  try {
    return path.join(os.homedir(), '.dsh')
  } catch {
    return ''
  }
}

/** Every `*.jsonl` / `*.jsonl.zstd` log under `root` (bounded depth). */
export function findSessionLogs(root, limit = 0) {
  const files = []
  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  walk(root, 0)
  files.sort((a, b) => {
    try {
      return path.dirname(b).localeCompare(path.dirname(a))
    } catch {
      return 0
    }
  })
  return limit > 0 ? files.slice(0, limit) : files
}

/**
 * Recover rounds from one decoded session log.
 *
 * @param {string} text decoded JSONL
 * @param {string} sessionId
 * @returns {{ sessionId: string, turn: number, text: string, previous: string[], recallCalled: boolean }[]}
 */
export function extractRounds(text, sessionId) {
  const rounds = []
  let turn = 0
  const byTurn = new Map()
  const recallTurns = new Set()
  for (const line of text.split('\n')) {
    if (!line.startsWith('{"type":"')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'turn/start') {
      turn = Number.isFinite(event.data?.turn) ? event.data.turn : turn + 1
      continue
    }
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      const body = Array.isArray(event.data?.content)
        ? event.data.content.filter((part) => part?.type === 'text').map((part) => part.text).join(' ')
        : ''
      const normalized = body.replace(/\s+/g, ' ').trim()
      if (normalized.length === 0) continue
      const list = byTurn.get(turn) ?? []
      list.push(normalized)
      byTurn.set(turn, list)
      continue
    }
    if (event.type === 'tool/call' && event.data?.name === 'memory_recall') {
      recallTurns.add(Number.isFinite(event.data?.turn) ? event.data.turn : turn)
    }
  }
  const turns = [...byTurn.keys()].sort((a, b) => a - b)
  for (const current of turns) {
    const messages = byTurn.get(current)
    const roundText = messages.join(' | ')
    const index = turns.indexOf(current)
    const previous = []
    for (let back = index - 1; back >= 0 && previous.length < 2; back -= 1) {
      const earlier = byTurn.get(turns[back])
      if (earlier?.length > 0) previous.push(earlier[earlier.length - 1])
    }
    rounds.push({ sessionId, turn: current, text: roundText, previous, recallCalled: recallTurns.has(current) })
  }
  return rounds
}

/** Percentile of a numeric array (0 when empty). */
function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))]
}

/** Parse argv. */
export function parseArgs(argv) {
  const options = { sessions: '', models: undefined, config: '', mode: 'semantic', threshold: undefined, sweep: false, noModel: false, limit: 0, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      index += 1
      return value
    }
    switch (arg) {
      case '--sessions': options.sessions = next(); break
      case '--models': options.models = next(); break
      case '--config': options.config = next(); break
      case '--mode': options.mode = next(); break
      case '--threshold': options.threshold = Number(next()); break
      case '--sweep': options.sweep = true; break
      case '--no-model': options.noModel = true; break
      case '--limit': options.limit = Number(next()); break
      case '--json': options.json = true; break
      case '--help':
      case '-h': options.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (options.threshold !== undefined && !Number.isFinite(options.threshold)) throw new Error('--threshold must be a number')
  if (!['semantic', 'auto', 'off'].includes(options.mode)) throw new Error('--mode must be semantic, auto or off')
  if (options.limit !== 0 && (!Number.isFinite(options.limit) || options.limit < 1)) throw new Error('--limit must be a positive integer')
  return options
}

/** Resolve the trigger block: explicit `--config`, else ./config.json, else defaults. */
function resolveTriggerConfig(explicitPath) {
  const configPath = explicitPath || (existsSync('config.json') ? 'config.json' : '')
  if (!configPath) return { config: DEFAULT_CONFIG.recall.trigger, source: 'engine defaults' }
  try {
    const loaded = loadConfig(configPath)
    return { config: loaded?.recall?.trigger ?? DEFAULT_CONFIG.recall.trigger, source: configPath }
  } catch (error) {
    throw new Error(`cannot load ${configPath}: ${error?.message ?? error}`)
  }
}

/**
 * Run the evaluation.
 *
 * @param {string[]} argv
 * @param {{ log?: Function, error?: Function, env?: object }} [io]
 */
export async function main(argv = [], io = {}) {
  const log = io.log ?? ((line) => process.stdout.write(`${line}\n`))
  const error = io.error ?? ((line) => process.stderr.write(`${line}\n`))
  const options = parseArgs(argv)
  if (options.help) {
    log(USAGE)
    return { ok: true, help: true }
  }
  const env = io.env ?? process.env
  const sessionsRoot = options.sessions ? path.resolve(options.sessions) : path.join(dshHome(env), 'sessions')
  const files = findSessionLogs(sessionsRoot, options.limit)
  if (files.length === 0) {
    error(`trigger-eval: no session logs under ${sessionsRoot}`)
    return { ok: false, sessionsRoot, rounds: 0 }
  }

  const resolved = resolveTriggerConfig(options.config)
  // The tool exists to evaluate the semantic gate, so it runs `semantic` unless
  // the caller asks for the baseline (`--mode auto`) or the kill switch (`off`).
  const triggerConfig = { ...defaultTriggerConfig, ...resolved.config, mode: options.mode }
  if (options.noModel) triggerConfig.backend = 'web'
  if (options.models !== undefined) triggerConfig.modelsDir = options.models
  if (options.threshold !== undefined) triggerConfig.threshold = options.threshold

  const rounds = []
  for (const file of files) {
    let text
    try {
      text = decodeJournal(readFileSync(file))
    } catch (decodeError) {
      error(`trigger-eval: skipping ${file}: ${decodeError?.message ?? decodeError}`)
      continue
    }
    rounds.push(...extractRounds(text, path.dirname(file)))
  }
  if (rounds.length === 0) {
    error('trigger-eval: the session logs contain no real user rounds')
    return { ok: false, sessionsRoot, rounds: 0 }
  }

  const trigger = options.noModel
    ? null
    : createPassiveTrigger({
        triggerConfig,
        defaults: defaultTriggerConfig,
        log: (level, message) => {
          if (level === 'warn' || level === 'info') error(`[${level}] ${message}`)
        },
      })

  // Warm the encoder before the synchronous decision loop: `decide()` never
  // yields, so without this the worker's `ready` message would stay queued and
  // every round would fall back to "trigger" (the degraded path).
  const encoderReady = trigger === null ? false : await trigger.waitForEncoder(120000)

  const decisions = []
  const costs = []
  for (const round of rounds) {
    const startedAt = performance.now()
    let decision
    if (trigger === null) {
      // Cue-only floor: no encoder at all. A hard reference triggers, an
      // acknowledgement/greeting skips, and everything else keeps the v1.5.9
      // behaviour (trigger). This is the lower bound the semantic layer must beat
      // — it cannot skip anything the cues cannot classify.
      const cues = scoreCues(round.text)
      const action = cues.force ? 'trigger' : cues.suppress ? 'skip' : 'trigger'
      decision = {
        action,
        reason: cues.force ? 'cue' : cues.suppress ? 'cue-suppress' : 'ambiguous-trigger',
        score: null,
        cues,
      }
    } else {
      decision = trigger.decide({ text: round.text, previous: round.previous })
    }
    costs.push(performance.now() - startedAt)
    decisions.push({ round, decision })
  }

  const byReason = {}
  let triggered = 0
  for (const item of decisions) {
    byReason[item.decision.reason] = (byReason[item.decision.reason] ?? 0) + 1
    if (item.decision.action === 'trigger') triggered += 1
  }
  const positives = decisions.filter((item) => item.round.recallCalled)
  const covered = positives.filter((item) => item.decision.action === 'trigger')
  const skippedPositives = positives.filter((item) => item.decision.action !== 'trigger')

  const summary = {
    ok: true,
    sessionsRoot,
    logs: files.length,
    rounds: rounds.length,
    positives: positives.length,
    triggered,
    skipped: rounds.length - triggered,
    triggerRate: triggered / rounds.length,
    coverage: positives.length > 0 ? covered.length / positives.length : null,
    coveredPositives: covered.length,
    byReason,
    costMs: { p50: percentile(costs, 0.5), p95: percentile(costs, 0.95), max: Math.max(...costs) },
    policy: trigger === null ? { effectiveMode: 'cues-only', threshold: null, modelsDir: '' } : trigger.policy,
    encoder: trigger === null ? { state: 'disabled' } : trigger.status().encoder,
    encoderReady,
  }

  let sweep = null
  if (options.sweep) {
    sweep = []
    for (const threshold of [0.3, 0.4, 0.45, 0.5, 0.55, 0.6, 0.61, 0.65, 0.7, 0.8]) {
      let hits = 0
      let hitsPositives = 0
      for (const { round, decision } of decisions) {
        const forced = decision.cues?.force === true
        // The head score is already a probability; a round with no score at all
        // (encoder unavailable) is fail-open, exactly like the gate.
        const score = Number.isFinite(decision.score) ? decision.score : null
        const hit = forced || score === null ? true : score >= threshold
        if (hit) {
          hits += 1
          if (round.recallCalled) hitsPositives += 1
        }
      }
      sweep.push({ threshold, triggerRate: hits / rounds.length, coverage: positives.length > 0 ? hitsPositives / positives.length : null })
    }
    summary.sweep = sweep
  }
  summary.skippedPositives = skippedPositives.map((item) => ({ sessionId: item.round.sessionId, turn: item.round.turn, text: item.round.text.slice(0, 120), reason: item.decision.reason }))
  trigger?.dispose()

  if (options.json) {
    log(JSON.stringify(summary, null, 2))
    return summary
  }

  log(`session logs: ${files.length}   rounds: ${rounds.length}   positives (model called memory_recall): ${positives.length}`)
  log(`trigger=${triggered} (${(summary.triggerRate * 100).toFixed(1)}%)  skip=${summary.skipped}   reasons=${JSON.stringify(byReason)}`)
  log(`coverage: ${summary.coveredPositives}/${positives.length}${summary.coverage === null ? '' : ` (${(summary.coverage * 100).toFixed(0)}%)`}`)
  log(`decision cost: p50=${summary.costMs.p50.toFixed(2)}ms p95=${summary.costMs.p95.toFixed(2)}ms max=${summary.costMs.max.toFixed(1)}ms`)
  log(`policy: mode=${summary.policy.effectiveMode} threshold=${summary.policy.threshold} modelsDir=${summary.policy.modelsDir || '-'}`)
  log(`encoder: ${JSON.stringify(summary.encoder)}`)
  if (summary.encoder.state !== 'ready' && summary.encoder.state !== 'disabled') {
    error('warning: the encoder never became ready, so every ambiguous round falls back to "trigger"; the numbers above show the degraded path, not the semantic one')
  }
  if (positives.length < 20) {
    error(`warning: only ${positives.length} positive round(s); coverage is anecdotal, run this on a machine with real usage before enabling the mode`)
  }
  for (const item of summary.skippedPositives) log(`  missed positive: turn ${item.turn} (${item.reason}) ${JSON.stringify(item.text)}`)
  if (sweep) {
    log('')
    log('threshold  trigger%  coverage')
    for (const row of sweep) {
      log(`${row.threshold.toFixed(2)}      ${(row.triggerRate * 100).toFixed(1).padStart(6)}   ${row.coverage === null ? 'n/a' : `${(row.coverage * 100).toFixed(0)}%`}`)
    }
  }
  return summary
}

if (invokedAsMain(import.meta.url)) {
  const argv = process.argv.slice(2)
  try {
    const result = await main(argv, {})
    process.exit(result.ok ? 0 : 1)
  } catch (error) {
    process.stderr.write(`trigger-eval: ${error?.message ?? error}\n`)
    process.exit(1)
  }
}
