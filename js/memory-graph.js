/**
 * Bi-Temporal Agentic Memory Graph (Graphiti / WorldMM inspired)
 *
 * Every fact edge records two timelines:
 *  - Valid time: validFrom .. validUntil (when true in reality)
 *  - Ingestion time: ingestedAt (when the agent learned it)
 *
 * When a contradicting fact arrives for the same (subject, scope, predicateKey),
 * the old edge is never deleted: it is retired (`status = 'superseded'`,
 * `validUntil = newFact.validFrom`, `supersededBy = newFact.id`), enabling
 * faithful time-travel queries and conflict-free grounding.
 */

export const ENTITY_TYPES = {
  self: { label: '主体', color: '#2155CD' },
  project: { label: '项目', color: '#16794F' },
  tool: { label: '技术/工具', color: '#0E7490' },
  hardware: { label: '硬件', color: '#7C3AED' },
  preference: { label: '偏好/约束', color: '#C26D1F' },
  goal: { label: '目标', color: '#BE185D' },
};

const PREDICATE_GROUPS = [
  { key: 'workflow_compositing', match: ['合成', '后期', '剪辑', 'AE', 'After Effects', 'DaVinci', 'Premiere'] },
  { key: 'ai_runtime', match: ['大模型', '模型', '推理', 'WebGPU', '本地运行', 'API', '云端'] },
  { key: 'hardware_gpu', match: ['显卡', 'GPU', '显存', 'RTX', '升级', '设备', '电脑'] },
  { key: 'budget_limit', match: ['预算', '上限', '花费', '价格', '封顶'] },
  { key: 'focus_habit', match: ['番茄', '专注', '作息', '工作流', '节拍', '早起', '熬夜'] },
  { key: 'learning_focus', match: ['学习', '主攻', '研究', '方向', '专注做'] },
];

export function normalizePredicateKey(predicate, objectLabel = '') {
  const combined = `${predicate} ${objectLabel}`;
  if (/预算|budget/i.test(combined)) return 'budget_limit';
  for (const group of PREDICATE_GROUPS) {
    if (group.match.some((kw) => combined.includes(kw))) {
      return group.key;
    }
  }
  return String(predicate || '关联').trim().toLowerCase().replace(/\s+/g, '_');
}

export const SCOPE_LABELS = {
  hardware: '硬件', travel: '旅行', study: '学习', home: '居家', daily: '生活',
  focus: '专注', editing: '后期', ai: 'AI', unspecified: '未指定',
};

const domains = [
  ['hardware', /硬件|电脑|主机|显卡|显存|笔记本|配件|外设|装机|算力|RTX|GPU|hardware/i],
  ['travel', /旅行|旅游|行程|出游|出行|机票|酒店|秋游|度假|三亚|日本|云南|travel/i],
  ['study', /学费|报班|课程|教材|学习预算|培训费/],
  ['home', /装修|家具|房租|家装/],
  ['daily', /生活费|生活预算|餐费|餐饮|日常开销/],
];

export function budgetScope(text) {
  const matches = domains.filter(([, re]) => re.test(text));
  return matches.length === 1 ? matches[0][0] : 'unspecified';
}

function scopeOf(key, text) {
  if (key === 'budget_limit') return budgetScope(text);
  return ({ focus_habit: 'focus', workflow_compositing: 'editing', ai_runtime: 'ai',
    hardware_gpu: 'hardware', current_device: 'hardware', hardware_eval: 'hardware' })[key] || 'unspecified';
}

// Prefer currency/limit cues over unrelated model numbers and dates.
export function budgetAmount(text) {
  const s = String(text).replace(/(\d)[,，](?=\d{3}(?!\d))/g, '$1')
    .replace(/\d+(?:\.\d+)?\s*(?:年|月|日|天|小时|分钟|GB|TB|MB|%)/gi, ' ');
  const update = /预算|上限|红线|budget/i.test(s) &&
    s.match(/(?:调到|改成|改为|调整为|调整到|提高到|降到|改至|下调至|设为)\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*(万)?/i);
  const amount = update || s.match(/(?:预算(?:上限|红线)?|上限|红线|封顶|控制在|不超过|花销|花费|分配|budget)\s*(?:是|为|约|大概|大约|到|至|[:：])?\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*(万)?/i)
    || s.match(/[¥￥]\s*(\d+(?:\.\d+)?)\s*(万)?/) || s.match(/(\d+(?:\.\d+)?)\s*(万)?\s*(?:元|块|rmb|cny)/i);
  if (!amount) return null;
  const value = Math.round(Number(amount[1]) * (amount[2] ? 1000000 : 100)) / 100;
  return Number.isFinite(value) && value <= Number.MAX_SAFE_INTEGER ? value : null;
}

function slotValue(key, text) {
  if (key === 'budget_limit') return budgetAmount(text);
  if (key === 'focus_habit') return Number(String(text).match(/(\d{1,3})\s*分钟/)?.[1]) || null;
  return null;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Fallback lexical bigram + char-trigram similarity when WebGPU BGE neural embeddings
 * have not been loaded yet. Explicitly tagged as `lexical_fallback` in telemetry.
 */
export function lexicalSimilarity(query, text) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
  const q = norm(query);
  const t = norm(text);
  if (!q || !t) return 0;

  const grams = (str) => {
    const set = new Set();
    for (let i = 0; i < str.length; i++) {
      set.add(str[i]);
      if (i + 1 < str.length) set.add(str.slice(i, i + 2));
      if (i + 2 < str.length) set.add(str.slice(i, i + 3));
    }
    return set;
  };
  const gq = grams(q);
  const gt = grams(t);
  let overlap = 0;
  for (const g of gq) {
    if (gt.has(g)) overlap += g.length >= 2 ? 1.8 : 0.6;
  }
  const denom = Math.max(1, Math.sqrt(gq.size * gt.size) * 1.35);
  return Math.min(0.96, overlap / denom);
}

export function createSeedMemoryState() {
  const entities = [
    { id: 'ent_me', label: '我（个人认知核心）', type: 'self', createdAt: '2026-10-01' },
    { id: 'ent_gpu4060', label: 'RTX 4060 Laptop (8GB)', type: 'hardware', createdAt: '2026-10-02' },
    { id: 'ent_gpu5070', label: 'RTX 5070 Ti 桌面升级方案', type: 'hardware', createdAt: '2026-12-18' },
    { id: 'ent_blender', label: 'Blender 3D 短片流程', type: 'project', createdAt: '2026-10-08' },
    { id: 'ent_pr_old', label: '纯网页时间线后期', type: 'tool', createdAt: '2026-10-12' },
    { id: 'ent_ae2027', label: 'After Effects 2027 MCP 合成', type: 'tool', createdAt: '2026-11-24' },
    { id: 'ent_cloud_ai', label: '纯云端 SaaS 聊天工具', type: 'tool', createdAt: '2026-10-05' },
    { id: 'ent_local_ai', label: '端侧 WebGPU 隐私优先架构', type: 'preference', createdAt: '2026-12-06' },
    { id: 'ent_budget_old', label: '硬件升级预算 ¥4,000', type: 'preference', createdAt: '2026-10-20' },
    { id: 'ent_budget_new', label: '硬件升级预算上限 ¥6,500', type: 'preference', createdAt: '2026-12-19' },
    { id: 'ent_focus_old', label: '25 分钟传统番茄钟', type: 'preference', createdAt: '2026-10-15' },
    { id: 'ent_focus_new', label: '40 分钟深潜 + 8 分钟复盘节拍', type: 'preference', createdAt: '2026-12-10' },
    { id: 'ent_goal_2027', label: '打造可塑个人 AI 工作台', type: 'goal', createdAt: '2026-12-22' },
  ];

  const edges = [
    {
      id: 'mem_1',
      source: 'ent_me',
      target: 'ent_gpu4060',
      predicate: '主力算力设备',
      predicateKey: 'current_device',
      summary: '当前主力设备为 RTX 4060 Laptop（8GB 显存，原生支持 WebGPU F16）',
      validFrom: '2026-10-02',
      validUntil: null,
      ingestedAt: '2026-10-02T09:15:00+08:00',
      status: 'active',
      confidence: 0.98,
      episode: '硬件初始化探测：确认 RTX 4060 Laptop 8188 MiB VRAM。',
      embedding: null,
    },
    {
      id: 'mem_2',
      source: 'ent_me',
      target: 'ent_cloud_ai',
      predicate: '默认 AI 运行方式',
      predicateKey: 'ai_runtime',
      summary: '早期主要依赖纯云端 SaaS 对话框完成文本问答',
      validFrom: '2026-10-05',
      validUntil: '2026-12-06',
      ingestedAt: '2026-10-05T14:20:00+08:00',
      status: 'superseded',
      supersededBy: 'mem_7',
      confidence: 0.85,
      episode: '十月工作流记录：重度依赖云端聊天窗口，复制粘贴繁琐。',
      embedding: null,
    },
    {
      id: 'mem_3',
      source: 'ent_me',
      target: 'ent_blender',
      predicate: '正在推进创作',
      predicateKey: 'active_project_3d',
      summary: '持续推进 Blender 3D 动作短片与风格化镜头制作',
      validFrom: '2026-10-08',
      validUntil: null,
      ingestedAt: '2026-10-08T18:00:00+08:00',
      status: 'active',
      confidence: 0.95,
      episode: '建立动画制作流程：先出分镜与小样，再进高精渲染。',
      embedding: null,
    },
    {
      id: 'mem_4',
      source: 'ent_blender',
      target: 'ent_pr_old',
      predicate: '后期合成路线',
      predicateKey: 'workflow_compositing',
      summary: '十月曾用纯网页时间线做轻量短片后期合成',
      validFrom: '2026-10-12',
      validUntil: '2026-11-24',
      ingestedAt: '2026-10-12T20:10:00+08:00',
      status: 'superseded',
      supersededBy: 'mem_6',
      confidence: 0.88,
      episode: '早期短片尝试纯网页时间线，复杂分层光效受限。',
      embedding: null,
    },
    {
      id: 'mem_5',
      source: 'ent_me',
      target: 'ent_focus_old',
      predicate: '专注节拍偏好',
      predicateKey: 'focus_habit',
      summary: '曾经使用 25 分钟标准番茄钟，但写代码和调镜头时常被打断',
      validFrom: '2026-10-15',
      validUntil: '2026-12-10',
      ingestedAt: '2026-10-15T11:30:00+08:00',
      status: 'superseded',
      supersededBy: 'mem_8',
      confidence: 0.84,
      episode: '复盘发现 25 分钟刚进入心流就响铃，效率反而下降。',
      embedding: null,
    },
    {
      id: 'mem_5b',
      source: 'ent_me',
      target: 'ent_budget_old',
      predicate: '硬件预算上限',
      predicateKey: 'budget_limit',
      summary: '十月计划硬件升级预算控制在 ¥4,000 以内',
      validFrom: '2026-10-20',
      validUntil: '2026-12-19',
      ingestedAt: '2026-10-20T21:00:00+08:00',
      status: 'superseded',
      supersededBy: 'mem_10',
      confidence: 0.86,
      episode: '最初只想小幅升级外设与内存，预算卡在 4000 元。',
      embedding: null,
    },
    {
      id: 'mem_6',
      source: 'ent_blender',
      target: 'ent_ae2027',
      predicate: '后期合成路线',
      predicateKey: 'workflow_compositing',
      summary: '动画后期已切换为 After Effects 2027 配合 MCP 自动化合成',
      validFrom: '2026-11-24',
      validUntil: null,
      ingestedAt: '2026-11-24T16:40:00+08:00',
      status: 'active',
      confidence: 0.97,
      episode: '完成 AE 2027 MCP 联调，正式作为默认后期合成管线。',
      embedding: null,
    },
    {
      id: 'mem_7',
      source: 'ent_me',
      target: 'ent_local_ai',
      predicate: '默认 AI 运行方式',
      predicateKey: 'ai_runtime',
      summary: '转向端侧 WebGPU 本地优先、零云端隐私泄露、可塑生成式界面路线',
      validFrom: '2026-12-06',
      validUntil: null,
      ingestedAt: '2026-12-06T22:15:00+08:00',
      status: 'active',
      confidence: 0.96,
      episode: '决定用端侧 WebGPU 小模型 + A2UI 替代传统固定菜单 App 与纯云端问答。',
      embedding: null,
    },
    {
      id: 'mem_8',
      source: 'ent_me',
      target: 'ent_focus_new',
      predicate: '专注节拍偏好',
      predicateKey: 'focus_habit',
      summary: '调整为 40 分钟深度心流 + 8 分钟结构化复盘节拍',
      validFrom: '2026-12-10',
      validUntil: null,
      ingestedAt: '2026-12-10T10:05:00+08:00',
      status: 'active',
      confidence: 0.93,
      episode: '连续一周测试后，40/8 节拍更适合开发、渲染与创作任务。',
      embedding: null,
    },
    {
      id: 'mem_9',
      source: 'ent_me',
      target: 'ent_gpu5070',
      predicate: '正在评估升级',
      predicateKey: 'hardware_eval',
      summary: '正在权衡继续用 4060 Laptop 还是升级 RTX 5070 Ti 16GB 或外置算力盒',
      validFrom: '2026-12-18',
      validUntil: null,
      ingestedAt: '2026-12-18T19:45:00+08:00',
      status: 'active',
      confidence: 0.92,
      episode: '为了同时跑 Blender 重场景与本地 7B–14B 量化模型，开始评估 16GB 显存方案。',
      embedding: null,
    },
    {
      id: 'mem_10',
      source: 'ent_me',
      target: 'ent_budget_new',
      predicate: '硬件预算上限',
      predicateKey: 'budget_limit',
      summary: '硬件升级预算上限提高到 ¥6,500（追求显存/静音/性价比均衡）',
      validFrom: '2026-12-19',
      validUntil: null,
      ingestedAt: '2026-12-19T20:10:00+08:00',
      status: 'active',
      confidence: 0.94,
      episode: '复盘显存需求后，决定把硬件预算红线放宽到 ¥6,500。',
      embedding: null,
    },
    {
      id: 'mem_11',
      source: 'ent_me',
      target: 'ent_goal_2027',
      predicate: '核心探索目标',
      predicateKey: 'learning_focus',
      summary: '构建“意图即软件 + 双时间记忆图谱 + 端侧推理”的下一代个人工作台',
      validFrom: '2026-12-22',
      validUntil: null,
      ingestedAt: '2026-12-22T15:30:00+08:00',
      status: 'active',
      confidence: 0.99,
      episode: '探索 2028 年主流 AI 产品形态：A2UI + WebMCP + Bi-Temporal Graph。',
      embedding: null,
    },
  ];

  return { entities, edges };
}

export class BiTemporalMemoryGraph {
  constructor(initialState = null) {
    const seed = initialState || createSeedMemoryState();
    this.entities = new Map((seed.entities || []).map((e) => [e.id, { ...e }]));
    this.edges = (seed.edges || []).map(e => {
      // v1 labelled every budget "硬件预算上限". Prefer the user's original words.
      const text = e.summary || e.episode || this.entities.get(e.target)?.label || '';
      const scope = e.scope || scopeOf(e.predicateKey, text);
      const predicate = !e.scope && e.predicateKey === 'budget_limit' && e.predicate === '硬件预算上限'
        ? SCOPE_LABELS[scope] + '预算上限' : e.predicate;
      return { ...e, scope, predicate, value: e.value ?? slotValue(e.predicateKey, text) };
    });
    this.embeddingMode = 'lexical_fallback';
    this.lastRetrievalTrace = [];
  }

  serialize() {
    return {
      entities: [...this.entities.values()],
      edges: this.edges.map((e) => ({ ...e })),
    };
  }

  getDateRange() {
    const dates = this.edges.map((e) => e.validFrom).filter(Boolean).sort();
    const min = dates[0] || '2026-10-01';
    const today = new Date().toISOString().slice(0, 10);
    const max = dates[dates.length - 1] > today ? dates[dates.length - 1] : today;
    return { min, max, milestones: [...new Set([...dates, today])].sort() };
  }

  upsertEntity(label, type = 'preference', createdAt = new Date().toISOString().slice(0, 10)) {
    const clean = String(label || '').trim();
    for (const ent of this.entities.values()) {
      if (ent.label.toLowerCase() === clean.toLowerCase()) {
        return ent;
      }
    }
    const id = `ent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const ent = { id, label: clean, type, createdAt };
    this.entities.set(id, ent);
    return ent;
  }

  /**
   * Add a new fact edge with automatic bi-temporal superseding of conflicting active edges.
   */
  ingestFact({
    subjectLabel = '我（个人认知核心）',
    subjectType = 'self',
    predicate = '偏好',
    objectLabel,
    objectType = 'preference',
    summary,
    validFrom = new Date().toISOString().slice(0, 10),
    episode = '',
    confidence = 0.92,
    predicateKey = null,
    embedding = null,
    scope = null,
    value = null,
  }, { replaceId, coexist = false } = {}) {
    const pKey = predicateKey || normalizePredicateKey(predicate, objectLabel);
    const text = summary || `${predicate} ${objectLabel}`;
    scope ||= scopeOf(pKey, `${text} ${predicate} ${objectLabel}`);
    value ??= slotValue(pKey, text) ?? slotValue(pKey, objectLabel);
    const current = this.edges.filter(e => e.status === 'active' && e.predicateKey === pKey &&
      this.entities.get(e.source)?.label.toLowerCase() === subjectLabel.trim().toLowerCase());
    const numeric = ['budget_limit', 'focus_habit'].includes(pKey);
    const exact = current.filter(e => e.scope === scope && (!numeric || value == null || e.value != null));
    const duplicate = exact.find(e => e.summary === text);
    if (duplicate) return { edge: duplicate, supersededEdges: [], duplicate: true,
      subject: this.entities.get(duplicate.source), object: this.entities.get(duplicate.target) };

    // Unknown or mixed domains never retire a record based on similarity alone.
    const ambiguous = scope === 'unspecified' ? current : exact;
    const singleValue = ['budget_limit', 'focus_habit', 'workflow_compositing', 'ai_runtime'].includes(pKey);
    const certain = scope !== 'unspecified' && singleValue && exact.length === 1 &&
      (!numeric || value != null);
    let replace = certain && !coexist ? exact[0] : null;
    if (replaceId) {
      replace = ambiguous.find(e => e.id === replaceId);
      if (!replace) throw new Error('待替代的记忆已变化，请重新确认');
      if (scope === 'unspecified') scope = replace.scope;
    } else if (!coexist && !certain && ambiguous.length && (singleValue || ambiguous.some(e =>
      lexicalSimilarity(text, e.summary) > 0.42 || cosineSimilarity(embedding, e.embedding) > 0.8))) {
      const similarity = e => Math.max(lexicalSimilarity(text, e.summary), cosineSimilarity(embedding, e.embedding));
      return { pending: [...ambiguous].sort((a, b) => similarity(b) - similarity(a)) };
    }
    if (replace && replace.validFrom > validFrom) throw new Error('新事实早于当前记录，不能倒置有效时间');
    if (pKey === 'budget_limit' && value != null) {
      predicate = `${SCOPE_LABELS[scope] || scope}预算上限`;
      objectLabel = `${predicate} ¥${value.toLocaleString('zh-CN')}`;
    }
    const subj = this.upsertEntity(subjectLabel, subjectType, validFrom);
    const obj = this.upsertEntity(objectLabel, objectType, validFrom);
    const edgeId = `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    const supersededEdges = [];
    if (replace) {
      replace.status = 'superseded';
      replace.validUntil = validFrom;
      replace.supersededBy = edgeId;
      supersededEdges.push(replace);
    }

    const newEdge = {
      id: edgeId,
      source: subj.id,
      target: obj.id,
      predicate,
      predicateKey: pKey,
      scope,
      value,
      summary: summary || `${subj.label} · ${predicate} → ${obj.label}`,
      validFrom,
      validUntil: null,
      ingestedAt: new Date().toISOString(),
      status: 'active',
      confidence,
      episode: episode || summary,
      embedding,
    };

    this.edges.push(newEdge);
    return { edge: newEdge, supersededEdges, subject: subj, object: obj };
  }

  /**
   * Time-travel snapshot: return entities and edges exactly as they were valid on `asOfDate` (YYYY-MM-DD).
   */
  getSnapshotAt(asOfDate) {
    const cutoff = asOfDate || new Date().toISOString().slice(0, 10);
    const visibleEdges = [];
    const activeEntityIds = new Set();

    for (const edge of this.edges) {
      if (edge.validFrom > cutoff) continue;
      const wasSupersededByCutoff = Boolean(edge.validUntil && edge.validUntil <= cutoff);
      visibleEdges.push({
        ...edge,
        viewStatus: wasSupersededByCutoff ? 'superseded' : 'active',
      });
      activeEntityIds.add(edge.source);
      activeEntityIds.add(edge.target);
    }

    const visibleEntities = [...this.entities.values()].filter((e) => activeEntityIds.has(e.id));
    return {
      asOfDate: cutoff,
      entities: visibleEntities,
      edges: visibleEdges,
      activeCount: visibleEdges.filter((e) => e.viewStatus === 'active').length,
      supersededCount: visibleEdges.filter((e) => e.viewStatus === 'superseded').length,
    };
  }

  /**
   * Hybrid retrieval: Vector cosine similarity (WebGPU BGE or lexical fallback) + 1-hop graph centrality + recency.
   * Only retrieves facts valid at `asOfDate` (ignoring superseded memories unless requested).
   */
  retrieveHybrid(query, { queryEmbedding = null, asOfDate = null, topK = 4, includeSuperseded = false } = {}) {
    const snap = this.getSnapshotAt(asOfDate);
    const queryScope = budgetScope(query);
    const candidates = (includeSuperseded
      ? snap.edges
      : snap.edges.filter((e) => e.viewStatus === 'active'))
      .filter(e => e.predicateKey !== 'budget_limit' || queryScope === 'unspecified' || queryScope === e.scope);

    const hasNeural = Boolean(queryEmbedding && candidates.some((e) => Array.isArray(e.embedding) && e.embedding.length === queryEmbedding.length));
    this.embeddingMode = hasNeural ? 'bge_webgpu_512d' : 'lexical_fallback';

    // Build degree map for lightweight graph importance
    const degree = new Map();
    for (const e of snap.edges) {
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
    }

    const scored = candidates.map((edge) => {
      const srcLabel = this.entities.get(edge.source)?.label || '';
      const tgtLabel = this.entities.get(edge.target)?.label || '';
      const fullText = `${srcLabel} ${edge.predicate} ${tgtLabel} ${edge.summary} ${edge.episode || ''}`;

      const vectorScore =
        hasNeural && Array.isArray(edge.embedding)
          ? Math.max(0, cosineSimilarity(queryEmbedding, edge.embedding))
          : lexicalSimilarity(query, fullText);

      // Bonus for explicit lexical hit even in neural mode
      const lexScore = lexicalSimilarity(query, fullText);
      const semanticBlend = hasNeural ? vectorScore * 0.8 + lexScore * 0.2 : lexScore;

      // Graph neighborhood weight
      const hopScore = Math.min(1, ((degree.get(edge.target) || 1) + (degree.get(edge.source) || 1)) / 14);

      // Recency boost
      const ageDays = Math.max(0, (Date.now() - Date.parse(edge.validFrom || '2026-10-01')) / 86400000);
      const recencyScore = Math.exp(-ageDays / 120);

      const slotMatch = (edge.predicateKey === 'budget_limit' && queryScope !== 'unspecified') ||
        (edge.predicateKey === 'focus_habit' && /专注|心流|番茄|计时/.test(query));
      const finalScore = Math.min(1, semanticBlend * 0.72 + hopScore * 0.14 + recencyScore * 0.14 + (slotMatch ? 0.36 : 0));
      return {
        edge,
        sourceLabel: srcLabel,
        targetLabel: tgtLabel,
        vectorScore: Number(vectorScore.toFixed(3)),
        lexicalScore: Number(lexScore.toFixed(3)),
        hopScore: Number(hopScore.toFixed(3)),
        recencyScore: Number(recencyScore.toFixed(3)),
        score: Number(finalScore.toFixed(3)),
        mode: this.embeddingMode,
      };
    });

    scored.sort((a, b) => b.score - a.score);
    const filtered = scored.filter((s) => s.score >= 0.14).slice(0, topK);
    this.lastRetrievalTrace = scored.slice(0, 8);
    return filtered;
  }

  /**
   * Fast heuristic Chinese/English fact parser for instant ingestion when LLM is offline.
   */
  parseFactTextHeuristic(text) {
    const raw = String(text || '').trim();
    const today = new Date().toISOString().slice(0, 10);

    // Budget update detection
    const amount = budgetAmount(raw);
    if (/预算|budget/i.test(raw) && amount != null) {
      const scope = budgetScope(raw);
      return {
        subjectLabel: '我（个人认知核心）',
        subjectType: 'self',
        predicate: `${SCOPE_LABELS[scope]}预算上限`,
        scope,
        value: amount,
        predicateKey: 'budget_limit',
        objectLabel: `预算上限 ¥${amount.toLocaleString('zh-CN')}`,
        objectType: 'preference',
        summary: raw,
        validFrom: today,
        episode: raw,
      };
    }

    // Focus/Pomodoro update detection
    const focusMatch = raw.match(/(\d{1,3})\s*分钟.*(专注|番茄|心流)/) || raw.match(/(专注|番茄|心流)[^0-9]*(\d{1,3})\s*分钟/);
    if (focusMatch) {
      const mins = focusMatch[1].match(/\d/) ? focusMatch[1] : focusMatch[2];
      return {
        subjectLabel: '我（个人认知核心）',
        subjectType: 'self',
        predicate: '专注节拍偏好',
        predicateKey: 'focus_habit',
        scope: 'focus',
        value: Number(mins),
        objectLabel: `${mins} 分钟专注节拍`,
        objectType: 'preference',
        summary: raw,
        validFrom: today,
        episode: raw,
      };
    }

    // Workflow / switching detection ("改用 X", "换成 X", "不再用 Y 改用 X")
    const switchMatch = raw.match(/(?:改用|换成|切换到|决定用|现在用)\s*([^，。；,.;]{2,26})/);
    if (switchMatch) {
      const target = switchMatch[1].trim();
      const isCompositing = /(AE|After Effects|DaVinci|达芬奇|剪映|Premiere|Nuke|合成|剪辑)/i.test(raw);
      const isAiRuntime = /(本地|WebGPU|Ollama|DeepSeek|Claude|Gemini|云端|模型)/i.test(raw);
      return {
        subjectLabel: isCompositing ? 'Blender 3D 短片流程' : '我（个人认知核心）',
        subjectType: isCompositing ? 'project' : 'self',
        predicate: isCompositing ? '后期合成路线' : isAiRuntime ? '默认 AI 运行方式' : '当前主力方案',
        predicateKey: isCompositing ? 'workflow_compositing' : isAiRuntime ? 'ai_runtime' : normalizePredicateKey('当前主力方案', target),
        objectLabel: target,
        objectType: 'tool',
        summary: raw,
        validFrom: today,
        episode: raw,
      };
    }

    // Generic fact ingestion
    const shortObj = raw.length > 20 ? `${raw.slice(0, 18)}…` : raw;
    const isGoal = /(目标|计划|准备|打算|想要)/.test(raw);
    const isProject = /(项目|开发|制作|短片|模组|游戏)/.test(raw);
    return {
      subjectLabel: '我（个人认知核心）',
      subjectType: 'self',
      predicate: isGoal ? '阶段目标' : isProject ? '推进项目' : '记录偏好',
      predicateKey: normalizePredicateKey(isGoal ? '阶段目标' : isProject ? '推进项目' : '记录偏好', shortObj),
      objectLabel: shortObj,
      objectType: isGoal ? 'goal' : isProject ? 'project' : 'preference',
      summary: raw,
      validFrom: today,
      episode: raw,
    };
  }
}
