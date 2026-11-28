/**
 * dsh-rofm passive trigger — BERT WordPiece tokenizer (zero dependencies).
 *
 * The semantic trigger uses a small Chinese sentence encoder
 * (BAAI/bge-small-zh-v1.5, int8 ONNX). Its tokenizer is a stock
 * `BertTokenizer`: BasicTokenizer (optional lower-casing, control-character
 * stripping, per-character CJK splitting, punctuation splitting, whitespace
 * splitting) followed by greedy longest-match-first WordPiece against
 * `vocab.txt`.
 *
 * Why a private tokenizer instead of the HuggingFace one: the plugin ships no
 * third-party runtime dependency and the weights live outside the package
 * (`tools/fetch-model.mjs` downloads `vocab.txt` next to the ONNX file). The
 * tokenizer is 60 lines of deterministic string work and is unit-tested against
 * known ids, so the 24 MB of `tokenizers`/`transformers` machinery is not worth
 * a dependency.
 *
 * Two deliberate details, both tested:
 *
 *   - `doLowerCase` defaults to **false**, mirroring the model's own
 *     `tokenizer_config.json` (bge-small-zh-v1.5 is a cased BertTokenizer).
 *   - `unkLowercaseFallback` defaults to **true**: the 21128-entry Chinese vocab
 *     contains no uppercase Latin letter at all (`A`…`Z` are absent, `a`…`z` are
 *     present), so a faithful cased tokenizer turns every `Windows`/`API` into
 *     `[UNK]` and the encoder loses the word. Retrying the *lower-cased* form
 *     only when the exact form fails cannot change any token the reference
 *     tokenizer resolves — it just removes information loss for mixed-case
 *     English, which is common in chat ("PowerShell 报错"). Set it to false for
 *     byte-faithful HuggingFace parity in tests.
 *
 * Like the other `engine/*` modules this is a leaf: node builtins only, no DSH
 * imports, no import-time side effects, and it never throws on odd input (a
 * broken vocab throws once, with an actionable message).
 */

import { readFileSync } from 'node:fs'

/** `[UNK]`-style special tokens of the reference tokenizer. */
export const SPECIAL_TOKENS = Object.freeze({
  pad: '[PAD]',
  unk: '[UNK]',
  cls: '[CLS]',
  sep: '[SEP]',
  mask: '[MASK]',
})

/**
 * Default token budget per message. The encoder is a 4-layer/512-hidden BERT:
 * attention cost is quadratic in the sequence length, and 128 tokens already
 * covers `maxChars` (120) Chinese characters plus `[CLS]`/`[SEP]`. A longer
 * budget would only make the synchronous path slower for the rare long message.
 */
export const DEFAULT_MAX_TOKENS = 128

/** BERT's hard limit (`max_position_embeddings` of the encoder). */
export const MODEL_MAX_TOKENS = 512

/** A WordPiece token longer than this is `[UNK]` in the reference implementation. */
const MAX_WORDS_PER_TOKEN = 100

const isCjk = (cp) =>
  (cp >= 0x4e00 && cp <= 0x9fff) ||
  (cp >= 0x3400 && cp <= 0x4dbf) ||
  (cp >= 0x20000 && cp <= 0x2a6df) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0x2f800 && cp <= 0x2fa1f)

/** Punctuation as defined by BERT's BasicTokenizer (ASCII + CJK blocks). */
const isPunctuation = (cp) => {
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126)) return true
  if (cp >= 0x3000 && cp <= 0x303f) return true // CJK symbols and punctuation
  if (cp >= 0xff00 && cp <= 0xff0f) return true // fullwidth forms ！＂＃…
  if (cp >= 0xff1a && cp <= 0xff20) return true // ：；＜＝＞？＠
  if (cp >= 0xff3b && cp <= 0xff40) return true // ［＼］＾＿｀
  if (cp >= 0xff5b && cp <= 0xff65) return true // ｛｜｝～｟｠…
  return false
}

const isWhitespace = (cp) => cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || /\s/u.test(String.fromCodePoint(cp))

/**
 * Read a `vocab.txt` (one token per line) into a token → id map.
 *
 * @param {string} vocabPath absolute path to `vocab.txt`
 * @returns {{ vocab: Map<string, number>, size: number }}
 * @throws {Error} with the offending path when the file cannot be read
 */
export function loadVocab(vocabPath) {
  let text
  try {
    text = readFileSync(vocabPath, 'utf8')
  } catch (error) {
    throw new Error(`cannot read WordPiece vocab at ${vocabPath}: ${error.message}`)
  }
  const lines = text.split(/\r?\n/)
  // A trailing newline is the norm; a blank *middle* line is never valid, but
  // dropping only the last element keeps ids aligned with the reference file.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const vocab = new Map()
  for (let id = 0; id < lines.length; id += 1) {
    // Duplicate entries keep the *first* id, exactly like a dict built by the
    // reference tokenizer (`vocab[token] = index` iterates in file order).
    if (!vocab.has(lines[id])) vocab.set(lines[id], id)
  }
  return { vocab, size: vocab.size }
}

/**
 * BasicTokenizer: control-character stripping, optional lower-casing, per-CJK
 * character splitting, punctuation splitting and whitespace splitting.
 *
 * @param {string} text raw message text
 * @param {boolean} doLowerCase lower-case the whole text first
 * @returns {string[]} whitespace-delimited "words" ready for WordPiece
 */
export function basicTokenize(text, doLowerCase) {
  let source = typeof text === 'string' ? text : ''
  // Drop the replacement character and C0/C1 controls before anything else: a
  // chat payload can carry them and they are all `[UNK]` in the reference.
  let cleaned = ''
  for (const ch of source) {
    const cp = ch.codePointAt(0)
    if (cp === 0 || cp === 0xfffd) continue
    if (cp < 0x20 || cp === 0x7f) continue
    cleaned += ch
  }
  source = doLowerCase ? cleaned.toLowerCase() : cleaned

  const words = []
  let buffer = ''
  const flush = () => {
    if (buffer.length > 0) {
      words.push(buffer)
      buffer = ''
    }
  }
  for (const ch of source) {
    const cp = ch.codePointAt(0)
    if (isCjk(cp) || isPunctuation(cp)) {
      // Each CJK character and each punctuation mark is its own token; a run of
      // them never forms a word (BERT-chinese vocab stores single characters).
      flush()
      words.push(ch)
    } else if (isWhitespace(cp)) {
      flush()
    } else {
      buffer += ch
    }
  }
  flush()
  return words
}

/**
 * WordPiece: greedy longest-match-first, `##` marks a continuation piece.
 *
 * @param {string} token one BasicTokenizer word
 * @param {Map<string, number>} vocab token → id
 * @param {{ unk?: number, unkLowercaseFallback?: boolean }} options
 * @returns {number[]} ids of this word (a single `[UNK]` when nothing matches)
 */
export function wordpieceTokenize(token, vocab, options = {}) {
  const unk = Number.isInteger(options.unk) ? options.unk : -1
  const chars = Array.from(token)
  if (chars.length === 0) return []
  if (chars.length > MAX_WORDS_PER_TOKEN) return [unk]

  const pieces = []
  let start = 0
  while (start < chars.length) {
    let end = chars.length
    let matched
    while (start < end) {
      const candidate = (start > 0 ? '##' : '') + chars.slice(start, end).join('')
      const id = vocab.get(candidate)
      if (id !== undefined) {
        matched = id
        break
      }
      end -= 1
    }
    if (matched === undefined) return [unk]
    pieces.push(matched)
    start = end
  }
  return pieces
}

/**
 * Create a tokenizer bound to one vocabulary.
 *
 * @param {object} options
 * @param {string} options.vocabPath absolute path to `vocab.txt`
 * @param {boolean} [options.doLowerCase=false] case-folding of the whole text
 * @param {boolean} [options.unkLowercaseFallback=true] see the module comment
 * @returns {{
 *   vocab: Map<string, number>,
 *   size: number,
 *   ids: { pad: number, unk: number, cls: number, sep: number },
 *   tokenize: (text: string, maxLen?: number) => number[],
 *   encode: (text: string, options?: { maxLen?: number, withTypeIds?: boolean }) => { ids: number[], tokenTypeIds: number[]|null, length: number },
 *   isUsable: () => boolean,
 * }}
 */
export function createTokenizer(options) {
  const { vocab, size } = loadVocab(options.vocabPath)
  const doLowerCase = options.doLowerCase === true
  const unkLowercaseFallback = options.unkLowercaseFallback !== false
  const idOf = (token) => {
    const id = vocab.get(token)
    return Number.isInteger(id) ? id : -1
  }
  const ids = {
    pad: idOf(SPECIAL_TOKENS.pad),
    unk: idOf(SPECIAL_TOKENS.unk),
    cls: idOf(SPECIAL_TOKENS.cls),
    sep: idOf(SPECIAL_TOKENS.sep),
  }

  /** Whether the vocabulary carried the four ids the encoder needs. */
  const isUsable = () => ids.cls >= 0 && ids.sep >= 0 && ids.unk >= 0

  const tokenizeWord = (word) => {
    const exact = wordpieceTokenize(word, vocab, { unk: ids.unk })
    if (exact.length !== 1 || exact[0] !== ids.unk || !unkLowercaseFallback) return exact
    const lowered = word.toLowerCase()
    if (lowered === word) return exact
    return wordpieceTokenize(lowered, vocab, { unk: ids.unk })
  }

  /**
   * Tokenize one text into ids **without** `[CLS]`/`[SEP]`.
   * @param {string} text
   * @param {number} [maxLen]
   * @returns {number[]}
   */
  const tokenize = (text, maxLen = DEFAULT_MAX_TOKENS) => {
    const budget = Math.max(2, Math.min(MODEL_MAX_TOKENS, Math.trunc(maxLen) || DEFAULT_MAX_TOKENS))
    const out = []
    for (const word of basicTokenize(text, doLowerCase)) {
      for (const id of tokenizeWord(word)) {
        out.push(id)
        if (out.length >= budget - 2) return out
      }
    }
    return out
  }

  /**
   * Encode one text into a single-sequence model input.
   * @param {string} text
   * @param {{ maxLen?: number, withTypeIds?: boolean }} [encodeOptions]
   */
  const encode = (text, encodeOptions = {}) => {
    const maxLen = encodeOptions.maxLen ?? DEFAULT_MAX_TOKENS
    const body = tokenize(text, maxLen)
    const out = [ids.cls, ...body, ids.sep]
    const tokenTypeIds = encodeOptions.withTypeIds === false ? null : new Array(out.length).fill(0)
    return { ids: out, tokenTypeIds, length: out.length }
  }

  return { vocab, size, ids, tokenize, encode, isUsable }
}
