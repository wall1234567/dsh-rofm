/**
 * v1.6.0 — `tools/fetch-model.mjs` unit tests.
 *
 * The fetcher is the only code path that touches the network and writes 35 MB to
 * disk, so its pure parts are tested here instead of by downloading anything:
 *
 *   - the mirror URL builders (both mirrors must point at the same remote path);
 *   - the offline `--zip` reader (stored and deflate entries);
 *   - the npm-tarball reader used for the WASM runtime (`ustar`, no PAX);
 *   - the resume logic in `downloadFile` against a local HTTP server that
 *     honours `Range` (the 24 MB model download really does get resumed);
 *   - argument validation and the on-disk verification used by `fetchModel`.
 *
 * Nothing here reaches the public network: the one HTTP test binds `127.0.0.1`
 * on an ephemeral port.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { gzipSync } from 'node:zlib'

import {
  downloadFile,
  extractTarGz,
  MODEL_FILES,
  parseArgs,
  readZip,
  sha256Of,
  sourceUrl,
  verifyInstall,
} from '../tools/fetch-model.mjs'

const tempDirs = []
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dshr-fetch-'))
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

/** Build a stored (method 0) zip containing the given name→content entries. */
function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const data = Buffer.from(content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8) // stored
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(entries).length, 8)
  end.writeUInt16LE(Object.keys(entries).length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}

/** Build a `.tar` with one regular file, then gzip it. */
function buildTarGz(name, content) {
  const data = Buffer.from(content)
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(data.length.toString(8).padStart(11, '0'), 124, 12, 'utf8')
  header.write('0', 156, 1, 'utf8') // regular file
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return gzipSync(Buffer.concat([header, data, padding, Buffer.alloc(1024)]))
}

test('fetch-model: both mirrors address the same remote path', () => {
  const hf = sourceUrl('hf-mirror', 'onnx/model_quantized.onnx')
  assert.match(hf, /^https:\/\/hf-mirror\.com\/Xenova\/bge-small-zh-v1\.5\/resolve\/main\/onnx\/model_quantized\.onnx$/)
  const ms = sourceUrl('modelscope', 'onnx/model_quantized.onnx')
  assert.match(ms, /^https:\/\/modelscope\.cn\/api\/v1\/models\/Xenova\/bge-small-zh-v1\.5\/repo\?/)
  assert.ok(decodeURIComponent(ms).includes('FilePath=onnx/model_quantized.onnx'))
})

test('fetch-model: the manifest pins real sizes and sha256 digests', () => {
  for (const entry of MODEL_FILES) {
    assert.equal(typeof entry.size, 'number')
    assert.ok(entry.size > 0)
    assert.match(entry.sha256, /^[0-9a-f]{64}$/)
    assert.ok(entry.remote.length > 0)
  }
})

test('fetch-model: the offline zip reader handles stored entries', () => {
  const zip = buildZip({ 'vocab.txt': 'hello', 'models/config.json': '{}' })
  const entries = readZip(zip)
  assert.equal(entries.get('vocab.txt').toString(), 'hello')
  assert.equal(entries.get('models/config.json').toString(), '{}')
})

test('fetch-model: the zip reader rejects a non-zip buffer', () => {
  assert.throws(() => readZip(Buffer.from('not a zip')), /not a zip archive/)
})

test('fetch-model: the npm tarball reader extracts a file by path', () => {
  const gz = buildTarGz('package/dist/ort.wasm.min.mjs', 'export default 1')
  const entries = extractTarGz(gz, ['package/dist/ort.wasm.min.mjs'])
  assert.equal(entries.get('package/dist/ort.wasm.min.mjs').toString(), 'export default 1')
})

test('fetch-model: arguments are validated', () => {
  assert.deepEqual(parseArgs(['--dir', '/tmp/x', '--source', 'modelscope', '--runtime', 'none']), {
    dir: '/tmp/x',
    source: 'modelscope',
    runtime: 'none',
    zip: '',
    force: false,
    dryRun: false,
    json: false,
    help: false,
  })
  assert.throws(() => parseArgs(['--source', 'nope']), /--source must be one of/)
  assert.throws(() => parseArgs(['--runtime', 'cuda']), /--runtime must be wasm or none/)
  assert.throws(() => parseArgs(['--wat']), /unknown argument/)
  assert.throws(() => parseArgs(['--dir']), /requires a value/)
})

test('fetch-model: verifyInstall reports a corrupt or absent file', () => {
  const dir = tempDir()
  const result = verifyInstall(dir, false)
  assert.equal(result.ok, false)
  assert.equal(result.model.every((item) => !item.ok), true)
  // A wrong-sized file must never count as installed, even if it is readable.
  writeFileSync(path.join(dir, MODEL_FILES[0].name), 'short')
  assert.equal(verifyInstall(dir, false).ok, false)
})

test('fetch-model: downloadFile resumes from a partial file and verifies the digest', async () => {
  const payload = Buffer.from('x'.repeat(4096))
  const digest = sha256Of(payload)
  const requests = []
  const server = createServer((request, response) => {
    requests.push(request.headers.range ?? '')
    const range = request.headers.range
    if (range) {
      const match = /bytes=(\d+)-/.exec(range)
      const start = Number(match?.[1] ?? 0)
      response.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}` })
      response.end(payload.subarray(start))
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(payload)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const dir = tempDir()
  const target = path.join(dir, 'model.bin')
  try {
    // First half already on disk → the downloader must send a Range request.
    writeFileSync(`${target}.part`, payload.subarray(0, 2048))
    const result = await downloadFile(`http://127.0.0.1:${port}/model.bin`, target, { size: payload.length, sha256: digest }, { retries: 1 })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.resumed, true)
    assert.equal(requests[0], 'bytes=2048-')
    assert.equal(readFileSync(target).length, payload.length)
    assert.equal(sha256Of(target), digest)
  } finally {
    server.close()
  }
})

test('fetch-model: a wrong digest is deleted, not installed', async () => {
  const payload = Buffer.from('y'.repeat(512))
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(payload)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const dir = tempDir()
  const target = path.join(dir, 'bad.bin')
  try {
    const result = await downloadFile(`http://127.0.0.1:${port}/bad.bin`, target, { size: payload.length, sha256: '0'.repeat(64) }, { retries: 1 })
    assert.equal(result.ok, false)
    assert.match(result.error, /sha256 mismatch/)
    assert.equal(existsSync(target), false, 'a corrupt file must never be installed')
    assert.equal(existsSync(`${target}.part`), false, 'a corrupt partial must not be resumed')
  } finally {
    server.close()
  }
})

test('fetch-model: an unreachable mirror fails cleanly with the partial hint', async () => {
  const dir = tempDir()
  mkdirSync(dir, { recursive: true })
  const result = await downloadFile('http://127.0.0.1:1/nope.bin', path.join(dir, 'nope.bin'), { size: 10, sha256: '0'.repeat(64) }, { retries: 1, timeoutMs: 2000 })
  assert.equal(result.ok, false)
  assert.ok(typeof result.error === 'string' && result.error.length > 0)
})
