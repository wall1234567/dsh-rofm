/**
 * dsh-rofm passive trigger — deterministic cue layer.
 *
 * Before any embedding runs, a small closed lexicon decides whether the message
 * *lexically* talks about remembering, agreeing or continuing something from an
 * earlier session. This layer has three jobs:
 *
 *   1. **Guarantee** the high-precision cases. "你还记得…", "上次那个方案",
 *      "照旧", "另一个会话里我让你…" are unambiguous memory dependencies; they
 *      must never depend on a model file being present, a warm worker or a
 *      threshold. They set `force` and the gate triggers without an embedding.
 *   2. **Feature input** for the semantic scorer: the remaining patterns
 *      (self-information questions, weak temporal words) add logit evidence
 *      instead of deciding alone.
 *   3. **Suppression** of the obvious non-need cases (greetings,
 *      acknowledgements, "继续", meta questions about the assistant), so the
 *      scorer is not asked about messages the conversation already answers in
 *      context.
 *
 * Everything here is pure string work over a bounded (≤ `maxChars`) sample: no
 * I/O, no regex on unbounded input, no allocation of note. The z weights are the
 * logit contributions consumed by `gate.js`; they are constants of the shipped
 * scorer and deliberately not user-tunable (a user who wants "always recall"
 * sets `recall.trigger.mode='auto'`).
 *
 * Bias warning (measured on this machine's session logs): plain topical
 * questions dominate real traffic ("这个报错是什么意思", "为什么三羧酸循环…"),
 * so every pattern here is anchored to a *memory* verb or a *self* question; a
 * bare topic word must never force a recall.
 */

/** z contribution of a hard, unambiguous memory reference (also sets `force`). */
export const Z_EXPLICIT = 3.2
/** z contribution of an explicit but weaker reference ("之前", "上次" as a time word). */
export const Z_TEMPORAL = 0.9
/** z contribution of a question about the user's own stored information. */
export const Z_SELF_INFO = 2.4
/** Suppression weights (negative z) for the obvious non-need shapes. */
export const Z_GREETING = -3.4
export const Z_ACK = -3.0
export const Z_META = -2.6
export const Z_CHIT_CHAT = -1.6

/**
 * Hard memory references: a memory verb/noun tied to a person or a past turn.
 * `force` — the gate triggers on these even when the model is unavailable.
 */
const EXPLICIT_PATTERNS = [
  /(还|仍|尚)记得/,
  /记(得|不记得|不住)(我|咱|你)/,
  /(你|您)(还)?记(得|不记得)/,
  /记不记得/,
  /想起来(了|什么|吗|没|啥)?/,
  /想不想(起来|起)/,
  /回忆(一下|起|得起)/,
  /(你|您)(以)?前?(说过|讲过|提过|答应过|承诺过|让我|叫我|说过的话)/,
  /(我|咱|咱们)(跟你|和你|跟您)?(说过|讲过|提过|聊过|交代过|约定|说好|讲好)/,
  /我们(之前|以前)?(说好|讲好|约定|聊过|讨论过|谈过)/,
  /(约定|说好|讲好|承诺|答应)的/,
  /照旧|老规矩|老样子|老一套|一如既往|按(之前|原来|以前)的?/,
  /跟(以前|上次|原来)一样|和(以前|上次|原来)一样/,
  /接着(上次|之前|上文|前面)|继续(上次|之前|前面)/,
  /(另一个|别的|其他|另外一个)(会话|对话|窗口|聊天)/,
  /(上次|上回|前一次|上一次|之前那次)(你|我|咱|说|讲|提|问|聊|讨论|给)/,
  /(上次|上回|前一次|上一次)的?(那个|这事|那事|那个事|方案|项目|问题|需求|安排|计划)/,
  /你(之前|上次|以前)(给我|帮我|说|建议|推荐|提醒|说好|答应)/,
  /我(之前|上次|以前)(跟你说|跟你说过|让你|叫你|问过|发过)/,
  /记一下|帮我记|记着|备忘|记住这/,
]

/** Weak temporal words: evidence only (a message may open with a date and still be a new question). */
const TEMPORAL_PATTERNS = [
  /(之前|以前|先前|早先|刚才|刚刚|前不久|前阵子|前些天)/,
  /(前几天|昨天|前天|上周|上个月|去年|前年|当年|当时|那时候|那次)/,
]

/**
 * Questions about the user's own stored facts/preferences. This is the shape the
 * "you said" channel and the preference/category layer exist for; the user asks
 * about themselves without quoting a past sentence.
 */
const SELF_INFO_PATTERNS = [
  // "我的…名字/口味/配置": a short gap is allowed so "我的常用配置" still counts,
  // but it is bounded (4 chars, no sentence break) so "我今天写了一个配置" does not.
  /我(的)?[^，。？！,!?]{0,4}(名字|生日|年龄|专业|学校|职业|工作|公司|地址|住址|号码|电话|邮箱|账号|QQ|微信|口味|喜好|偏好|习惯|配置|设置|参数|要求|需求|约定|计划|目标)/,
  /我(叫|住|在)什么|我(是|读|学)(什么|哪)/,
  /我(喜欢|爱吃|爱喝|讨厌|习惯)(什么|啥|哪)/,
  // "我在小剧场做什么工作" / "我平时干什么": the fact is the user's own role, so
  // the noun sits further from 我 than the 4-char gap above allows. Measured on
  // the 108-question public exam: this shape was the only memory question the
  // gate skipped (score 0.292 vs threshold 0.30) while passive recall used to
  // carry it, so it must contribute self-info evidence.
  /我(在|在.{1,10})(做|干|当)(什么|啥|哪)/,
  /我(平时|一般|主要|现在|目前)(做|干)(什么|啥|哪)/,
  /我(的)?(工作|职业|岗位|职位)(是|做|干)?(什么|啥)/,
  /我(让你|叫你|交代|要求)(我|什么|啥|做|办)/,
  /你(答应|承诺|说好)(我|过)/,
  /我们(的)?(约定|规则|规矩|偏好|计划|目标|进度|方案)/,
]

/** Greetings and thanks: nothing to recall, the answer is conversational. */
const GREETING_PATTERNS = [
  /^(你好|您好|嗨|哈喽|hi|hello|hey|在吗|在不在|早上好|早安|中午好|下午好|晚上好|晚安|早|哟|呦)[啊呀！!。.\s～~]*$/i,
  /^(谢谢|多谢|感谢|谢了|3q|thanks|thank you)[啊呀！!。.\s～~]*$/i,
]

/** Pure acknowledgements / continuations: the thread is in context. */
const ACK_PATTERNS = [
  /^(继续|继续吧|继续啊|进行|接着来|往下|然后呢|还有呢|再继续)[啊呀吧呢！!。.、\s～~]*$/,
  /^(好|好的|好的吧|好吧|行|行吧|可以|嗯|嗯嗯|哦|哦哦|噢|收到|明白|明白了|了解|了解了|没问题|ok|okay|是的|对|对的|对呀|没错|知道了|懂了|有道理)[啊呀吧呢哈嘛！!。.\s～~]*$/i,
  /^[哈嘿嘻]+$|^h+$/i,
  /^(1|11|111|\+1)$/,
]

/** Meta questions about the assistant itself. */
const META_PATTERNS = [
  /你(是|叫)(谁|什么|什么模型|哪个模型)|你(什么|是啥)模型/,
  /你(都)?会(什么|啥|做什么|干什么)|你能(做什么|干什么|干啥)/,
  /你(怎么|如何)(用|使用|工作)/,
  /你的(版本|能力|限制|上下文)/,
]

/** Chit-chat / feelings: no archive lookup helps. */
const CHIT_CHAT_PATTERNS = [
  /^(哈哈|嘿嘿|呵呵|笑死|草|卧槽|牛逼|牛啊|绝了)/,
  /^(今天|今晚|明天)(好|真)(累|困|烦|开心|难受|无聊)/,
  /^(我|你)(好|真)(累|困|烦|开心|难受|无聊)/,
]

const ENTERTAINMENT_ONLY_RE = /^(来点笑话|讲个笑话|唱首歌|讲个故事|随便聊聊|陪我聊)/

/**
 * Normalize a message for cue matching: NFKC, collapse whitespace, strip the
 * leading speaker/quote scaffolding QQ bridges add, and bound the length.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function normalizeCueText(text, maxChars = 120) {
  if (typeof text !== 'string') return ''
  let out = text
  try {
    out = out.normalize('NFKC')
  } catch {
    // NFKC is best-effort: a lone surrogate must not throw
  }
  out = out.replace(/\s+/g, ' ').trim()
  // A onebot/wake shell may prefix "[sender] " or "> " quote markers; the cue
  // layer only looks at the human sentence.
  out = out.replace(/^(?:\[[^\]]{1,40}\]\s*|>\s*)+/u, '')
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : 120
  return out.length > limit ? out.slice(0, limit) : out
}

const matchesAny = (text, patterns) => {
  for (const re of patterns) {
    if (re.test(text)) return true
  }
  return false
}

const firstMatch = (text, patterns) => {
  for (const re of patterns) {
    const m = re.exec(text)
    if (m) return m[0]
  }
  return ''
}

/**
 * Score the deterministic cues of one message.
 *
 * @param {string} text the user message (already bounded by the caller)
 * @param {{ maxChars?: number }} [options]
 * @returns {{
 *   text: string,
 *   force: boolean,
 *   z: number,
 *   suppress: boolean,
 *   reasons: string[],
 *   evidence: { explicit: string, temporal: string, selfInfo: string, greeting: string, ack: string, meta: string, chitChat: string },
 *   short: boolean,
 * }}
 */
export function scoreCues(text, options = {}) {
  const normalized = normalizeCueText(text, options.maxChars ?? 120)
  const evidence = {
    explicit: '',
    temporal: '',
    selfInfo: '',
    greeting: '',
    ack: '',
    meta: '',
    chitChat: '',
  }
  const reasons = []
  let z = 0
  let force = false

  if (normalized.length === 0) {
    return { text: normalized, force: false, z: 0, suppress: true, reasons: ['empty'], evidence, short: true }
  }

  evidence.explicit = firstMatch(normalized, EXPLICIT_PATTERNS)
  if (evidence.explicit) {
    z += Z_EXPLICIT
    force = true
    reasons.push(`explicit:${evidence.explicit}`)
  }

  evidence.selfInfo = firstMatch(normalized, SELF_INFO_PATTERNS)
  if (evidence.selfInfo) {
    z += Z_SELF_INFO
    reasons.push(`self:${evidence.selfInfo}`)
  }

  // A temporal word is only evidence when it is not already covered by an
  // explicit reference (avoids double counting "上次…之前").
  if (!evidence.explicit) {
    evidence.temporal = firstMatch(normalized, TEMPORAL_PATTERNS)
    if (evidence.temporal) {
      z += Z_TEMPORAL
      reasons.push(`temporal:${evidence.temporal}`)
    }
  }

  evidence.greeting = firstMatch(normalized, GREETING_PATTERNS)
  if (evidence.greeting) {
    z += Z_GREETING
    reasons.push(`greeting:${evidence.greeting}`)
  }
  evidence.ack = firstMatch(normalized, ACK_PATTERNS)
  if (evidence.ack) {
    z += Z_ACK
    reasons.push(`ack:${evidence.ack}`)
  }
  evidence.meta = firstMatch(normalized, META_PATTERNS)
  if (evidence.meta) {
    z += Z_META
    reasons.push(`meta:${evidence.meta}`)
  }
  evidence.chitChat = firstMatch(normalized, CHIT_CHAT_PATTERNS)
  if (evidence.chitChat) {
    z += Z_CHIT_CHAT
    reasons.push(`chitchat:${evidence.chitChat}`)
  }
  if (ENTERTAINMENT_ONLY_RE.test(normalized)) {
    z += Z_CHIT_CHAT
    reasons.push('chitchat:entertainment')
  }

  // An explicit reference wins over any suppression: "好的，那你上次说的方案呢"
  // is a real lookup request that merely opens politely.
  const suppress = !force && !evidence.selfInfo && (Boolean(evidence.greeting || evidence.ack || evidence.meta || evidence.chitChat) || normalized.length <= 3)

  return {
    text: normalized,
    force,
    z,
    suppress,
    reasons,
    evidence,
    short: normalized.length <= 8,
  }
}

/** Whether a text carries any hard memory reference (exposed for tests/tools). */
export function hasExplicitReference(text, maxChars = 120) {
  return matchesAny(normalizeCueText(text, maxChars), EXPLICIT_PATTERNS)
}
