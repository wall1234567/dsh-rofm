#!/usr/bin/env node
/**
 * dsh-rofm — download the passive-trigger encoder (v1.6.0).
 *
 * The semantic trigger needs a 25 MB Chinese sentence encoder, and the plugin
 * package deliberately ships **no weights** (an npm tarball must stay small, and
 * a model inside the package would be wiped by every upgrade). This tool puts
 * the pinned files outside the package, in
 *
 *   $DSH_HOME/rofm/models      (default; DSH_HOME defaults to ~/.dsh)
 *
 * and verifies every byte against a pinned SHA-256. It can also fetch the ONNX
 * **WASM runtime** (`onnxruntime-web` 1.20.1, three files, ~11 MB) into
 * `<dir>/ort`, so `recall.trigger.mode='semantic'` works with zero npm changes.
 * A machine that already resolves `onnxruntime-node` or `onnxruntime-web` from
 * the plugin does not need that runtime at all.
 *
 * Design notes:
 *
 *   - **Resume**: each file downloads into `<name>.part` and continues with an
 *     HTTP `Range` request, so a 24 MB model on a slow mirror can be retried. A
 *     server that ignores `Range` (200 instead of 206) restarts cleanly instead
 *     of appending garbage.
 *   - **Verification is not optional**: a file counts as installed only when its
 *     SHA-256 matches the manifest. The manifest pins the exact conversion this
 *     release was calibrated against (`Xenova/bge-small-zh-v1.5`, LFS oid
 *     confirmed upstream).
 *   - **Two mirrors**: `hf-mirror.com` (default, works where huggingface.co is
 *     blocked) and `modelscope.cn`, which serve the same repository layout.
 *   - **Offline import**: `--zip <file>` extracts a previously downloaded archive
 *     (flat or one folder deep, stored or deflate entries) and verifies it the
 *     same way, so an air-gapped machine only needs the zip.
 *   - Zero dependencies: `fetch`, `node:zlib`, `node:crypto`, `node:fs`.
 *
 * Usage:
 *   node tools/fetch-model.mjs                       # model + wasm runtime
 *   node tools/fetch-model.mjs --runtime none        # model only
 *   node tools/fetch-model.mjs --source modelscope
 *   node tools/fetch-model.mjs --zip ~/rofm-model.zip
 *   node tools/fetch-model.mjs --dry-run --json
 */

import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync, inflateRawSync } from 'node:zlib'

import { resolveModelsDir } from '../engine/passive-trigger/policy.js'
import { invokedAsMain } from './main-module.mjs'

/** The pinned encoder conversion (the one this release was calibrated with). */
export const MODEL_REPO = 'Xenova/bge-small-zh-v1.5'

/**
 * Files the trigger needs, plus the two metadata files that document the
 * conversion (`tokenizer_config.json` carries `do_lower_case`, `config.json` the
 * hidden size). Sizes and hashes are the upstream artifacts.
 */
export const MODEL_FILES = Object.freeze([
  { name: 'model_quantized.onnx', remote: 'onnx/model_quantized.onnx', size: 24010842, sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc' },
  { name: 'vocab.txt', remote: 'vocab.txt', size: 109540, sha256: '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c' },
  { name: 'tokenizer_config.json', remote: 'tokenizer_config.json', size: 367, sha256: 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a' },
  { name: 'config.json', remote: 'config.json', size: 716, sha256: 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f' },
])

/** The WASM runtime: three files of `onnxruntime-web@1.20.1`, nothing else. */
export const RUNTIME_FILES = Object.freeze([
  { name: 'ort.wasm.min.mjs', tarPath: 'package/dist/ort.wasm.min.mjs', size: 48904, sha256: 'f53ed4792e758e7232f779d479eb8931b97ff3ab2e3b9a33ee00d1251ffdaad6' },
  { name: 'ort-wasm-simd-threaded.mjs', tarPath: 'package/dist/ort-wasm-simd-threaded.mjs', size: 24618, sha256: '745eb7c0ce6f18a6aa521971b2877babc7ffb27eecb58ab3bc6e5ef4692672e8' },
  { name: 'ort-wasm-simd-threaded.wasm', tarPath: 'package/dist/ort-wasm-simd-threaded.wasm', size: 11246032, sha256: '207d02be4591c156b0a98f024f3d58005b5b04c92274d759fb390338c63559ea' },
])

/** `onnxruntime-web` npm tarball (the WASM runtime source). */
export const RUNTIME_TARBALL = 'https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.20.1.tgz'

export const SOURCES = Object.freeze(['hf-mirror', 'modelscope'])

const USAGE = `dsh-rofm model fetcher (zero dependencies)

Usage:
  node tools/fetch-model.mjs [options]

Options:
  --dir <path>       target directory (default: $DSH_HOME/rofm/models, i.e.
                     ~/.dsh/rofm/models)
  --source <name>    download mirror: hf-mirror (default) | modelscope
  --runtime <mode>   wasm (default: fetch the ONNX WASM runtime into <dir>/ort)
                     | none (model only; needs onnxruntime-node/web installed)
  --zip <file>       import an offline .zip instead of downloading
  --force            re-download files even when the pinned sha256 matches
  --dry-run          print the plan, download nothing
  --json             machine-readable result
  --help             this text

Exit codes: 0 = installed/verified, 1 = failed (message on stderr).
`

/** URL of one repository file on the selected mirror. */
export function sourceUrl(source, remote, repo = MODEL_REPO) {
  if (source === 'modelscope') {
    return `https://modelscope.cn/api/v1/models/${repo}/repo?Revision=master&FilePath=${encodeURIComponent(remote)}`
  }
  return `https://hf-mirror.com/${repo}/resolve/main/${remote}`
}

/** SHA-256 of a buffer or of a file already on disk. */
export function sha256Of(input) {
  const hash = createHash('sha256')
  if (typeof input === 'string') hash.update(readFileSync(input))
  else hash.update(input)
  return hash.digest('hex')
}

/** Whether `dir/<entry.name>` already matches the manifest. */
function fileMatches(dir, entry, name = entry.name) {
  const target = path.join(dir, name)
  try {
    if (statSync(target).size !== entry.size) return false
    return sha256Of(target) === entry.sha256
  } catch {
    return false
  }
}

/**
 * Download one file with resume, retries and hash verification.
 *
 * @param {string} url
 * @param {string} target final path
 * @param {{ size: number, sha256: string }} expected
 * @param {{ log?: Function, retries?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, bytes: number, resumed: boolean, error?: string }>}
 */
export async function downloadFile(url, target, expected, options = {}) {
  const log = options.log ?? (() => {})
  const retries = Number.isFinite(options.retries) ? Math.max(1, options.retries) : 3
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 600000
  const part = `${target}.part`
  mkdirSync(path.dirname(target), { recursive: true })

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    let offset = 0
    try {
      offset = existsSync(part) ? statSync(part).size : 0
    } catch {
      offset = 0
    }
    if (offset > expected.size) {
      rmSync(part, { force: true })
      offset = 0
    }
    const resumed = offset > 0
    try {
      const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {}
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
      if (response.status !== 200 && response.status !== 206) throw new Error(`HTTP ${response.status} ${response.statusText}`)
      const append = response.status === 206 && resumed
      if (!append) offset = 0
      if (response.body && typeof response.body.getReader === 'function') {
        const handle = append ? openSync(part, 'r+') : openSync(part, 'w')
        let position = offset
        const reader = response.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.length > 0) {
              writeSync(handle, value, 0, value.length, position)
              position += value.length
            }
          }
        } finally {
          closeSync(handle)
        }
      } else {
        writeFileSync(part, Buffer.from(await response.arrayBuffer()))
      }
      const bytes = statSync(part).size
      if (bytes !== expected.size) throw new Error(`size mismatch: got ${bytes}, want ${expected.size}`)
      const digest = sha256Of(part)
      if (digest !== expected.sha256) {
        rmSync(part, { force: true })
        throw new Error(`sha256 mismatch: got ${digest}`)
      }
      renameSync(part, target)
      log(`  ${path.basename(target)}: ${(bytes / 1048576).toFixed(1)} MB verified${resumed ? ' (resumed)' : ''}`)
      return { ok: true, bytes, resumed }
    } catch (error) {
      if (String(error?.message ?? '').startsWith('sha256 mismatch')) rmSync(part, { force: true })
      if (attempt === retries) {
        const hint = existsSync(part) ? ` (partial file kept at ${part}; re-run to resume)` : ''
        return { ok: false, bytes: 0, resumed, error: `${error?.message ?? error}${hint}` }
      }
      log(`  retry ${attempt}/${retries - 1} after: ${error?.message ?? error}`)
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
    }
  }
  return { ok: false, bytes: 0, resumed: false, error: 'unreachable' }
}

// ---------------------------------------------------------------- tar / zip

/** Read one null-terminated string from a tar header block. */
function tarString(block, offset, length) {
  const slice = block.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

/**
 * Extract selected entries from a `.tar.gz` buffer (ustar, no PAX handling — npm
 * tarballs of this package use plain ustar entries).
 *
 * @param {Buffer} gz
 * @param {string[]} wanted tar paths
 * @returns {Map<string, Buffer>}
 */
export function extractTarGz(gz, wanted) {
  const buffer = gunzipSync(gz)
  const out = new Map()
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const block = buffer.subarray(offset, offset + 512)
    if (block.every((byte) => byte === 0)) break
    const name = tarString(block, 0, 100)
    const prefix = tarString(block, 345, 155)
    const fullName = prefix ? `${prefix}/${name}` : name
    const size = parseInt(tarString(block, 124, 12).trim() || '0', 8) || 0
    const dataStart = offset + 512
    if (wanted.includes(fullName)) out.set(fullName, buffer.subarray(dataStart, dataStart + size))
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return out
}

/** Find the End Of Central Directory record (no ZIP64 support, by design). */
function findEndOfCentralDirectory(buffer) {
  const min = Math.max(0, buffer.length - 65557)
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset
  }
  return -1
}

/**
 * Read a `.zip` into `{ name -> Buffer }` (stored and deflate entries, no
 * ZIP64/encryption). Enough for a hand-made model archive.
 *
 * @param {Buffer} buffer
 * @returns {Map<string, Buffer>}
 */
export function readZip(buffer) {
  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('not a zip archive (no end-of-central-directory record)')
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const out = new Map()
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error(`corrupt zip central directory at ${offset}`)
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/')) continue
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`corrupt zip local header for ${name}`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    if (method === 0) out.set(name, Buffer.from(raw))
    else if (method === 8) out.set(name, inflateRawSync(raw))
    else throw new Error(`unsupported zip compression method ${method} for ${name}`)
  }
  return out
}

// ------------------------------------------------------------------ actions

/** Install one manifest entry from a `Map<basename, Buffer>` source (zip import). */
function installFromBuffers(entries, wanted, dir, log, force) {
  const results = []
  for (const entry of wanted) {
    const target = path.join(dir, entry.name)
    if (!force && fileMatches(dir, entry)) {
      results.push({ name: entry.name, status: 'present' })
      continue
    }
    const buffer = entries.get(entry.name) ?? entries.get(entry.remote) ?? [...entries.entries()].find(([name]) => path.basename(name) === entry.name)?.[1]
    if (!buffer) {
      results.push({ name: entry.name, status: 'missing-in-zip' })
      continue
    }
    const digest = sha256Of(buffer)
    if (buffer.length !== entry.size || digest !== entry.sha256) {
      results.push({ name: entry.name, status: 'hash-mismatch', size: buffer.length, sha256: digest })
      continue
    }
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, buffer)
    log(`  ${entry.name}: ${(buffer.length / 1048576).toFixed(1)} MB imported`)
    results.push({ name: entry.name, status: 'installed' })
  }
  return results
}

/** Download the whole manifest from one mirror. */
async function downloadAll(source, wanted, dir, log, force) {
  const results = []
  for (const entry of wanted) {
    if (!force && fileMatches(dir, entry)) {
      results.push({ name: entry.name, status: 'present' })
      continue
    }
    const url = sourceUrl(source, entry.remote ?? entry.name)
    log(`  downloading ${entry.name} (${(entry.size / 1048576).toFixed(1)} MB) from ${source}`)
    const result = await downloadFile(url, path.join(dir, entry.name), entry)
    results.push({ name: entry.name, status: result.ok ? 'installed' : 'failed', error: result.error, resumed: result.resumed })
    if (!result.ok) break
  }
  return results
}

/** Download the tarball bytes (no pinned size: the files inside are pinned), then extract. */
async function runtimeResults(dir, log, force) {
  const runtimeDir = path.join(dir, 'ort')
  const missing = RUNTIME_FILES.filter((entry) => force || !fileMatches(runtimeDir, entry))
  let gz
  try {
    const response = await fetch(RUNTIME_TARBALL, { signal: AbortSignal.timeout(900000), redirect: 'follow' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    gz = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    return missing.map((entry) => ({ name: `ort/${entry.name}`, status: 'failed', error: `${error?.message ?? error} (runtime is optional: install onnxruntime-web instead)` }))
  }
  let entries
  try {
    entries = extractTarGz(gz, RUNTIME_FILES.map((entry) => entry.tarPath))
  } catch (error) {
    return missing.map((entry) => ({ name: `ort/${entry.name}`, status: 'failed', error: `cannot read tarball: ${error?.message ?? error}` }))
  }
  mkdirSync(runtimeDir, { recursive: true })
  const results = []
  for (const entry of RUNTIME_FILES) {
    const target = path.join(runtimeDir, entry.name)
    if (!force && fileMatches(runtimeDir, entry)) {
      results.push({ name: `ort/${entry.name}`, status: 'present' })
      continue
    }
    const buffer = entries.get(entry.tarPath)
    if (!buffer) {
      results.push({ name: `ort/${entry.name}`, status: 'failed', error: 'entry missing from tarball' })
      continue
    }
    const digest = sha256Of(buffer)
    if (digest !== entry.sha256) {
      results.push({ name: `ort/${entry.name}`, status: 'failed', error: `sha256 mismatch: got ${digest}` })
      continue
    }
    writeFileSync(target, buffer)
    log(`  ort/${entry.name}: ${(buffer.length / 1048576).toFixed(1)} MB verified`)
    results.push({ name: `ort/${entry.name}`, status: 'installed' })
  }
  return results
}

/** Verify every manifest entry on disk. */
export function verifyInstall(dir, withRuntime) {
  const model = MODEL_FILES.map((entry) => ({ name: entry.name, ok: fileMatches(dir, entry) }))
  const runtime = withRuntime ? RUNTIME_FILES.map((entry) => ({ name: `ort/${entry.name}`, ok: fileMatches(path.join(dir, 'ort'), entry) })) : []
  return { model, runtime, ok: model.every((item) => item.ok) }
}

/** Parse `process.argv` into options (no dependency, hard failures on bad input). */
export function parseArgs(argv) {
  const options = { dir: '', source: 'hf-mirror', runtime: 'wasm', zip: '', force: false, dryRun: false, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      index += 1
      return value
    }
    switch (arg) {
      case '--dir': options.dir = next(); break
      case '--source': options.source = next(); break
      case '--runtime': options.runtime = next(); break
      case '--zip': options.zip = next(); break
      case '--force': options.force = true; break
      case '--dry-run': options.dryRun = true; break
      case '--json': options.json = true; break
      case '--help':
      case '-h': options.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!SOURCES.includes(options.source)) throw new Error(`--source must be one of ${SOURCES.join(', ')}`)
  if (options.runtime !== 'wasm' && options.runtime !== 'none') throw new Error('--runtime must be wasm or none')
  return options
}

/**
 * Run the fetcher.
 *
 * @param {string[]} argv
 * @param {{ log?: Function, error?: Function }} [io]
 * @returns {Promise<{ ok: boolean, dir: string, model: object[], runtime: object[] }>}
 */
export async function fetchModel(argv = [], io = {}) {
  const log = io.log ?? ((line) => process.stdout.write(`${line}\n`))
  const error = io.error ?? ((line) => process.stderr.write(`${line}\n`))
  const options = parseArgs(argv)
  if (options.help) {
    log(USAGE)
    return { ok: true, dir: '', model: [], runtime: [], help: true }
  }
  const dir = options.dir ? path.resolve(options.dir) : resolveModelsDir({}, {})
  if (!dir) throw new Error('cannot resolve a model directory; pass --dir')
  const withRuntime = options.runtime !== 'none'
  log(`target: ${dir}`)
  log(`source: ${options.zip ? `zip (${options.zip})` : options.source}; runtime: ${withRuntime ? 'wasm' : 'none'}`)

  let model = []
  let runtime = []
  if (options.dryRun) {
    model = MODEL_FILES.map((entry) => ({ name: entry.name, status: fileMatches(dir, entry) ? 'present' : 'would-download' }))
    runtime = withRuntime ? RUNTIME_FILES.map((entry) => ({ name: `ort/${entry.name}`, status: fileMatches(path.join(dir, 'ort'), entry) ? 'present' : 'would-download' })) : []
    for (const item of model) log(`  ${item.name}: ${item.status}`)
    for (const item of runtime) log(`  ${item.name}: ${item.status}`)
    return { ok: true, dir, model, runtime, dryRun: true }
  }

  if (options.zip) {
    let entries
    try {
      entries = readZip(readFileSync(path.resolve(options.zip)))
    } catch (zipError) {
      throw new Error(`cannot read ${options.zip}: ${zipError?.message ?? zipError}`)
    }
    log('importing from zip')
    model = installFromBuffers(entries, MODEL_FILES, dir, log, options.force)
    if (withRuntime) {
      mkdirSync(path.join(dir, 'ort'), { recursive: true })
      runtime = installFromBuffers(entries, RUNTIME_FILES, path.join(dir, 'ort'), log, options.force).map((item) => ({ ...item, name: `ort/${item.name}` }))
    }
  } else {
    model = await downloadAll(options.source, MODEL_FILES, dir, log, options.force)
    if (withRuntime && model.every((item) => item.status !== 'failed')) runtime = await runtimeResults(dir, log, options.force)
  }

  const verification = verifyInstall(dir, withRuntime)
  // The runtime is optional (a resolvable onnxruntime-node/web also works), so a
  // runtime failure is reported but does not fail the install.
  const runtimeFailed = verification.runtime.filter((item) => !item.ok)
  if (!verification.ok) {
    for (const item of verification.model) if (!item.ok) error(`missing or corrupt: ${item.name}`)
    return { ok: false, dir, model, runtime }
  }
  if (runtimeFailed.length > 0) {
    error(`warning: ONNX WASM runtime incomplete (${runtimeFailed.map((item) => item.name).join(', ')}); install onnxruntime-web or onnxruntime-node if the trigger reports "no ONNX runtime"`)
  }
  if (!withRuntime) {
    log('note: no WASM runtime installed; the plugin needs onnxruntime-node or onnxruntime-web resolvable')
  }
  log('')
  log('installed. enable the semantic trigger in config.json:')
  log('  "recall": { "trigger": { "mode": "semantic" } }')
  log(`(modelsDir defaults to ${dir}; set recall.trigger.modelsDir only if you moved it)`)
  return { ok: true, dir, model, runtime }
}

if (invokedAsMain(import.meta.url)) {
  const argv = process.argv.slice(2)
  try {
    const result = await fetchModel(argv, {})
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(result.ok ? 0 : 1)
  } catch (error) {
    process.stderr.write(`fetch-model: ${error?.message ?? error}\n`)
    process.exit(argv.includes('--help') || argv.includes('-h') ? 0 : 1)
  }
}
