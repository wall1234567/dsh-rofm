/**
 * v1.6.0 passive trigger — deterministic cue layer.
 *
 * The cue layer is the part of the trigger that must be right without a model:
 * a message that says "你还记得…" or "照旧" has to trigger even when the encoder
 * is missing, and a message that says "继续" or "谢谢" has to be skipped even when
 * the encoder would happily score it. Every case below is a real phrasing taken
 * from the machine's session logs or from the way users ask about their own
 * stored facts.
 *
 * The three outcomes are deliberately asymmetric:
 *   - `force` — a hard memory reference; the gate triggers without an embedding.
 *   - `suppress` — an acknowledgement/greeting/meta question; the gate skips it
 *     unless the model score says otherwise.
 *   - neutral — everything else, decided by the encoder.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  hasExplicitReference,
  normalizeCueText,
  scoreCues,
  Z_ACK,
  Z_EXPLICIT,
  Z_META,
  Z_SELF_INFO,
  Z_TEMPORAL,
} from '../engine/passive-trigger/cues.js'

const FORCE_CASES = [
  '你还记得我们上次说的那个数据库迁移方案吗',
  '你还记不记得我当时怎么说的',
  '你记不记得我说过要换工作',
  '测试，我说极限测试你能想起来什么',
  '我们之前约定的规则是什么',
  '咱们说好的事情你忘了吗',
  '我前不久在另一个会话让你改过这个',
  '继续上次没做完的事情',
  '照旧',
  '老规矩',
  '按我们之前说好的来做',
  '你之前说过这个方案不行',
  '我之前跟你说过我喜欢吃什么',
  '好的，那你上次说的方案呢',
]

const SUPPRESS_CASES = ['继续', '继续、', '进行', '好的', '嗯', '收到', '谢谢', '你好', '在吗', '哈哈哈', '你是什么模型', '你能做什么', '1']

const NEUTRAL_CASES = [
  '帮我写一个快速排序算法',
  '这个报错是什么意思',
  '为什么天空是蓝色的',
  '把这段代码翻译成 Python',
  '这个函数的时间复杂度是多少',
  '我先看看这个设计有什么问题',
]

test('cues: hard memory references force a trigger', () => {
  for (const text of FORCE_CASES) {
    const cues = scoreCues(text)
    assert.equal(cues.force, true, `expected force for ${JSON.stringify(text)}`)
    assert.equal(cues.suppress, false, `a forced cue must not be suppressed: ${JSON.stringify(text)}`)
    assert.ok(cues.z >= Z_EXPLICIT, `force must carry at least Z_EXPLICIT: ${JSON.stringify(text)}`)
  }
})

test('cues: acknowledgements, greetings and meta questions are suppressed', () => {
  for (const text of SUPPRESS_CASES) {
    const cues = scoreCues(text)
    assert.equal(cues.suppress, true, `expected suppress for ${JSON.stringify(text)}`)
    assert.equal(cues.force, false, `unexpected force for ${JSON.stringify(text)}`)
    assert.ok(cues.z <= Z_ACK || cues.z <= Z_META, `suppression must be negative: ${JSON.stringify(text)}`)
  }
})

test('cues: ordinary task and knowledge questions are neutral', () => {
  for (const text of NEUTRAL_CASES) {
    const cues = scoreCues(text)
    assert.equal(cues.force, false, `unexpected force for ${JSON.stringify(text)}`)
    assert.equal(cues.suppress, false, `unexpected suppress for ${JSON.stringify(text)}`)
    assert.equal(cues.z, 0, `unexpected cue weight for ${JSON.stringify(text)}`)
  }
})

test('cues: a question about the user’s own stored facts is evidence, not force', () => {
  for (const text of ['我的常用配置是多少', '我叫什么名字', '我的口味有什么讲究']) {
    const cues = scoreCues(text)
    assert.equal(cues.force, false, JSON.stringify(text))
    assert.ok(cues.z >= Z_SELF_INFO, `expected self-info evidence for ${JSON.stringify(text)}`)
    assert.equal(cues.suppress, false, `a self question is never an acknowledgement: ${JSON.stringify(text)}`)
  }
})

test('cues: a question about the user’s own role carries self-info evidence', () => {
  // Measured on the 108-question public exam: this shape ("我在小剧场做什么工作？")
  // was the only memory question the semantic gate skipped, so it must boost.
  for (const text of ['我在小剧场做什么工作？', '我平时干什么', '我的工作是什么']) {
    const cues = scoreCues(text)
    assert.ok(cues.z >= Z_SELF_INFO, `expected self-info evidence for ${JSON.stringify(text)}`)
    assert.equal(cues.force, false)
    assert.equal(cues.suppress, false)
  }
})

test('cues: restating an agreement is a hard reference, not merely self-info', () => {
  // "我们约定的时间是几点" asks for a fact that only the archive can hold; the
  // explicit pattern must win over the weaker self-info evidence.
  const cues = scoreCues('我们约定的时间是几点')
  assert.equal(cues.force, true)
})

test('cues: a bare temporal word is weak evidence, never force', () => {
  const cues = scoreCues('昨天那段代码为什么报错')
  assert.equal(cues.force, false)
  assert.ok(cues.z >= Z_TEMPORAL)
  assert.ok(cues.z < Z_EXPLICIT)
})

test('cues: an explicit reference wins over a polite opening', () => {
  const cues = scoreCues('好的，那你上次说的方案呢')
  assert.equal(cues.force, true)
  assert.equal(cues.suppress, false)
})

test('cues: an empty or blank message is suppressed and carries no evidence', () => {
  for (const text of ['', '   ', '\n\t']) {
    const cues = scoreCues(text)
    assert.equal(cues.force, false)
    assert.equal(cues.suppress, true)
    assert.equal(cues.z, 0)
    assert.deepEqual(cues.reasons, ['empty'])
  }
})

test('cues: the normalized text is bounded by maxChars', () => {
  const cues = scoreCues(`你还记得${'很长的内容'.repeat(100)}`, { maxChars: 40 })
  assert.equal(cues.text.length, 40)
  assert.equal(cues.force, true)
})

test('cues: normalize strips transport scaffolding a QQ/wake shell adds', () => {
  assert.equal(normalizeCueText('[张三] 你还记得吗'), '你还记得吗')
  assert.equal(normalizeCueText('> 老规矩'), '老规矩')
  // NFKC folds full-width punctuation and digits.
  assert.equal(normalizeCueText('好的！'), '好的!')
  assert.equal(normalizeCueText('ＯＫ'), 'OK')
})

test('cues: hasExplicitReference mirrors the force flag', () => {
  assert.equal(hasExplicitReference('你还记得吗'), true)
  assert.equal(hasExplicitReference('帮我写代码'), false)
  assert.equal(hasExplicitReference(undefined), false)
})

test('cues: non-string input never throws', () => {
  for (const value of [undefined, null, 42, {}, []]) {
    const cues = scoreCues(value)
    assert.equal(typeof cues.z, 'number')
    assert.equal(cues.force, false)
  }
})
