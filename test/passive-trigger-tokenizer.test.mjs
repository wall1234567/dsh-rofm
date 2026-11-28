/**
 * v1.6.0 passive trigger — BERT WordPiece tokenizer.
 *
 * The encoder is bge-small-zh-v1.5, whose tokenizer is a stock cased
 * `BertTokenizer`. These tests pin the behaviour that matters for the trigger:
 * CJK characters become single tokens, punctuation is split, unknown Latin words
 * fall back to `[UNK]`, and the two deliberate deviations documented in
 * `engine/passive-trigger/tokenizer.js` (cased by default, lower-case retry only
 * when the exact form is `[UNK]`) hold.
 *
 * The last test group runs against the real `vocab.txt` when a model directory is
 * available (`ROFM_TRIGGER_MODELS`, else `~/.dsh/rofm/models`) and is skipped
 * otherwise, so a bare checkout stays green.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { basicTokenize, createTokenizer, DEFAULT_MAX_TOKENS, loadVocab, MODEL_MAX_TOKENS, wordpieceTokenize } from '../engine/passive-trigger/tokenizer.js'
import { resolveModelsDir } from '../engine/passive-trigger/policy.js'
import { defaultTriggerConfig } from '../engine/passive-trigger/index.js'

const tempDirs = []
function fixtureVocab(lines) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dshr-tok-'))
  tempDirs.push(dir)
  const file = path.join(dir, 'vocab.txt')
  writeFileSync(file, `${lines.join('\n')}\n`)
  return file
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

/**
 * A miniature vocabulary: the four special tokens, a few CJK characters, CJK and
 * ASCII punctuation, and two Latin words where one round-trips through `##`.
 */
const MINI = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', '[MASK]', '你', '好', '的', '记', '得', 'hello', 'world', '##world', '，', '。', '!']
const MINI_IDS = Object.fromEntries(MINI.map((token, id) => [token, id]))

test('tokenizer: loadVocab keeps file order and drops the trailing newline', () => {
  const { vocab, size } = loadVocab(fixtureVocab(MINI))
  assert.equal(size, MINI.length)
  assert.equal(vocab.get('[PAD]'), 0)
  assert.equal(vocab.get('[CLS]'), 2)
  assert.equal(vocab.get('你'), 5)
  assert.equal(vocab.get('hello'), 10)
})

test('tokenizer: basicTokenize splits CJK per character and punctuation separately', () => {
  assert.deepEqual(basicTokenize('你好world!', false), ['你', '好', 'world', '!'])
  assert.deepEqual(basicTokenize('好的，我记一下', false), ['好', '的', '，', '我', '记', '一', '下'])
})

test('tokenizer: basicTokenize collapses whitespace and strips control characters', () => {
  assert.deepEqual(basicTokenize('  你\n\t好\u0000  ', false), ['你', '好'])
})

test('tokenizer: wordpiece is greedy longest-match-first', () => {
  const vocab = new Map(MINI.map((token, id) => [token, id]))
  // "world" is in the vocabulary, so it is one piece.
  assert.deepEqual(wordpieceTokenize('world', vocab, { unk: MINI_IDS['[UNK]'] }), [MINI_IDS.world])
  // "helloworld" has to split as "hello" + "##world".
  assert.deepEqual(wordpieceTokenize('helloworld', vocab, { unk: MINI_IDS['[UNK]'] }), [MINI_IDS.hello, MINI_IDS['##world']])
  // An unmatchable string is a single [UNK].
  assert.deepEqual(wordpieceTokenize('nope', vocab, { unk: MINI_IDS['[UNK]'] }), [MINI_IDS['[UNK]']])
})

test('tokenizer: encode wraps the body in [CLS]/[SEP] and zeroes token_type_ids', () => {
  const tokenizer = createTokenizer({ vocabPath: fixtureVocab(MINI) })
  const encoded = tokenizer.encode('你好')
  assert.deepEqual(encoded.ids, [MINI_IDS['[CLS]'], MINI_IDS['你'], MINI_IDS['好'], MINI_IDS['[SEP]']])
  assert.deepEqual(encoded.tokenTypeIds, [0, 0, 0, 0])
  assert.equal(encoded.length, 4)
  assert.equal(tokenizer.isUsable(), true)
})

test('tokenizer: maxLen bounds the body and keeps room for [CLS]/[SEP]', () => {
  const tokenizer = createTokenizer({ vocabPath: fixtureVocab(MINI) })
  const encoded = tokenizer.encode('你好你好你好你好你好', { maxLen: 6 })
  assert.equal(encoded.ids.length, 6)
  assert.equal(encoded.ids[0], MINI_IDS['[CLS]'])
  assert.equal(encoded.ids.at(-1), MINI_IDS['[SEP]'])
})

test('tokenizer: an uppercase word is [UNK] when the lower-case retry is disabled', () => {
  const tokenizer = createTokenizer({ vocabPath: fixtureVocab(MINI), unkLowercaseFallback: false })
  assert.deepEqual(tokenizer.tokenize('HELLO'), [MINI_IDS['[UNK]']])
})

test('tokenizer: the lower-case retry rescues an otherwise [UNK] word', () => {
  const tokenizer = createTokenizer({ vocabPath: fixtureVocab(MINI) })
  // `hello` exists, `HELLO` does not: the fallback keeps the information.
  assert.deepEqual(tokenizer.tokenize('HELLO'), [MINI_IDS.hello])
})

test('tokenizer: a missing vocabulary fails loudly and actionably', () => {
  assert.throws(() => loadVocab(path.join(os.tmpdir(), 'dshr-tok-does-not-exist', 'vocab.txt')), /cannot read WordPiece vocab/)
})

test('tokenizer: maxLen is clamped into the encoder range', () => {
  const tokenizer = createTokenizer({ vocabPath: fixtureVocab(MINI) })
  const huge = tokenizer.encode('你'.repeat(20), { maxLen: 100000 })
  assert.ok(huge.ids.length <= MODEL_MAX_TOKENS)
  const zero = tokenizer.encode('你', { maxLen: 0 })
  assert.equal(zero.ids.length, 3) // [CLS] 你 [SEP]
  assert.equal(DEFAULT_MAX_TOKENS, 128)
})

// --- real vocabulary (skipped on a checkout without the model) ---------------

const modelsDir = process.env.ROFM_TRIGGER_MODELS || resolveModelsDir(defaultTriggerConfig, {})
const realVocab = modelsDir ? path.join(modelsDir, 'vocab.txt') : ''
const hasRealVocab = Boolean(realVocab) && existsSync(realVocab)

test('tokenizer (real vocab): Chinese characters and the memory cue words are known', { skip: !hasRealVocab && 'no model directory' }, () => {
  const tokenizer = createTokenizer({ vocabPath: realVocab })
  assert.equal(tokenizer.size, 21128)
  assert.equal(tokenizer.ids.cls >= 0 && tokenizer.ids.sep >= 0 && tokenizer.ids.unk >= 0, true)
  const ids = tokenizer.tokenize('你还记得上次说的方案吗')
  assert.equal(ids.includes(tokenizer.ids.unk), false, 'no Chinese character may be [UNK]')
  // 你=872 in the reference vocabulary; the tokenizer must agree with HuggingFace.
  assert.equal(ids[0], 872)
})
