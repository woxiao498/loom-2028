/**
 * Tri-Track AI Runtime:
 *  1) Local WebGPU Neural Embeddings (Transformers.js v3.8 + Xenova/bge-small-zh-v1.5 in Web Worker)
 *  2) Local WebGPU LLM (MLC WebLLM v0.2.89: Qwen2.5-1.5B / Qwen3.5-2B / Qwen3-1.7B / Qwen3-0.6B)
 *     + Chrome Built-in AI (`LanguageModel`) auto-detection
 *     + Optional OpenAI-compatible / Ollama endpoint via local server proxy
 *  3) Instant Neuro-Symbolic A2UI v1.0 Compiler (zero-latency fallback & structured guardrails)
 */

import { A2UI_CATALOG_ID } from './a2ui-engine.js';

export const WEBLLM_MODELS = [
  {
    id: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
    label: 'Qwen2.5 1.5B Instruct (推荐 · 中文 JSON 极稳 · ~2.6GB VRAM)',
    vramMB: 2655,
  },
  {
    id: 'Qwen3.5-2B-q4f16_1-MLC',
    label: 'Qwen3.5 2B (2026 新代 · 中文强推理 · ~2.2GB VRAM)',
    vramMB: 2245,
  },
  {
    id: 'Qwen3-1.7B-q4f16_1-MLC',
    label: 'Qwen3 1.7B (思维链模式 · ~3.8GB VRAM)',
    vramMB: 3843,
  },
  {
    id: 'Qwen3-0.6B-q4f16_1-MLC',
    label: 'Qwen3 0.6B (轻量快载 · ~2.4GB VRAM)',
    vramMB: 2453,
  },
];

const A2UI_SYSTEM_PROMPT = `你是 Loom 2028 的 A2UI v1.0 协议编译器。用户提出一个需求，你需要结合提供的「当下有效个人记忆」，返回一个严格合法的 JSON 对象（不要输出 Markdown 代码块以外的解释，只输出一个 JSON 对象）。

允许的 componentType 白名单：
- HeroHeader: props { badge, title, description, tags[] }
- MemoryCitations: props {}
- KpiStrip: props { items: [{ label, value?, "@path"?, format?: "currency"|"percent"|"score", hint?, emphasis?, alertPath? }] }
- SliderControl: props { title, description, "@path", min, max, step, prefix?, unit?, warnAbove? }
- DecisionMatrix: props { title } (依赖 dataModel.criteria[{id,label,weight}] 和 dataModel.options[{id,name,price,note,scores:{[cid]:0-100},pros[],cons[]}])
- BarChart: props { title, subtitle?, "@path" } (如 "/derived/chartBars" 或 "/derived/budgetBars")
- RadarChart: props { title } (依赖 dataModel.criteria 和 dataModel.options)
- BudgetAllocator: props { title } (依赖 dataModel.budgetCap 和 dataModel.budgetItems[{id,label,amount,max,step,note}])
- Checklist: props { title } (依赖 dataModel.tasks[{id,title,detail?,done,minutes,priority:"high"|"medium"|"low"}])
- Timeline: props { title } (依赖 dataModel.milestones[{id,window,title,deliverable,risk:"low"|"medium"|"high",mitigation?,status:"pending"|"active"|"done"}])
- FocusTimer: props { title } (依赖 dataModel.focus:{workMinutes,breakMinutes,rounds,currentRound,phase:"work",remainingSec,running:false})
- ComparisonCards: props { title, "@path": "/options" }
- Callout: props { title, text, tone:"info"|"accent"|"warn" }
- ActionBar: props { actions:[{ label, action:"commitConclusion"|"pinCapsule"|"morphQuick", primary?, payload? }] }

输出 JSON 格式：
{
  "title": "微应用标题（8-16字）",
  "subtitle": "一句话说明它如何结合了用户当前记忆",
  "dataModel": { ... },
  "components": [ { "id": "c_hero", "componentType": "HeroHeader", "span": "full", "props": {...} }, ... ]
}`;

export class AIRuntime {
  constructor() {
    this.capabilities = {
      webgpu: false,
      gpuName: '检测中…',
      shaderF16: false,
      chromeBuiltinAI: 'checking',
      webmcpNative: Boolean(typeof navigator !== 'undefined' && navigator.modelContext?.registerTool),
    };

    // Track 1: Embeddings worker
    this.embedWorker = null;
    this.embedReady = false;
    this.embedDevice = null;
    this.embedModelId = 'Xenova/bge-small-zh-v1.5';
    this.embedMirror = 'https://huggingface.co/';
    this.embedPending = new Map();
    this.embedReqId = 0;

    // Track 2: Generative engine ('instant' | 'webllm' | 'chrome-ai' | 'api')
    this.activeGenMode = 'instant';
    this.webllmEngine = null;
    this.webllmModelId = null;
    this.chromeSession = null;
    this.apiConfig = {
      endpoint: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: '',
    };

    this.telemetry = {
      lastGenEngine: 'instant',
      lastGenLatencyMs: 0,
      lastTokensPerSec: null,
      lastEmbedLatencyMs: 0,
      lastThinkingText: '',
      lastLlmRawError: null,
    };
  }

  async probeCapabilities() {
    // 1. WebGPU hardware adapter probe
    if (typeof navigator !== 'undefined' && navigator.gpu) {
      try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (adapter) {
          this.capabilities.webgpu = true;
          this.capabilities.shaderF16 = adapter.features.has('shader-f16');
          const info = adapter.info || (await adapter.requestAdapterInfo?.()) || {};
          const parts = [info.description, info.device, info.vendor, info.architecture].filter(Boolean);
          this.capabilities.gpuName = parts.length ? parts.slice(0, 2).join(' · ') : 'WebGPU GPU Adapter Ready';
        } else {
          this.capabilities.webgpu = false;
          this.capabilities.gpuName = '未检测到可用 WebGPU 适配器';
        }
      } catch (err) {
        this.capabilities.webgpu = false;
        this.capabilities.gpuName = `WebGPU 不可用 (${err?.message || 'error'})`;
      }
    } else {
      this.capabilities.webgpu = false;
      this.capabilities.gpuName = '当前浏览器不支持 WebGPU';
    }

    // 2. Chrome Built-in AI (`LanguageModel` / `window.ai.languageModel`)
    try {
      if (typeof globalThis.LanguageModel?.availability === 'function') {
        this.capabilities.chromeBuiltinAI = await globalThis.LanguageModel.availability();
      } else if (typeof window !== 'undefined' && window.ai?.languageModel?.capabilities) {
        const cap = await window.ai.languageModel.capabilities();
        this.capabilities.chromeBuiltinAI = cap?.available || 'unavailable';
      } else {
        this.capabilities.chromeBuiltinAI = 'unavailable';
      }
    } catch {
      this.capabilities.chromeBuiltinAI = 'unavailable';
    }

    return this.capabilities;
  }

  async initEmbeddingEngine({ remoteHost = 'https://huggingface.co/', onProgress = null } = {}) {
    if (this.embedWorker) {
      this.embedWorker.terminate();
      this.embedWorker = null;
      this.embedReady = false;
    }

    this.embedMirror = remoteHost;
    this.embedWorker = new Worker('./js/embedding-worker.js', { type: 'module' });

    const reqId = ++this.embedReqId;
    return new Promise((resolve, reject) => {
      this.embedWorker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.type === 'progress') {
          onProgress?.(msg);
          return;
        }
        const pending = this.embedPending.get(msg.id);
        if (!pending) return;
        if (msg.type === 'ready') {
          this.embedReady = true;
          this.embedDevice = msg.device;
          this.embedPending.delete(msg.id);
          pending.resolve(msg);
        } else if (msg.type === 'embeddings') {
          this.telemetry.lastEmbedLatencyMs = msg.latencyMs || 0;
          this.embedPending.delete(msg.id);
          pending.resolve(msg);
        } else if (msg.type === 'error') {
          this.embedPending.delete(msg.id);
          pending.reject(new Error(msg.error || 'Worker error'));
        }
      };

      this.embedWorker.onerror = (err) => {
        reject(new Error(err?.message || 'Embedding worker crashed'));
      };

      this.embedPending.set(reqId, { resolve, reject });
      this.embedWorker.postMessage({
        id: reqId,
        type: 'init',
        payload: {
          modelId: this.embedModelId,
          remoteHost,
          device: this.capabilities.webgpu ? 'webgpu' : 'wasm',
        },
      });
    });
  }

  async embedTexts(texts) {
    if (!this.embedReady || !this.embedWorker) return null;
    const reqId = ++this.embedReqId;
    return new Promise((resolve, reject) => {
      this.embedPending.set(reqId, { resolve, reject });
      this.embedWorker.postMessage({
        id: reqId,
        type: 'embed',
        payload: { texts },
      });
    });
  }

  async initWebLLM(modelId, { onProgress = null } = {}) {
    if (!this.capabilities.webgpu) {
      throw new Error('当前浏览器未检测到 WebGPU 显卡加速，无法启动本地 WebLLM。');
    }
    onProgress?.({ progress: 0.03, text: '正在导入 @mlc-ai/web-llm@0.2.89 运行时…' });
    const webllm = await import('https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm');

    if (this.webllmEngine) {
      try {
        await this.webllmEngine.unload();
      } catch {
        // ignore
      }
      this.webllmEngine = null;
    }

    const engine = await webllm.CreateMLCEngine(modelId, {
      initProgressCallback: (report) => {
        onProgress?.({
          progress: typeof report?.progress === 'number' ? report.progress : 0,
          text: report?.text || '正在编译 WebGPU Shader 与加载权重…',
        });
      },
    });

    this.webllmEngine = engine;
    this.webllmModelId = modelId;
    this.activeGenMode = 'webllm';
    return { modelId };
  }

  async initChromeBuiltinAI() {
    if (typeof globalThis.LanguageModel?.create === 'function') {
      this.chromeSession = await globalThis.LanguageModel.create({
        systemPrompt: A2UI_SYSTEM_PROMPT,
      });
      this.activeGenMode = 'chrome-ai';
      return { ok: true };
    }
    if (window.ai?.languageModel?.create) {
      this.chromeSession = await window.ai.languageModel.create({
        systemPrompt: A2UI_SYSTEM_PROMPT,
      });
      this.activeGenMode = 'chrome-ai';
      return { ok: true };
    }
    throw new Error('当前浏览器未启用 Chrome Built-in Prompt API (LanguageModel)。');
  }

  setApiConfig(cfg) {
    this.apiConfig = { ...this.apiConfig, ...cfg };
  }

  /**
   * Generate A2UI v1.0 frames for a user intent, grounded in active retrieved memories.
   */
  async generateSurfaceFrames({ intent, retrievedMemories = [], engine }) {
    const t0 = performance.now();
    this.telemetry.lastLlmRawError = null;
    this.telemetry.lastThinkingText = '';

    const citations = retrievedMemories.map((m) => ({
      id: m.edge.id,
      summary: m.edge.summary,
      score: m.score,
      validFrom: m.edge.validFrom,
    }));

    const surfaceId = `surf_${Date.now().toString(36)}`;

    // Try Neural LLM path if selected & ready
    if (this.activeGenMode === 'webllm' && this.webllmEngine) {
      try {
        const spec = await this.callWebLLMForSurface(intent, citations);
        this.telemetry.lastGenEngine = 'webllm';
        this.telemetry.lastGenLatencyMs = Math.round(performance.now() - t0);
        return this.specToFrames(engine, surfaceId, intent, citations, spec, 'webllm');
      } catch (err) {
        this.telemetry.lastLlmRawError = `WebLLM JSON 解析回退：${err?.message || err}`;
      }
    } else if (this.activeGenMode === 'chrome-ai' && this.chromeSession) {
      try {
        const raw = await this.chromeSession.prompt(this.buildUserPrompt(intent, citations));
        const spec = extractJsonObject(raw);
        if (spec?.components) {
          this.telemetry.lastGenEngine = 'chrome-ai';
          this.telemetry.lastGenLatencyMs = Math.round(performance.now() - t0);
          return this.specToFrames(engine, surfaceId, intent, citations, spec, 'chrome-ai');
        }
      } catch (err) {
        this.telemetry.lastLlmRawError = `Chrome AI 回退：${err?.message || err}`;
      }
    } else if (this.activeGenMode === 'api' && this.apiConfig.endpoint && this.apiConfig.model) {
      try {
        const spec = await this.callApiProxyForJson([
          { role: 'system', content: A2UI_SYSTEM_PROMPT },
          { role: 'user', content: this.buildUserPrompt(intent, citations) },
        ]);
        this.telemetry.lastGenEngine = 'api';
        this.telemetry.lastGenLatencyMs = Math.round(performance.now() - t0);
        return this.specToFrames(engine, surfaceId, intent, citations, spec, 'api');
      } catch (err) {
        this.telemetry.lastLlmRawError = `外接 API 回退：${err?.message || err}`;
      }
    }

    // Track 3: Instant Neuro-Symbolic A2UI Compiler (always available, 0ms wait)
    const spec = compileIntentSymbolically(intent, citations);
    this.telemetry.lastGenEngine = 'instant';
    this.telemetry.lastGenLatencyMs = Math.round(performance.now() - t0);
    return this.specToFrames(engine, surfaceId, intent, citations, spec, 'instant');
  }

  /**
   * Generate an incremental A2UI `patchSurface` frame to mutate an existing live surface in place.
   */
  async generateMorphFrame({ surface, instruction, engine, retrievedMemories = [] }) {
    const t0 = performance.now();
    this.telemetry.lastLlmRawError = null;

    // Neural morph path if WebLLM or API is active
    if ((this.activeGenMode === 'webllm' && this.webllmEngine) || (this.activeGenMode === 'api' && this.apiConfig.endpoint)) {
      const morphPrompt = `现有微应用标题：${surface.title}
现有组件 ID 与类型：${JSON.stringify(surface.components.map((c) => ({ id: c.id, componentType: c.componentType, props: c.props })))}
现有 dataModel 摘要：${JSON.stringify(surface.dataModel).slice(0, 1200)}
用户的原位塑形指令：「${instruction}」

请返回一个 JSON 对象作为 A2UI patchSurface payload，只改需要变的部分：
{
  "morphNote": "一句话概括本次原位变形",
  "dataMerge": { ...可选，合并进 dataModel 的新字段... },
  "upsertComponents": [ ...可选，新增或覆盖的组件对象，必须用白名单 componentType... ],
  "removeComponentIds": [ ...可选，需要移除的组件 id... ]
}`;
      try {
        let patchSpec = null;
        if (this.activeGenMode === 'webllm' && this.webllmEngine) {
          const reply = await this.webllmEngine.chat.completions.create({
            messages: [
              { role: 'system', content: '你是 A2UI v1.0 原位塑形编译器，只输出单个合法 JSON 对象，不要输出任何额外解释。' },
              { role: 'user', content: morphPrompt },
            ],
            temperature: 0.25,
            max_tokens: 900,
          });
          const raw = reply?.choices?.[0]?.message?.content || '';
          patchSpec = extractJsonObject(this.stripThinking(raw));
        } else {
          patchSpec = await this.callApiProxyForJson([
            { role: 'system', content: '你是 A2UI v1.0 原位塑形编译器，只输出单个合法 JSON 对象。' },
            { role: 'user', content: morphPrompt },
          ]);
        }
        if (patchSpec && (patchSpec.upsertComponents || patchSpec.dataMerge || patchSpec.removeComponentIds)) {
          this.telemetry.lastGenLatencyMs = Math.round(performance.now() - t0);
          return engine.createEnvelope('patchSurface', surface.id, patchSpec);
        }
      } catch (err) {
        this.telemetry.lastLlmRawError = `神经塑形回退至规则补丁：${err?.message || err}`;
      }
    }

    const patchPayload = compileMorphSymbolically(surface, instruction, retrievedMemories);
    this.telemetry.lastGenLatencyMs = Math.round(performance.now() - t0);
    return engine.createEnvelope('patchSurface', surface.id, patchPayload);
  }

  /**
   * Extract a bi-temporal fact triplet using active LLM (if enabled) or fallback parser.
   */
  async extractFactTriplet(text, memoryGraph) {
    if (this.activeGenMode === 'webllm' && this.webllmEngine) {
      try {
        const reply = await this.webllmEngine.chat.completions.create({
          messages: [
            {
              role: 'system',
              content:
                '把用户输入抽成双时间知识图谱三元组 JSON：{"subjectLabel":"我（个人认知核心）","subjectType":"self","predicate":"关系动词","objectLabel":"客体名","objectType":"tool|hardware|preference|project|goal","summary":"精炼一句话事实"}。只输出 JSON。',
            },
            { role: 'user', content: text },
          ],
          temperature: 0.15,
          max_tokens: 240,
        });
        const raw = this.stripThinking(reply?.choices?.[0]?.message?.content || '');
        const parsed = extractJsonObject(raw);
        if (parsed?.objectLabel && parsed?.predicate) {
          return {
            ...parsed,
            validFrom: new Date().toISOString().slice(0, 10),
            episode: text,
          };
        }
      } catch {
        // fallback below
      }
    } else if (this.activeGenMode === 'api' && this.apiConfig.endpoint && this.apiConfig.model) {
      try {
        const parsed = await this.callApiProxyForJson([
          {
            role: 'system',
            content:
              '把用户输入抽成双时间知识图谱三元组 JSON：{"subjectLabel":"我（个人认知核心）","subjectType":"self","predicate":"关系动词","objectLabel":"客体名","objectType":"tool|hardware|preference|project|goal","summary":"精炼一句话事实"}。只输出 JSON。',
          },
          { role: 'user', content: text },
        ]);
        if (parsed?.objectLabel && parsed?.predicate) {
          return {
            ...parsed,
            validFrom: new Date().toISOString().slice(0, 10),
            episode: text,
          };
        }
      } catch {
        // fallback below
      }
    }
    return memoryGraph.parseFactTextHeuristic(text);
  }

  buildUserPrompt(intent, citations) {
    const memLines = citations.length
      ? citations.map((c, i) => `${i + 1}. [${c.validFrom} 起有效] ${c.summary}`).join('\n')
      : '暂无相关记忆。';
    return `用户意图：「${intent}」\n\n从双时间认知图谱召回的当下有效记忆：\n${memLines}\n\n请生成对应的交互式微应用 A2UI JSON（请充分利用可交互组件如 DecisionMatrix / BudgetAllocator / Timeline / Checklist / FocusTimer / SliderControl / BarChart，而不是纯文本）。`;
  }

  stripThinking(raw) {
    const match = raw.match(/<think>([\s\S]*?)<\/think>/i);
    if (match) {
      this.telemetry.lastThinkingText = match[1].trim();
      return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    }
    return raw;
  }

  async callWebLLMForSurface(intent, citations) {
    const t0 = performance.now();
    const reply = await this.webllmEngine.chat.completions.create({
      messages: [
        { role: 'system', content: A2UI_SYSTEM_PROMPT },
        { role: 'user', content: this.buildUserPrompt(intent, citations) },
      ],
      temperature: 0.3,
      max_tokens: 1400,
    });
    const raw = this.stripThinking(reply?.choices?.[0]?.message?.content || '');
    const tokens = reply?.usage?.completion_tokens || 0;
    const elapsedSec = Math.max(0.05, (performance.now() - t0) / 1000);
    if (tokens > 0) {
      this.telemetry.lastTokensPerSec = Math.round((tokens / elapsedSec) * 10) / 10;
    }
    const spec = extractJsonObject(raw);
    if (!spec || !Array.isArray(spec.components) || !spec.components.length) {
      throw new Error('模型输出缺少合法 components 数组');
    }
    return spec;
  }

  async callApiProxyForJson(messages) {
    const isLocalHost = typeof location !== 'undefined' && ['127.0.0.1', 'localhost'].includes(location.hostname);

    if (isLocalHost) {
      const res = await fetch('/api/llm-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: this.apiConfig.endpoint,
          apiKey: this.apiConfig.apiKey,
          model: this.apiConfig.model,
          messages,
          temperature: 0.3,
          max_tokens: 2000,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }
      const cleaned = this.stripThinking(json.content || '');
      const parsed = extractJsonObject(cleaned);
      if (!parsed) throw new Error('无法从外接模型响应中提取 JSON');
      return parsed;
    }

    // Static hosting (e.g., GitHub Pages): direct browser call to CORS-enabled OpenAI-compatible APIs
    const cleanBase = this.apiConfig.endpoint.replace(/\/+$/, '');
    const targetUrl = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiConfig.apiKey?.trim()) {
      headers.Authorization = `Bearer ${this.apiConfig.apiKey.trim()}`;
    }
    let res;
    try {
      res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.apiConfig.model,
          messages,
          temperature: 0.3,
          max_tokens: 2000,
          stream: false,
        }),
      });
    } catch {
      throw new Error('静态在线版直连该 API 被浏览器 CORS 拦截，请改用本地运行 node server.mjs 或切换到本机 WebGPU 模型');
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error?.message || `HTTP ${res.status}`);
    }
    const cleaned = this.stripThinking(json?.choices?.[0]?.message?.content || '');
    const parsed = extractJsonObject(cleaned);
    if (!parsed) throw new Error('无法从外接模型响应中提取 JSON');
    return parsed;
  }

  specToFrames(engine, surfaceId, intent, citations, spec, sourceTag) {
    const components = Array.isArray(spec.components) ? spec.components : [];
    const hasCitations = components.some((c) => c.componentType === 'MemoryCitations');
    const normalizedComponents = [...components];
    if (citations.length && !hasCitations) {
      normalizedComponents.splice(1, 0, {
        id: 'c_memory_citations',
        componentType: 'MemoryCitations',
        span: 'full',
        props: {},
      });
    }

    const frames = [
      engine.createEnvelope('createSurface', surfaceId, {
        '@catalogId': A2UI_CATALOG_ID,
        title: spec.title || intent.slice(0, 16),
        subtitle: spec.subtitle || '',
        intent,
        ephemeral: true,
        memoryCitations: citations,
        engineSource: sourceTag,
      }),
      engine.createEnvelope('updateDataModel', surfaceId, {
        data: spec.dataModel || {},
      }),
    ];

    // Stream components progressively in small batches to showcase true A2UI streaming assembly
    for (let i = 0; i < normalizedComponents.length; i += 2) {
      frames.push(
        engine.createEnvelope('updateComponents', surfaceId, {
          mode: 'upsert',
          components: normalizedComponents.slice(i, i + 2),
        })
      );
    }

    return frames;
  }
}

function extractJsonObject(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function extractBudgetFromText(text, fallback) {
  const s = String(text || '');
  // Match only numbers explicitly tied to budget/currency cues, never GPU model numbers like RTX 4060 / 5070
  const prefixed = s.match(/(?:预算|上限|红线|封顶|控制在|不超过|花销|花费|分配|¥|￥)\s*(?:是|为|约|大概|大约|调到|调整到|提高到|设为|到|至|[:：])?\s*¥?\s*([0-9][0-9,]{2,6})/);
  if (prefixed) {
    const n = Number(prefixed[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 200) return n;
  }
  const suffixed = s.match(/([0-9][0-9,]{2,6})\s*(?:元|块|rmb|cny)/i);
  if (suffixed) {
    const n = Number(suffixed[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 200) return n;
  }
  return fallback;
}

function findBudgetInCitations(citations, fallback = 6500) {
  for (const c of citations) {
    const m = String(c.summary || '').match(/¥\s*([0-9,]{3,7})|([0-9,]{3,7})\s*元/);
    if (m) {
      const n = Number((m[1] || m[2]).replace(/,/g, ''));
      if (Number.isFinite(n) && n >= 500) return n;
    }
  }
  return fallback;
}

function findFocusMinutesInCitations(citations, fallback = 40) {
  for (const c of citations) {
    const m = String(c.summary || '').match(/(\d{2})\s*分钟/);
    if (m) {
      const n = Number(m[1]);
      if (n >= 15 && n <= 90) return n;
    }
  }
  return fallback;
}

/**
 * High-craft Instant Neuro-Symbolic A2UI Compiler
 * Dynamically parses user intent + active bi-temporal memories into live interactive A2UI surfaces.
 */
function compileIntentSymbolically(intent, citations) {
  const raw = String(intent || '').trim();
  const lower = raw.toLowerCase();
  const activeBudget = findBudgetInCitations(citations, 6500);
  const activeFocus = findFocusMinutesInCitations(citations, 40);
  const usesAE2027 = citations.some((c) => /After Effects 2027|AE 2027/i.test(c.summary));

  // Scenario 1: Decision / Comparison Matrix (GPU upgrade or arbitrary "对比 A 和 B")
  if (/(对比|比较|选型|纠结|还是|权衡|gpu|显卡|5070|4060|升级方案)/i.test(raw)) {
    const isGpu = /(gpu|显卡|5070|4060|显存|算力|电脑|硬件)/i.test(raw);
    const budgetCap = extractBudgetFromText(raw, activeBudget);

    if (isGpu) {
      return {
        title: '本地 AI × 3D 创作算力升级决策台',
        subtitle: `已自动带入你当前有效的硬件预算红线 ¥${budgetCap.toLocaleString('zh-CN')}（忽略十月已退位的 ¥4,000 旧记录）`,
        dataModel: {
          budgetCap,
          criteria: [
            { id: 'vram', label: '显存与本地模型上限', weight: 35 },
            { id: 'render', label: 'Blender / AE 渲染提速', weight: 30 },
            { id: 'value', label: '性价比与回本周期', weight: 20 },
            { id: 'noise', label: '静音与便携折腾度', weight: 15 },
          ],
          options: [
            {
              id: 'opt_keep_4060',
              name: '继续深挖现有 RTX 4060 Laptop (8GB)',
              price: 0,
              note: '零成本，配合 Qwen3.5-2B / 4B 4-bit WebGPU 与云端混合',
              scores: { vram: 58, render: 66, value: 98, noise: 84 },
              pros: ['零额外支出，便携不占桌面', '跑 2B–4B WebGPU 小模型与日常 AE 合成足够'],
              cons: ['8GB 显存吃不下 14B 本地大模型与超大流体烘焙'],
            },
            {
              id: 'opt_5070ti',
              name: 'RTX 5070 Ti 16GB 独立桌面方案',
              price: 6299,
              note: '16GB 显存甜点，正好卡在 ¥6,500 当前预算线内',
              scores: { vram: 92, render: 94, value: 80, noise: 74 },
              pros: ['16GB VRAM 轻松跑 14B 量化模型 + Blender 重场景', '兼顾未来两年本地多模态 Agent 算力冗余'],
              cons: ['需要桌面机箱/外接底座空间，一次性投入较高'],
            },
            {
              id: 'opt_egpu_4070s',
              name: '二手 RTX 4070 Ti Super (16GB) + 雷电坞',
              price: 5400,
              note: '保留笔记本单机工作流，桌面插线秒变 16GB 算力站',
              scores: { vram: 86, render: 84, value: 86, noise: 70 },
              pros: ['价格低于新卡，不割裂现有笔记本文件环境', '同样拥有 16GB 显存'],
              cons: ['雷电通道存在约 15% 带宽损耗，二手品控需验货'],
            },
            {
              id: 'opt_cloud_hybrid',
              name: '4060 本地端侧 + 按量租赁云端 H100/4090',
              price: 1200,
              note: '平时端侧 WebGPU 免费跑，重渲染按小时租云端显卡',
              scores: { vram: 78, render: 88, value: 90, noise: 94 },
              pros: ['年成本约 ¥1,200，极低前期风险、零桌面噪音', '重资产不贬值，随时切换最新云端卡'],
              cons: ['需要上传大型工程文件，离线/隐私受限'],
            },
          ],
        },
        components: [
          {
            id: 'c_hero',
            componentType: 'HeroHeader',
            span: 'full',
            props: {
              badge: 'A2UI v1.0 · 即时生成决策微应用',
              title: '本地 AI × 3D 创作算力升级决策台',
              description: '无需打开 Excel 或下载比价 App——拖动下方权重与预算红线滑块，排名与图表即时重算，还可随时发指令给这个界面“变形”。',
              tags: ['双时间记忆已注入', 'WebMCP 工具已暴露', '用完可结晶或溶解'],
            },
          },
          { id: 'c_mem', componentType: 'MemoryCitations', span: 'full', props: {} },
          {
            id: 'c_kpi',
            componentType: 'KpiStrip',
            span: 'full',
            props: {
              items: [
                { label: '当前预算红线', '@path': '/budgetCap', format: 'currency', hint: '来自 2026-12-19 记忆' },
                { label: '预算内最优解', '@path': '/derived/winnerName', emphasis: true, hint: '随权重实时变化' },
                { label: '最高加权分', '@path': '/derived/winnerScore', format: 'score', hint: '满分 100' },
              ],
            },
          },
          {
            id: 'c_budget_slider',
            componentType: 'SliderControl',
            span: 'full',
            props: {
              title: '硬性预算红线（超出即自动标红淘汰）',
              description: '试着往左拖到 ¥5,500 以下，观察最优解如何自动切换',
              '@path': '/budgetCap',
              min: 1000,
              max: 10000,
              step: 250,
              prefix: '¥',
              warnAbove: 7000,
            },
          },
          { id: 'c_matrix', componentType: 'DecisionMatrix', span: 'full', props: { title: '多维权重与实时评分矩阵' } },
          { id: 'c_bars', componentType: 'BarChart', span: 'half', props: { title: '综合加权得分对比', subtitle: '蓝色高亮为当前预算内首选，红条代表超预算', '@path': '/derived/chartBars' } },
          { id: 'c_radar', componentType: 'RadarChart', span: 'half', props: { title: '四维能力轮廓图' } },
          { id: 'c_cards', componentType: 'ComparisonCards', span: 'full', props: { title: '各方案取舍拆解', '@path': '/options' } },
          {
            id: 'c_actions',
            componentType: 'ActionBar',
            span: 'full',
            props: {
              actions: [
                { label: '把当前首选方案写入记忆图谱', action: 'commitConclusion', primary: true },
                { label: '塑形：追加一个“耗电成本”行动清单', action: 'morphQuick', payload: { instruction: '加一个落地前核对清单' } },
                { label: '结晶为个人胶囊', action: 'pinCapsule' },
              ],
            },
          },
        ],
      };
    }

    // Generic comparison parser: split user-provided options!
    const cleaned = raw.replace(/^(帮我|给我|请)?(对比|比较|权衡|评估)/, '').replace(/(优缺点|怎么选|方案|哪个好).*$/, '').trim();
    const parts = cleaned.split(/[、,，\s]+(?:和|与|还是|vs|VS|\/|\|)?|[和与]|还是|\bvs\b/i).map((s) => s.trim()).filter((s) => s.length >= 2);
    const optionNames = parts.length >= 2 ? parts.slice(0, 4) : ['方案 A（稳健务实）', '方案 B（上限突破）', '方案 C（轻量折中）'];

    return {
      title: `${optionNames.slice(0, 2).join(' vs ')} 决策评估台`,
      subtitle: '根据你的自由输入实时织出的加权对比微应用，各项分值与权重皆可直接改写',
      dataModel: {
        budgetCap,
        criteria: [
          { id: 'fit', label: '长期契合度', weight: 35 },
          { id: 'cost', label: '时间与资金成本', weight: 25 },
          { id: 'upside', label: '体验上限与亮点', weight: 25 },
          { id: 'risk', label: '执行风险可控度', weight: 15 },
        ],
        options: optionNames.map((name, i) => ({
          id: `opt_${i}`,
          name,
          price: 1500 + i * 1800,
          note: i === 0 ? '落地路径直观，试错成本低' : i === 1 ? '长期回报更高，但前期投入稍重' : '兼顾弹性与可控性',
          scores: {
            fit: 82 - i * 3 + (i === 1 ? 10 : 0),
            cost: 88 - i * 12,
            upside: 74 + i * 9,
            risk: 86 - i * 7,
          },
          pros: ['关键指标清晰，可直接在表格里覆写为你的真实打分'],
          cons: ['建议拖动权重滑块验证不同偏好下的结果稳定性'],
        })),
      },
      components: [
        {
          id: 'c_hero',
          componentType: 'HeroHeader',
          span: 'full',
          props: {
            badge: 'A2UI v1.0 · 自定义决策矩阵',
            title: `${optionNames.join(' · ')} 决策评估台`,
            description: `围绕你的意图「${raw}」即时装配。直接拖动权重或修改分值，结论实时联动。`,
            tags: ['自由意图编译', '实时重算', '可原位塑形'],
          },
        },
        { id: 'c_mem', componentType: 'MemoryCitations', span: 'full', props: {} },
        {
          id: 'c_kpi',
          componentType: 'KpiStrip',
          span: 'full',
          props: {
            items: [
              { label: '候选方案数', value: optionNames.length, unit: ' 个' },
              { label: '当前最优解', '@path': '/derived/winnerName', emphasis: true },
              { label: '最高综合分', '@path': '/derived/winnerScore', format: 'score' },
            ],
          },
        },
        { id: 'c_matrix', componentType: 'DecisionMatrix', span: 'full', props: { title: '交互式权重评分表' } },
        { id: 'c_bars', componentType: 'BarChart', span: 'half', props: { title: '得分排序', '@path': '/derived/chartBars' } },
        { id: 'c_radar', componentType: 'RadarChart', span: 'half', props: { title: '多维轮廓雷达' } },
        {
          id: 'c_actions',
          componentType: 'ActionBar',
          span: 'full',
          props: {
            actions: [
              { label: '把最优结论写入记忆图谱', action: 'commitConclusion', primary: true },
              { label: '塑形：加一个预算红线滑块', action: 'morphQuick', payload: { instruction: '加一个预算红线滑块' } },
              { label: '结晶为胶囊', action: 'pinCapsule' },
            ],
          },
        },
      ],
    };
  }

  // Scenario 2: Budget Allocator
  if (/(预算|花销|开销|分配|省钱|攒钱|记账|费用|成本)/.test(raw)) {
    const cap = extractBudgetFromText(raw, activeBudget);
    const isTravel = /(旅行|旅游|出游|周末|机票|酒店|三亚|日本|云南)/.test(raw);
    const items = isTravel
      ? [
          { id: 'b1', label: '往返交通与当地出行', amount: Math.round(cap * 0.34), max: cap, step: 100, note: '高铁/机票早鸟弹性' },
          { id: 'b2', label: '住宿与环境体验', amount: Math.round(cap * 0.32), max: cap, step: 100, note: '优先交通便利安静房型' },
          { id: 'b3', label: '在地美食与咖啡', amount: Math.round(cap * 0.18), max: cap, step: 50, note: '不亏待味蕾' },
          { id: 'b4', label: '门票体验与机动预留', amount: Math.round(cap * 0.12), max: cap, step: 50, note: '应对临时灵感' },
        ]
      : [
          { id: 'b1', label: '核心算力 / 主力硬件', amount: Math.round(cap * 0.62), max: cap, step: 100, note: '最直接决定上限的部分' },
          { id: 'b2', label: '存储扩展与外设周边', amount: Math.round(cap * 0.16), max: cap, step: 100, note: 'NVMe / 散热 / 线材' },
          { id: 'b3', label: '软件与云端弹性额度', amount: Math.round(cap * 0.1), max: cap, step: 50, note: '按需补齐高峰算力' },
          { id: 'b4', label: '风险缓冲预备金', amount: Math.round(cap * 0.08), max: cap, step: 50, note: '防止临时溢价打乱节奏' },
        ];

    return {
      title: isTravel ? '智能行程预算沙盘' : '动态预算红线沙盘',
      subtitle: `总预算已锚定 ¥${cap.toLocaleString('zh-CN')}，任意拖动分项滑块即实时检测超支`,
      dataModel: {
        budgetCap: cap,
        budgetItems: items,
      },
      components: [
        {
          id: 'c_hero',
          componentType: 'HeroHeader',
          span: 'full',
          props: {
            badge: 'A2UI v1.0 · 动态预算微应用',
            title: isTravel ? '智能行程预算沙盘' : '动态预算红线沙盘',
            description: '双向数据绑定 + 超额自动预警。你也可以继续发指令让它追加分项或增加采购核对清单。',
            tags: ['超支预警', '记忆预算同步', '实时占比图'],
          },
        },
        { id: 'c_mem', componentType: 'MemoryCitations', span: 'full', props: {} },
        {
          id: 'c_kpi',
          componentType: 'KpiStrip',
          span: 'full',
          props: {
            items: [
              { label: '总预算红线', '@path': '/budgetCap', format: 'currency' },
              { label: '已分配总额', '@path': '/derived/allocated', format: 'currency', alertPath: '/derived/overBudget' },
              { label: '当前余量', '@path': '/derived/remaining', format: 'currency', emphasis: true, alertPath: '/derived/overBudget' },
              { label: '预算占用率', '@path': '/derived/utilizationPct', format: 'percent', alertPath: '/derived/overBudget' },
            ],
          },
        },
        {
          id: 'c_cap',
          componentType: 'SliderControl',
          span: 'full',
          props: {
            title: '调节总预算上限',
            '@path': '/budgetCap',
            min: Math.max(500, Math.round(cap * 0.4)),
            max: Math.round(cap * 1.8),
            step: 100,
            prefix: '¥',
          },
        },
        { id: 'c_alloc', componentType: 'BudgetAllocator', span: 'half', props: { title: '分项资金分配' } },
        { id: 'c_bars', componentType: 'BarChart', span: 'half', props: { title: '分项占比可视化', '@path': '/derived/budgetBars' } },
        {
          id: 'c_actions',
          componentType: 'ActionBar',
          span: 'full',
          props: {
            actions: [
              { label: '把最新预算上限写入记忆图谱（自动退位旧预算）', action: 'commitConclusion', primary: true },
              { label: '塑形：追加一项采购核对清单', action: 'morphQuick', payload: { instruction: '加一个可执行核对清单' } },
              { label: '结晶为胶囊', action: 'pinCapsule' },
            ],
          },
        },
      ],
    };
  }

  // Scenario 3: Focus / Pomodoro / Deep Work Dashboard
  if (/(番茄|专注|心流|计时|复盘|今日计划|工作流|效率|自律)/.test(raw)) {
    const reqMins = Number(raw.match(/(\d{1,2})\s*分钟/)?.[1] || activeFocus);
    const workMinutes = Math.min(90, Math.max(10, reqMins));
    const breakMinutes = workMinutes >= 35 ? 8 : 5;
    return {
      title: `${workMinutes} 分钟深潜专注 × 复盘仪表盘`,
      subtitle: `已读取你 2026-12-10 生效的「${activeFocus} 分钟深潜 + 8 分钟复盘」节拍记忆（而非已退位的 25 分钟旧习惯）`,
      dataModel: {
        focus: {
          workMinutes,
          breakMinutes,
          rounds: 3,
          currentRound: 1,
          phase: 'work',
          remainingSec: workMinutes * 60,
          running: false,
        },
        tasks: [
          { id: 'f1', title: '锁定本轮唯一核心产出（不切 3 个以上窗口）', detail: '用一句话定义 40 分钟后必须看到的实物', done: false, minutes: workMinutes, priority: 'high' },
          { id: 'f2', title: '完成关键小样或核心代码闭环并亲眼验证', detail: '避免只停在“构思”和“语法通过”', done: false, minutes: workMinutes, priority: 'high' },
          { id: 'f3', title: '8 分钟结构化复盘：记录一条新经验进记忆图谱', detail: '沉淀坑点与下一步，不留悬空尾巴', done: false, minutes: breakMinutes, priority: 'medium' },
        ],
      },
      components: [
        {
          id: 'c_hero',
          componentType: 'HeroHeader',
          span: 'full',
          props: {
            badge: 'A2UI v1.0 · 活体专注仪表盘',
            title: `${workMinutes} 分钟深潜专注 × 复盘仪表盘`,
            description: '内置真实倒计时器与动态任务进度。你可以随时拖动时长滑块，或在下方直接输入指令把面板改成包含里程碑时间轴的冲刺视图。',
            tags: ['真实计时器', '遵循最新作息记忆', 'WebMCP 可遥控'],
          },
        },
        { id: 'c_mem', componentType: 'MemoryCitations', span: 'full', props: {} },
        {
          id: 'c_kpi',
          componentType: 'KpiStrip',
          span: 'full',
          props: {
            items: [
              { label: '深度心流总时长', '@path': '/derived/deepWorkMinutes', unit: ' 分钟', emphasis: true },
              { label: '含休整总耗时', '@path': '/derived/totalSessionMinutes', unit: ' 分钟' },
              { label: '冲刺清单完成度', '@path': '/derived/tasksPct', format: 'percent' },
              { label: '剩余预估工时', '@path': '/derived/remainingMinutes', unit: ' 分钟' },
            ],
          },
        },
        { id: 'c_timer', componentType: 'FocusTimer', span: 'half', props: { title: '深潜节拍计时器' } },
        {
          id: 'c_work_slider',
          componentType: 'SliderControl',
          span: 'half',
          props: {
            title: '单轮心流时长调节',
            description: '未启动计时时拖动会同步刷新表盘',
            '@path': '/focus/workMinutes',
            min: 15,
            max: 75,
            step: 5,
            unit: ' 分钟',
          },
        },
        { id: 'c_tasks', componentType: 'Checklist', span: 'full', props: { title: '本轮深潜任务队列' } },
        {
          id: 'c_actions',
          componentType: 'ActionBar',
          span: 'full',
          props: {
            actions: [
              { label: '把当前专注节拍更新为长期记忆', action: 'commitConclusion', primary: true },
              { label: '塑形：把清单转成阶段时间轴', action: 'morphQuick', payload: { instruction: '把清单转成阶段时间轴' } },
              { label: '结晶为每日胶囊', action: 'pinCapsule' },
            ],
          },
        },
      ],
    };
  }

  // Scenario 4: Project / Animation / Creative Milestone & Risk Planner
  if (/(blender|动画|短片|项目|里程碑|排期|拆解|风险|开发|计划|行程|周末)/.test(raw)) {
    const isBlender = /(blender|动画|短片|镜头|渲染|ae|合成)/i.test(raw);
    const isWeekend = /(周末|行程|两天|旅游|出行)/.test(raw);

    const milestones = isBlender
      ? [
          {
            id: 'm1',
            window: '阶段 1 · Day 1',
            title: '动态分镜与 12fps 灰模预演（Animatic）',
            deliverable: '锁定机位景别、剪影节奏与镜头时长，不提前死磕细节点',
            risk: 'medium',
            mitigation: '先拍板 3 个关键帧剪影，避免后期大返工',
            status: 'active',
          },
          {
            id: 'm2',
            window: '阶段 2 · Day 2–3',
            title: '主角色动作精修与物理惯性烘焙',
            deliverable: '重心发力、次级跟随与关键接触帧全部验收',
            risk: 'high',
            mitigation: '8GB 显存下分段烘焙缓存，单镜控制在 120 帧内',
            status: 'pending',
          },
          {
            id: 'm3',
            window: '阶段 3 · Day 4',
            title: '分层渲染导出（Beauty / Mist / Cryptomatte）',
            deliverable: 'EXR 多通道序列 + 关键帧联系表抽检',
            risk: 'medium',
            mitigation: '先出 720p 小样全段验收，再跑最终高采样',
            status: 'pending',
          },
          {
            id: 'm4',
            window: '阶段 4 · Day 5',
            title: usesAE2027 ? 'After Effects 2027 MCP 自动化分层合成与音画定稿' : '后期分层合成、调色与响度验收',
            deliverable: '主光溢色、接触影融合、-14 LUFS 音频定稿输出',
            risk: 'low',
            mitigation: '利用 AE MCP 直接回传多帧联系表复查边缘遮挡',
            status: 'pending',
          },
        ]
      : isWeekend
        ? [
            { id: 'm1', window: '周六上午', title: '轻量出发与首站核心体验', deliverable: '避开午间高峰，完成最值得拍照/探索的主线地点', risk: 'low', mitigation: '提前 1 天查天气与预约时段', status: 'pending' },
            { id: 'm2', window: '周六下午', title: '慢节奏漫游与在地美食', deliverable: '留出 2 小时弹性发呆/咖啡时间，不塞满打卡点', risk: 'low', mitigation: '备选室内美术馆或书店应对降温/降雨', status: 'pending' },
            { id: 'm3', window: '周日上午', title: '城市副线探索与伴手采购', deliverable: '把预算控制在红线内并完成返程收纳', risk: 'medium', mitigation: '下午 4 点前启程避开晚高峰拥堵', status: 'pending' },
          ]
        : [
            { id: 'm1', window: '第 1 阶段', title: '需求边界锁定与最小闭环原型', deliverable: '可真实跑通核心路径的 MVP，拒绝只写架构文档', risk: 'medium', mitigation: '砍掉非核心装饰项，优先验通最难的一环', status: 'active' },
            { id: 'm2', window: '第 2 阶段', title: '主链路工程实现与边界兜底', deliverable: '真实数据持久化、异常处理与降级策略到位', risk: 'high', mitigation: '每完成一个模块就做一次真实交互验收', status: 'pending' },
            { id: 'm3', window: '第 3 阶段', title: '端到端实测与体验打磨', deliverable: '真实视口审查、性能自测与最终可用版本交付', risk: 'low', mitigation: '保留可回滚快照，验收通过再收口', status: 'pending' },
          ];

    const tasks = isBlender
      ? [
          { id: 't1', title: '导出灰模分镜预览并核对 3 个主镜头的视线引导', done: true, minutes: 35, priority: 'high' },
          { id: 't2', title: '检查 RTX 4060 8GB 显存峰值与采样降噪配置', done: false, minutes: 20, priority: 'high' },
          { id: 't3', title: '配置 Blender → After Effects 2027 通道命名规范', done: false, minutes: 25, priority: 'medium' },
          { id: 't4', title: '渲染首尾+高潮 4 张联系表做光照与遮挡预验收', done: false, minutes: 30, priority: 'medium' },
        ]
      : [
          { id: 't1', title: '明确本次任务最重要的 1 个验收标准', done: false, minutes: 15, priority: 'high' },
          { id: 't2', title: '列出最大不确定风险并准备低成本替代路线', done: false, minutes: 20, priority: 'high' },
          { id: 't3', title: '完成第一个可演示小样并复核', done: false, minutes: 40, priority: 'medium' },
        ];

    const title = isBlender
      ? 'Blender × AE 2027 短片冲刺指挥台'
      : isWeekend
        ? '松弛感周末两天行程指挥台'
        : `${raw.slice(0, 14)} · 拆解指挥台`;

    return {
      title,
      subtitle: isBlender
        ? '已自动对接你 2026-11-24 生效的「After Effects 2027 MCP 合成」新管线（忽略已退位的纯网页后期旧路线）'
        : `围绕「${raw}」即时织出里程碑与可执行清单，点击节点状态可实时流转`,
      dataModel: { milestones, tasks },
      components: [
        {
          id: 'c_hero',
          componentType: 'HeroHeader',
          span: 'full',
          props: {
            badge: 'A2UI v1.0 · 任务拆解与风险指挥台',
            title,
            description: '点击任意阶段右侧的状态胶囊即可流转进度；底部随时可追加新任务或下达塑形指令加入番茄计时器。',
            tags: [isBlender ? 'AE 2027 管线已生效' : '即时排期', '风险预警', '可热变形'],
          },
        },
        { id: 'c_mem', componentType: 'MemoryCitations', span: 'full', props: {} },
        {
          id: 'c_kpi',
          componentType: 'KpiStrip',
          span: 'full',
          props: {
            items: [
              { label: '里程碑完成率', '@path': '/derived/milestonePct', format: 'percent', emphasis: true },
              { label: '高风险环节', '@path': '/derived/highRiskCount', unit: ' 项' },
              { label: '行动项进度', '@path': '/derived/tasksPct', format: 'percent' },
              { label: '剩余预估工时', '@path': '/derived/remainingMinutes', unit: ' 分钟' },
            ],
          },
        },
        { id: 'c_timeline', componentType: 'Timeline', span: 'full', props: { title: '阶段里程碑与风险兜底' } },
        { id: 'c_checklist', componentType: 'Checklist', span: 'full', props: { title: '立即可执行动作清单' } },
        {
          id: 'c_actions',
          componentType: 'ActionBar',
          span: 'full',
          props: {
            actions: [
              { label: '塑形：嵌入一个 40 分钟专注计时器', action: 'morphQuick', primary: true, payload: { instruction: '加一个专注计时器' } },
              { label: '把本次计划沉淀回记忆图谱', action: 'commitConclusion' },
              { label: '结晶为项目胶囊', action: 'pinCapsule' },
            ],
          },
        },
      ],
    };
  }

  // Fallback universal intent synthesizer
  const topic = raw.length > 18 ? `${raw.slice(0, 16)}…` : raw || '个人认知探索工作台';
  return {
    title: `${topic} · 专属微应用`,
    subtitle: '由 Loom 2028 根据当前意图与双时间记忆图谱动态织出（接入本地 WebGPU Qwen3.5 后可解锁完全开放式生成）',
    dataModel: {
      focus: {
        workMinutes: activeFocus,
        breakMinutes: 8,
        rounds: 2,
        currentRound: 1,
        phase: 'work',
        remainingSec: activeFocus * 60,
        running: false,
      },
      tasks: [
        { id: 'u1', title: `拆解「${topic}」的核心目标与衡量指标`, done: false, minutes: 20, priority: 'high' },
        { id: 'u2', title: '收集 2–3 个高水准对标案例，识别关键短板', done: false, minutes: 25, priority: 'high' },
        { id: 'u3', title: '先做一个可验证的最小小样再全面展开', done: false, minutes: 40, priority: 'medium' },
      ],
      milestones: [
        { id: 'um1', window: '此刻', title: '意图澄清与约束对齐', deliverable: '确认时间、预算与产出边界', risk: 'low', status: 'active' },
        { id: 'um2', window: '推进期', title: '核心方案迭代与实测', deliverable: '可交互或可交付的阶段实物', risk: 'medium', status: 'pending' },
        { id: 'um3', window: '收口期', title: '复盘并沉淀进长期记忆图谱', deliverable: '把有效结论写回双时间图谱，溶解临时界面', risk: 'low', status: 'pending' },
      ],
    },
    components: [
      {
        id: 'c_hero',
        componentType: 'HeroHeader',
        span: 'full',
        props: {
          badge: 'A2UI v1.0 · 即时生成微应用',
          title: `${topic}`,
          description: `针对「${raw}」生成的专属交互工作台。你可以直接勾选推进，或在下方输入塑形指令把它改造成决策对比矩阵或预算沙盘。`,
          tags: ['意图即软件', '随时可塑形'],
        },
      },
      { id: 'c_mem', componentType: 'MemoryCitations', span: 'full', props: {} },
      {
        id: 'c_kpi',
        componentType: 'KpiStrip',
        span: 'full',
        props: {
          items: [
            { label: '清单进度', '@path': '/derived/tasksPct', format: 'percent', emphasis: true },
            { label: '里程碑完成', '@path': '/derived/milestonePct', format: 'percent' },
            { label: '建议单轮深潜', value: activeFocus, unit: ' 分钟' },
          ],
        },
      },
      { id: 'c_tasks', componentType: 'Checklist', span: 'half', props: { title: '关键行动项' } },
      { id: 'c_timer', componentType: 'FocusTimer', span: 'half', props: { title: '即时启动推进' } },
      { id: 'c_tl', componentType: 'Timeline', span: 'full', props: { title: '三段推进路线' } },
      {
        id: 'c_actions',
        componentType: 'ActionBar',
        span: 'full',
        props: {
          actions: [
            { label: '塑形：改造成多方案对比矩阵', action: 'morphQuick', primary: true, payload: { instruction: '增加一个多方案对比决策矩阵' } },
            { label: '塑形：加入预算红线分配器', action: 'morphQuick', payload: { instruction: '加一个预算分配器和预算红线' } },
            { label: '沉淀结论进记忆', action: 'commitConclusion' },
          ],
        },
      },
    ],
  };
}

/**
 * Symbolic live-morph compiler for A2UI `patchSurface` frames.
 * Mutates the existing surface in place without losing the user's current edits.
 */
function compileMorphSymbolically(surface, instruction, retrievedMemories = []) {
  const raw = String(instruction || '').trim();
  const activeFocus = findFocusMinutesInCitations(
    retrievedMemories.map((m) => ({ summary: m.edge?.summary || '' })),
    40
  );

  // 1. Add budget cap slider or budget allocator
  if (/(预算|上限|红线|价格|超支)/.test(raw)) {
    const cap = extractBudgetFromText(raw, Number(surface.dataModel.budgetCap || 5000));
    const wantsAllocator = /(分配|沙盘|分项)/.test(raw);
    const upsertComponents = [
      {
        id: 'c_morph_budget_slider',
        componentType: 'SliderControl',
        span: 'full',
        insertAt: 2,
        props: {
          title: `原位塑形 · 预算红线约束（超过 ¥${cap.toLocaleString('zh-CN')} 标红）`,
          description: '通过 A2UI patchSurface 热插拔注入，原有滑块与打分状态完全保留',
          '@path': '/budgetCap',
          min: 1000,
          max: Math.max(10000, cap * 2),
          step: 250,
          prefix: '¥',
          warnAbove: cap,
        },
      },
    ];
    const dataMerge = { budgetCap: cap };
    if (wantsAllocator && !Array.isArray(surface.dataModel.budgetItems)) {
      dataMerge.budgetItems = [
        { id: 'mb1', label: '核心投入', amount: Math.round(cap * 0.55), max: cap, step: 100, note: '主路径' },
        { id: 'mb2', label: '配套周边', amount: Math.round(cap * 0.25), max: cap, step: 100, note: '辅助提效' },
        { id: 'mb3', label: '弹性预备金', amount: Math.round(cap * 0.15), max: cap, step: 50, note: '兜底缓冲' },
      ];
      upsertComponents.push({
        id: 'c_morph_budget_alloc',
        componentType: 'BudgetAllocator',
        span: 'full',
        props: { title: '原位塑形 · 分项预算分配器' },
      });
    }
    return {
      morphNote: `注入预算红线控制（¥${cap.toLocaleString('zh-CN')}）`,
      dataMerge,
      upsertComponents,
    };
  }

  // 2. Add RadarChart
  if (/(雷达|多维图|轮廓图)/.test(raw)) {
    const dataMerge = {};
    if (!Array.isArray(surface.dataModel.criteria)) {
      dataMerge.criteria = [
        { id: 'd1', label: '价值上限', weight: 35 },
        { id: 'd2', label: '执行速度', weight: 25 },
        { id: 'd3', label: '成本控制', weight: 20 },
        { id: 'd4', label: '长期复用', weight: 20 },
      ];
      dataMerge.options = [
        { id: 'ro1', name: '当前主方案', price: 0, scores: { d1: 86, d2: 80, d3: 88, d4: 82 } },
        { id: 'ro2', name: '高配进阶版', price: 3000, scores: { d1: 94, d2: 68, d3: 62, d4: 91 } },
      ];
    }
    return {
      morphNote: '原位热插入多维能力雷达图',
      dataMerge,
      upsertComponents: [
        {
          id: 'c_morph_radar',
          componentType: 'RadarChart',
          span: 'full',
          props: { title: '原位塑形 · 多维能力雷达图' },
        },
      ],
    };
  }

  // 3. Add Focus Timer
  if (/(计时|番茄|倒计时|专注)/.test(raw)) {
    const mins = Number(raw.match(/(\d{1,2})\s*分钟/)?.[1] || activeFocus);
    return {
      morphNote: `原位热插入 ${mins} 分钟专注节拍器`,
      dataMerge: {
        focus: {
          workMinutes: mins,
          breakMinutes: mins >= 35 ? 8 : 5,
          rounds: 3,
          currentRound: 1,
          phase: 'work',
          remainingSec: mins * 60,
          running: false,
        },
      },
      upsertComponents: [
        {
          id: 'c_morph_timer',
          componentType: 'FocusTimer',
          span: 'full',
          props: { title: `原位塑形 · ${mins} 分钟实时专注节拍器` },
        },
      ],
    };
  }

  // 4. Convert / Add Timeline
  if (/(时间轴|排期|里程碑|甘特)/.test(raw)) {
    const tasks = Array.isArray(surface.dataModel.tasks) ? surface.dataModel.tasks : [];
    const milestones = tasks.length
      ? tasks.map((t, i) => ({
          id: `mt_${i}`,
          window: `节点 ${i + 1} · ${t.minutes || 25}m`,
          title: t.title,
          deliverable: t.detail || '完成该节点并验证结果',
          risk: t.priority === 'high' ? 'high' : 'low',
          status: t.done ? 'done' : i === 0 ? 'active' : 'pending',
        }))
      : [
          { id: 'mt_1', window: 'Phase 1', title: '核心方案拍板与边界锁定', deliverable: '确认最优解与预算线', risk: 'low', status: 'active' },
          { id: 'mt_2', window: 'Phase 2', title: '小样实测与参数校准', deliverable: '拿到可验证实物', risk: 'medium', status: 'pending' },
          { id: 'mt_3', window: 'Phase 3', title: '正式切换与复盘归档', deliverable: '结论写回双时间记忆图谱', risk: 'low', status: 'pending' },
        ];
    return {
      morphNote: '原位变形：注入可交互阶段时间轴',
      dataMerge: { milestones },
      upsertComponents: [
        {
          id: 'c_morph_timeline',
          componentType: 'Timeline',
          span: 'full',
          props: { title: '原位塑形 · 阶段推进时间轴' },
        },
      ],
    };
  }

  // 5. Add Decision Matrix or Append Option
  if (/(对比矩阵|决策矩阵|加一项|追加候选|增加方案)/.test(raw)) {
    if (Array.isArray(surface.dataModel.options) && /(加一项|追加|增加方案)/.test(raw)) {
      const nameMatch = raw.match(/[：:]\s*(.+)$/) || raw.match(/(?:加一项|追加候选|增加方案)\s*(.+)$/);
      const newName = nameMatch?.[1]?.trim() || '自定义候选方案 D';
      const scores = {};
      for (const c of surface.dataModel.criteria || []) {
        scores[c.id] = 82;
      }
      const nextOptions = [
        ...surface.dataModel.options,
        {
          id: `opt_morph_${Date.now().toString(36)}`,
          name: newName,
          price: extractBudgetFromText(raw, 4800),
          note: '通过原位塑形指令动态追加',
          scores,
          pros: ['用户即时新增候选'],
          cons: ['请在表格中按真实体验微调单项分'],
        },
      ];
      return {
        morphNote: `动态追加候选方案「${newName}」`,
        dataMerge: { options: nextOptions },
        upsertComponents: [],
      };
    }

    return {
      morphNote: '原位热插入多维加权决策矩阵',
      dataMerge: {
        criteria: [
          { id: 'm_val', label: '核心效果', weight: 40 },
          { id: 'm_eff', label: '投入产出比', weight: 35 },
          { id: 'm_risk', label: '可控程度', weight: 25 },
        ],
        options: [
          { id: 'mo1', name: '方案 A · 轻量快跑', price: 0, note: '低风险快速验证', scores: { m_val: 76, m_eff: 92, m_risk: 90 } },
          { id: 'mo2', name: '方案 B · 高上限精做', price: 3200, note: '投入略大但长期上限高', scores: { m_val: 94, m_eff: 78, m_risk: 74 } },
        ],
      },
      upsertComponents: [
        { id: 'c_morph_matrix', componentType: 'DecisionMatrix', span: 'full', props: { title: '原位塑形 · 多方案加权矩阵' } },
        { id: 'c_morph_bars', componentType: 'BarChart', span: 'full', props: { title: '动态得分对比', '@path': '/derived/chartBars' } },
      ],
    };
  }

  // 6. Add Checklist (default useful morph)
  if (/(清单|待办|check|核对|步骤)/i.test(raw)) {
    const existingTasks = Array.isArray(surface.dataModel.tasks) ? surface.dataModel.tasks : [];
    const nextTasks = existingTasks.length
      ? existingTasks
      : [
          { id: 'mt1', title: '确认当前界面得出的核心数值或结论无遗漏', done: false, minutes: 10, priority: 'high' },
          { id: 'mt2', title: '检查与个人最新约束（预算/时间/设备）是否一致', done: false, minutes: 10, priority: 'medium' },
          { id: 'mt3', title: '将定稿结果一键写入双时间记忆图谱', done: false, minutes: 5, priority: 'medium' },
        ];
    return {
      morphNote: '原位热插入可执行核对清单',
      dataMerge: { tasks: nextTasks },
      upsertComponents: [
        {
          id: 'c_morph_checklist',
          componentType: 'Checklist',
          span: 'full',
          props: { title: '原位塑形 · 落地执行清单' },
        },
      ],
    };
  }

  // Generic morph: append a highlighted live callout card reflecting the user's morph intent
  return {
    morphNote: `原位注入定制备注模块：「${raw.slice(0, 24)}」`,
    dataMerge: {},
    upsertComponents: [
      {
        id: `c_morph_note_${Date.now().toString(36)}`,
        componentType: 'Callout',
        span: 'full',
        props: {
          title: `原位塑形补丁 · ${raw.slice(0, 26)}`,
          text: `已通过 A2UI v1.0 patchSurface 帧动态写入当前微应用（v${surface.version + 1}）。若需更自由的复杂结构重构，可在顶栏开启本机 WebGPU Qwen3.5 大模型或外接 API。`,
          tone: 'accent',
        },
      },
    ],
  };
}
