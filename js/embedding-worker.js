/**
 * Dedicated ES Module Web Worker for Local Chinese Semantic Embeddings
 * Uses @huggingface/transformers@3.8.1 + Xenova/bge-small-zh-v1.5 (~23MB quantized)
 * Runs completely on-device inside browser Cache API without freezing the UI thread.
 */

let extractor = null;
let loadedModel = null;
let loadedDevice = null;

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};

  if (type === 'init') {
    const modelId = payload?.modelId || 'Xenova/bge-small-zh-v1.5';
    const remoteHost = payload?.remoteHost || 'https://huggingface.co/';
    const preferredDevice = payload?.device || 'webgpu';

    try {
      self.postMessage({ id, type: 'progress', status: 'loading_runtime', text: '正在加载 Transformers.js v3.8 运行时…', progress: 8 });
      const { pipeline, env } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm');

      env.allowLocalModels = false;
      env.useBrowserCache = true;
      env.remoteHost = remoteHost.endsWith('/') ? remoteHost : `${remoteHost}/`;

      const progressCallback = (info) => {
        if (!info) return;
        const pct = typeof info.progress === 'number' ? Math.round(info.progress) : null;
        self.postMessage({
          id,
          type: 'progress',
          status: info.status || 'downloading',
          file: info.file || '',
          progress: pct,
          text: info.file
            ? `${info.status === 'done' ? '已就绪' : '拉取权重'}: ${info.file}${pct !== null ? ` (${pct}%)` : ''}`
            : (info.status || '准备模型中…'),
        });
      };

      const startMs = performance.now();
      let deviceUsed = preferredDevice;
      try {
        extractor = await pipeline('feature-extraction', modelId, {
          device: preferredDevice,
          dtype: preferredDevice === 'webgpu' ? 'fp32' : 'q8',
          progress_callback: progressCallback,
        });
      } catch (gpuErr) {
        // Clean automatic fallback to WASM q8 if WebGPU operator is unavailable on adapter
        deviceUsed = 'wasm';
        self.postMessage({
          id,
          type: 'progress',
          status: 'fallback',
          text: `WebGPU 初始化回退到 WASM q8（${gpuErr?.message?.slice(0, 60) || 'adapter fallback'}）…`,
        });
        extractor = await pipeline('feature-extraction', modelId, {
          device: 'wasm',
          dtype: 'q8',
          progress_callback: progressCallback,
        });
      }

      loadedModel = modelId;
      loadedDevice = deviceUsed;
      self.postMessage({
        id,
        type: 'ready',
        modelId,
        device: deviceUsed,
        loadMs: Math.round(performance.now() - startMs),
      });
    } catch (err) {
      self.postMessage({
        id,
        type: 'error',
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (type === 'embed') {
    if (!extractor) {
      self.postMessage({ id, type: 'error', error: 'Embedding model not initialized' });
      return;
    }
    try {
      const texts = Array.isArray(payload?.texts) ? payload.texts : [String(payload?.text || '')];
      const t0 = performance.now();
      const vectors = [];
      for (const text of texts) {
        const out = await extractor(text, { pooling: 'mean', normalize: true });
        vectors.push(Array.from(out.data));
      }
      self.postMessage({
        id,
        type: 'embeddings',
        vectors,
        dims: vectors[0]?.length || 0,
        latencyMs: Math.round(performance.now() - t0),
        device: loadedDevice,
        modelId: loadedModel,
      });
    } catch (err) {
      self.postMessage({
        id,
        type: 'error',
        error: err?.message || String(err),
      });
    }
  }
};
