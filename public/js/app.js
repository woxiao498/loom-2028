import { A2UIEngine, escapeHtml, getByPointer, localPath, setByPointer } from './a2ui-engine.js';
import { BiTemporalMemoryGraph, createSeedMemoryState, ENTITY_TYPES, SCOPE_LABELS, budgetScope } from './memory-graph.js';
import { MemoryGraphCanvas } from './graph-canvas.js';
import { AIRuntime, WEBLLM_MODELS } from './ai-runtime.js';
import { WebMCPBridge } from './webmcp-bridge.js';
import { MemoryLinks, slotsFor, formatSlot, hardwarePlan } from './memory-links.js';

const LOCAL_STORAGE_KEY = 'loom_2028_state_v1';

function formatLocalTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function formatLocalDateTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

class LoomApp {
  constructor() {
    this.engine = new A2UIEngine();
    this.memory = new BiTemporalMemoryGraph();
    this.runtime = new AIRuntime();
    this.mcp = new WebMCPBridge({
      engine: this.engine,
      memoryGraph: this.memory,
      writeFact: fact => this.writeFact(fact),
      onSurfaceMutated: (surface, path) => {
        if (!/^\/(budgetCap|focus\/(workMinutes|breakMinutes|rounds)|criteria\/\d+\/weight|options\/\d+\/scores\/[^/]+|tasks\/\d+\/done|budgetItems\/\d+\/amount)$/.test(path)) {
          this.renderActiveSurface();
        }
      },
      onMemoryMutated: res => this.afterFact(res),
    });
    this.links = new MemoryLinks(this.engine, this.memory);
    this.peerId = null;
    this.activeView = 'canvas';
    this.activeSurfaceId = null;
    this.capsules = [];
    this.timeMilestones = [];
    this.currentAsOfDate = new Date().toISOString().slice(0, 10);
    this.replayTimer = null;
    this.saveTimer = null;
    this.hasLocalBackend = ['127.0.0.1', 'localhost'].includes(location.hostname);

    this.miniGraph = null;
    this.fullGraph = null;
    this.selectedMemoryForDetail = null;
  }

  async init() {
    this.cacheDom();
    this.initTheme();
    this.bindEvents();
    this.populateWebLLMModels();
    this.restoreApiSettings();

    // Load persisted state from Node server (fallback to localStorage)
    const loaded = await this.loadPersistedState();
    if (!loaded) {
      this.memory = new BiTemporalMemoryGraph(createSeedMemoryState());
      this.capsules = [];
    }

    this.connectGraph();

    // Re-bind engine callbacks
    this.engine.onWireFrame = () => this.renderWireLog();
    this.engine.onDataChange = (surface, path, value, commit) => {
      let update = null;
      try {
        update = this.links.publish(surface, path, value, commit);
      } catch (err) {
        if (commit) this.showToast(err?.message || '联动同步失败');
      }
      this.refreshLinkValues();
      if (!commit) return;
      if (update) {
        this.refreshMemoryViews();
        const { slot, count } = update;
        this.showToast(slot.label + '已更新为 ' + formatSlot(slot, value) + ' · ' + count + ' 张画布同步');
      }
      this.mcp.rebuildToolsForSurface(this.getActiveSurface());
      this.renderInspector();
      this.scheduleSave();
    };
    this.engine.onAction = (action, payload) => this.handleSurfaceAction(action, payload);

    // Mount graph canvases
    this.miniGraph = new MemoryGraphCanvas(this.dom.miniGraphCanvas, { mini: true });
    this.fullGraph = new MemoryGraphCanvas(this.dom.fullGraphCanvas, {
      mini: false,
      onSelectEdge: (edge) => this.showGraphDetailForEdge(edge),
      onSelectNode: (node) => this.showGraphDetailForNode(node),
    });

    window.addEventListener('resize', () => {
      this.miniGraph?.resize();
      this.fullGraph?.resize();
    });

    this.refreshMemoryViews();
    this.renderCapsules();

    // Probe real hardware WebGPU & Chrome Built-in AI
    await this.runtime.probeCapabilities();
    this.renderEngineBadge();
    this.renderHardwarePanel();
    this.renderTelemetryPanel();

    // Open initial live surface if none restored so the user sees 2028 A2UI streaming immediately
    if (this.engine.surfaces.size > 0) {
      const firstId = this.getActiveSurface()?.id || [...this.engine.surfaces.keys()][0];
      this.selectSurface(firstId, { save: false });
    } else if (loaded) {
      this.selectSurface(null, { save: false });
    } else {
      await this.weaveIntent(
        '帮我对比继续用 RTX 4060 Laptop、升级 RTX 5070 Ti 16GB 和二手雷电显卡坞，按显存和预算算权重',
        { silentToast: true }
      );
    }
  }

  cacheDom() {
    const $ = (id) => document.getElementById(id);
    this.dom = {
      workspace: $('workspace-grid'),
      viewTabs: document.querySelectorAll('.view-tab'),
      stageViews: {
        canvas: $('view-canvas'),
        graph: $('view-graph'),
        capsules: $('view-capsules'),
      },
      graphEdgeCount: $('graph-edge-count'),
      capsuleCount: $('capsule-count'),
      btnOpenEngine: $('btn-open-engine'),
      engineStatusDot: $('engine-status-dot'),
      enginePillLabel: $('engine-pill-label'),
      btnToggleMemory: $('btn-toggle-memory'),
      btnToggleInspector: $('btn-toggle-inspector'),
      btnToggleTheme: $('btn-toggle-theme'),

      miniGraphWrap: $('mini-graph-wrap'),
      miniGraphCanvas: $('mini-graph-canvas'),
      miniGraphStats: $('mini-graph-stats'),
      btnJumpGraph: $('btn-jump-graph'),
      factIngestForm: $('fact-ingest-form'),
      factIngestInput: $('fact-ingest-input'),
      activeMemBadge: $('active-mem-badge'),
      supersededMemBadge: $('superseded-mem-badge'),
      activeMemList: $('active-memory-list'),
      supersededMemList: $('superseded-memory-list'),

      surfaceTabs: $('surface-tabs'),
      btnPinCurrent: $('btn-pin-current'),
      btnDissolveCurrent: $('btn-dissolve-current'),
      welcomeEmpty: $('welcome-empty'),
      surfaceHost: $('surface-host'),
      peerHost: $('peer-host'),
      peerPane: $('peer-pane'),
      panes: $('canvas-panes'),
      linkStrip: $('link-strip'),
      plan: $('plan-check'),
      equation: $('plan-equation'),
      result: $('plan-result'),
      usePrice: $('btn-use-price'),
      pair: $('btn-pair'),
      dialog: $('loom-dialog'),
      morphBar: $('morph-bar'),
      morphForm: $('morph-form'),
      morphInput: $('morph-input'),
      intentForm: $('intent-form'),
      intentInput: $('intent-input'),
      btnWeave: $('btn-weave'),

      fullGraphCanvas: $('full-graph-canvas'),
      timeTravelSlider: $('time-travel-slider'),
      timeTravelDate: $('time-travel-date'),
      timeTravelStats: $('time-travel-stats'),
      btnTimeReplay: $('btn-time-replay'),
      btnTimeNow: $('btn-time-now'),
      graphSearchForm: $('graph-search-form'),
      graphSearchInput: $('graph-search-input'),
      graphDetailCard: $('graph-detail-card'),
      detailStatusBadge: $('detail-status-badge'),
      detailTitle: $('detail-title'),
      detailSummary: $('detail-summary'),
      detailMeta: $('detail-meta'),
      btnCloseDetail: $('btn-close-detail'),
      btnWeaveFromMemory: $('btn-weave-from-memory'),

      capsulesGrid: $('capsules-grid'),
      btnClearBlank: $('btn-clear-blank'),
      btnResetDemo: $('btn-reset-demo'),

      inspTabs: document.querySelectorAll('.insp-tab'),
      inspPanes: {
        a2ui: $('insp-a2ui'),
        webmcp: $('insp-webmcp'),
        telemetry: $('insp-telemetry'),
      },
      wireLog: $('wire-log'),
      btnOpenJsonEditor: $('btn-open-json-editor'),
      jsonLiveEditor: $('json-live-editor'),
      surfaceJsonTextarea: $('surface-json-textarea'),
      jsonEditorMsg: $('json-editor-msg'),
      btnCancelJson: $('btn-cancel-json'),
      btnApplyJson: $('btn-apply-json'),
      webmcpStatusBanner: $('webmcp-status-banner'),
      webmcpToolsList: $('webmcp-tools-list'),
      webmcpCallLog: $('webmcp-call-log'),
      telemetryCards: $('telemetry-cards'),
      retrievalTrace: $('retrieval-trace'),
      thinkingHeader: $('thinking-header'),
      thinkingBox: $('thinking-box'),

      engineModal: $('engine-modal'),
      btnCloseEngine: $('btn-close-engine'),
      hwProbeGrid: $('hw-probe-grid'),
      embedStateChip: $('embed-state-chip'),
      embedMirrorSelect: $('embed-mirror-select'),
      btnLoadEmbed: $('btn-load-embed'),
      embedProgressWrap: $('embed-progress-wrap'),
      embedProgressFill: $('embed-progress-fill'),
      embedProgressText: $('embed-progress-text'),
      genModeChip: $('gen-mode-chip'),
      modeBtns: document.querySelectorAll('.mode-btn'),
      panelWebllm: $('panel-webllm'),
      panelApi: $('panel-api'),
      webllmModelSelect: $('webllm-model-select'),
      btnLoadWebllm: $('btn-load-webllm'),
      webllmProgressWrap: $('webllm-progress-wrap'),
      webllmProgressFill: $('webllm-progress-fill'),
      webllmProgressText: $('webllm-progress-text'),
      apiEndpointInput: $('api-endpoint-input'),
      apiModelInput: $('api-model-input'),
      apiKeyInput: $('api-key-input'),
      btnSaveApi: $('btn-save-api'),
      chromeAiRow: $('chrome-ai-row'),
      btnEnableChromeAi: $('btn-enable-chrome-ai'),

      toastStack: $('toast-stack'),
    };
  }

  initTheme() {
    const saved = localStorage.getItem('loom_theme');
    const theme = saved === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
  }

  bindEvents() {
    // View navigation
    this.dom.viewTabs.forEach((btn) => {
      btn.addEventListener('click', () => this.switchView(btn.dataset.view));
    });

    this.dom.btnJumpGraph.addEventListener('click', () => this.switchView('graph'));
    this.dom.miniGraphWrap.addEventListener('click', () => this.switchView('graph'));

    // Left Memory drawer toggle
    this.dom.btnToggleMemory.addEventListener('click', () => {
      const collapsed = this.dom.workspace.classList.toggle('memory-collapsed');
      this.dom.btnToggleMemory.setAttribute('aria-pressed', String(!collapsed));
      setTimeout(() => {
        this.miniGraph?.resize();
        this.fullGraph?.resize();
      }, 210);
    });

    // Inspector toggle
    this.dom.btnToggleInspector.addEventListener('click', () => {
      const collapsed = this.dom.workspace.classList.toggle('inspector-collapsed');
      this.dom.btnToggleInspector.setAttribute('aria-pressed', String(!collapsed));
      setTimeout(() => this.fullGraph?.resize(), 210);
    });

    // Theme toggle (suppress button transitions for one frame to prevent grey/white flash)
    this.dom.btnToggleTheme.addEventListener('click', () => {
      const root = document.documentElement;
      root.classList.add('theme-switching');
      const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      localStorage.setItem('loom_theme', next);
      void root.offsetHeight;
      requestAnimationFrame(() => root.classList.remove('theme-switching'));
    });

    // Inspector sub-tabs
    this.dom.inspTabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.dom.inspTabs.forEach((b) => b.classList.toggle('is-active', b === btn));
        Object.entries(this.dom.inspPanes).forEach(([k, el]) => {
          el.classList.toggle('is-active', k === btn.dataset.insp);
        });
      });
    });

    // Global Intent Omnibar
    this.dom.intentForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const intent = this.dom.intentInput.value.trim();
      if (!intent) return;
      this.dom.intentInput.value = '';
      await this.weaveIntent(intent);
    });

    document.querySelectorAll('[data-intent]').forEach((chip) => {
      chip.addEventListener('click', async () => {
        await this.weaveIntent(chip.dataset.intent);
      });
    });

    // In-place Morph Bar
    this.dom.morphForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inst = this.dom.morphInput.value.trim();
      if (!inst) return;
      this.dom.morphInput.value = '';
      await this.morphActiveSurface(inst);
    });

    document.querySelectorAll('[data-morph-preset]').forEach((chip) => {
      chip.addEventListener('click', async () => {
        await this.morphActiveSurface(chip.dataset.morphPreset);
      });
    });

    this.dom.pair.addEventListener('click', () => this.choosePeer());
    this.dom.usePrice.addEventListener('click', () => {
      const plan = hardwarePlan(this.getActiveSurface(), this.engine.surfaces.get(this.peerId));
      if (!plan) return;
      this.engine.applyFrame(this.engine.createEnvelope('updateDataModel', plan.budget.id, {
        pointer: `/budgetItems/${plan.index}/amount`, value: plan.winner.price, origin: 'paired_plan',
      }));
      this.showToast('已替换主力硬件金额，其他分项与记忆保持不变');
    });
    document.querySelectorAll('[data-jump]').forEach(btn => {
      btn.addEventListener('click', () => document.getElementById(btn.dataset.jump).scrollIntoView({ block: 'start' }));
    });
    document.getElementById('btn-swap').addEventListener('click', () => this.selectSurface(this.peerId));
    document.getElementById('btn-unpair').addEventListener('click', () => {
      this.peerId = null;
      this.renderSurfaceTabs();
      this.renderPeer();
      this.renderLinks();
      this.scheduleSave();
    });

    // Surface Pin & Dissolve
    this.dom.btnPinCurrent.addEventListener('click', () => this.pinActiveSurfaceAsCapsule());
    this.dom.btnDissolveCurrent.addEventListener('click', () => this.dissolveActiveSurface());

    // Quick Fact Ingest
    this.dom.factIngestForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = this.dom.factIngestInput.value.trim();
      if (!text) return;
      if (await this.ingestNaturalLanguageFact(text) && this.dom.factIngestInput.value.trim() === text) {
        this.dom.factIngestInput.value = '';
      }
    });

    // Time-travel slider & replay
    this.dom.timeTravelSlider.addEventListener('input', () => {
      const idx = Number(this.dom.timeTravelSlider.value);
      const date = this.timeMilestones[idx] || this.timeMilestones[this.timeMilestones.length - 1];
      this.setTimeTravelDate(date);
    });

    this.dom.btnTimeNow.addEventListener('click', () => {
      this.stopTimeReplay();
      const last = this.timeMilestones.length - 1;
      this.dom.timeTravelSlider.value = String(last);
      this.setTimeTravelDate(this.timeMilestones[last]);
    });

    this.dom.btnTimeReplay.addEventListener('click', () => {
      if (this.replayTimer) {
        this.stopTimeReplay();
        return;
      }
      this.startTimeReplay();
    });

    // Semantic Graph Search
    this.dom.graphSearchForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const q = this.dom.graphSearchInput.value.trim();
      if (!q) {
        this.setTimeTravelDate(this.currentAsOfDate, []);
        return;
      }
      const hits = await this.retrieveMemoriesWithEmbeddings(q, { asOfDate: this.currentAsOfDate, topK: 4 });
      const hitIds = hits.map((h) => h.edge.id);
      this.setTimeTravelDate(this.currentAsOfDate, hitIds);
      if (hits[0]) {
        this.fullGraph.focusEdge(hits[0].edge.id);
        this.showGraphDetailForEdge({ ...hits[0].edge, viewStatus: 'active' });
      }
      this.renderTelemetryPanel();
      this.showToast(
        hits.length
          ? `语义检索命中 ${hits.length} 条记忆（模式：${this.memory.embeddingMode === 'bge_webgpu_512d' ? 'WebGPU BGE 512维向量' : '本地字面回退'}）`
          : '未找到高相关有效记忆'
      );
    });

    this.dom.btnCloseDetail.addEventListener('click', () => {
      this.dom.graphDetailCard.hidden = true;
    });

    this.dom.btnWeaveFromMemory.addEventListener('click', async () => {
      if (!this.selectedMemoryForDetail) return;
      this.switchView('canvas');
      await this.weaveIntent(`围绕这条记忆帮我制定行动或决策面板：${this.selectedMemoryForDetail}`);
    });

    // Live JSON Editor in Inspector
    this.dom.btnOpenJsonEditor.addEventListener('click', () => {
      const surf = this.getActiveSurface();
      if (!surf) return;
      const isHidden = this.dom.jsonLiveEditor.hidden;
      this.dom.jsonLiveEditor.hidden = !isHidden;
      if (isHidden) {
        this.dom.surfaceJsonTextarea.value = JSON.stringify(
          { title: surf.title, dataModel: surf.dataModel, components: surf.components },
          null,
          2
        );
      }
    });

    this.dom.btnCancelJson.addEventListener('click', () => {
      this.dom.jsonLiveEditor.hidden = true;
    });

    this.dom.btnApplyJson.addEventListener('click', () => {
      const surf = this.getActiveSurface();
      if (!surf) return;
      try {
        const edited = JSON.parse(this.dom.surfaceJsonTextarea.value);
        if (!Array.isArray(edited.components)) throw new Error('components 必须是数组');
        for (const [path, ref] of Object.entries(surf.memoryBindings)) {
          if (edited.dataModel && getByPointer(edited.dataModel, path) !== getByPointer(surf.dataModel, path)) {
            throw new Error(`${ref} 正在联动，改值请用滑块，或先解除联动`);
          }
        }
        for (const { props } of edited.components) {
          for (const item of [props, ...(Array.isArray(props?.items) ? props.items : [])]) {
            localPath(surf, item?.['@path']);
            localPath(surf, item?.alertPath);
          }
        }
        this.engine.applyFrame(
          this.engine.createEnvelope('patchSurface', surf.id, {
            title: edited.title || surf.title,
            morphNote: '通过协议透视镜直接手改 A2UI JSON 热更新',
          })
        );
        this.engine.applyFrame(
          this.engine.createEnvelope('updateDataModel', surf.id, { data: edited.dataModel || surf.dataModel })
        );
        this.engine.applyFrame(
          this.engine.createEnvelope('updateComponents', surf.id, { mode: 'replace', components: edited.components })
        );
        this.links.restore(surf);
        this.renderActiveSurface();
        this.renderSurfaceTabs();
        this.mcp.rebuildToolsForSurface(surf);
        this.renderInspector();
        this.scheduleSave();
        this.dom.jsonEditorMsg.textContent = '已热更新到画布！';
        this.showToast('A2UI JSON 热更新成功');
      } catch (err) {
        this.dom.jsonEditorMsg.textContent = `未应用更改 · ${err.message}`;
      }
    });

    // Engine Modal
    this.dom.btnOpenEngine.addEventListener('click', () => {
      this.dom.engineModal.hidden = false;
      this.renderHardwarePanel();
    });
    this.dom.btnCloseEngine.addEventListener('click', () => {
      this.dom.engineModal.hidden = true;
    });
    this.dom.engineModal.addEventListener('click', (ev) => {
      if (ev.target === this.dom.engineModal) this.dom.engineModal.hidden = true;
    });

    // Load BGE Embedding Model
    this.dom.btnLoadEmbed.addEventListener('click', () => this.activateLocalEmbeddings());

    // Switch Generative Engine Mode
    this.dom.modeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.genMode;
        this.dom.modeBtns.forEach((b) => b.classList.toggle('is-selected', b === btn));
        this.dom.panelWebllm.hidden = mode !== 'webllm';
        this.dom.panelApi.hidden = mode !== 'api';
        if (mode === 'instant') {
          this.runtime.activeGenMode = 'instant';
          this.renderEngineBadge();
          this.renderTelemetryPanel();
          this.showToast('已切换回 0 秒极速神经符号引擎');
        }
      });
    });

    this.dom.btnLoadWebllm.addEventListener('click', () => this.activateWebLLM());

    this.dom.btnSaveApi.addEventListener('click', () => {
      const cfg = {
        endpoint: this.dom.apiEndpointInput.value.trim(),
        model: this.dom.apiModelInput.value.trim(),
        apiKey: this.dom.apiKeyInput.value.trim(),
      };
      if (!cfg.endpoint || !cfg.model) {
        this.showToast('请填写 Base URL 和模型名称');
        return;
      }
      this.runtime.setApiConfig(cfg);
      this.runtime.activeGenMode = 'api';
      localStorage.setItem('loom_api_cfg', JSON.stringify(cfg));
      this.renderEngineBadge();
      this.renderTelemetryPanel();
      this.showToast(`已启用外接模型：${cfg.model}`);
    });

    this.dom.btnEnableChromeAi.addEventListener('click', async () => {
      try {
        await this.runtime.initChromeBuiltinAI();
        this.renderEngineBadge();
        this.renderTelemetryPanel();
        this.showToast('已接入 Chrome 内置 Gemini Nano (Prompt API)');
      } catch (err) {
        this.showToast(`Chrome 内置 AI 启动失败：${err.message}`);
      }
    });

    this.dom.btnClearBlank.addEventListener('click', async () => {
      if (this.hasLocalBackend) {
        await fetch('/api/state/reset', { method: 'POST' }).catch(() => {});
      }
      localStorage.removeItem(LOCAL_STORAGE_KEY);
      this.memory = new BiTemporalMemoryGraph({
        entities: [{ id: 'ent_me', label: '我（个人认知核心）', type: 'self', createdAt: new Date().toISOString().slice(0, 10) }],
        edges: [],
      });
      this.capsules = [];
      this.connectGraph();
      this.peerId = null;
      for (const id of this.engine.surfaces.keys()) this.engine.stopTimersForSurface(id);
      this.engine.surfaces.clear();
      this.engine.wireLog = [];
      this.activeSurfaceId = null;
      this.refreshMemoryViews();
      this.renderCapsules();
      this.renderSurfaceTabs();
      this.renderActiveSurface();
      this.mcp.rebuildToolsForSurface(null);
      this.renderInspector();
      this.scheduleSave();
      this.switchView('canvas');
      this.showToast('已清空演示数据，现在可以开始录入你自己的记忆与需求');
    });

    this.dom.btnResetDemo.addEventListener('click', async () => {
      if (this.hasLocalBackend) {
        await fetch('/api/state/reset', { method: 'POST' }).catch(() => {});
      }
      localStorage.removeItem(LOCAL_STORAGE_KEY);
      this.memory = new BiTemporalMemoryGraph(createSeedMemoryState());
      this.capsules = [];
      this.connectGraph();
      this.peerId = null;
      for (const id of this.engine.surfaces.keys()) this.engine.stopTimersForSurface(id);
      this.engine.surfaces.clear();
      this.engine.wireLog = [];
      this.refreshMemoryViews();
      this.renderCapsules();
      this.switchView('canvas');
      await this.weaveIntent('帮我对比继续用 RTX 4060 Laptop、升级 RTX 5070 Ti 16GB 和二手雷电显卡坞，按显存和预算算权重');
      this.showToast('已恢复初始双时间认知演进数据');
    });

    // Global Keyboard Shortcuts
    window.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        this.switchView('canvas');
        this.dom.intentInput.focus();
      } else if (ev.key === 'Escape') {
        this.dom.engineModal.hidden = true;
        this.dom.graphDetailCard.hidden = true;
      }
    });
  }

  populateWebLLMModels() {
    this.dom.webllmModelSelect.innerHTML = WEBLLM_MODELS.map(
      (m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`
    ).join('');
  }

  restoreApiSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem('loom_api_cfg') || 'null');
      if (saved) {
        this.dom.apiEndpointInput.value = saved.endpoint || this.dom.apiEndpointInput.value;
        this.dom.apiModelInput.value = saved.model || this.dom.apiModelInput.value;
        this.dom.apiKeyInput.value = saved.apiKey || '';
        this.runtime.setApiConfig(saved);
      }
    } catch {
      // ignore
    }
  }

  switchView(viewName) {
    this.activeView = viewName;
    this.dom.viewTabs.forEach((b) => b.classList.toggle('is-active', b.dataset.view === viewName));
    Object.entries(this.dom.stageViews).forEach(([k, el]) => {
      el.classList.toggle('is-active', k === viewName);
    });
    if (viewName === 'graph') {
      requestAnimationFrame(() => {
        this.fullGraph?.resize();
        this.setTimeTravelDate(this.currentAsOfDate);
      });
    }
  }

  getActiveSurface() {
    return this.activeSurfaceId ? this.engine.surfaces.get(this.activeSurfaceId) : null;
  }

  connectGraph() {
    this.mcp.memoryGraph = this.memory;
    this.links.graph = this.memory;
    for (const s of this.engine.surfaces.values()) this.links.restore(s);
  }

  choose(title, description, choices, actions) {
    const dialog = this.dom.dialog;
    if (dialog.open) throw new Error('请先处理当前选择');
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('p').textContent = description;
    dialog.querySelector('#dialog-choices').innerHTML = choices.map(([id, label, note]) => `
      <button class="dialog-choice" value="${escapeHtml(id)}">
        <strong>${escapeHtml(label)}</strong><span>${escapeHtml(note)}</span>
      </button>`).join('');
    dialog.querySelector('#dialog-actions').innerHTML = actions.map(([id, label], i) =>
      `<button class="${i ? 'btn-primary' : 'btn-subtle'} btn-sm" value="${escapeHtml(id)}">${escapeHtml(label)}</button>`
    ).join('');
    return new Promise(resolve => {
      // The native close event is queued. Resolve the specific submit/cancel
      // immediately so a fast reopen cannot consume the previous response.
      const finish = event => {
        event.preventDefault();
        dialog.onsubmit = dialog.oncancel = null;
        dialog.close();
        resolve(event.submitter?.value || 'cancel');
      };
      dialog.onsubmit = dialog.oncancel = finish;
      dialog.showModal();
    });
  }

  async writeFact(fact) {
    const res = this.memory.ingestFact(fact);
    if (!res.pending) return res;
    const choice = await this.choose('这条记忆要替代哪一条？', fact.summary,
      res.pending.map(e => [e.id, e.summary, `替代此记录 · ${SCOPE_LABELS[e.scope] || e.scope} · ${e.validFrom}`]),
      [['cancel', '取消'], ['keep', '两者并存']]);
    if (choice === 'cancel') return null;
    return this.memory.ingestFact(fact, choice === 'keep' ? { coexist: true } : { replaceId: choice });
  }

  afterFact(res) {
    if (res.duplicate) return this.showToast('已记住这条事实，没有重复写入');
    const count = this.links.receive(res.edge);
    this.refreshLinkValues();
    this.refreshMemoryViews();
    this.renderInspector();
    this.scheduleSave();
    const retired = res.supersededEdges.length ? ' · 旧记录已退位' : '';
    this.showToast(`已记住${res.edge.predicate}${retired}${count ? ' · ' + count + ' 张画布同步' : ''}`);
  }

  mountCopy(frames) {
    const surfaceId = 'surf_' + crypto.randomUUID();
    for (const frame of frames) this.engine.applyFrame({ ...frame, surfaceId });
    const copy = this.engine.surfaces.get(surfaceId);
    if (copy.dataModel.focus) copy.dataModel.focus.running = false;
    return surfaceId;
  }

  async choosePeer() {
    const primary = this.getActiveSurface();
    if (!primary) return;
    const choices = [];
    const budget = slotsFor(primary).find(t => t.key === 'budget_limit');
    if (budget && ['hardware', 'travel'].includes(budget.scope) && !primary.dataModel.budgetItems) {
      choices.push(['sandbox', '配一张' + budget.label + '沙盘', '按当前上限分配开支，试算后可联动']);
    }
    choices.push(['copy', '复制当前方案', '保留此刻的数值，独立试另一组参数']);
    for (const s of this.engine.surfaces.values()) {
      if (s !== primary) choices.push([s.id, s.title, '已打开 · ' + (s.intent || '微应用')]);
    }
    for (const cap of this.capsules) choices.push([cap.id, cap.title, '胶囊快照 · ' + formatLocalDateTime(cap.savedAt)]);
    const id = await this.choose('与主画布并排', '两边都可以操作。选择同一领域的画布后，还能共享预算或专注时长。', choices, [['cancel', '取消']]);
    if (id === 'cancel' || primary !== this.getActiveSurface()) return;
    if (id === 'sandbox') {
      const intent = `${budget.label}沙盘，上限 ${primary.dataModel.budgetCap} 元`;
      const frames = await this.runtime.generateSurfaceFrames({ intent, engine: this.engine, instant: true });
      this.peerId = this.mountCopy(frames);
    } else if (id === 'copy') {
      this.peerId = this.mountCopy(this.engine.exportSurfaceBundle(primary.id, { snapshot: true }));
    } else if (this.engine.surfaces.has(id)) {
      this.peerId = id;
    } else {
      const cap = this.capsules.find(c => c.id === id);
      if (!cap) return;
      this.peerId = this.mountCopy(cap.frames);
    }
    this.renderPeer();
    this.renderLinks();
    this.renderSurfaceTabs();
    document.getElementById('canvas-scroll').scrollTop = 0;
    this.scheduleSave();
  }

  renderPeer() {
    const peer = this.engine.surfaces.get(this.peerId);
    this.dom.peerPane.hidden = !peer;
    this.dom.panes.classList.toggle('is-paired', !!peer);
    if (peer) this.engine.renderSurface(peer.id, this.dom.peerHost);
    else this.engine.unmount(this.dom.peerHost);
  }

  renderLinks() {
    const { linkStrip } = this.dom;
    const groups = new Map();
    const peer = this.engine.surfaces.get(this.peerId);
    for (const s of [this.getActiveSurface(), peer].filter(Boolean)) {
      for (const slot of slotsFor(s)) {
        if (!groups.has(slot.ref)) groups.set(slot.ref, { slot, surfaces: [] });
        groups.get(slot.ref).surfaces.push(s);
      }
    }
    linkStrip.hidden = !groups.size;
    linkStrip.replaceChildren();
    this.linkReadouts = [];
    for (const { slot, surfaces } of groups.values()) {
      const allLinked = surfaces.every(s => s.memoryBindings[slot.path] === slot.ref);
      const count = this.links.subscribers(slot).length;
      const group = document.createElement('div');
      group.className = 'link-group' + (allLinked ? ' linked' : '');
      group.title = slot.ref;
      const values = document.createElement('span');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'link-btn';
      toggle.dataset.link = slot.ref;
      toggle.textContent = allLinked ? `解除联动（${count} 张已连）` : surfaces.length === 2 ? '联动两张画布' : '联动记忆';
      toggle.addEventListener('click', async () => {
        try {
          if (allLinked) {
            for (const s of surfaces) this.links.unlink(s, slot);
            this.showToast('已解除当前画布联动，保留最后一次数值');
          } else {
            const value = this.links.initialValue(surfaces[0], slot);
            const confirmed = await this.choose('联动' + slot.label,
              `当前${surfaces.length} 张画布将采用 ${formatSlot(slot, value)}。以后拖动会同步预览，松手时写入记忆，也会更新其他已联动的画布。收起并排后仍会联动。`,
              [], [['cancel', '取消'], ['link', '确认联动']]);
            if (confirmed !== 'link') return;
            this.links.link(surfaces, slot);
            this.showToast('已联动' + slot.label + ' · ' + this.links.subscribers(slot).length + ' 张画布');
          }
          this.dom.jsonLiveEditor.hidden = true;
          this.renderActiveSurface();
          this.mcp.rebuildToolsForSurface(this.getActiveSurface());
          this.renderInspector();
          this.scheduleSave();
        } catch (err) {
          this.showToast(err.message);
        }
      });
      group.append(values, toggle);
      linkStrip.append(group);
      this.linkReadouts.push(() => {
        const labels = surfaces.map(s => {
          const side = peer ? (s === peer ? 'B ' : 'A ') : '';
          const state = s.memoryBindings[slot.path] === slot.ref ? '已联动' : '试算';
          return `${side}${state} ${formatSlot(slot, getByPointer(s.dataModel, slot.path))}`;
        });
        const next = allLinked && surfaces.length === 2
          ? `${slot.label}  ·  A ⇄ B 已联动  ${formatSlot(slot, getByPointer(surfaces[0].dataModel, slot.path))}`
          : slot.label + '  ·  ' + labels.join('   /   ');
        if (values.textContent !== next) values.textContent = next;
      });
    }
    this.refreshLinkValues();
  }

  refreshLinkValues() {
    for (const update of this.linkReadouts || []) update();
    const { plan, equation, result, usePrice } = this.dom;
    const estimate = hardwarePlan(this.getActiveSurface(), this.engine.surfaces.get(this.peerId));
    if (plan.hidden !== !estimate) plan.hidden = !estimate;
    if (!estimate) return;
    const { budget, index, winner, extras, total, remaining } = estimate;
    const side = budget.id === this.activeSurfaceId ? 'A' : 'B';
    const price = n => '¥' + Math.abs(n).toLocaleString('zh-CN');
    const formula = `首选 ${price(winner.price)} ＋ ${side} 配套 ${price(extras)} ＝ ${price(total)}`;
    const verdict = `按 ${side} 预算${remaining < 0 ? '还差' : '还剩'} ${price(remaining)}`;
    const applied = budget.dataModel.budgetItems[index].amount === winner.price;
    const label = applied ? '已代入首选价' : `代入 ${side} 试算`;
    if (equation.textContent !== formula) equation.textContent = formula;
    if (equation.title !== winner.name) equation.title = winner.name;
    if (result.textContent !== verdict) result.textContent = verdict;
    result.classList.toggle('shortfall', remaining < 0);
    if (usePrice.disabled !== applied) usePrice.disabled = applied;
    if (usePrice.textContent !== label) usePrice.textContent = label;
  }

  selectSurface(surfaceId, { save = true } = {}) {
    if (surfaceId && surfaceId === this.peerId) this.peerId = this.activeSurfaceId;
    this.activeSurfaceId = surfaceId;
    document.getElementById('canvas-scroll').scrollTop = 0;
    this.dom.jsonLiveEditor.hidden = true;
    if (save) this.scheduleSave();
    this.renderSurfaceTabs();
    this.renderActiveSurface();
    this.mcp.rebuildToolsForSurface(this.getActiveSurface());
    this.renderInspector();
  }

  async retrieveMemoriesWithEmbeddings(query, opts = {}) {
    let queryEmbedding = null;
    if (this.runtime.embedReady) {
      try {
        const res = await this.runtime.embedTexts([query]);
        queryEmbedding = res?.vectors?.[0] || null;
      } catch {
        queryEmbedding = null;
      }
    }
    return this.memory.retrieveHybrid(query, { ...opts, queryEmbedding });
  }

  async weaveIntent(intent, { silentToast = false } = {}) {
    this.switchView('canvas');
    this.dom.btnWeave.disabled = true;
    this.dom.btnWeave.textContent = '编织中…';

    try {
      const hits = await this.retrieveMemoriesWithEmbeddings(intent, { topK: 4 });
      const frames = await this.runtime.generateSurfaceFrames({
        intent,
        retrievedMemories: hits,
        engine: this.engine,
      });

      const surfaceId = frames[0]?.surfaceId;
      this.activeSurfaceId = surfaceId;
      this.peerId = null;
      this.dom.jsonLiveEditor.hidden = true;

      await this.engine.streamFrames(
        frames,
        (surf) => {
          if (!surf) return;
          this.renderSurfaceTabs();
          this.renderActiveSurface();
        },
        85
      );

      this.mcp.rebuildToolsForSurface(this.getActiveSurface());
      this.renderInspector();
      this.scheduleSave();

      if (!silentToast) {
        const engineName =
          this.runtime.telemetry.lastGenEngine === 'webllm'
            ? 'WebGPU 本地大模型'
            : this.runtime.telemetry.lastGenEngine === 'api'
              ? '外接大模型'
              : '极速神经符号引擎';
        const cited = this.engine.surfaces.get(surfaceId)?.memoryCitations.length || 0;
        this.showToast(`已通过「${engineName}」织出微应用，引用 ${cited} 条有效记忆`);
      }
    } catch (err) {
      this.showToast(`织境失败：${err?.message || err}`);
    } finally {
      this.dom.btnWeave.disabled = false;
      this.dom.btnWeave.textContent = '织出界面';
    }
  }

  async morphActiveSurface(instruction, surface = this.getActiveSurface()) {
    if (!surface) return;
    try {
      const hits = await this.retrieveMemoriesWithEmbeddings(instruction, { topK: 3 });
      const patchFrame = await this.runtime.generateMorphFrame({
        surface,
        instruction,
        engine: this.engine,
        retrievedMemories: hits,
      });
      const merge = patchFrame.payload?.dataMerge;
      for (const path of Object.keys(surface.memoryBindings)) {
        const next = getByPointer(merge, path);
        const current = getByPointer(surface.dataModel, path);
        if (next !== undefined && next !== current) {
          setByPointer(merge, path, current);
          if (path === '/focus/workMinutes') merge.focus = { ...surface.dataModel.focus };
          patchFrame.payload.morphNote = '已调整组件，联动值保留。改值请用滑块或先解除联动';
        }
      }
      this.engine.applyFrame(patchFrame, { record: true });
      this.links.restore(surface);
      this.renderActiveSurface();
      this.renderSurfaceTabs();
      this.mcp.rebuildToolsForSurface(this.getActiveSurface());
      this.renderInspector();
      this.scheduleSave();
      this.showToast(`原位变形完成（v${surface.version}）：${patchFrame.payload?.morphNote || instruction}`);
    } catch (err) {
      this.showToast(`原位变形失败：${err?.message || err}`);
    }
  }

  async ingestNaturalLanguageFact(text) {
    try {
      const parsed = await this.runtime.extractFactTriplet(text, this.memory);
      let embedding = null;
      if (this.runtime.embedReady) {
        const res = await this.runtime.embedTexts([parsed.summary || text]);
        embedding = res?.vectors?.[0] || null;
      }
      const res = await this.writeFact({ ...parsed, embedding });
      if (!res) return false;
      this.afterFact(res);
      return true;
    } catch (err) {
      this.showToast(`写入记忆失败：${err?.message || err}`);
    }
  }

  async handleSurfaceAction(action, payload) {
    const surface = this.engine.surfaces.get(payload.surfaceId) || this.getActiveSurface();
    if (!surface) return;

    if (action === 'inspectMemory') {
      const edge = this.memory.edges.find((e) => e.id === payload.memoryId);
      this.switchView('graph');
      if (edge) {
        setTimeout(() => {
          this.fullGraph?.focusEdge(edge.id);
          this.showGraphDetailForEdge({ ...edge, viewStatus: edge.status });
        }, 120);
      }
      return;
    }

    if (action === 'pinCapsule') {
      this.pinActiveSurfaceAsCapsule(surface);
      return;
    }

    if (action === 'morphQuick' && payload.instruction) {
      await this.morphActiveSurface(payload.instruction, surface);
      return;
    }

    if (action === 'commitConclusion') {
      const d = surface.dataModel || {};
      let factText = '';
      if (d.derived?.winnerName) {
        if (d.derived.winnerIndex < 0) return this.showToast('尚无可选方案，请先调整预算或权重');
        const summary = '在「' + surface.title + '」中决定采用方案：' + d.derived.winnerName;
        const res = await this.writeFact({ summary, predicateKey: 'decision', predicate: '采用方案',
          objectLabel: d.derived.winnerName, scope: budgetScope(surface.intent) });
        if (res) this.afterFact(res);
        return;
      } else if (Array.isArray(d.budgetItems)) {
        const scope = budgetScope(surface.intent);
        factText = (scope === 'unspecified' ? '' : SCOPE_LABELS[scope]) + '预算上限调整为 ' + d.budgetCap + ' 元';
      } else if (d.focus?.workMinutes) {
        factText = `当前专注节拍更新为 ${d.focus.workMinutes} 分钟深潜 + ${d.focus.breakMinutes || 8} 分钟复盘`;
      } else {
        factText = `沉淀「${surface.title}」阶段进展：完成度 ${d.derived?.tasksPct ?? d.derived?.milestonePct ?? 0}%`;
      }
      await this.ingestNaturalLanguageFact(factText);
    }
  }

  pinActiveSurfaceAsCapsule(surface = this.getActiveSurface()) {
    if (!surface) return;
    const bundle = this.engine.exportSurfaceBundle(surface.id, { snapshot: true });
    const capsule = {
      id: `cap_${Date.now().toString(36)}`,
      title: surface.title,
      subtitle: surface.subtitle,
      intent: surface.intent,
      version: surface.version,
      savedAt: new Date().toISOString(),
      componentCount: surface.components.length,
      frames: bundle,
    };
    this.capsules.unshift(capsule);
    this.renderCapsules();
    this.scheduleSave();
    this.showToast(`已将「${surface.title}」结晶保存到个人胶囊库`);
  }

  dissolveActiveSurface() {
    const surface = this.getActiveSurface();
    if (!surface) return;
    const title = surface.title;
    this.engine.applyFrame(this.engine.createEnvelope('deleteSurface', surface.id, {}), { record: true });
    const remaining = [...this.engine.surfaces.keys()];
    this.activeSurfaceId = this.peerId || remaining[0] || null;
    this.peerId = null;
    this.dom.jsonLiveEditor.hidden = true;
    this.renderSurfaceTabs();
    this.renderActiveSurface();
    this.mcp.rebuildToolsForSurface(this.getActiveSurface());
    this.renderInspector();
    this.scheduleSave();
    this.showToast(`微应用「${title}」已即用即焚，工作台恢复纯净`);
  }

  renderSurfaceTabs() {
    const surfaces = [...this.engine.surfaces.values()];
    this.dom.pair.disabled = !surfaces.length;
    this.dom.pair.textContent = this.peerId ? '更换并排' : '并排试算';
    if (!surfaces.length) {
      this.dom.surfaceTabs.innerHTML = '<span class="hint-micro">暂无开启的微应用</span>';
      this.dom.btnPinCurrent.disabled = true;
      this.dom.btnDissolveCurrent.disabled = true;
      return;
    }
    this.dom.btnPinCurrent.disabled = false;
    this.dom.btnDissolveCurrent.disabled = false;
    this.dom.surfaceTabs.innerHTML = surfaces
      .map(
        (s) => `
        <button type="button" class="surface-tab ${s.id === this.activeSurfaceId ? 'is-active' : s.id === this.peerId ? 'is-peer' : ''}" data-select-surface="${escapeHtml(s.id)}" title="${escapeHtml(s.title)} (v${s.version})">
          ${this.peerId && s.id === this.activeSurfaceId ? 'A' : s.id === this.peerId ? 'B' : ''}
          <span class="surface-tab-title">${escapeHtml(s.title)}</span>
          <span class="tabular muted">v${s.version}</span>
        </button>
      `
      )
      .join('');

    this.dom.surfaceTabs.querySelectorAll('[data-select-surface]').forEach((btn) => {
      btn.addEventListener('click', () => this.selectSurface(btn.dataset.selectSurface));
    });
  }

  renderActiveSurface() {
    const surface = this.getActiveSurface();
    this.renderPeer();
    this.renderLinks();
    if (!surface) {
      this.dom.welcomeEmpty.hidden = false;
      this.engine.unmount(this.dom.surfaceHost);
      this.dom.morphBar.hidden = true;
      return;
    }
    this.dom.welcomeEmpty.hidden = true;
    this.dom.morphBar.hidden = false;
    this.engine.renderSurface(surface.id, this.dom.surfaceHost);
  }

  refreshMemoryViews() {
    const range = this.memory.getDateRange();
    this.timeMilestones = range.milestones;
    this.dom.timeTravelSlider.max = String(Math.max(0, this.timeMilestones.length - 1));
    const latestDate = this.timeMilestones[this.timeMilestones.length - 1];
    this.currentAsOfDate = latestDate;
    this.dom.timeTravelSlider.value = String(Math.max(0, this.timeMilestones.length - 1));

    const snap = this.memory.getSnapshotAt(latestDate);
    this.dom.graphEdgeCount.textContent = String(snap.edges.length);
    this.dom.miniGraphStats.textContent = `${snap.activeCount} 生效 · ${snap.supersededCount} 退位`;

    this.miniGraph?.setSnapshot(snap);
    this.setTimeTravelDate(latestDate);

    // Populate Left Rail active & superseded memory lists
    const activeEdges = snap.edges.filter((e) => e.viewStatus === 'active').reverse();
    const supersededEdges = snap.edges.filter((e) => e.viewStatus === 'superseded').reverse();

    this.dom.activeMemBadge.textContent = String(activeEdges.length);
    this.dom.supersededMemBadge.textContent = String(supersededEdges.length);

    const renderFeed = (list, isSup) =>
      list
        .map(
          (e) => `
        <li class="memory-item ${isSup ? 'is-superseded' : ''}" data-edge-id="${escapeHtml(e.id)}" title="${escapeHtml(e.summary)}">
          <div class="memory-item-top">
            <span class="memory-pred">${escapeHtml(e.predicate)}</span>
            <span class="memory-date tabular">${escapeHtml(e.validFrom)}${e.validUntil ? `–${e.validUntil.slice(5)}` : ''}</span>
          </div>
          <div class="memory-summary">${escapeHtml(e.summary)}</div>
        </li>
      `
        )
        .join('');

    this.dom.activeMemList.innerHTML = renderFeed(activeEdges, false);
    this.dom.supersededMemList.innerHTML = renderFeed(supersededEdges, true);

    document.querySelectorAll('.memory-item[data-edge-id]').forEach((item) => {
      item.addEventListener('click', () => {
        const edge = this.memory.edges.find((e) => e.id === item.dataset.edgeId);
        if (!edge) return;
        this.switchView('graph');
        setTimeout(() => {
          this.fullGraph?.focusEdge(edge.id);
          this.showGraphDetailForEdge({ ...edge, viewStatus: edge.status });
        }, 120);
      });
    });
  }

  setTimeTravelDate(asOfDate, highlightEdgeIds = []) {
    this.currentAsOfDate = asOfDate;
    const snap = this.memory.getSnapshotAt(asOfDate);
    this.dom.timeTravelDate.textContent = asOfDate;
    this.dom.timeTravelStats.textContent = `${snap.activeCount} 生效 · ${snap.supersededCount} 退位`;
    this.fullGraph?.setSnapshot(snap, { highlightEdgeIds });
  }

  startTimeReplay() {
    if (!this.timeMilestones.length) return;
    let idx = 0;
    this.dom.btnTimeReplay.textContent = '⏸ 暂停回放';
    this.dom.timeTravelSlider.value = '0';
    this.setTimeTravelDate(this.timeMilestones[0]);
    this.replayTimer = setInterval(() => {
      idx += 1;
      if (idx >= this.timeMilestones.length) {
        this.stopTimeReplay();
        return;
      }
      this.dom.timeTravelSlider.value = String(idx);
      this.setTimeTravelDate(this.timeMilestones[idx]);
    }, 950);
  }

  stopTimeReplay() {
    if (this.replayTimer) {
      clearInterval(this.replayTimer);
      this.replayTimer = null;
    }
    this.dom.btnTimeReplay.textContent = '▶ 回放演进';
  }

  showGraphDetailForEdge(edge) {
    const src = this.memory.entities.get(edge.source)?.label || edge.source;
    const tgt = this.memory.entities.get(edge.target)?.label || edge.target;
    const isSup = (edge.viewStatus ?? edge.status) === 'superseded';
    const nextEdge = edge.supersededBy ? this.memory.edges.find((e) => e.id === edge.supersededBy) : null;

    this.selectedMemoryForDetail = edge.summary;
    this.dom.detailStatusBadge.textContent = isSup ? '已退位（Superseded）' : '生效中（Active）';
    this.dom.detailStatusBadge.classList.toggle('is-superseded', isSup);
    this.dom.detailTitle.textContent = `${src} → ${edge.predicate} → ${tgt}`;
    this.dom.detailSummary.textContent = edge.summary;
    this.dom.detailMeta.innerHTML = `
      <dt>领域</dt><dd>${escapeHtml(SCOPE_LABELS[edge.scope] || edge.scope)}</dd>
      <dt>现实生效</dt><dd>${escapeHtml(edge.validFrom)}</dd>
      <dt>退位时间</dt><dd>${escapeHtml(edge.validUntil || '至今有效')}</dd>
      <dt>系统习得</dt><dd>${escapeHtml(formatLocalDateTime(edge.ingestedAt))}</dd>
      <dt>置信度</dt><dd>${Math.round((edge.confidence || 0.9) * 100)}%</dd>
      <dt>向量状态</dt><dd>${Array.isArray(edge.embedding) ? `BGE ${edge.embedding.length}d 已编码` : '待 WebGPU 编码'}</dd>
      ${nextEdge ? `<dt>替代者</dt><dd>${escapeHtml(nextEdge.summary.slice(0, 26))}…</dd>` : ''}
    `;
    this.dom.graphDetailCard.hidden = false;
  }

  showGraphDetailForNode(node) {
    const typeMeta = ENTITY_TYPES[node.type] || ENTITY_TYPES.preference;
    const related = this.memory.edges.filter((e) => e.source === node.id || e.target === node.id);
    this.selectedMemoryForDetail = node.label;
    this.dom.detailStatusBadge.textContent = `实体 · ${typeMeta.label}`;
    this.dom.detailStatusBadge.classList.remove('is-superseded');
    this.dom.detailTitle.textContent = node.label;
    this.dom.detailSummary.textContent = `共关联 ${related.length} 条双时间事实边（${related.filter((r) => r.status === 'active').length} 条生效，${related.filter((r) => r.status === 'superseded').length} 条历史退位）。`;
    this.dom.detailMeta.innerHTML = `
      <dt>实体 ID</dt><dd>${escapeHtml(node.id)}</dd>
      <dt>首次出现</dt><dd>${escapeHtml(node.createdAt || '—')}</dd>
    `;
    this.dom.graphDetailCard.hidden = false;
  }

  renderCapsules() {
    this.dom.capsuleCount.textContent = String(this.capsules.length);
    if (!this.capsules.length) {
      this.dom.capsulesGrid.innerHTML = `
        <div class="capsule-card">
          <h3>还没有结晶的个人胶囊</h3>
          <p class="muted">在「可塑画布」中织出一个你顺手的微应用，点击顶部「结晶为胶囊」即可把它保存到这里，随时重新挂载或导出标准 A2UI JSON。</p>
        </div>
      `;
      return;
    }

    this.dom.capsulesGrid.innerHTML = this.capsules
      .map(
        (c) => `
        <article class="capsule-card">
          <div class="capsule-meta tabular">v${c.version} · ${c.componentCount} 组件 · ${escapeHtml(formatLocalDateTime(c.savedAt))}</div>
          <h3>${escapeHtml(c.title)}</h3>
          <p class="muted">${escapeHtml(c.subtitle || c.intent || '')}</p>
          <div class="capsule-actions">
            <button type="button" class="btn-primary btn-sm" data-mount-capsule="${escapeHtml(c.id)}">重新挂载到画布</button>
            <button type="button" class="btn-subtle btn-sm" data-export-capsule="${escapeHtml(c.id)}">导出 A2UI JSON</button>
            <button type="button" class="btn-ghost btn-sm is-danger" data-delete-capsule="${escapeHtml(c.id)}">删除</button>
          </div>
        </article>
      `
      )
      .join('');

    this.dom.capsulesGrid.querySelectorAll('[data-mount-capsule]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cap = this.capsules.find((c) => c.id === btn.dataset.mountCapsule);
        if (!cap?.frames) return;
        this.switchView('canvas');
        this.peerId = null;
        this.selectSurface(this.mountCopy(cap.frames));
        this.showToast(`已从胶囊库重新挂载「${cap.title}」`);
      });
    });

    this.dom.capsulesGrid.querySelectorAll('[data-export-capsule]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cap = this.capsules.find((c) => c.id === btn.dataset.exportCapsule);
        if (!cap) return;
        const blob = new Blob([JSON.stringify(cap.frames, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${cap.title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.a2ui.json`;
        a.click();
        URL.revokeObjectURL(url);
      });
    });

    this.dom.capsulesGrid.querySelectorAll('[data-delete-capsule]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.capsules = this.capsules.filter((c) => c.id !== btn.dataset.deleteCapsule);
        this.renderCapsules();
        this.scheduleSave();
      });
    });
  }

  renderInspector() {
    this.renderWireLog();
    this.renderWebMCPPanel();
    this.renderTelemetryPanel();
  }

  renderWireLog() {
    const recent = [...this.engine.wireLog].reverse().slice(0, 24);
    this.dom.wireLog.innerHTML = recent
      .map(
        (f) => `
        <div class="wire-frame">
          <div class="wire-frame-head">
            <span class="wire-type type-${escapeHtml(f.messageType)}">${escapeHtml(f.messageType)}</span>
            <span class="tabular muted">${escapeHtml(formatLocalTime(f.timestamp))}</span>
          </div>
          <pre class="wire-code">${escapeHtml(JSON.stringify({ surfaceId: f.surfaceId, payload: f.payload }, null, 2).slice(0, 720))}</pre>
        </div>
      `
      )
      .join('');
  }

  renderWebMCPPanel() {
    this.dom.webmcpStatusBanner.innerHTML = this.mcp.nativeSupported
      ? '<strong>原生 WebMCP 已激活：</strong>检测到浏览器 <code>navigator.modelContext</code>，下列工具已实时向宿主 Agent 注册。'
      : '<strong>WebMCP 协议兼容仿真模式：</strong>当前浏览器未开启 <code>#enable-webmcp-testing</code> 标志，工具按 Chrome 149 标准 Schema 实时编译，可直接在下方以 Agent 视角试调。';

    const tools = this.mcp.listTools();
    this.dom.webmcpToolsList.innerHTML = tools
      .map(
        (t) => `
        <div class="tool-card">
          <div class="tool-name">${escapeHtml(t.name)}</div>
          <div class="tool-desc">${escapeHtml(t.description)}</div>
          <textarea class="tool-args-input" rows="2" data-tool-args="${escapeHtml(t.name)}">${escapeHtml(JSON.stringify(t.sampleArgs || {}))}</textarea>
          <button type="button" class="btn-subtle btn-sm" data-run-tool="${escapeHtml(t.name)}">作为 2028 Agent 试调此工具</button>
        </div>
      `
      )
      .join('');

    this.dom.webmcpToolsList.querySelectorAll('[data-run-tool]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.dataset.runTool;
        const inputEl = this.dom.webmcpToolsList.querySelector(`[data-tool-args="${CSS.escape(name)}"]`);
        let args = {};
        try {
          args = JSON.parse(inputEl?.value || '{}');
        } catch (err) {
          this.showToast(`参数 JSON 语法错误：${err.message}`);
          return;
        }
        await this.mcp.invoke(name, args);
        this.renderWebMCPPanel();
      });
    });

    this.dom.webmcpCallLog.innerHTML = this.mcp.callLog.length
      ? this.mcp.callLog
          .map(
            (c) => `
          <div class="log-entry">
            <div class="trace-row-top">
              <span class="tool-name">${escapeHtml(c.toolName)}</span>
              <span class="tabular muted">${escapeHtml(c.at)} · ${c.latencyMs}ms</span>
            </div>
            <pre>${escapeHtml(JSON.stringify(c.result, null, 2))}</pre>
          </div>
        `
          )
          .join('')
      : '<div class="hint-micro">尚未执行 Agent 工具调用。点击上方任意工具的试调按钮，观察画布或记忆图谱如何被结构化驱动。</div>';
  }

  renderTelemetryPanel() {
    const cap = this.runtime.capabilities;
    const tel = this.runtime.telemetry;
    const genLabel =
      this.runtime.activeGenMode === 'webllm'
        ? `WebLLM (${this.runtime.webllmModelId || '就绪'})`
        : this.runtime.activeGenMode === 'chrome-ai'
          ? 'Chrome Gemini Nano'
          : this.runtime.activeGenMode === 'api'
            ? `API (${this.runtime.apiConfig.model})`
            : '极速神经符号引擎';

    this.dom.telemetryCards.innerHTML = `
      <div class="tel-card">
        <div class="tel-label">WebGPU 适配器</div>
        <div class="tel-val">${escapeHtml(cap.gpuName)}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">FP16 着色器 / WebMCP</div>
        <div class="tel-val tabular">${cap.shaderF16 ? 'F16 ✓' : 'F16 ✕'} · ${cap.webmcpNative ? 'WebMCP ✓' : '仿真'}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">语义检索模式</div>
        <div class="tel-val">${this.runtime.embedReady ? `BGE-zh 512d (${this.runtime.embedDevice})` : '本地字面 N-gram 回退'}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">当前生成引擎</div>
        <div class="tel-val">${escapeHtml(genLabel)}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">最近织境耗时</div>
        <div class="tel-val tabular">${tel.lastGenLatencyMs} ms${tel.lastTokensPerSec ? ` · ${tel.lastTokensPerSec} tok/s` : ''}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">Chrome 内置 AI</div>
        <div class="tel-val">${escapeHtml(cap.chromeBuiltinAI)}</div>
      </div>
    `;

    const trace = this.memory.lastRetrievalTrace || [];
    this.dom.retrievalTrace.innerHTML = trace.length
      ? trace
          .map(
            (t) => `
          <div class="trace-row">
            <div class="trace-row-top">
              <span>${escapeHtml(t.edge.summary.slice(0, 34))}${t.edge.summary.length > 34 ? '…' : ''}</span>
              <span class="tabular" style="color:var(--accent)">${Math.round(t.score * 100)}%</span>
            </div>
            <div class="trace-breakdown tabular">
              ${t.mode === 'bge_webgpu_512d' ? 'Vec(BGE)' : 'Lex'}: ${t.vectorScore} · Hop: ${t.hopScore} · Recency: ${t.recencyScore} · 生效于 ${t.edge.validFrom}
            </div>
          </div>
        `
          )
          .join('')
      : '<div class="hint-micro">织出任意界面后，这里会显示每条有效记忆的混合打分拆解。</div>';

    if (tel.lastThinkingText || tel.lastLlmRawError) {
      this.dom.thinkingHeader.hidden = false;
      this.dom.thinkingBox.hidden = false;
      this.dom.thinkingBox.textContent = tel.lastLlmRawError
        ? `[回退提示] ${tel.lastLlmRawError}\n\n${tel.lastThinkingText}`
        : tel.lastThinkingText;
    } else {
      this.dom.thinkingHeader.hidden = true;
      this.dom.thinkingBox.hidden = true;
    }
  }

  renderEngineBadge() {
    const cap = this.runtime.capabilities;
    const dot = this.dom.engineStatusDot;
    dot.className = 'status-dot';

    const parts = [];
    if (this.runtime.activeGenMode === 'webllm') {
      dot.classList.add('is-neural');
      parts.push(this.runtime.webllmModelId?.split('-q')[0] || 'WebLLM');
    } else if (this.runtime.activeGenMode === 'api') {
      dot.classList.add('is-neural');
      parts.push(this.runtime.apiConfig.model);
    } else if (this.runtime.activeGenMode === 'chrome-ai') {
      dot.classList.add('is-neural');
      parts.push('Gemini Nano');
    } else {
      dot.classList.add('is-ready');
      parts.push(this.runtime.embedReady ? 'BGE 512d' : cap.webgpu ? 'WebGPU 就绪' : '本地引擎');
    }

    this.dom.enginePillLabel.textContent = parts.join(' · ');
    this.dom.genModeChip.textContent =
      this.runtime.activeGenMode === 'webllm'
        ? '本机 WebGPU 大模型'
        : this.runtime.activeGenMode === 'api'
          ? `外接 API (${this.runtime.apiConfig.model})`
          : this.runtime.activeGenMode === 'chrome-ai'
            ? 'Chrome Built-in AI'
            : '极速神经符号引擎';
  }

  renderHardwarePanel() {
    const cap = this.runtime.capabilities;
    this.dom.hwProbeGrid.innerHTML = `
      <div class="tel-card">
        <div class="tel-label">本机 WebGPU 硬件</div>
        <div class="tel-val">${escapeHtml(cap.gpuName)}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">FP16 量化着色器</div>
        <div class="tel-val">${cap.shaderF16 ? '支持 shader-f16' : '回退 FP32/WASM'}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">Chrome Built-in AI</div>
        <div class="tel-val">${escapeHtml(cap.chromeBuiltinAI)}</div>
      </div>
      <div class="tel-card">
        <div class="tel-label">浏览器 WebMCP</div>
        <div class="tel-val">${cap.webmcpNative ? '原生可用' : '协议仿真就绪'}</div>
      </div>
    `;
    const chromeUsable = ['available', 'readily', 'downloadable', 'after-download'].includes(cap.chromeBuiltinAI);
    this.dom.chromeAiRow.hidden = !chromeUsable;
    if (chromeUsable) {
      this.dom.btnEnableChromeAi.textContent =
        cap.chromeBuiltinAI === 'downloadable' || cap.chromeBuiltinAI === 'after-download'
          ? '下载并启用 Chrome 内置 AI'
          : '切换为 Chrome 内置 AI';
    }
  }

  async activateLocalEmbeddings() {
    const mirror = this.dom.embedMirrorSelect.value;
    this.dom.btnLoadEmbed.disabled = true;
    this.dom.embedProgressWrap.hidden = false;
    this.dom.embedProgressFill.style.width = '8%';
    this.dom.embedProgressText.textContent = '正在启动独立 Web Worker…';

    try {
      const ready = await this.runtime.initEmbeddingEngine({
        remoteHost: mirror,
        onProgress: (info) => {
          if (typeof info.progress === 'number') {
            this.dom.embedProgressFill.style.width = `${Math.max(8, Math.min(100, info.progress))}%`;
          }
          if (info.text) this.dom.embedProgressText.textContent = info.text;
        },
      });

      this.dom.embedProgressText.textContent = `模型已就绪（${ready.device}），正在为图谱中 ${this.memory.edges.length} 条记忆生成 512 维中文向量…`;
      const texts = this.memory.edges.map((e) => e.summary);
      const res = await this.runtime.embedTexts(texts);
      if (res?.vectors) {
        this.memory.edges.forEach((edge, i) => {
          edge.embedding = res.vectors[i];
        });
      }

      this.dom.embedProgressFill.style.width = '100%';
      this.dom.embedProgressText.textContent = `完成！已编码 ${texts.length} 条记忆（${res.dims} 维，耗时 ${res.latencyMs}ms，引擎：${ready.device}）`;
      this.dom.embedStateChip.textContent = `BGE-zh 512d 就绪 (${ready.device})`;
      this.dom.embedStateChip.classList.add('is-active');
      this.renderEngineBadge();
      this.renderTelemetryPanel();
      this.scheduleSave();
      this.showToast(`本地 BGE 中文语义模型已启动（${ready.device}），记忆图谱已切换为 512 维真向量检索`);
    } catch (err) {
      this.dom.embedProgressText.textContent = `加载失败：${err.message}（可尝试切换 HF-Mirror 国内源）`;
      this.showToast(`本地向量模型加载失败：${err.message}`);
    } finally {
      this.dom.btnLoadEmbed.disabled = false;
    }
  }

  async activateWebLLM() {
    const modelId = this.dom.webllmModelSelect.value;
    this.dom.btnLoadWebllm.disabled = true;
    this.dom.webllmProgressWrap.hidden = false;
    this.dom.webllmProgressFill.style.width = '4%';
    this.dom.webllmProgressText.textContent = '正在初始化 MLC WebLLM 引擎…';

    try {
      await this.runtime.initWebLLM(modelId, {
        onProgress: (rep) => {
          const pct = Math.round((rep.progress || 0) * 100);
          this.dom.webllmProgressFill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
          this.dom.webllmProgressText.textContent = rep.text || `加载进度 ${pct}%`;
        },
      });
      this.dom.webllmProgressFill.style.width = '100%';
      this.dom.webllmProgressText.textContent = `就绪！${modelId} 已驻留本机 WebGPU 显存，现在输入的任何意图都会由端侧大模型直接生成 A2UI。`;
      this.renderEngineBadge();
      this.renderTelemetryPanel();
      this.showToast(`WebGPU 本地大模型 ${modelId} 已就绪！`);
    } catch (err) {
      this.dom.webllmProgressText.textContent = `加载失败：${err.message}`;
      this.showToast(`WebLLM 加载失败：${err.message}`);
    } finally {
      this.dom.btnLoadWebllm.disabled = false;
    }
  }

  async loadPersistedState() {
    if (this.hasLocalBackend) {
      try {
        const res = await fetch('/api/state');
        if (res.ok) {
          const json = await res.json();
          if (json?.exists && json.state) {
            this.hydrateState(json.state);
            return true;
          }
          return false;
        }
        this.hasLocalBackend = false;
      } catch {
        this.hasLocalBackend = false;
      }
    }
    try {
      const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (raw) {
        this.hydrateState(JSON.parse(raw));
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  hydrateState(state) {
    if (state.memory?.entities && state.memory?.edges) {
      this.memory = new BiTemporalMemoryGraph(state.memory);
    }
    if (Array.isArray(state.capsules)) {
      this.capsules = state.capsules;
    }
    if (Array.isArray(state.surfaceBundles)) {
      for (const bundle of state.surfaceBundles) {
        for (const frame of bundle) {
          this.engine.applyFrame(frame, { record: true });
        }
      }
    }
    this.activeSurfaceId = this.engine.surfaces.has(state.activeSurfaceId) ? state.activeSurfaceId : null;
    this.peerId = this.activeSurfaceId && this.engine.surfaces.has(state.peerId) && state.peerId !== this.activeSurfaceId ? state.peerId : null;
    for (const s of this.engine.surfaces.values()) {
      if (s.dataModel.focus) s.dataModel.focus.running = false;
      // Remove only the v1 demo's fixed budget claims. A changed cap can
      // invalidate them, while real user notes must survive the upgrade.
      const gpu = s.dataModel.options?.find?.(o => o.id === 'opt_5070ti');
      if (gpu?.note === '16GB 显存甜点，正好卡在 ¥6,500 当前预算线内') {
        gpu.note = '16GB 显存，需预留机箱和电源空间';
        const kpi = s.components.find(c => c.id === 'c_kpi')?.props?.items?.[0];
        if (kpi?.hint === '来自 2026-12-19 记忆') kpi.hint = '超出即淘汰';
      }
    }
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.persistState(), 350);
  }

  async persistState() {
    const surfaceBundles = [...this.engine.surfaces.keys()]
      .map((id) => this.engine.exportSurfaceBundle(id))
      .filter(Boolean);

    // Strip heavy float arrays only from localStorage backup; keep them in server JSON file
    const fullState = {
      savedAt: new Date().toISOString(),
      memory: this.memory.serialize(),
      capsules: this.capsules,
      activeSurfaceId: this.activeSurfaceId,
      peerId: this.peerId,
      surfaceBundles,
    };

    try {
      const liteMemory = {
        entities: fullState.memory.entities,
        edges: fullState.memory.edges.map((e) => ({ ...e, embedding: null })),
      };
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({ ...fullState, memory: liteMemory }));
    } catch {
      // ignore quota errors
    }

    if (this.hasLocalBackend) {
      try {
        await fetch('/api/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(fullState),
        });
      } catch {
        // ignore offline
      }
    }
  }

  showToast(message) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    this.dom.toastStack.replaceChildren(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 220ms ease';
      setTimeout(() => el.remove(), 240);
    }, 2200);
  }
}

const app = new LoomApp();
window.__loomApp = app;
app.init();
