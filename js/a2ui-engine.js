/**
 * A2UI v1.0 Declarative Streaming Surface Engine & Safe Component Catalog
 *
 * Implements the A2UI wire envelope:
 *  - createSurface
 *  - updateDataModel
 *  - updateComponents
 *  - patchSurface (Malleable live mutation without resetting user state)
 *  - deleteSurface
 *
 * Supports reactive JSON Pointer bindings (`@path`) and derived expressions.
 */

export const A2UI_CATALOG_ID = 'loom.malleable.v1';

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function deepClone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

export function getByPointer(root, pointer) {
  if (!pointer || pointer === '/') return root;
  const clean = String(pointer).replace(/^@/, '').replace(/^\//, '');
  if (!clean) return root;
  const parts = clean.split('/');
  let cur = root;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setByPointer(root, pointer, value) {
  const clean = String(pointer).replace(/^@/, '').replace(/^\//, '');
  if (!clean) return;
  const parts = clean.split('/');
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (cur[key] == null || typeof cur[key] !== 'object') {
      cur[key] = /^\d+$/.test(parts[i + 1]) ? [] : {};
    }
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
}

export function deepMerge(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return deepClone(patch);
  }
  const out = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = deepClone(v);
    }
  }
  return out;
}

/**
 * Recompute derived metrics for interactive components (DecisionMatrix, BudgetAllocator, Checklist, Timeline)
 * so every slider drag or checkbox toggle immediately recalculates scores, charts, and alerts.
 */
export function recomputeDerivedData(surface) {
  const data = surface.dataModel;
  if (!data || typeof data !== 'object') return;

  // 1. Decision Matrix weighted scoring
  if (Array.isArray(data.criteria) && Array.isArray(data.options)) {
    const totalWeight = data.criteria.reduce((sum, c) => sum + Number(c.weight || 0), 0) || 1;
    let bestOption = null;
    for (const opt of data.options) {
      let weightedSum = 0;
      for (const c of data.criteria) {
        const raw = Number(opt.scores?.[c.id] ?? 0);
        weightedSum += raw * (Number(c.weight || 0) / totalWeight);
      }
      opt.computedScore = Math.round(weightedSum * 10) / 10;
      // Optional budget cap penalty if user morphed a budget limit
      if (data.budgetCap && typeof opt.price === 'number') {
        opt.overBudget = opt.price > Number(data.budgetCap);
      } else {
        opt.overBudget = false;
      }
      if (!bestOption || opt.computedScore > bestOption.computedScore) {
        bestOption = opt;
      }
    }
    const eligible = data.options.filter((o) => !o.overBudget);
    const topPick = (eligible.length ? eligible : data.options).reduce(
      (a, b) => (b.computedScore > a.computedScore ? b : a),
      data.options[0]
    );
    data.derived = data.derived || {};
    data.derived.winnerName = topPick?.name || '—';
    data.derived.winnerScore = topPick?.computedScore ?? 0;
    data.derived.totalWeight = Math.round(totalWeight);
    data.derived.chartBars = data.options.map((o) => ({
      label: o.name,
      value: o.computedScore,
      max: 100,
      highlight: o.id === topPick?.id,
      alert: Boolean(o.overBudget),
      meta: typeof o.price === 'number' ? `¥${o.price.toLocaleString('zh-CN')}` : (o.badge || ''),
    }));
  }

  // 2. Budget Allocator derived sums & alert
  if (Array.isArray(data.budgetItems)) {
    const cap = Number(data.budgetCap ?? 5000);
    const allocated = data.budgetItems.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    const remaining = cap - allocated;
    data.derived = data.derived || {};
    data.derived.allocated = allocated;
    data.derived.remaining = remaining;
    data.derived.utilizationPct = cap > 0 ? Math.round((allocated / cap) * 100) : 0;
    data.derived.overBudget = remaining < 0;
    data.derived.budgetBars = data.budgetItems.map((item) => ({
      label: item.label,
      value: Number(item.amount || 0),
      max: Math.max(cap, allocated, 1),
      highlight: false,
      alert: remaining < 0 && Number(item.amount || 0) > cap * 0.35,
      meta: `¥${Number(item.amount || 0).toLocaleString('zh-CN')}`,
    }));
  }

  // 3. Checklist completion stats
  if (Array.isArray(data.tasks)) {
    const done = data.tasks.filter((t) => t.done).length;
    const total = data.tasks.length || 1;
    const totalMins = data.tasks.reduce((s, t) => s + Number(t.minutes || 0), 0);
    const doneMins = data.tasks.filter((t) => t.done).reduce((s, t) => s + Number(t.minutes || 0), 0);
    data.derived = data.derived || {};
    data.derived.tasksDone = done;
    data.derived.tasksTotal = data.tasks.length;
    data.derived.tasksPct = Math.round((done / total) * 100);
    data.derived.totalMinutes = totalMins;
    data.derived.remainingMinutes = Math.max(0, totalMins - doneMins);
  }

  // 4. Timeline milestone progress
  if (Array.isArray(data.milestones)) {
    const completed = data.milestones.filter((m) => m.status === 'done').length;
    const active = data.milestones.filter((m) => m.status === 'active').length;
    const riskCount = data.milestones.filter((m) => m.risk === 'high').length;
    data.derived = data.derived || {};
    data.derived.milestonesDone = completed;
    data.derived.milestonesTotal = data.milestones.length;
    data.derived.milestonesActive = active;
    data.derived.highRiskCount = riskCount;
    data.derived.milestonePct = data.milestones.length
      ? Math.round((completed / data.milestones.length) * 100)
      : 0;
  }

  // 5. Custom sliders / formula evaluator (e.g. Pomodoro or custom calculators)
  if (data.focus) {
    const work = Number(data.focus.workMinutes ?? 30);
    const brk = Number(data.focus.breakMinutes ?? 5);
    const rounds = Number(data.focus.rounds ?? 3);
    data.derived = data.derived || {};
    data.derived.totalSessionMinutes = work * rounds + brk * Math.max(0, rounds - 1);
    data.derived.deepWorkMinutes = work * rounds;
  }
}

export class A2UIEngine {
  constructor() {
    this.surfaces = new Map();
    this.wireLog = [];
    this.timers = new Map();
    this.onWireFrame = null;
    this.onDataChange = null;
    this.onAction = null;
  }

  createEnvelope(messageType, surfaceId, payload) {
    return {
      version: '1.0',
      envelope: 'agent_to_renderer',
      timestamp: new Date().toISOString(),
      messageType,
      surfaceId,
      payload,
    };
  }

  applyFrame(frame, { record = true } = {}) {
    if (!frame || typeof frame !== 'object') return null;
    const { messageType, surfaceId, payload } = frame;
    if (record) {
      this.wireLog.push(frame);
      if (this.wireLog.length > 160) this.wireLog.shift();
      this.onWireFrame?.(frame);
    }

    if (messageType === 'createSurface') {
      const surface = {
        id: surfaceId,
        title: payload?.title || '未命名微应用',
        subtitle: payload?.subtitle || '',
        intent: payload?.intent || '',
        icon: payload?.icon || 'spark',
        catalogId: payload?.['@catalogId'] || A2UI_CATALOG_ID,
        createdAt: frame.timestamp || new Date().toISOString(),
        updatedAt: frame.timestamp || new Date().toISOString(),
        version: 1,
        ephemeral: payload?.ephemeral !== false,
        memoryCitations: Array.isArray(payload?.memoryCitations) ? deepClone(payload.memoryCitations) : [],
        components: Array.isArray(payload?.components) ? deepClone(payload.components) : [],
        dataModel: deepClone(payload?.dataModel || {}),
        morphHistory: [],
        engineSource: payload?.engineSource || 'instant',
      };
      recomputeDerivedData(surface);
      this.surfaces.set(surfaceId, surface);
      return surface;
    }

    const surface = this.surfaces.get(surfaceId);
    if (!surface) return null;

    if (messageType === 'updateDataModel') {
      if (payload?.pointer) {
        setByPointer(surface.dataModel, payload.pointer, deepClone(payload.value));
      } else if (payload?.merge) {
        surface.dataModel = deepMerge(surface.dataModel, payload.merge);
      } else if (payload?.data) {
        surface.dataModel = deepClone(payload.data);
      }
      surface.updatedAt = new Date().toISOString();
      recomputeDerivedData(surface);
      return surface;
    }

    if (messageType === 'updateComponents') {
      const incoming = Array.isArray(payload?.components) ? payload.components : [];
      if (payload?.mode === 'replace') {
        surface.components = deepClone(incoming);
      } else {
        for (const comp of incoming) {
          const idx = surface.components.findIndex((c) => c.id === comp.id);
          if (idx >= 0) {
            surface.components[idx] = deepMerge(surface.components[idx], comp);
          } else if (typeof comp.insertAt === 'number') {
            surface.components.splice(comp.insertAt, 0, deepClone(comp));
          } else {
            surface.components.push(deepClone(comp));
          }
        }
      }
      surface.version += 1;
      surface.updatedAt = new Date().toISOString();
      return surface;
    }

    if (messageType === 'patchSurface') {
      if (payload?.title) surface.title = payload.title;
      if (payload?.subtitle) surface.subtitle = payload.subtitle;
      if (payload?.dataMerge) {
        surface.dataModel = deepMerge(surface.dataModel, payload.dataMerge);
      }
      if (Array.isArray(payload?.removeComponentIds)) {
        surface.components = surface.components.filter((c) => !payload.removeComponentIds.includes(c.id));
      }
      if (Array.isArray(payload?.upsertComponents)) {
        for (const comp of payload.upsertComponents) {
          const idx = surface.components.findIndex((c) => c.id === comp.id);
          if (idx >= 0) {
            surface.components[idx] = deepMerge(surface.components[idx], comp);
          } else if (typeof comp.insertAt === 'number') {
            surface.components.splice(comp.insertAt, 0, deepClone(comp));
          } else {
            surface.components.push(deepClone(comp));
          }
        }
      }
      if (payload?.morphNote) {
        surface.morphHistory.push({
          note: payload.morphNote,
          at: new Date().toISOString(),
        });
      }
      surface.version += 1;
      surface.updatedAt = new Date().toISOString();
      recomputeDerivedData(surface);
      return surface;
    }

    if (messageType === 'deleteSurface') {
      this.stopTimersForSurface(surfaceId);
      this.surfaces.delete(surfaceId);
      return null;
    }

    return surface;
  }

  /**
   * Stream a sequence of A2UI frames with natural progressive visual cadence
   * so the user sees the interface assemble frame by frame.
   */
  async streamFrames(frames, onProgress, delayMs = 95) {
    let lastSurface = null;
    for (let i = 0; i < frames.length; i++) {
      lastSurface = this.applyFrame(frames[i], { record: true });
      onProgress?.(lastSurface, frames[i], i, frames.length);
      if (delayMs > 0 && i < frames.length - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return lastSurface;
  }

  stopTimersForSurface(surfaceId) {
    for (const [key, timer] of this.timers.entries()) {
      if (key.startsWith(`${surfaceId}:`)) {
        clearInterval(timer.interval);
        this.timers.delete(key);
      }
    }
  }

  exportSurfaceBundle(surfaceId) {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) return null;
    return [
      this.createEnvelope('createSurface', surface.id, {
        '@catalogId': surface.catalogId,
        title: surface.title,
        subtitle: surface.subtitle,
        intent: surface.intent,
        ephemeral: surface.ephemeral,
        memoryCitations: surface.memoryCitations,
        engineSource: surface.engineSource,
      }),
      this.createEnvelope('updateDataModel', surface.id, {
        data: surface.dataModel,
      }),
      this.createEnvelope('updateComponents', surface.id, {
        mode: 'replace',
        components: surface.components,
      }),
    ];
  }

  renderSurface(surfaceId, containerEl) {
    const surface = this.surfaces.get(surfaceId);
    if (!surface || !containerEl) return;

    recomputeDerivedData(surface);

    const htmlParts = [];
    for (const comp of surface.components) {
      htmlParts.push(this.renderComponent(surface, comp));
    }

    containerEl.innerHTML = `<div class="a2ui-surface-grid" data-surface-id="${escapeHtml(surface.id)}">${htmlParts.join('')}</div>`;
    this.bindSurfaceEvents(surface, containerEl);
  }

  renderComponent(surface, comp) {
    const { id, componentType, props = {}, span = 'full' } = comp;
    const data = surface.dataModel;
    const spanClass = span === 'half' ? 'a2ui-span-half' : 'a2ui-span-full';
    const wrap = (inner, extraClass = '') =>
      `<section class="a2ui-block ${spanClass} ${extraClass}" data-comp-id="${escapeHtml(id)}" data-comp-type="${escapeHtml(componentType)}">${inner}</section>`;

    switch (componentType) {
      case 'HeroHeader': {
        const title = props.title || surface.title;
        const desc = props.description || surface.subtitle || '';
        const engineLabel =
          surface.engineSource === 'webllm'
            ? 'WebGPU 大模型'
            : surface.engineSource === 'api'
              ? '外接大模型'
              : surface.engineSource === 'chrome-ai'
                ? 'Chrome 内置 AI'
                : '即时生成';
        return wrap(`
          <div class="a2ui-hero">
            <div class="a2ui-hero-top">
              <h1 class="a2ui-hero-title">${escapeHtml(title)}</h1>
              <span class="a2ui-version-pill tabular">v${surface.version} · ${escapeHtml(engineLabel)}</span>
            </div>
            ${desc ? `<p class="a2ui-hero-desc">${escapeHtml(desc)}</p>` : ''}
          </div>
        `, 'a2ui-block-hero');
      }

      case 'MemoryCitations': {
        const citations = surface.memoryCitations || [];
        if (!citations.length) return '';
        const preview = citations[0]?.summary || '';
        return wrap(`
          <details class="a2ui-mem-disclosure">
            <summary class="a2ui-mem-summary">
              <span class="dot-active"></span>
              <span class="mem-summary-lead">已参考 <strong>${citations.length}</strong> 条最新记忆</span>
              <span class="mem-summary-preview">${escapeHtml(preview)}</span>
              <span class="mem-summary-toggle">查看出处 ▾</span>
            </summary>
            <div class="a2ui-citations-list">
              ${citations.map((c) => `
                <button type="button" class="a2ui-citation-chip" data-action="inspectMemory" data-memory-id="${escapeHtml(c.id || '')}" title="点击在记忆图谱中定位此事实">
                  <span class="dot-active"></span>
                  <span class="citation-text">${escapeHtml(c.summary)}</span>
                  <span class="citation-score tabular">${c.score != null ? `${Math.round(c.score * 100)}%` : '有效'}</span>
                </button>
              `).join('')}
            </div>
          </details>
        `, 'a2ui-block-disclosure');
      }

      case 'KpiStrip': {
        const items = Array.isArray(props.items) ? props.items : [];
        return wrap(`
          <div class="a2ui-kpi-strip" style="--kpi-cols:${Math.min(4, Math.max(2, items.length))}">
            ${items.map((item) => {
              const rawVal = item['@path'] ? getByPointer(data, item['@path']) : item.value;
              const formatted = formatKpiValue(rawVal, item.format, item.unit);
              const alertVal = item.alertPath ? Boolean(getByPointer(data, item.alertPath)) : false;
              return `
                <div class="a2ui-kpi-card ${alertVal ? 'is-alert' : ''} ${item.emphasis ? 'is-emphasis' : ''}">
                  <div class="a2ui-kpi-label">${escapeHtml(item.label)}</div>
                  <div class="a2ui-kpi-value tabular">${escapeHtml(formatted)}</div>
                  ${item.hint ? `<div class="a2ui-kpi-hint">${escapeHtml(item.hint)}</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        `, 'a2ui-block-transparent');
      }

      case 'SliderControl': {
        const pointer = props['@path'] || '/value';
        const val = Number(getByPointer(data, pointer) ?? props.defaultValue ?? 50);
        const min = Number(props.min ?? 0);
        const max = Number(props.max ?? 100);
        const step = Number(props.step ?? 1);
        const unit = props.unit || '';
        const prefix = props.prefix || '';
        const warnAbove = props.warnAbove != null ? Number(props.warnAbove) : null;
        const isWarn = warnAbove !== null && val > warnAbove;
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '动态参数控制')}</h3>
              ${props.description ? `<p class="a2ui-card-sub">${escapeHtml(props.description)}</p>` : ''}
            </div>
            <div class="a2ui-slider-readout tabular ${isWarn ? 'is-alert' : ''}">${escapeHtml(prefix)}${val.toLocaleString('zh-CN')}${escapeHtml(unit)}</div>
          </div>
          <div class="a2ui-slider-wrap">
            <input
              type="range"
              class="a2ui-range"
              data-bind-path="${escapeHtml(pointer)}"
              min="${min}"
              max="${max}"
              step="${step}"
              value="${val}"
            />
            <div class="a2ui-slider-bounds tabular">
              <span>${escapeHtml(prefix)}${min.toLocaleString('zh-CN')}${escapeHtml(unit)}</span>
              <span>${escapeHtml(prefix)}${max.toLocaleString('zh-CN')}${escapeHtml(unit)}</span>
            </div>
          </div>
        `);
      }

      case 'DecisionMatrix': {
        const criteria = Array.isArray(data.criteria) ? data.criteria : [];
        const options = Array.isArray(data.options) ? data.options : [];
        const bestName = data.derived?.winnerName;
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '多维加权决策矩阵')}</h3>
              <p class="a2ui-card-sub">拖动权重滑块或微调单项评分，总分与推荐结论实时重算</p>
            </div>
            <span class="a2ui-pill-accent">首选：${escapeHtml(bestName || '—')}</span>
          </div>
          <div class="a2ui-weights-grid">
            ${criteria.map((c, idx) => `
              <label class="a2ui-weight-item">
                <div class="a2ui-weight-row">
                  <span>${escapeHtml(c.label)}</span>
                  <strong class="tabular">${Math.round(Number(c.weight || 0))}%</strong>
                </div>
                <input
                  type="range"
                  class="a2ui-range"
                  data-bind-path="/criteria/${idx}/weight"
                  min="0"
                  max="100"
                  step="5"
                  value="${Number(c.weight || 0)}"
                />
              </label>
            `).join('')}
          </div>
          <div class="a2ui-table-scroll">
            <table class="a2ui-matrix-table">
              <thead>
                <tr>
                  <th>候选方案</th>
                  ${criteria.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}
                  <th class="num-col">参考价</th>
                  <th class="num-col">加权总分</th>
                </tr>
              </thead>
              <tbody>
                ${options.map((opt, optIdx) => `
                  <tr class="${opt.name === bestName ? 'is-winner' : ''} ${opt.overBudget ? 'is-over-budget' : ''}">
                    <td>
                      <div class="opt-name-cell">
                        <strong>${escapeHtml(opt.name)}</strong>
                        ${opt.overBudget ? '<span class="badge-danger">超预算</span>' : (opt.name === bestName ? '<span class="badge-win">最优解</span>' : '')}
                      </div>
                      ${opt.note ? `<div class="opt-note">${escapeHtml(opt.note)}</div>` : ''}
                    </td>
                    ${criteria.map((c) => `
                      <td class="num-col">
                        <input
                          type="number"
                          class="a2ui-cell-input tabular"
                          min="0"
                          max="100"
                          value="${Number(opt.scores?.[c.id] ?? 0)}"
                          data-bind-path="/options/${optIdx}/scores/${escapeHtml(c.id)}"
                        />
                      </td>
                    `).join('')}
                    <td class="num-col tabular">${typeof opt.price === 'number' ? `¥${opt.price.toLocaleString('zh-CN')}` : escapeHtml(opt.priceLabel || '—')}</td>
                    <td class="num-col tabular score-cell">${Number(opt.computedScore ?? 0).toFixed(1)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `);
      }

      case 'BarChart': {
        const bars = props['@path'] ? getByPointer(data, props['@path']) : (props.bars || []);
        const list = Array.isArray(bars) ? bars : [];
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '动态对比图')}</h3>
              ${props.subtitle ? `<p class="a2ui-card-sub">${escapeHtml(props.subtitle)}</p>` : ''}
            </div>
          </div>
          <div class="a2ui-bar-chart">
            ${list.map((b) => {
              const max = Number(b.max || 100) || 100;
              const pct = Math.max(2, Math.min(100, Math.round((Number(b.value || 0) / max) * 100)));
              return `
                <div class="a2ui-bar-row">
                  <div class="a2ui-bar-meta">
                    <span class="a2ui-bar-label">${escapeHtml(b.label)}</span>
                    <span class="a2ui-bar-val tabular">
                      ${b.meta ? `<span class="muted">${escapeHtml(b.meta)} · </span>` : ''}
                      <strong>${typeof b.value === 'number' ? (b.value % 1 === 0 ? b.value.toLocaleString('zh-CN') : b.value.toFixed(1)) : escapeHtml(b.value)}</strong>
                    </span>
                  </div>
                  <div class="a2ui-bar-track">
                    <div class="a2ui-bar-fill ${b.highlight ? 'is-highlight' : ''} ${b.alert ? 'is-alert' : ''}" style="width:${pct}%"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `);
      }

      case 'RadarChart': {
        const criteria = Array.isArray(data.criteria) ? data.criteria : [];
        const options = Array.isArray(data.options) ? data.options : [];
        if (criteria.length < 3 || !options.length) {
          return wrap(`<div class="a2ui-empty-hint">雷达图至少需要 3 个评估维度。</div>`);
        }
        const cx = 150;
        const cy = 136;
        const rMax = 92;
        const n = criteria.length;
        const colors = ['#2155CD', '#16794F', '#C26D1F', '#7C3AED'];
        const angleFor = (i) => (Math.PI * 2 * i) / n - Math.PI / 2;
        const pt = (i, ratio) => {
          const a = angleFor(i);
          return [cx + Math.cos(a) * rMax * ratio, cy + Math.sin(a) * rMax * ratio];
        };
        const rings = [0.25, 0.5, 0.75, 1].map((ratio) => {
          const pts = criteria.map((_, i) => pt(i, ratio).map((v) => v.toFixed(1)).join(',')).join(' ');
          return `<polygon points="${pts}" class="radar-ring" />`;
        }).join('');
        const axes = criteria.map((c, i) => {
          const [x2, y2] = pt(i, 1);
          const [lx, ly] = pt(i, 1.19);
          return `
            <line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="radar-axis" />
            <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" class="radar-label">${escapeHtml(c.label)}</text>
          `;
        }).join('');
        const polys = options.slice(0, 4).map((opt, idx) => {
          const pts = criteria.map((c, i) => {
            const val = Math.max(0, Math.min(100, Number(opt.scores?.[c.id] ?? 0))) / 100;
            return pt(i, val).map((v) => v.toFixed(1)).join(',');
          }).join(' ');
          const col = colors[idx % colors.length];
          return `<polygon points="${pts}" fill="${col}" fill-opacity="0.14" stroke="${col}" stroke-width="2" />`;
        }).join('');
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '多维能力雷达图')}</h3>
              <p class="a2ui-card-sub">随矩阵分数实时联动重绘</p>
            </div>
          </div>
          <div class="a2ui-radar-layout">
            <svg viewBox="0 0 300 272" class="a2ui-radar-svg" role="img" aria-label="多维能力雷达图">
              ${rings}
              ${axes}
              ${polys}
            </svg>
            <div class="a2ui-radar-legend">
              ${options.slice(0, 4).map((opt, idx) => `
                <div class="legend-item">
                  <span class="legend-swatch" style="background:${colors[idx % colors.length]}"></span>
                  <span>${escapeHtml(opt.name)}</span>
                  <strong class="tabular">${Number(opt.computedScore ?? 0).toFixed(1)}</strong>
                </div>
              `).join('')}
            </div>
          </div>
        `);
      }

      case 'BudgetAllocator': {
        const items = Array.isArray(data.budgetItems) ? data.budgetItems : [];
        const cap = Number(data.budgetCap ?? 5000);
        const allocated = Number(data.derived?.allocated ?? 0);
        const remaining = Number(data.derived?.remaining ?? cap);
        const over = remaining < 0;
        const pct = Math.min(100, Math.round((allocated / Math.max(cap, 1)) * 100));
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '动态预算分配器')}</h3>
              <p class="a2ui-card-sub">拖动分项预算，超额即触发红线预警</p>
            </div>
            <span class="tabular ${over ? 'badge-danger' : 'badge-win'}">
              ${over ? `超支 ¥${Math.abs(remaining).toLocaleString('zh-CN')}` : `余量 ¥${remaining.toLocaleString('zh-CN')}`}
            </span>
          </div>
          <div class="a2ui-budget-meter">
            <div class="a2ui-budget-fill ${over ? 'is-alert' : ''}" style="width:${pct}%"></div>
          </div>
          <div class="a2ui-budget-list">
            ${items.map((item, idx) => `
              <div class="a2ui-budget-row">
                <div class="a2ui-budget-row-top">
                  <span>${escapeHtml(item.label)} <small class="muted">${escapeHtml(item.note || '')}</small></span>
                  <strong class="tabular">¥${Number(item.amount || 0).toLocaleString('zh-CN')}</strong>
                </div>
                <input
                  type="range"
                  class="a2ui-range"
                  data-bind-path="/budgetItems/${idx}/amount"
                  min="0"
                  max="${Math.max(cap, Number(item.max || cap))}"
                  step="${Number(item.step || 100)}"
                  value="${Number(item.amount || 0)}"
                />
              </div>
            `).join('')}
          </div>
        `);
      }

      case 'Checklist': {
        const tasks = Array.isArray(data.tasks) ? data.tasks : [];
        const done = data.derived?.tasksDone ?? 0;
        const pct = data.derived?.tasksPct ?? 0;
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '可执行清单')}</h3>
              <p class="a2ui-card-sub">点击勾选实时更新完成度，也可直接追加新项</p>
            </div>
            <span class="a2ui-pill-neutral tabular">${done}/${tasks.length} (${pct}%)</span>
          </div>
          <div class="a2ui-progress-thin"><div style="width:${pct}%"></div></div>
          <div class="a2ui-checklist">
            ${tasks.map((t, idx) => `
              <label class="a2ui-check-item ${t.done ? 'is-done' : ''}">
                <input type="checkbox" data-bind-checkbox="/tasks/${idx}/done" ${t.done ? 'checked' : ''} />
                <span class="check-body">
                  <span class="check-title">${escapeHtml(t.title)}</span>
                  ${t.detail ? `<span class="check-detail">${escapeHtml(t.detail)}</span>` : ''}
                </span>
                ${t.minutes ? `<span class="check-meta tabular">${t.minutes}m</span>` : ''}
                ${t.priority ? `<span class="priority-pill p-${escapeHtml(t.priority)}">${t.priority === 'high' ? '高优' : t.priority === 'medium' ? '常规' : '可选'}</span>` : ''}
              </label>
            `).join('')}
          </div>
          <form class="a2ui-inline-add" data-inline-add="task">
            <input type="text" name="title" placeholder="追加一条新行动项，回车即刻写入 Surface…" autocomplete="off" />
            <button type="submit" class="btn-subtle">追加</button>
          </form>
        `);
      }

      case 'Timeline': {
        const milestones = Array.isArray(data.milestones) ? data.milestones : [];
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '阶段里程碑时间轴')}</h3>
              <p class="a2ui-card-sub">点击节点状态胶囊可在「待开始 → 进行中 → 已完成」之间流转</p>
            </div>
            <span class="a2ui-pill-neutral tabular">${data.derived?.milestonePct ?? 0}% 完成</span>
          </div>
          <div class="a2ui-timeline">
            ${milestones.map((m, idx) => `
              <div class="a2ui-tl-item status-${escapeHtml(m.status || 'pending')}">
                <div class="tl-rail"><span class="tl-dot"></span></div>
                <div class="tl-content">
                  <div class="tl-top">
                    <span class="tl-phase tabular">${escapeHtml(m.window || `阶段 ${idx + 1}`)}</span>
                    <strong class="tl-title">${escapeHtml(m.title)}</strong>
                    ${m.risk === 'high' ? '<span class="badge-danger">高风险</span>' : m.risk === 'medium' ? '<span class="badge-warn">需留意</span>' : ''}
                    <button type="button" class="tl-status-btn" data-cycle-milestone="${idx}">
                      ${m.status === 'done' ? '已完成' : m.status === 'active' ? '进行中' : '待开始'}
                    </button>
                  </div>
                  ${m.deliverable ? `<p class="tl-desc">交付物：${escapeHtml(m.deliverable)}</p>` : ''}
                  ${m.mitigation ? `<p class="tl-risk">兜底策略：${escapeHtml(m.mitigation)}</p>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        `);
      }

      case 'FocusTimer': {
        const focus = data.focus || { workMinutes: 30, breakMinutes: 5, rounds: 3, currentRound: 1, phase: 'work', remainingSec: 1800, running: false };
        const secs = Math.max(0, Number(focus.remainingSec ?? focus.workMinutes * 60));
        const mm = String(Math.floor(secs / 60)).padStart(2, '0');
        const ss = String(secs % 60).padStart(2, '0');
        const totalPhaseSec = (focus.phase === 'break' ? focus.breakMinutes : focus.workMinutes) * 60 || 1;
        const progress = Math.min(100, Math.max(0, ((totalPhaseSec - secs) / totalPhaseSec) * 100));
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '实时专注节拍器')}</h3>
              <p class="a2ui-card-sub">当前轮次：第 ${focus.currentRound || 1} / ${focus.rounds || 3} 轮 · ${focus.phase === 'break' ? '短暂休整' : '深度专注'}</p>
            </div>
            <span class="a2ui-pill-accent tabular">${focus.workMinutes}m / ${focus.breakMinutes}m</span>
          </div>
          <div class="a2ui-timer-face">
            <div class="a2ui-timer-clock tabular" data-timer-display="${escapeHtml(id)}">${mm}:${ss}</div>
            <div class="a2ui-timer-ring-bar"><div style="width:${progress.toFixed(1)}%"></div></div>
            <div class="a2ui-timer-controls">
              <button type="button" class="btn-primary" data-timer-action="toggle">${focus.running ? '暂停计时' : '开始专注'}</button>
              <button type="button" class="btn-subtle" data-timer-action="reset">重置本轮</button>
              <button type="button" class="btn-subtle" data-timer-action="switchPhase">切换专注/休息</button>
            </div>
          </div>
        `);
      }

      case 'ComparisonCards': {
        const cards = props['@path'] ? getByPointer(data, props['@path']) : (props.cards || []);
        const list = Array.isArray(cards) ? cards : [];
        return wrap(`
          <div class="a2ui-card-head">
            <div>
              <h3 class="a2ui-card-title">${escapeHtml(props.title || '方案深度速览')}</h3>
            </div>
          </div>
          <div class="a2ui-comp-cards">
            ${list.map((card) => `
              <div class="a2ui-mini-card ${card.overBudget ? 'is-alert' : ''}">
                <div class="mini-card-head">
                  <strong>${escapeHtml(card.name || card.title)}</strong>
                  ${card.computedScore != null ? `<span class="tabular score-pill">${Number(card.computedScore).toFixed(1)} 分</span>` : (card.badge ? `<span class="a2ui-tag">${escapeHtml(card.badge)}</span>` : '')}
                </div>
                ${card.summary || card.note ? `<p class="mini-card-text">${escapeHtml(card.summary || card.note)}</p>` : ''}
                ${Array.isArray(card.pros) && card.pros.length ? `
                  <ul class="mini-card-list is-pros">
                    ${card.pros.map((p) => `<li>＋ ${escapeHtml(p)}</li>`).join('')}
                  </ul>
                ` : ''}
                ${Array.isArray(card.cons) && card.cons.length ? `
                  <ul class="mini-card-list is-cons">
                    ${card.cons.map((c) => `<li>－ ${escapeHtml(c)}</li>`).join('')}
                  </ul>
                ` : ''}
              </div>
            `).join('')}
          </div>
        `);
      }

      case 'Callout': {
        const tone = props.tone || 'info';
        const body = props['@path'] ? getByPointer(data, props['@path']) : props.text;
        return wrap(`
          <div class="a2ui-callout tone-${escapeHtml(tone)}">
            ${props.title ? `<div class="callout-title">${escapeHtml(props.title)}</div>` : ''}
            <p class="callout-body">${escapeHtml(body || '')}</p>
          </div>
        `, 'a2ui-block-transparent');
      }

      case 'ActionBar': {
        const actions = Array.isArray(props.actions) ? props.actions : [];
        return wrap(`
          <div class="a2ui-action-bar">
            ${actions.map((act) => `
              <button
                type="button"
                class="${act.primary ? 'btn-primary' : 'btn-subtle'}"
                data-surface-action="${escapeHtml(act.action)}"
                data-action-payload="${escapeHtml(JSON.stringify(act.payload || {}))}"
              >${escapeHtml(act.label)}</button>
            `).join('')}
          </div>
        `, 'a2ui-block-transparent');
      }

      default:
        return wrap(`<div class="a2ui-empty-hint">未注册组件类型：${escapeHtml(componentType)}</div>`);
    }
  }

  bindSurfaceEvents(surface, containerEl) {
    // 1. Sliders & number inputs
    containerEl.querySelectorAll('[data-bind-path]').forEach((input) => {
      const handler = (ev) => {
        const pointer = ev.target.dataset.bindPath;
        const num = Number(ev.target.value);
        const val = Number.isNaN(num) ? ev.target.value : num;
        setByPointer(surface.dataModel, pointer, val);
        // Sync focus timer if work/break duration changed
        if (pointer === '/focus/workMinutes' && surface.dataModel.focus && !surface.dataModel.focus.running) {
          surface.dataModel.focus.remainingSec = val * 60;
        }
        recomputeDerivedData(surface);
        this.onWireFrame?.(
          this.createEnvelope('updateDataModel', surface.id, { pointer, value: val, origin: 'user_direct_manipulation' })
        );
        this.onDataChange?.(surface, pointer, val);
        // Re-render smoothly while preserving focus on number inputs
        if (ev.type === 'change' || ev.target.type === 'range') {
          this.renderSurface(surface.id, containerEl);
        }
      };
      if (input.type === 'range') {
        input.addEventListener('input', handler);
      } else {
        input.addEventListener('change', handler);
      }
    });

    // 2. Checkboxes
    containerEl.querySelectorAll('[data-bind-checkbox]').forEach((cb) => {
      cb.addEventListener('change', (ev) => {
        const pointer = ev.target.dataset.bindCheckbox;
        const val = Boolean(ev.target.checked);
        setByPointer(surface.dataModel, pointer, val);
        recomputeDerivedData(surface);
        this.onWireFrame?.(
          this.createEnvelope('updateDataModel', surface.id, { pointer, value: val, origin: 'user_direct_manipulation' })
        );
        this.onDataChange?.(surface, pointer, val);
        this.renderSurface(surface.id, containerEl);
      });
    });

    // 3. Inline task add
    containerEl.querySelectorAll('[data-inline-add="task"]').forEach((form) => {
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const input = form.querySelector('input[name="title"]');
        const title = input?.value?.trim();
        if (!title) return;
        if (!Array.isArray(surface.dataModel.tasks)) surface.dataModel.tasks = [];
        surface.dataModel.tasks.push({
          id: `t_${Date.now()}`,
          title,
          done: false,
          minutes: 20,
          priority: 'medium',
        });
        recomputeDerivedData(surface);
        this.onWireFrame?.(
          this.createEnvelope('updateDataModel', surface.id, { pointer: '/tasks', value: surface.dataModel.tasks })
        );
        this.onDataChange?.(surface, '/tasks', surface.dataModel.tasks);
        this.renderSurface(surface.id, containerEl);
      });
    });

    // 4. Milestone status cycle
    containerEl.querySelectorAll('[data-cycle-milestone]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.cycleMilestone);
        const item = surface.dataModel.milestones?.[idx];
        if (!item) return;
        const next = item.status === 'pending' ? 'active' : item.status === 'active' ? 'done' : 'pending';
        item.status = next;
        recomputeDerivedData(surface);
        this.onWireFrame?.(
          this.createEnvelope('updateDataModel', surface.id, { pointer: `/milestones/${idx}/status`, value: next })
        );
        this.onDataChange?.(surface, `/milestones/${idx}/status`, next);
        this.renderSurface(surface.id, containerEl);
      });
    });

    // 5. FocusTimer controls
    containerEl.querySelectorAll('[data-timer-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.dataset.timerAction;
        const focus = surface.dataModel.focus;
        if (!focus) return;
        const key = `${surface.id}:focus`;
        if (action === 'toggle') {
          if (focus.running) {
            focus.running = false;
            const existing = this.timers.get(key);
            if (existing) clearInterval(existing.interval);
            this.timers.delete(key);
          } else {
            focus.running = true;
            const interval = setInterval(() => {
              if (!this.surfaces.has(surface.id)) {
                clearInterval(interval);
                this.timers.delete(key);
                return;
              }
              if (focus.remainingSec > 0) {
                focus.remainingSec -= 1;
              } else {
                // Auto switch phase
                if (focus.phase === 'work') {
                  focus.phase = 'break';
                  focus.remainingSec = (focus.breakMinutes || 5) * 60;
                } else {
                  focus.phase = 'work';
                  focus.currentRound = Math.min((focus.rounds || 3), (focus.currentRound || 1) + 1);
                  focus.remainingSec = (focus.workMinutes || 30) * 60;
                }
              }
              const clockEl = containerEl.querySelector('[data-timer-display]');
              if (clockEl) {
                const mm = String(Math.floor(focus.remainingSec / 60)).padStart(2, '0');
                const ss = String(focus.remainingSec % 60).padStart(2, '0');
                clockEl.textContent = `${mm}:${ss}`;
              }
            }, 1000);
            this.timers.set(key, { interval });
          }
        } else if (action === 'reset') {
          focus.running = false;
          const existing = this.timers.get(key);
          if (existing) clearInterval(existing.interval);
          this.timers.delete(key);
          focus.remainingSec = (focus.phase === 'break' ? focus.breakMinutes : focus.workMinutes) * 60;
        } else if (action === 'switchPhase') {
          focus.phase = focus.phase === 'work' ? 'break' : 'work';
          focus.remainingSec = (focus.phase === 'break' ? focus.breakMinutes : focus.workMinutes) * 60;
        }
        this.onDataChange?.(surface, '/focus', focus);
        this.renderSurface(surface.id, containerEl);
      });
    });

    // 6. Citation click & Surface action buttons
    containerEl.querySelectorAll('[data-action="inspectMemory"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.onAction?.('inspectMemory', { surfaceId: surface.id, memoryId: btn.dataset.memoryId });
      });
    });

    containerEl.querySelectorAll('[data-surface-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        let payload = {};
        try {
          payload = JSON.parse(btn.dataset.actionPayload || '{}');
        } catch {
          payload = {};
        }
        this.onAction?.(btn.dataset.surfaceAction, { surfaceId: surface.id, ...payload });
      });
    });
  }
}

function formatKpiValue(val, format, unit = '') {
  if (val === undefined || val === null || val === '') return '—';
  if (format === 'currency' && typeof val === 'number') {
    return `¥${val.toLocaleString('zh-CN')}`;
  }
  if (format === 'percent' && typeof val === 'number') {
    return `${val}%`;
  }
  if (format === 'score' && typeof val === 'number') {
    return `${val.toFixed(1)}${unit || ' 分'}`;
  }
  if (typeof val === 'number') {
    return `${val.toLocaleString('zh-CN')}${unit}`;
  }
  return `${val}${unit}`;
}
