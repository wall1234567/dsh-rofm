# Bundled model and runtime — provenance and licenses

This directory is shipped inside the `dsh-rofm` npm package so that the passive
recall trigger works right after install, with no download step.

## Encoder: bge-small-zh-v1.5 (int8 ONNX)

- Upstream: BAAI/bge-small-zh-v1.5 — MIT License
  <https://huggingface.co/BAAI/bge-small-zh-v1.5>
- ONNX conversion used here: Xenova/bge-small-zh-v1.5
  <https://huggingface.co/Xenova/bge-small-zh-v1.5>
- Files: `model_quantized.onnx` (int8, 24 010 842 bytes), `vocab.txt`,
  `tokenizer_config.json`, `config.json`
- SHA-256 of `model_quantized.onnx`:
  `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc`

## Runtime: onnxruntime-web (WASM)

- Upstream: microsoft/onnxruntime — MIT License
- Files: `ort/ort.wasm.min.mjs`, `ort/ort-wasm-simd-threaded.mjs`,
  `ort/ort-wasm-simd-threaded.wasm`
- SHA-256 of `ort/ort-wasm-simd-threaded.wasm`:
  `207d02be4591c156b0a98f024f3d58005b5b04c92274d759fb390338c63559ea`
- The runtime is loaded from this directory only; no `onnxruntime-web` package is
  declared as a dependency, so `dsh-rofm` stays zero-dependency. If a host can
  resolve `onnxruntime-node`, that backend is preferred automatically (faster,
  less memory) and these files are not used.

## Not covered by these licenses

- The trained decision head (`../head.js`) is part of `dsh-rofm` itself. It
  contains only 512 weights, a bias and a threshold — no conversation text and
  no user data.
- The encoder is used **frozen**: no fine-tuning happens at runtime or at
  install time.

## Replacing the model

To swap the encoder or the quantisation, keep the four file names above and
point `recall.trigger.modelsDir` at your directory, or run
`node tools/fetch-model.mjs --dir <path>`; the packaged copy is only the default.
Resolution order is: `recall.trigger.modelsDir` → this directory →
`$DSH_HOME/rofm/models`.
