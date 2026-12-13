/**
 * dsh-rofm engine — configuration.
 *
 * `DEFAULT_CONFIG` is the documented schema (docs/SPEC.md §2). `loadConfig`
 * deep-merges `DEFAULT_CONFIG <- config.json <- overrides` and validates every
 * knob: invalid values are replaced with their default and a human readable
 * string is appended to `cfg.warnings` (never throws, unknown keys preserved).
 *
 * @typedef {typeof DEFAULT_CONFIG & { warnings: string[] }} MemoryConfig
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ENGINE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Repository / plugin root (the DSH adapter `index.js` lives there). */
export const PLUGIN_ROOT = path.resolve(ENGINE_DIR, '..')

/** Built-in English stopwords (keyword extraction only, never α signals). */
const EN_STOPWORDS = [
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and', 'any',
  'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both',
  'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing', 'down', 'during', 'each', 'few',
  'for', 'from', 'further', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers',
  'herself', 'him', 'himself', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its',
  'itself', 'just', 'me', 'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'now', 'of',
  'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out', 'over',
  'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their',
  'theirs', 'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those',
  'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what',
  'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you',
  'your', 'yours', 'yourself', 'yourselves', 'ok', 'okay', 'yeah', 'please', 'thanks',
]

/** Built-in Chinese stopwords / filler words (keyword extraction only). */
const ZH_STOPWORDS = [
  '的', '了', '着', '过', '是', '在', '我', '你', '您', '他', '她', '它', '我们', '你们',
  '他们', '她们', '它们', '这', '那', '这个', '那个', '这些', '那些', '什么', '怎么',
  '怎样', '如何', '为什么', '可以', '需要', '应该', '必须', '一个', '一些', '没有',
  '不是', '就是', '还有', '然后', '因为', '所以', '但是', '如果', '的话', '一下',
  '已经', '现在', '可能', '知道', '觉得', '时候', '问题', '东西', '事情', '这样',
  '那样', '以及', '或者', '而且', '不过', '还是', '只是', '很多', '非常', '真的',
  '嗯', '哦', '啊', '吧', '呢', '吗', '呀', '呗', '把', '被', '给', '让', '从', '到',
  '对', '于', '与', '和', '及', '等', '中', '上', '下', '里', '后', '前', '会', '能',
  '要', '就', '都', '也', '又', '还', '很', '太', '更', '最', '好', '去', '来', '说',
  '做', '用', '请', '帮忙', '帮我', '麻烦', '谢谢', '请问', '一种', '一样', '一直',
  '那么', '这么', '这里', '那里', '看看', '一点', '而是', '并且', '虽然', '然而',
  '于是', '因此', '其中', '其他', '另外', '开始', '目前', '之前', '之后', '以后',
  '以前', '比较', '进行', '通过', '根据', '关于', '对于', '由于', '以便', '同时',
  '曾经', '正在', '继续', '一起', '不同', '相关', '所有', '每个', '任何', '当然',
  '其实', '基本', '一般', '大概', '就是', '这样', '那样', '时候', '现在',
]

/** Built-in zh + en stopword list exposed through `keywords.stopwords`. */
export const BUILTIN_STOPWORDS = Object.freeze([...EN_STOPWORDS, ...ZH_STOPWORDS])

// ---------------------------------------------------------------------------
// β (信赖度 / trust) — fixed constants, deliberately NOT configuration knobs
// ---------------------------------------------------------------------------

/** Lowest β. */
export const BETA_MIN = -10
/** Highest β. */
export const BETA_MAX = 10
/** β used when the model never scored a folder (old folders, heuristic path). */
export const DEFAULT_BETA = 0

/**
 * Normalize a β value: a finite number is clamped to [BETA_MIN, BETA_MAX] and
 * rounded to one decimal; anything else (undefined, NaN, ±Infinity, strings…)
 * falls back to DEFAULT_BETA. Never returns `-0`.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeBeta(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_BETA
  const clamped = Math.min(BETA_MAX, Math.max(BETA_MIN, value))
  const rounded = Math.round((clamped + Number.EPSILON) * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

export const DEFAULT_CONFIG = {
  compress: {
    enabled: true,
    triggerPercent: 60, // compress when the model context is above 60% of window
    compressPercent: 20, // remove the earliest 20% of the *used* context
    // v1.4.0 archive target: an archival must at least bring the context below
    // this percentage (removal floor). It is a *floor*, not a cap: when
    // compressPercent alone would leave the context above it, the span is
    // enlarged instead of capped. Must stay below `triggerPercent`.
    releaseTargetPercent: 50,
    // Set false to restore the v1.4.0 "cap just below trigger" behaviour (unit
    // fixtures with synthetic windows use it; product default is true).
    releaseFloorEnabled: true,
    contextWindowTokens: 0, // 0 = host-provided; > 0 overrides the window (adapter resolveContextWindow, CLI fallback)
    minContextTokens: 512, // never compress a tiny context
    minMessagesToCompress: 4,
    minChunkChars: 200, // a recall folder smaller than this is merged forward
    targetChunkChars: 1200, // split the removed span into folders of ~this size
    maxFoldersPerRun: 500, // safety cap per archival run
    keepRecentMessages: 2, // never remove the newest N messages
    // Turn-boundary alignment may remove more than compressPercent. If the next
    // user boundary would overshoot the target by more than this factor, fall
    // back to the previous boundary (remove less), so one archival cannot
    // accidentally delete half of the context.
    maxBoundaryOvershoot: 1.25,
    // --- v1.4.0 robustness (docs/SPEC.md §5) ---
    // Never remove the current turn's user message (or its tool pairs): a
    // mid-turn archival that hides the question being answered is a P0 defect.
    // When no legal cut point exists the archival is refused instead.
    protectCurrentTurn: true,
    // Refuse automatic archiving on a tiny context window unless the operator
    // explicitly opts in (`allowSmallWindow: true`); small windows self-amplify.
    allowSmallWindow: false,
    // A window below this token count counts as "small" (v1.4.0 sanity check).
    smallWindowTokens: 20000,
    // Reaching compress.hardLimitPercent (adapter) stops archiving instead of
    // retrying every model step (the retry loop used to grow the context).
    hardLimitStop: true,
    // Safety cap for one archival step (folders); combined with the amount the
    // remaining window can actually release.
    maxFoldersPerStep: 500,
  },
  importance: {
    min: 0.01, // α lower bound
    max: 1, // α upper bound
    warnAbove: 0.8, // warn when α goes above this
    weights: {
      // each signal is in [0,1]; weights are normalised before use
      keywords: 0.3,
      decisions: 0.25,
      userDensity: 0.2,
      code: 0.1,
      recency: 0.15,
    },
  },
  // v1.5.4 keyword cap: 查询 16 / 归档 16. One archived folder may carry 3~16
  // keywords; this governs *archival* keyword generation (engine/compress.js
  // heuristic path) and the memory_judge validation. Query-side extraction keeps
  // its own caps (RECALL_KEYWORDS_MAX=16 for the main paths, 8 for the "you said"
  // channel), so a folder's keyword budget never widens a query.
  keywords: {
    min: 3,
    max: 16,
    stopwords: [...BUILTIN_STOPWORDS],
    extraStopwords: [],
    matchMode: 'contains', // 'contains' | 'exact'
  },
  recall: {
    enabled: true,
    // v1.4.0 recall selector (docs/SPEC.md §6):
    //   'fair'          — FAIR-DRI: rare-term lane + high-α σ lane + register +
    //                     low-α probe/rotation + recycle (deterministic, default)
    //   'deterministic' — plain DRI + sticky ledger + priority block trim
    //                     (research / rollback control, no fair lanes)
    //   'legacy'        — v1.3.0 probability path (random rolls), kept for rollback
    mode: 'fair',
    firstGenMax: 10, // k: quota of folders added back per round (v1.3.0 value)
    hops: 0, // optional generation expansion rounds (0 = first generation only)
    maxRecalledBlocks: 64, // hard cap of the injected recall block
    maxRecalledChars: 120000, // hard cap of the injected recall block (chars)
    // The injected block is also capped at this share of the context window.
    maxWindowPercent: 10,
    // Optional α floor applied at query time (compat.memberMinAlpha overrides it
    // for QQ channel sessions). 0 = no gate.
    minAlpha: 0,
    persistInjected: true,
    sort: 'createdAt', // rendering order only (createdAt | alpha | generation)
    // --- legacy probability path only (mode === 'legacy') ------------------
    mu: 5, // p(n) = (1-erf((n-μ)/(σ√2))) / (1-erf((1-μ)/(σ√2)))
    sigma: 3,
    maxGeneration: 0, // 0 = unlimited
    probabilityScale: 1, // multiplier applied to every probability
    seed: 0, // 0 = non-deterministic; >0 = seeded PRNG (tests)
    // --- fairness lanes (mode === 'fair', docs/SPEC.md §6.2) ----------------
    fairness: {
      // α at or above this is "high importance" (protected by the high lanes).
      thetaHigh: 0.6,
      // Share of k reserved for the low-α rotation lane: r = round(k*ratio).
      exploreRatio: 0.2,
      // Slots of the rare-term probe lane (an explicitly referenced low-α
      // folder is injected in the same round).
      specificProbeSlots: 1,
      // "Rare" keyword: posting length <= τ with τ = max(minPosting, ceil(ratio*N)).
      rareTerm: { ratio: 0.002, minPosting: 8, scanCap: 512 },
      // Deferred high-α register: lookahead × k_H candidates are remembered,
      // capped at capFactor × k_H, delivered within ttlRounds rounds.
      register: { lookahead: 3, capFactor: 8, ttlRounds: 2 },
      // Re-inject a high-α folder that was trimmed out of the block when the
      // current query matches it again.
      queryBoost: true,
      // Cooldown before a trimmed/expired folder may be injected again.
      recycle: { enabled: true, cooldownRounds: 15, maxPerRound: 1 },
      // Ever-surfaced ledger (monotonic; only overflow evicts, lowest α first).
      ledger: { maxEntries: 10000, overflow: 'evict-lowest-alpha-last-seen' },
      // Priority block trim (replaces the v1.3.0 createdAt/FIFO trim).
      blockTrim: { policy: 'priority', protectCurrentQuery: true, pinHigh: true },
      // Per-round character budget for one recall round.
      roundBudget: { maxChars: 20000 },
    },
    // Plan A (v1.4.1 addendum): deterministic "category layer" for generic
    // high-α words. rofm recall is lexical; a memory about a preference may only
    // carry the keyword 「偏好」 while the user asks 「我的喜好是什么」 — no
    // literal overlap. A closed category lexicon bridges the synonyms without
    // embeddings: folders whose keywords/title contain any word of a class become
    // candidates for that class's synthetic posting, and a query containing any
    // word of the class adds that posting as a seed. Only entries with
    // alpha >= alphaMin take part (generic words must not flood low-α memories).
    categoryMatch: {
      enabled: true,
      alphaMin: 0.6,
      classes: {
        preference: {
          label: '喜好',
          words: ['喜好', '偏好', '喜欢', '爱好', '口味', '讨厌', '厌恶', '习惯', '爱吃', '爱喝', '不喜欢'],
        },
        agreement: { label: '约定', words: ['约定', '说好', '承诺', '以后都', '统一', '采用'] },
        decision: { label: '决定', words: ['决定', '确定', '结论', '方案'] },
        rule: { label: '规则', words: ['规则', '规范', '规定', '禁止', '必须'] },
        requirement: { label: '要求', words: ['要求', '需求', '参数', '配置'] },
        taboo: { label: '禁忌', words: ['禁忌', '忌讳'] },
      },
    },
    // --- v1.5.0 adaptive recall quota ---------------------------------------
    // A complex/large user message (several sub-questions, long text, many
    // keywords) raises the per-round quota to `complexQuota` (20). The rest of
    // the selector (round char budget, window cap, block trim) still applies, so
    // a bigger quota never bypasses the context safety rails.
    adaptiveQuota: {
      enabled: true,
      complexQuota: 20,
      complexMinClauses: 2,
      complexMinChars: 160,
      complexMinKeywords: 8,
    },
    // --- v1.5.5 high-relevance guaranteed quota ------------------------------
    // A folder that matches at least `minMatches` distinct query keywords is
    // "highly relevant"; up to `reserveSlots` such folders are guaranteed to
    // survive a small round quota. The guarantee is best effort: it appends free
    // slots first, then replaces the lowest-priority unprotected tail pick
    // (never a pick reserved by the assistant-utterance or clause lanes).
    highRelevance: {
      enabled: true,
      minMatches: 2,
      reserveSlots: 2,
    },
    // --- v1.5.0 multi-clause recall -----------------------------------------
    // A user message with several clauses is split on 。！？；/\n; every clause
    // gets its own keyword group and at least one recall slot (when candidates
    // exist). The clauses are reported back so the model can answer each
    // sub-question separately ("不知道" when a clause found nothing).
    clauseSplit: {
      enabled: true,
      maxClauses: 8,
      minClauseChars: 2,
    },
    // --- v1.5.0 tag mentions as automatic filters ---------------------------
    // Known location/person/event tag names occurring in the user message are
    // applied as hard filters (same-kind OR, cross-kind AND); bounded per kind.
    tagMentions: {
      enabled: true,
      maxTagsPerKind: 4,
    },
    // --- v1.5.0 "you said …" assistant-utterance recall ---------------------
    // The assistant's own archived utterances are indexed separately; when the
    // user message quotes them ("你说过/你之前说/你建议/你答应/你让我/你不是说"…)
    // this channel is searched too and a few slots are reserved for it.
    assistantSaid: {
      enabled: true,
      // Slots of the per-round quota reserved for the assistant-utterance channel
      // when a "你说过…" question is detected (0 = channel shares the normal quota).
      reserveSlots: 2,
    },
    // --- v1.6.0 passive-recall trigger --------------------------------------
    // The automatic (passive) recall used to run on every real user message.
    // `recall.trigger.mode='semantic'` first asks a 25 MB Chinese sentence
    // encoder (bge-small-zh-v1.5, int8 ONNX, downloaded outside the package by
    // `tools/fetch-model.mjs`) whether the round is likely to need archived
    // memory, and only then runs the same recall. `'auto'` — the default, and
    // the rollback — is byte-for-byte the pre-1.6 behaviour; `'off'` disables the
    // automatic path entirely (the model's own `memory_recall` tool still works).
    //
    // Any failure (missing model, missing ONNX runtime, worker crash, timeout)
    // degrades to `'auto'` with one WARN: the trigger must never be the reason a
    // user loses a memory lookup. `threshold` is the only tuning knob that
    // matters (score in [0,1], higher = more selective); `backend` and
    // `idleUnloadMs` are for troubleshooting. Overrides `extraNeed`/`extraNoNeed`
    // append example sentences (≤ 24 each) to the two prototype banks.
    trigger: {
      mode: 'semantic',
      backend: 'auto',
      threshold: 0.569,
      maxChars: 120,
      maxTokens: 128,
      timeoutMs: 250,
      maxConsecutiveSkips: 8,
      idleUnloadMs: 0,
      modelsDir: '',
    },
    // Render the folder's tags (event/location/person/time tags) inside the
    // injected recall block; old folders without tags render exactly as before.
    showTags: true,
    // v1.6.2: render each recalled memory's folder id in the block/tool heading
    // (`id=mem-…`), so the answering model can re-score any memory through
    // `memory_judge` — including high-α memories that the re-archive pass never
    // marks as `rescorePending`. `false` = pre-1.6.2 heading (rollback).
    showIds: true,
    // v1.6.0: render every recalled memory in a "computable" form — absolute
    // dates with weekday and relative time phrases in the archived text get an
    // inline absolute date computed from that memory's own anchor
    // (`前天(2026-05-25)`), so the answering model does not have to do date
    // arithmetic itself. v1.5.4: the heading reads 归档于 X（事件时间 Y） and the
    // preamble appends the time-caliber rule (cite the event time, never the
    // archive time). Engine default is off (v1.4/v1.5 rendering, byte-identical
    // fixtures); the packaged config.json enables it.
    computeDates: false,
  },
  // v1.4.0 time assistance (docs/SPEC.md §6.8). The index is strictly in-memory
  // (derived from index.folders, never written back); `createdAt` stays the
  // archival time, event times live in optional eventStart/eventEnd fields.
  time: {
    // 'off' = no event-time collection, no index, memory_recall ignores time args
    // 'index' = build the in-memory index but never constrain (engine default)
    // 'constrain' = full time-constrained recall (packaged config default)
    mode: 'index',
    // IANA zone used for day/month/year boundaries; '' = host local time.
    timezone: '',
    minRangeDays: 3, // a shorter explicit range is widened to this many days
    maxRangeDays: 366, // a longer range is truncated
    centerDayPriority: true, // a single-day query prefers the centre day (L0) first
    fallback: ['day3', 'month', 'year', 'all'], // widening ladder
    fallbackMinResults: 1, // widen while the filtered candidate set is smaller
    windowScanMax: 4096, // max buckets scanned for one query
    askUserHint: true, // tell the model it may ask the user for a time
    judgeEventTime: false, // 1.4.0: the scoring model cannot override event time
  },
  // v1.4.0 event constraint (docs/SPEC.md §6.9). Every folder may carry an
  // optional canonical `event` label (a trip, a work project, a review thread, a
  // long-running incident, …); one recall may then be constrained to one event.
  // The event index is derived in memory from index.folders and never persisted:
  // the canonical label lives in the folder meta, which stays the single truth.
  event: {
    // 'off' = ignore event args; 'index' = build the in-memory event index but
    // never filter (engine default); 'constrain' = filter (packaged default).
    mode: 'index',
    maxLabelLength: 60,
    // v1.5.0: one memory may belong to several events (a trip that also was a
    // work offsite, a project that had two review threads, …).
    maxPerFolder: 4,
    // "bidirectionally highly similar" = Dice coefficient
    //   2·|A∩B| / (|A|+|B|) >= threshold
    // (symmetric: neither label may be a small subset of the other; `metric` is
    // configurable for experiments: 'dice' | 'avg' | 'min').
    similarity: { metric: 'dice', threshold: 0.72, maxCandidates: 5 },
    askUserHint: true, // ambiguous/unknown results tell the model it may ask the user
    // v1.5.0: a similar-but-different label is no longer silently merged into an
    // existing canonical event; the model must approve (submit the existing
    // canonical label) before two labels become one event.
    mergeRequiresApproval: true,
    // The scoring-task block lists existing event labels so the model can reuse
    // the canonical one directly (bounded list, part of the task token budget).
    showExisting: true,
    showExistingLimit: 24,
  },
  // v1.5.0 location constraint (docs/SPEC.md §6.10). A location is an explicit
  // place named in the archived conversation; implicit-but-independent places are
  // allowed too ("家", "小明的家" — normalized by engine/tag-index.js). Tags are
  // produced by the scoring model (memory_judge) like event tags; the archive
  // path itself never calls a model.
  location: {
    // 'off' = ignore location args; 'index' = build the in-memory tag index but
    // never filter (engine default); 'constrain' = filter (packaged default).
    mode: 'index',
    maxLabelLength: 60,
    maxPerFolder: 8,
    // Automatic recall extracts known location tag names from the user message
    // and applies them as a hard filter (users chose "keyword trigger = filter").
    autoMention: true,
  },
  // v1.5.0 person constraint (docs/SPEC.md §6.10).
  person: {
    mode: 'index',
    maxLabelLength: 60,
    maxPerFolder: 8,
    autoMention: true,
  },
  // v1.5.0 time tags (docs/SPEC.md §6.10): fuzzy expressions found in the
  // archived messages ("昨天", "下周二", "三天后", …) are converted to absolute
  // half-open [from, to) intervals by engine/relative-time.js at archive time and
  // stored on the folder. Time-filtered recall prefers these tags over the
  // eventStart/eventEnd interval ("回忆侧优先用标签").
  timeTag: {
    // 'off' = no collection/index/filter; 'index' = index only (engine default);
    // 'constrain' = use tags for filtering (packaged default).
    mode: 'index',
    maxPerFolder: 8,
    // First day of the week for 周/星期/礼拜 expressions (1 = Monday, 7 = Sunday).
    weekStart: 1,
    maxSpanDays: 366,
  },
  // v1.5.0 memory-usage rules injected as a system-prompt section. The rules
  // tell the model how to answer multi-part questions, how to treat untagged
  // memories as unrelated, how to report conflicts and how to handle "you said".
  rules: {
    enabled: true,
  },
  // v1.4.0 scoring pipeline (docs/SPEC.md §4).
  scoring: {
    includeLegacy: false, // pre-1.2.0 / synthetic pending never enters the task list
    maxPending: 200, // backpressure threshold before an archive
    // 'never' | 'onPressure' | 'always' — heuristic scoring fallback policy.
    fallback: 'onPressure',
    // Rounds a scored-by-model promise may stay pending before the heuristic
    // fallback kicks in (plain sessions vs channel sessions).
    autoHeuristicAfterRounds: { plain: 4, channel: 2 },
    taskBudgetPercent: 15, // the memory task block is <= this share of the window
    taskMaxTokens: 12000, // ... and <= this many tokens
    order: 'newest', // 'newest' | 'mixed' | 'oldest' (pending task ordering)
    warnUniformAlpha: true, // warn on uniform α/β batches (quality telemetry)
    maxItemsPerJudge: 100, // memory_judge updates batch cap
    // v1.4.1: high-α preference/agreement memories MUST carry one category word
    // among their keywords (「喜好」「约定」…), otherwise an abstract question
    // ("我的喜好是什么" / "我们约定了什么") can never match them: rofm recall is
    // lexical, not semantic. The judge is told to submit the word itself; when it
    // does not, the adapter auto-detects the category from the folder text and
    // adds/replaces one keyword (with a non-blocking warning).
    categoryKeyword: {
      enabled: true,
      alphaMin: 0.6,
      words: ['喜好', '偏好', '习惯', '约定', '承诺', '决定', '规则', '要求', '禁忌'],
    },
  },
  // v1.4.0 keyword matching (docs/SPEC.md §6.6); both default off (no regression).
  match: {
    expandLatinCase: false, // also match differently-cased Latin words
    cjkBigram: false, // also match CJK bigrams of multi-char keywords
  },
  storage: {
    dir: 'memory', // relative to the plugin root
    indexFile: 'index.json',
    statsFile: 'stats.jsonl',
    maxFolders: 10000, // safety cap: refuse to create more
  },
  external: {
    enabled: false, // the plugin may call the engine out-of-process
    nodePath: '', // optional explicit node executable
    timeoutMs: 1500,
  },
  debug: { log: false },
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v)
const isInteger = (v) => isFiniteNumber(v) && Number.isInteger(v)
const MAX_UINT32 = 0xffffffff

function fmt(value) {
  if (value === undefined) return 'undefined'
  if (typeof value === 'function') return '[function]'
  try {
    const s = JSON.stringify(value)
    return s === undefined ? String(value) : s
  } catch {
    return String(value)
  }
}

function replaceValue(warnings, label, value, fallback, requirement) {
  warnings.push(`${label}: expected ${requirement}; got ${fmt(value)}, using ${fmt(fallback)}`)
  return fallback
}

/**
 * Validate `recall.categoryMatch.classes`: a plain object of
 * `classKey -> { label?: string, words: string[] }` (a bare `words` array is
 * also accepted). Words are NFKC/lower-cased and deduplicated; invalid class
 * definitions are dropped with a warning. Never throws.
 */
function categoryClassesField(warnings, label, value, fallback) {
  if (!isPlainObject(value)) {
    return replaceValue(warnings, label, value, cloneConfig(fallback), 'an object of { label?, words: string[] } classes')
  }
  const out = {}
  let count = 0
  for (const key of Object.keys(value).sort()) {
    if (count >= 32) {
      warnings.push(`${label}: at most 32 category classes are supported; the rest were ignored`)
      break
    }
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(key)) {
      warnings.push(`${label}.${key}: class key must match [A-Za-z][A-Za-z0-9_-]*; ignored`)
      continue
    }
    const def = value[key]
    const rawWords = Array.isArray(def) ? def : isPlainObject(def) ? def.words : null
    if (!Array.isArray(rawWords)) {
      warnings.push(`${label}.${key}: expected a words array; ignored`)
      continue
    }
    const words = []
    for (const word of rawWords) {
      if (typeof word !== 'string') continue
      const normalized = word.normalize('NFKC').toLowerCase().trim()
      if (normalized.length === 0 || words.includes(normalized)) continue
      words.push(normalized)
      if (words.length >= 64) break
    }
    if (words.length === 0) {
      warnings.push(`${label}.${key}: no usable words; ignored`)
      continue
    }
    const classLabel = isPlainObject(def) && typeof def.label === 'string' && def.label.trim().length > 0
      ? def.label.trim()
      : key
    out[key] = { label: classLabel, words }
    count += 1
  }
  if (count === 0) return replaceValue(warnings, label, value, cloneConfig(fallback), 'at least one non-empty category class')
  return out
}

function numberField(warnings, label, value, fallback, opts = {}) {
  const { min = -Infinity, max = Infinity, integer = false, gt } = opts
  if (isFiniteNumber(value) && (!integer || Number.isInteger(value)) && (gt === undefined ? value >= min : value > gt) && value <= max) {
    return value
  }
  const kind = integer ? 'integer' : 'number'
  const requirement = gt === undefined
    ? `${kind} in [${min}, ${max}]`
    : `${kind} > ${gt}${max !== Infinity ? ` and <= ${max}` : ''}`
  return replaceValue(warnings, label, value, fallback, requirement)
}

function percentField(warnings, label, value, fallback) {
  if (isFiniteNumber(value) && value > 0 && value <= 100) return value
  return replaceValue(warnings, label, value, fallback, 'percentage in (0, 100]')
}

function booleanField(warnings, label, value, fallback) {
  if (typeof value === 'boolean') return value
  return replaceValue(warnings, label, value, fallback, 'boolean')
}

function enumField(warnings, label, value, allowed, fallback) {
  if (allowed.includes(value)) return value
  return replaceValue(warnings, label, value, fallback, `one of ${allowed.map((v) => fmt(v)).join(', ')}`)
}

function nonEmptyStringField(warnings, label, value, fallback) {
  if (typeof value === 'string' && value.trim()) return value
  return replaceValue(warnings, label, value, fallback, 'non-empty string')
}

function stringArrayField(warnings, label, value, fallback) {
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.slice()
  return replaceValue(warnings, label, value, fallback, 'array of strings')
}

/**
 * Array of strings restricted to `allowed`; unknown entries are dropped (with a
 * warning) so a hand-edited config cannot silently disable the whole feature.
 */
function enumArrayField(warnings, label, value, allowed, fallback) {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    return replaceValue(warnings, label, value, fallback, `array of ${allowed.map((v) => fmt(v)).join('|')}`)
  }
  const kept = []
  for (const item of value) {
    if (allowed.includes(item)) {
      if (!kept.includes(item)) kept.push(item)
    } else {
      warnings.push(`${label}: unknown value ${fmt(item)} ignored (allowed: ${allowed.join(', ')})`)
    }
  }
  return kept.length > 0 ? kept : fallback.slice()
}

/**
 * An IANA time zone name (or '' = host local). Validated through Intl instead of
 * a hard-coded list so every zone the runtime knows about is accepted.
 */
function timezoneField(warnings, label, value, fallback) {
  if (typeof value !== 'string') return replaceValue(warnings, label, value, fallback, "IANA time zone name or ''")
  const zone = value.trim()
  if (zone === '') return ''
  try {
    // Throws RangeError for an unknown zone.
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return zone
  } catch {
    return replaceValue(warnings, label, value, fallback, "a valid IANA time zone name or ''")
  }
}

/** Validate one flat object of numeric knobs (helper for v1.4.0 sub-blocks). */
function numberBlock(warnings, label, value, defaults, specs) {
  const source = isPlainObject(value) ? value : null
  if (!source) {
    warnings.push(`${label}: expected an object; using defaults`)
    return cloneConfig(defaults)
  }
  const out = { ...source }
  for (const [key, spec] of Object.entries(specs)) {
    out[key] = numberField(warnings, `${label}.${key}`, source[key], defaults[key], spec)
  }
  return out
}

/**
 * Assign an own data property. A plain `target[key] = value` for a JSON key
 * named `__proto__` would invoke Object.prototype's setter and replace the
 * object prototype instead of storing the key (prototype pollution); unknown
 * config keys must be preserved (docs/SPEC.md §2), so define it as data.
 */
function setOwnProperty(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
  } else {
    target[key] = value
  }
}

/** Deep clone plain objects / arrays (used to protect DEFAULT_CONFIG). */
export function cloneConfig(value) {
  if (Array.isArray(value)) return value.map((v) => cloneConfig(v))
  if (isPlainObject(value)) {
    const out = {}
    for (const [k, v] of Object.entries(value)) setOwnProperty(out, k, cloneConfig(v))
    return out
  }
  return value
}

/**
 * Deep merge plain objects. Arrays are replaced (not concatenated) and unknown
 * keys are preserved, which keeps forward compatibility easy.
 */
export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return base
  const out = isPlainObject(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__') {
      // Own key, never the prototype setter (see setOwnProperty).
      setOwnProperty(out, key, isPlainObject(value) ? deepMerge({}, value) : Array.isArray(value) ? value.slice() : value)
      continue
    }
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value)
    else if (Array.isArray(value)) out[key] = value.slice()
    else out[key] = value
  }
  return out
}

/** Merge a partial (`patch`) into an already validated config. */
export function mergeConfig(base, patch) {
  return deepMerge(cloneConfig(base), patch)
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

/**
 * Validate an already merged config object. Returns a *new* object with the
 * defaults filled in, every value clamped/replaced and a fresh `warnings` array.
 * @param {object} [input]
 * @returns {MemoryConfig}
 */
export function validateConfig(input) {
  const warnings = []
  const cfg = deepMerge(cloneConfig(DEFAULT_CONFIG), isPlainObject(input) ? input : {})
  for (const group of ['compress', 'importance', 'keywords', 'recall', 'time', 'event', 'location', 'person', 'timeTag', 'rules', 'scoring', 'match', 'storage', 'external', 'debug']) {
    if (!isPlainObject(cfg[group])) {
      warnings.push(`${group}: expected an object; using defaults`)
      cfg[group] = cloneConfig(DEFAULT_CONFIG[group])
    }
  }
  const c = cfg.compress
  const imp = cfg.importance
  const kw = cfg.keywords
  const rec = cfg.recall
  const st = cfg.storage
  const ex = cfg.external

  // --- compress -----------------------------------------------------------
  c.enabled = booleanField(warnings, 'compress.enabled', c.enabled, DEFAULT_CONFIG.compress.enabled)
  c.triggerPercent = percentField(warnings, 'compress.triggerPercent', c.triggerPercent, DEFAULT_CONFIG.compress.triggerPercent)
  c.compressPercent = percentField(warnings, 'compress.compressPercent', c.compressPercent, DEFAULT_CONFIG.compress.compressPercent)
  c.releaseTargetPercent = percentField(warnings, 'compress.releaseTargetPercent', c.releaseTargetPercent, DEFAULT_CONFIG.compress.releaseTargetPercent)
  c.releaseFloorEnabled = booleanField(warnings, 'compress.releaseFloorEnabled', c.releaseFloorEnabled, DEFAULT_CONFIG.compress.releaseFloorEnabled)
  if (!(c.releaseTargetPercent < c.triggerPercent)) {
    warnings.push(
      `compress.releaseTargetPercent: must be < compress.triggerPercent (${c.triggerPercent}); ` +
        `the archive release floor is disabled for this config`,
    )
  }
  c.contextWindowTokens = numberField(warnings, 'compress.contextWindowTokens', c.contextWindowTokens, DEFAULT_CONFIG.compress.contextWindowTokens, { min: 0, integer: true })
  c.minContextTokens = numberField(warnings, 'compress.minContextTokens', c.minContextTokens, DEFAULT_CONFIG.compress.minContextTokens, { min: 0, integer: true })
  c.minMessagesToCompress = numberField(warnings, 'compress.minMessagesToCompress', c.minMessagesToCompress, DEFAULT_CONFIG.compress.minMessagesToCompress, { min: 1, integer: true })
  c.minChunkChars = numberField(warnings, 'compress.minChunkChars', c.minChunkChars, DEFAULT_CONFIG.compress.minChunkChars, { min: 1, integer: true })
  c.targetChunkChars = numberField(warnings, 'compress.targetChunkChars', c.targetChunkChars, DEFAULT_CONFIG.compress.targetChunkChars, { min: 1, integer: true })
  if (c.targetChunkChars < c.minChunkChars) {
    warnings.push(`compress.targetChunkChars: must be >= compress.minChunkChars (${c.minChunkChars}); raised to ${c.minChunkChars}`)
    c.targetChunkChars = c.minChunkChars
  }
  c.maxFoldersPerRun = numberField(warnings, 'compress.maxFoldersPerRun', c.maxFoldersPerRun, DEFAULT_CONFIG.compress.maxFoldersPerRun, { min: 1, integer: true })
  c.keepRecentMessages = numberField(warnings, 'compress.keepRecentMessages', c.keepRecentMessages, DEFAULT_CONFIG.compress.keepRecentMessages, { min: 0, integer: true })
  c.maxBoundaryOvershoot = numberField(warnings, 'compress.maxBoundaryOvershoot', c.maxBoundaryOvershoot, DEFAULT_CONFIG.compress.maxBoundaryOvershoot, { min: 1, max: 10 })
  // v1.4.0 robustness knobs.
  c.protectCurrentTurn = booleanField(warnings, 'compress.protectCurrentTurn', c.protectCurrentTurn, DEFAULT_CONFIG.compress.protectCurrentTurn)
  c.allowSmallWindow = booleanField(warnings, 'compress.allowSmallWindow', c.allowSmallWindow, DEFAULT_CONFIG.compress.allowSmallWindow)
  c.smallWindowTokens = numberField(warnings, 'compress.smallWindowTokens', c.smallWindowTokens, DEFAULT_CONFIG.compress.smallWindowTokens, { min: 0, integer: true })
  c.hardLimitStop = booleanField(warnings, 'compress.hardLimitStop', c.hardLimitStop, DEFAULT_CONFIG.compress.hardLimitStop)
  c.maxFoldersPerStep = numberField(warnings, 'compress.maxFoldersPerStep', c.maxFoldersPerStep, DEFAULT_CONFIG.compress.maxFoldersPerStep, { min: 1, integer: true })

  // --- importance ---------------------------------------------------------
  imp.min = numberField(warnings, 'importance.min', imp.min, DEFAULT_CONFIG.importance.min, { min: 0.01, max: 1 })
  imp.max = numberField(warnings, 'importance.max', imp.max, DEFAULT_CONFIG.importance.max, { min: 0.01, max: 1 })
  if (imp.min > imp.max) {
    warnings.push(`importance.min: must be <= importance.max (got min=${fmt(imp.min)}, max=${fmt(imp.max)}); using defaults`)
    imp.min = DEFAULT_CONFIG.importance.min
    imp.max = DEFAULT_CONFIG.importance.max
  }
  imp.warnAbove = numberField(warnings, 'importance.warnAbove', imp.warnAbove, DEFAULT_CONFIG.importance.warnAbove, { min: 0, max: 1 })
  if (!isPlainObject(imp.weights)) {
    imp.weights = cloneConfig(DEFAULT_CONFIG.importance.weights)
    warnings.push('importance.weights: expected an object of numbers; using defaults')
  } else {
    for (const key of Object.keys(DEFAULT_CONFIG.importance.weights)) {
      imp.weights[key] = numberField(warnings, `importance.weights.${key}`, imp.weights[key], DEFAULT_CONFIG.importance.weights[key], { min: 0 })
    }
    const sum = Object.values(DEFAULT_CONFIG.importance.weights).reduce((acc, _v, i) => acc + imp.weights[Object.keys(DEFAULT_CONFIG.importance.weights)[i]], 0)
    if (!(sum > 0)) {
      imp.weights = cloneConfig(DEFAULT_CONFIG.importance.weights)
      warnings.push('importance.weights: all weights are zero; using defaults')
    }
  }

  // --- keywords -----------------------------------------------------------
  kw.min = numberField(warnings, 'keywords.min', kw.min, DEFAULT_CONFIG.keywords.min, { min: 1, integer: true })
  kw.max = numberField(warnings, 'keywords.max', kw.max, DEFAULT_CONFIG.keywords.max, { min: 1, integer: true })
  if (kw.max < kw.min) {
    warnings.push(`keywords.max: must be >= keywords.min (${kw.min}); raised to ${kw.min}`)
    kw.max = kw.min
  }
  kw.stopwords = stringArrayField(warnings, 'keywords.stopwords', kw.stopwords, [...BUILTIN_STOPWORDS])
  kw.extraStopwords = stringArrayField(warnings, 'keywords.extraStopwords', kw.extraStopwords, [])
  kw.matchMode = enumField(warnings, 'keywords.matchMode', kw.matchMode, ['contains', 'exact'], DEFAULT_CONFIG.keywords.matchMode)

  // --- recall -------------------------------------------------------------
  rec.enabled = booleanField(warnings, 'recall.enabled', rec.enabled, DEFAULT_CONFIG.recall.enabled)
  rec.firstGenMax = numberField(warnings, 'recall.firstGenMax', rec.firstGenMax, DEFAULT_CONFIG.recall.firstGenMax, { min: 0, integer: true })
  rec.mu = numberField(warnings, 'recall.mu', rec.mu, DEFAULT_CONFIG.recall.mu, { gt: 0 })
  rec.sigma = numberField(warnings, 'recall.sigma', rec.sigma, DEFAULT_CONFIG.recall.sigma, { gt: 0 })
  rec.maxGeneration = numberField(warnings, 'recall.maxGeneration', rec.maxGeneration, DEFAULT_CONFIG.recall.maxGeneration, { min: 0, integer: true })
  rec.probabilityScale = numberField(warnings, 'recall.probabilityScale', rec.probabilityScale, DEFAULT_CONFIG.recall.probabilityScale, { min: 0 })
  rec.seed = numberField(warnings, 'recall.seed', rec.seed, DEFAULT_CONFIG.recall.seed, { min: 0, max: MAX_UINT32, integer: true })
  rec.sort = enumField(warnings, 'recall.sort', rec.sort, ['createdAt', 'alpha', 'generation'], DEFAULT_CONFIG.recall.sort)
  // --- recall v1.4.0 ------------------------------------------------------
  rec.mode = enumField(warnings, 'recall.mode', rec.mode, ['fair', 'deterministic', 'legacy'], DEFAULT_CONFIG.recall.mode)
  rec.hops = numberField(warnings, 'recall.hops', rec.hops, DEFAULT_CONFIG.recall.hops, { min: 0, max: 8, integer: true })
  rec.maxRecalledBlocks = numberField(warnings, 'recall.maxRecalledBlocks', rec.maxRecalledBlocks, DEFAULT_CONFIG.recall.maxRecalledBlocks, { min: 0, integer: true })
  rec.maxRecalledChars = numberField(warnings, 'recall.maxRecalledChars', rec.maxRecalledChars, DEFAULT_CONFIG.recall.maxRecalledChars, { min: 0, integer: true })
  rec.maxWindowPercent = percentField(warnings, 'recall.maxWindowPercent', rec.maxWindowPercent, DEFAULT_CONFIG.recall.maxWindowPercent)
  rec.minAlpha = numberField(warnings, 'recall.minAlpha', rec.minAlpha, DEFAULT_CONFIG.recall.minAlpha, { min: 0, max: 1 })
  rec.persistInjected = booleanField(warnings, 'recall.persistInjected', rec.persistInjected, DEFAULT_CONFIG.recall.persistInjected)
  const fair = rec.fairness
  const fairDefaults = DEFAULT_CONFIG.recall.fairness
  if (!isPlainObject(fair)) {
    warnings.push('recall.fairness: expected an object; using defaults')
    rec.fairness = cloneConfig(fairDefaults)
  } else {
    fair.thetaHigh = numberField(warnings, 'recall.fairness.thetaHigh', fair.thetaHigh, fairDefaults.thetaHigh, { min: 0, max: 1 })
    fair.exploreRatio = numberField(warnings, 'recall.fairness.exploreRatio', fair.exploreRatio, fairDefaults.exploreRatio, { min: 0, max: 1 })
    fair.specificProbeSlots = numberField(warnings, 'recall.fairness.specificProbeSlots', fair.specificProbeSlots, fairDefaults.specificProbeSlots, { min: 0, max: 8, integer: true })
    fair.rareTerm = numberBlock(warnings, 'recall.fairness.rareTerm', fair.rareTerm, fairDefaults.rareTerm, {
      ratio: { gt: 0, max: 1 },
      minPosting: { min: 1, integer: true },
      scanCap: { min: 1, integer: true },
    })
    fair.register = numberBlock(warnings, 'recall.fairness.register', fair.register, fairDefaults.register, {
      lookahead: { min: 1, integer: true },
      capFactor: { min: 1, integer: true },
      ttlRounds: { min: 1, integer: true },
    })
    fair.queryBoost = booleanField(warnings, 'recall.fairness.queryBoost', fair.queryBoost, fairDefaults.queryBoost)
    if (!isPlainObject(fair.recycle)) {
      warnings.push('recall.fairness.recycle: expected an object; using defaults')
      fair.recycle = cloneConfig(fairDefaults.recycle)
    } else {
      fair.recycle.enabled = booleanField(warnings, 'recall.fairness.recycle.enabled', fair.recycle.enabled, fairDefaults.recycle.enabled)
      fair.recycle.cooldownRounds = numberField(warnings, 'recall.fairness.recycle.cooldownRounds', fair.recycle.cooldownRounds, fairDefaults.recycle.cooldownRounds, { min: 0, max: 100000, integer: true })
      fair.recycle.maxPerRound = numberField(warnings, 'recall.fairness.recycle.maxPerRound', fair.recycle.maxPerRound, fairDefaults.recycle.maxPerRound, { min: 0, max: 8, integer: true })
    }
    if (!isPlainObject(fair.ledger)) {
      warnings.push('recall.fairness.ledger: expected an object; using defaults')
      fair.ledger = cloneConfig(fairDefaults.ledger)
    } else {
      fair.ledger.maxEntries = numberField(warnings, 'recall.fairness.ledger.maxEntries', fair.ledger.maxEntries, fairDefaults.ledger.maxEntries, { min: 1, integer: true })
      fair.ledger.overflow = enumField(warnings, 'recall.fairness.ledger.overflow', fair.ledger.overflow, ['evict-lowest-alpha-last-seen'], fairDefaults.ledger.overflow)
    }
    if (!isPlainObject(fair.blockTrim)) {
      warnings.push('recall.fairness.blockTrim: expected an object; using defaults')
      fair.blockTrim = cloneConfig(fairDefaults.blockTrim)
    } else {
      fair.blockTrim.policy = enumField(warnings, 'recall.fairness.blockTrim.policy', fair.blockTrim.policy, ['priority', 'fifo'], fairDefaults.blockTrim.policy)
      fair.blockTrim.protectCurrentQuery = booleanField(warnings, 'recall.fairness.blockTrim.protectCurrentQuery', fair.blockTrim.protectCurrentQuery, fairDefaults.blockTrim.protectCurrentQuery)
      fair.blockTrim.pinHigh = booleanField(warnings, 'recall.fairness.blockTrim.pinHigh', fair.blockTrim.pinHigh, fairDefaults.blockTrim.pinHigh)
    }
    fair.roundBudget = numberBlock(warnings, 'recall.fairness.roundBudget', fair.roundBudget, fairDefaults.roundBudget, {
      maxChars: { min: 0, integer: true },
    })
  }

  // --- recall.categoryMatch (v1.4.1 addendum) ----------------------------
  // Deterministic category layer for generic high-α words (plan A): a closed
  // synonym lexicon bridges 「喜好」/「偏好」/「喜欢」 without embeddings.
  const cy = rec.categoryMatch
  const cyDefaults = DEFAULT_CONFIG.recall.categoryMatch
  if (!isPlainObject(cy)) {
    if (cy !== undefined) warnings.push('recall.categoryMatch: expected an object; using defaults')
    rec.categoryMatch = cloneConfig(cyDefaults)
  } else {
    cy.enabled = booleanField(warnings, 'recall.categoryMatch.enabled', cy.enabled, cyDefaults.enabled)
    cy.alphaMin = numberField(warnings, 'recall.categoryMatch.alphaMin', cy.alphaMin, cyDefaults.alphaMin, { min: 0, max: 1 })
    cy.classes = categoryClassesField(warnings, 'recall.categoryMatch.classes', cy.classes, cyDefaults.classes)
  }

  // --- recall v1.5.0: adaptive quota / clause split / tag mentions / assistant
  const aq = rec.adaptiveQuota
  const aqDefaults = DEFAULT_CONFIG.recall.adaptiveQuota
  if (!isPlainObject(aq)) {
    if (aq !== undefined) warnings.push('recall.adaptiveQuota: expected an object; using defaults')
    rec.adaptiveQuota = cloneConfig(aqDefaults)
  } else {
    aq.enabled = booleanField(warnings, 'recall.adaptiveQuota.enabled', aq.enabled, aqDefaults.enabled)
    aq.complexQuota = numberField(warnings, 'recall.adaptiveQuota.complexQuota', aq.complexQuota, aqDefaults.complexQuota, { min: 1, max: 64, integer: true })
    aq.complexMinClauses = numberField(warnings, 'recall.adaptiveQuota.complexMinClauses', aq.complexMinClauses, aqDefaults.complexMinClauses, { min: 1, max: 32, integer: true })
    aq.complexMinChars = numberField(warnings, 'recall.adaptiveQuota.complexMinChars', aq.complexMinChars, aqDefaults.complexMinChars, { min: 1, integer: true })
    aq.complexMinKeywords = numberField(warnings, 'recall.adaptiveQuota.complexMinKeywords', aq.complexMinKeywords, aqDefaults.complexMinKeywords, { min: 1, integer: true })
  }
  const cs = rec.clauseSplit
  const csDefaults = DEFAULT_CONFIG.recall.clauseSplit
  if (!isPlainObject(cs)) {
    if (cs !== undefined) warnings.push('recall.clauseSplit: expected an object; using defaults')
    rec.clauseSplit = cloneConfig(csDefaults)
  } else {
    cs.enabled = booleanField(warnings, 'recall.clauseSplit.enabled', cs.enabled, csDefaults.enabled)
    cs.maxClauses = numberField(warnings, 'recall.clauseSplit.maxClauses', cs.maxClauses, csDefaults.maxClauses, { min: 1, max: 32, integer: true })
    cs.minClauseChars = numberField(warnings, 'recall.clauseSplit.minClauseChars', cs.minClauseChars, csDefaults.minClauseChars, { min: 1, max: 64, integer: true })
  }
  const tm2 = rec.tagMentions
  const tm2Defaults = DEFAULT_CONFIG.recall.tagMentions
  if (!isPlainObject(tm2)) {
    if (tm2 !== undefined) warnings.push('recall.tagMentions: expected an object; using defaults')
    rec.tagMentions = cloneConfig(tm2Defaults)
  } else {
    tm2.enabled = booleanField(warnings, 'recall.tagMentions.enabled', tm2.enabled, tm2Defaults.enabled)
    tm2.maxTagsPerKind = numberField(warnings, 'recall.tagMentions.maxTagsPerKind', tm2.maxTagsPerKind, tm2Defaults.maxTagsPerKind, { min: 1, max: 32, integer: true })
  }
  const as = rec.assistantSaid
  const asDefaults = DEFAULT_CONFIG.recall.assistantSaid
  if (!isPlainObject(as)) {
    if (as !== undefined) warnings.push('recall.assistantSaid: expected an object; using defaults')
    rec.assistantSaid = cloneConfig(asDefaults)
  } else {
    as.enabled = booleanField(warnings, 'recall.assistantSaid.enabled', as.enabled, asDefaults.enabled)
    as.reserveSlots = numberField(warnings, 'recall.assistantSaid.reserveSlots', as.reserveSlots, asDefaults.reserveSlots, { min: 0, max: 8, integer: true })
  }
  const hr = rec.highRelevance
  const hrDefaults = DEFAULT_CONFIG.recall.highRelevance
  if (!isPlainObject(hr)) {
    if (hr !== undefined) warnings.push('recall.highRelevance: expected an object; using defaults')
    rec.highRelevance = cloneConfig(hrDefaults)
  } else {
    hr.enabled = booleanField(warnings, 'recall.highRelevance.enabled', hr.enabled, hrDefaults.enabled)
    hr.minMatches = numberField(warnings, 'recall.highRelevance.minMatches', hr.minMatches, hrDefaults.minMatches, { min: 1, max: 16, integer: true })
    hr.reserveSlots = numberField(warnings, 'recall.highRelevance.reserveSlots', hr.reserveSlots, hrDefaults.reserveSlots, { min: 0, max: 8, integer: true })
  }
  // --- v1.6.0 passive-recall trigger --------------------------------------
  const trg = rec.trigger
  const trgDefaults = DEFAULT_CONFIG.recall.trigger
  if (!isPlainObject(trg)) {
    if (trg !== undefined) warnings.push('recall.trigger: expected an object; using defaults')
    rec.trigger = cloneConfig(trgDefaults)
  } else {
    trg.mode = enumField(warnings, 'recall.trigger.mode', trg.mode, ['auto', 'semantic', 'off'], trgDefaults.mode)
    trg.backend = enumField(warnings, 'recall.trigger.backend', trg.backend, ['auto', 'node', 'web'], trgDefaults.backend)
    trg.threshold = numberField(warnings, 'recall.trigger.threshold', trg.threshold, trgDefaults.threshold, { min: 0, max: 1 })
    trg.maxChars = numberField(warnings, 'recall.trigger.maxChars', trg.maxChars, trgDefaults.maxChars, { min: 16, max: 512, integer: true })
    trg.maxTokens = numberField(warnings, 'recall.trigger.maxTokens', trg.maxTokens, trgDefaults.maxTokens, { min: 16, max: 512, integer: true })
    trg.timeoutMs = numberField(warnings, 'recall.trigger.timeoutMs', trg.timeoutMs, trgDefaults.timeoutMs, { min: 10, max: 2000, integer: true })

    trg.maxConsecutiveSkips = numberField(warnings, 'recall.trigger.maxConsecutiveSkips', trg.maxConsecutiveSkips, trgDefaults.maxConsecutiveSkips, { min: 0, max: 1000, integer: true })
    trg.idleUnloadMs = numberField(warnings, 'recall.trigger.idleUnloadMs', trg.idleUnloadMs, trgDefaults.idleUnloadMs, { min: 0, max: 3600000, integer: true })
    trg.modelsDir = typeof trg.modelsDir === 'string' ? trg.modelsDir.trim() : ''
  }
  rec.showTags = booleanField(warnings, 'recall.showTags', rec.showTags, DEFAULT_CONFIG.recall.showTags)
  rec.showIds = booleanField(warnings, 'recall.showIds', rec.showIds, DEFAULT_CONFIG.recall.showIds)
  rec.computeDates = booleanField(warnings, 'recall.computeDates', rec.computeDates, DEFAULT_CONFIG.recall.computeDates)

  // --- time (v1.4.0) ------------------------------------------------------
  const tm = cfg.time
  const tmDefaults = DEFAULT_CONFIG.time
  tm.mode = enumField(warnings, 'time.mode', tm.mode, ['off', 'index', 'constrain'], tmDefaults.mode)
  tm.timezone = timezoneField(warnings, 'time.timezone', tm.timezone, tmDefaults.timezone)
  tm.minRangeDays = numberField(warnings, 'time.minRangeDays', tm.minRangeDays, tmDefaults.minRangeDays, { min: 1, integer: true })
  tm.maxRangeDays = numberField(warnings, 'time.maxRangeDays', tm.maxRangeDays, tmDefaults.maxRangeDays, { min: 1, integer: true })
  if (tm.maxRangeDays < tm.minRangeDays) {
    warnings.push(`time.maxRangeDays: must be >= time.minRangeDays (${tm.minRangeDays}); raised to ${tm.minRangeDays}`)
    tm.maxRangeDays = tm.minRangeDays
  }
  tm.centerDayPriority = booleanField(warnings, 'time.centerDayPriority', tm.centerDayPriority, tmDefaults.centerDayPriority)
  tm.fallback = enumArrayField(warnings, 'time.fallback', tm.fallback, ['day3', 'month', 'year', 'all'], tmDefaults.fallback)
  tm.fallbackMinResults = numberField(warnings, 'time.fallbackMinResults', tm.fallbackMinResults, tmDefaults.fallbackMinResults, { min: 0, integer: true })
  tm.windowScanMax = numberField(warnings, 'time.windowScanMax', tm.windowScanMax, tmDefaults.windowScanMax, { min: 1, integer: true })
  tm.askUserHint = booleanField(warnings, 'time.askUserHint', tm.askUserHint, tmDefaults.askUserHint)
  tm.judgeEventTime = booleanField(warnings, 'time.judgeEventTime', tm.judgeEventTime, tmDefaults.judgeEventTime)

  // --- event (v1.4.0) -----------------------------------------------------
  const ev = cfg.event
  const evDefaults = DEFAULT_CONFIG.event
  ev.mode = enumField(warnings, 'event.mode', ev.mode, ['off', 'index', 'constrain'], evDefaults.mode)
  ev.maxLabelLength = numberField(warnings, 'event.maxLabelLength', ev.maxLabelLength, evDefaults.maxLabelLength, { min: 1, max: 200, integer: true })
  ev.similarity = numberBlock(warnings, 'event.similarity', ev.similarity, evDefaults.similarity, {
    threshold: { min: 0, max: 1 },
    maxCandidates: { min: 1, max: 10, integer: true },
  })
  // `metric` is a string knob; validate it after numberBlock narrowed the numbers.
  if (!isPlainObject(ev.similarity)) ev.similarity = cloneConfig(evDefaults.similarity)
  ev.similarity.metric = enumField(warnings, 'event.similarity.metric', ev.similarity.metric, ['dice', 'avg', 'min'], evDefaults.similarity.metric)
  ev.askUserHint = booleanField(warnings, 'event.askUserHint', ev.askUserHint, evDefaults.askUserHint)
  // v1.5.0 multi-event + explicit merge approval.
  ev.maxPerFolder = numberField(warnings, 'event.maxPerFolder', ev.maxPerFolder, evDefaults.maxPerFolder, { min: 1, max: 32, integer: true })
  ev.mergeRequiresApproval = booleanField(warnings, 'event.mergeRequiresApproval', ev.mergeRequiresApproval, evDefaults.mergeRequiresApproval)
  ev.showExisting = booleanField(warnings, 'event.showExisting', ev.showExisting, evDefaults.showExisting)
  ev.showExistingLimit = numberField(warnings, 'event.showExistingLimit', ev.showExistingLimit, evDefaults.showExistingLimit, { min: 1, max: 200, integer: true })

  // --- v1.5.0 tag constraints (location / person / timeTag) ---------------
  // The three groups share the same shape: a mode switch, a label length cap and
  // a per-folder cap. `location`/`person` add `autoMention` (automatic recall
  // treats a known tag name in the user message as a hard filter).
  for (const kind of ['location', 'person']) {
    const group = cfg[kind]
    const defaults = DEFAULT_CONFIG[kind]
    group.mode = enumField(warnings, `${kind}.mode`, group.mode, ['off', 'index', 'constrain'], defaults.mode)
    group.maxLabelLength = numberField(warnings, `${kind}.maxLabelLength`, group.maxLabelLength, defaults.maxLabelLength, { min: 1, max: 200, integer: true })
    group.maxPerFolder = numberField(warnings, `${kind}.maxPerFolder`, group.maxPerFolder, defaults.maxPerFolder, { min: 1, max: 64, integer: true })
    group.autoMention = booleanField(warnings, `${kind}.autoMention`, group.autoMention, defaults.autoMention)
  }
  const tt = cfg.timeTag
  const ttDefaults = DEFAULT_CONFIG.timeTag
  tt.mode = enumField(warnings, 'timeTag.mode', tt.mode, ['off', 'index', 'constrain'], ttDefaults.mode)
  tt.maxPerFolder = numberField(warnings, 'timeTag.maxPerFolder', tt.maxPerFolder, ttDefaults.maxPerFolder, { min: 1, max: 64, integer: true })
  tt.weekStart = numberField(warnings, 'timeTag.weekStart', tt.weekStart, ttDefaults.weekStart, { min: 1, max: 7, integer: true })
  tt.maxSpanDays = numberField(warnings, 'timeTag.maxSpanDays', tt.maxSpanDays, ttDefaults.maxSpanDays, { min: 1, integer: true })

  // --- v1.5.0 memory-usage rules prompt section ---------------------------
  if (!isPlainObject(cfg.rules)) {
    warnings.push('rules: expected an object; using defaults')
    cfg.rules = cloneConfig(DEFAULT_CONFIG.rules)
  }
  cfg.rules.enabled = booleanField(warnings, 'rules.enabled', cfg.rules.enabled, DEFAULT_CONFIG.rules.enabled)

  // --- scoring (v1.4.0) ---------------------------------------------------
  const sc = cfg.scoring
  const scDefaults = DEFAULT_CONFIG.scoring
  sc.includeLegacy = booleanField(warnings, 'scoring.includeLegacy', sc.includeLegacy, scDefaults.includeLegacy)
  sc.maxPending = numberField(warnings, 'scoring.maxPending', sc.maxPending, scDefaults.maxPending, { min: 0, integer: true })
  sc.fallback = enumField(warnings, 'scoring.fallback', sc.fallback, ['never', 'onPressure', 'always'], scDefaults.fallback)
  sc.autoHeuristicAfterRounds = numberBlock(warnings, 'scoring.autoHeuristicAfterRounds', sc.autoHeuristicAfterRounds, scDefaults.autoHeuristicAfterRounds, {
    plain: { min: 0, integer: true },
    channel: { min: 0, integer: true },
  })
  sc.taskBudgetPercent = percentField(warnings, 'scoring.taskBudgetPercent', sc.taskBudgetPercent, scDefaults.taskBudgetPercent)
  sc.taskMaxTokens = numberField(warnings, 'scoring.taskMaxTokens', sc.taskMaxTokens, scDefaults.taskMaxTokens, { min: 0, integer: true })
  sc.order = enumField(warnings, 'scoring.order', sc.order, ['newest', 'mixed', 'oldest'], scDefaults.order)
  sc.warnUniformAlpha = booleanField(warnings, 'scoring.warnUniformAlpha', sc.warnUniformAlpha, scDefaults.warnUniformAlpha)
  sc.maxItemsPerJudge = numberField(warnings, 'scoring.maxItemsPerJudge', sc.maxItemsPerJudge, scDefaults.maxItemsPerJudge, { min: 1, max: 1000, integer: true })
  // --- scoring.categoryKeyword (v1.4.1) -----------------------------------
  // High-α preference/agreement memories must keep a lexical "category word"
  // among their keywords so abstract questions can retrieve them.
  if (!isPlainObject(sc.categoryKeyword)) {
    if (sc.categoryKeyword !== undefined) warnings.push('scoring.categoryKeyword: expected an object; using defaults')
    sc.categoryKeyword = cloneConfig(scDefaults.categoryKeyword)
  }
  const ck = sc.categoryKeyword
  const ckDefaults = scDefaults.categoryKeyword
  ck.enabled = booleanField(warnings, 'scoring.categoryKeyword.enabled', ck.enabled, ckDefaults.enabled)
  ck.alphaMin = numberField(warnings, 'scoring.categoryKeyword.alphaMin', ck.alphaMin, ckDefaults.alphaMin, { min: 0, max: 1 })
  const ckWords = Array.isArray(ck.words)
    ? ck.words
        .filter((word) => typeof word === 'string' && word.trim().length > 0)
        .map((word) => word.trim())
        .slice(0, 32)
    : []
  ck.words = ckWords.length > 0 ? Array.from(new Set(ckWords)) : cloneConfig(ckDefaults.words)
  if (!Array.isArray(ck.words) || ck.words.length === 0) ck.words = cloneConfig(ckDefaults.words)

  // --- match (v1.4.0) -----------------------------------------------------
  const mt = cfg.match
  const mtDefaults = DEFAULT_CONFIG.match
  mt.expandLatinCase = booleanField(warnings, 'match.expandLatinCase', mt.expandLatinCase, mtDefaults.expandLatinCase)
  mt.cjkBigram = booleanField(warnings, 'match.cjkBigram', mt.cjkBigram, mtDefaults.cjkBigram)

  // --- storage ------------------------------------------------------------
  st.dir = nonEmptyStringField(warnings, 'storage.dir', st.dir, DEFAULT_CONFIG.storage.dir)
  st.indexFile = nonEmptyStringField(warnings, 'storage.indexFile', st.indexFile, DEFAULT_CONFIG.storage.indexFile)
  st.statsFile = nonEmptyStringField(warnings, 'storage.statsFile', st.statsFile, DEFAULT_CONFIG.storage.statsFile)
  st.maxFolders = numberField(warnings, 'storage.maxFolders', st.maxFolders, DEFAULT_CONFIG.storage.maxFolders, { min: 1, integer: true })

  // --- external / debug ---------------------------------------------------
  ex.enabled = booleanField(warnings, 'external.enabled', ex.enabled, DEFAULT_CONFIG.external.enabled)
  ex.nodePath = typeof ex.nodePath === 'string' ? ex.nodePath : replaceValue(warnings, 'external.nodePath', ex.nodePath, '', 'string')
  ex.timeoutMs = numberField(warnings, 'external.timeoutMs', ex.timeoutMs, DEFAULT_CONFIG.external.timeoutMs, { gt: 0 })
  if (!isPlainObject(cfg.debug)) {
    warnings.push('debug: expected an object; using defaults')
    cfg.debug = { ...DEFAULT_CONFIG.debug }
  }
  cfg.debug.log = booleanField(warnings, 'debug.log', cfg.debug.log, DEFAULT_CONFIG.debug.log)

  cfg.warnings = warnings
  return cfg
}

/** Default location of the shared config file (optional). */
export function defaultConfigPath() {
  return path.join(PLUGIN_ROOT, 'config.json')
}

/**
 * Load `DEFAULT_CONFIG <- config.json <- overrides`, validate and return it.
 * The config file is optional. Only an explicitly passed `configPath` is read
 * (callers that want the shared file use `defaultConfigPath()`).
 *
 * @param {string|undefined|null} [configPath]
 * @param {object} [overrides]
 * @returns {MemoryConfig}
 */
export function loadConfig(configPath, overrides) {
  const fileWarnings = []
  let fileConfig = {}
  if (configPath) {
    try {
      const text = fs.readFileSync(configPath, 'utf8')
      const parsed = JSON.parse(text)
      if (isPlainObject(parsed)) fileConfig = parsed
      else fileWarnings.push(`config: ${configPath} does not contain a JSON object; ignored`)
    } catch (err) {
      const code = err && err.code ? err.code : 'error'
      if (code === 'ENOENT') fileWarnings.push(`config: ${configPath} not found; using defaults`)
      else fileWarnings.push(`config: cannot read ${configPath} (${code}: ${err && err.message ? err.message : err}); using defaults`)
    }
  }
  const merged = deepMerge(deepMerge(cloneConfig(DEFAULT_CONFIG), fileConfig), isPlainObject(overrides) ? overrides : {})
  const cfg = validateConfig(merged)
  cfg.warnings = [...fileWarnings, ...cfg.warnings]
  return cfg
}

/**
 * Adapter helper: deep-merge a config file (path or already parsed object) and
 * optional overrides into `DEFAULT_CONFIG`, returning a validated config with
 * `warnings`. `loadConfig` is the same thing for a path-only call.
 *
 * @param {string|object|undefined|null} fileConfigOrPath
 * @param {object} [overrides]
 * @returns {MemoryConfig}
 */
export function mergeConfigFile(fileConfigOrPath, overrides) {
  let fileConfig = {}
  if (typeof fileConfigOrPath === 'string') {
    try {
      const parsed = JSON.parse(fs.readFileSync(fileConfigOrPath, 'utf8'))
      if (isPlainObject(parsed)) fileConfig = parsed
    } catch {
      /* optional config file: silently fall back to defaults */
    }
  } else if (isPlainObject(fileConfigOrPath)) {
    fileConfig = fileConfigOrPath
  }
  const merged = deepMerge(deepMerge(cloneConfig(DEFAULT_CONFIG), fileConfig), isPlainObject(overrides) ? overrides : {})
  return validateConfig(merged)
}

/**
 * Resolve `storage.dir` to an absolute path (relative paths are relative to the
 * plugin root, i.e. the parent directory of `engine/`).
 * @param {object} [cfg]
 * @param {string} [baseDir]
 * @returns {string}
 */
export function resolveMemoryDir(cfg, baseDir) {
  const storage = (cfg && cfg.storage) || DEFAULT_CONFIG.storage
  const dir = typeof storage.dir === 'string' && storage.dir ? storage.dir : DEFAULT_CONFIG.storage.dir
  if (path.isAbsolute(dir)) return path.resolve(dir)
  return path.resolve(baseDir || PLUGIN_ROOT, dir)
}
