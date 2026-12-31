import test from 'node:test';
import assert from 'node:assert/strict';
import { BiTemporalMemoryGraph, budgetAmount } from '../public/js/memory-graph.js';
import { A2UIEngine, recomputeDerivedData, localPath } from '../public/js/a2ui-engine.js';
import { AIRuntime } from '../public/js/ai-runtime.js';
import { MemoryLinks, slotsFor, hardwarePlan } from '../public/js/memory-links.js';

function remember(graph, text, decision) {
  return graph.ingestFact({ ...graph.parseFactTextHeuristic(text), validFrom: '2026-12-30' }, decision);
}

test('预算解析优先采用调后金额，正确处理万元、日期、型号和千位分隔符', () => {
  const cases = [
    ['硬件预算 1.2 万元', 12000],
    ['旅游预算从 3000 元调到 4500 元', 4500],
    ['预算 2027 年调整到 5800 元', 5800],
    ['显卡预算 RTX 5070 Ti，花费 6,000 元', 6000],
    ['升级 RTX 4060 的预算', null],
    ['预算 2027 年再说', null],
    ['显卡预算 16GB 优先', null],
    ['硬件预算 0 元', 0],
    ['预算 6，500 元', 6500],
  ];
  for (const [raw, expected] of cases) assert.equal(budgetAmount(raw), expected, raw);
});

test('旅游、硬件预算分别演进，时间轴仍能访问旧硬件预算', () => {
  const g = new BiTemporalMemoryGraph();
  const old = g.edges.find(e => e.id === 'mem_10');
  const trip = remember(g, '周末旅游预算 3000 元').edge;
  assert.equal(old.status, 'active');
  assert.equal(trip.scope, 'travel');
  const next = remember(g, '硬件升级预算上限调到 5800 元').edge;
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededBy, next.id);
  assert.equal(trip.status, 'active');
  assert.equal(g.getSnapshotAt('2026-12-29').edges.find(e => e.id === old.id).viewStatus, 'active');
  assert.equal(new BiTemporalMemoryGraph(g.serialize()).edges.at(-1).value, 5800);
});

test('灰区不提前写入，指定替代对象或并存', () => {
  const g = new BiTemporalMemoryGraph();
  const trip = remember(g, '旅游预算 ¥3,000').edge;
  const before = JSON.stringify(g.serialize());
  const pending = remember(g, '预算改成 4200 元');
  assert.equal(pending.pending.length, 2);
  assert.equal(JSON.stringify(g.serialize()), before);
  const next = remember(g, '预算改成 4200 元', { replaceId: trip.id }).edge;
  assert.equal(next.scope, 'travel');
  assert.equal(trip.supersededBy, next.id);
  remember(g, '预算 1000 元', { coexist: true });
  assert.equal(next.status, 'active');
  assert.equal(g.edges.find(e => e.id === 'mem_10').status, 'active');
});

test('同价预算不共享对象，重复事实不增加边', () => {
  const g = new BiTemporalMemoryGraph();
  const a = remember(g, '旅行预算 5800 元').edge;
  const b = remember(g, '硬件预算 5800 元').edge;
  assert.notEqual(a.target, b.target);
  const count = g.edges.length;
  remember(g, '硬件预算 5800 元');
  assert.equal(g.edges.length, count);
});

test('预算内无解、零上限、零权重及首行超支', () => {
  const dataModel = { criteria: [{ id: 'x', weight: 50 }], options: [
    { id: 'a', name: '甲', scores: { x: 99 }, price: 900 },
    { id: 'b', name: '乙', scores: { x: 45 }, price: 600 },
  ], budgetCap: 700 };
  recomputeDerivedData({ dataModel });
  assert.equal(dataModel.derived.winnerName, '乙');
  dataModel.budgetCap = 0;
  recomputeDerivedData({ dataModel });
  assert.equal(dataModel.derived.winnerScore, null);
  assert.ok(dataModel.options.every(o => o.overBudget));
  dataModel.budgetCap = 1000;
  dataModel.criteria[0].weight = 0;
  recomputeDerivedData({ dataModel });
  assert.equal(dataModel.derived.winnerScore, null);
});

test('生成器按领域引用金额，含 4060 型号和明确指定金额', async () => {
  const graph = new BiTemporalMemoryGraph();
  remember(graph, '旅行预算 3000 元');
  remember(graph, '硬件升级预算上限调到 5800 元');
  const engine = new A2UIEngine();
  const runtime = new AIRuntime();
  for (const [intent, expected] of [['显卡对比 4060', 5800], ['周末旅行预算沙盘', 3000], ['硬件预算 5200 元', 5200]]) {
    const frames = await runtime.generateSurfaceFrames({ intent, retrievedMemories: graph.retrieveHybrid(intent, { asOfDate: '2026-12-31' }), engine });
    const surface = await engine.streamFrames(frames, null, 0);
    assert.equal(surface.dataModel.budgetCap, expected);
  }
});

test('旧版误标为硬件的旅行记录按原文迁移，保留原有历史', () => {
  const old = new BiTemporalMemoryGraph().serialize();
  const edge = old.edges.find(e => e.id === 'mem_10');
  delete edge.scope;
  delete edge.value;
  edge.summary = '旅游预算改成 ¥2,850';
  const graph = new BiTemporalMemoryGraph(old);
  const migrated = graph.edges.find(e => e.id === 'mem_10');
  assert.equal(migrated.scope, 'travel');
  assert.equal(migrated.value, 2850);
  remember(graph, '硬件预算 2800 元');
  assert.equal(migrated.status, 'active');
  assert.equal(graph.edges.find(e => e.id === 'mem_5b').status, 'superseded');
});

test('语义接近不能跨领域替代，混合领域需要确认，过期选择无副作用', () => {
  const g = new BiTemporalMemoryGraph();
  const old = g.edges.find(e => e.id === 'mem_10');
  old.embedding = [1, 0];
  const fact = g.parseFactTextHeuristic('酒店和机票预算 2000 元');
  const trip = g.ingestFact({ ...fact, embedding: [1, 0], validFrom: '2026-12-30' }).edge;
  assert.equal(old.status, 'active');
  assert.equal(remember(g, '硬件和旅行预算 9000 元').pending.length, 2);
  remember(g, '旅行预算 5000 元');
  const before = g.serialize();
  assert.throws(() => remember(g, '预算 5200 元', { replaceId: trip.id }), /已变化/);
  assert.deepEqual(g.serialize(), before);
  const hits = g.retrieveHybrid('硬件预算', { queryEmbedding: [1, 0], asOfDate: '2026-12-31' });
  assert.equal(hits.find(h => h.edge.predicateKey === 'budget_limit').edge.scope, 'hardware');
});

test('不同主体不互相替代，旧版后期路线与节拍按各自时间演进', () => {
  const graph = new BiTemporalMemoryGraph();
  graph.ingestFact({ ...graph.parseFactTextHeuristic('硬件预算 2200 元'), subjectLabel: '工作室', validFrom: '2026-12-31' });
  assert.equal(graph.edges.find(e => e.id === 'mem_10').status, 'active');
  assert.equal(remember(graph, '剪辑改用 DaVinci').supersededEdges[0].id, 'mem_6');
  assert.equal(remember(graph, '专注改成 35 分钟').supersededEdges[0].id, 'mem_8');
  assert.equal(graph.edges.at(-1).value, 35);
});

async function fixture(intents) {
  const graph = new BiTemporalMemoryGraph();
  const engine = new A2UIEngine();
  const links = new MemoryLinks(engine, graph);
  const runtime = new AIRuntime();
  engine.onDataChange = (...args) => links.publish(...args);
  const surfaces = [];
  for (const intent of intents) {
    const frames = await runtime.generateSurfaceFrames({ intent, engine });
    const id = 'surface_' + surfaces.length;
    surfaces.push(await engine.streamFrames(frames.map(f => ({ ...f, surfaceId: id })), null, 0));
  }
  return { engine, graph, links, surfaces };
}

test('三张订阅者实时联动，隔离旅行预算，拖动只提交最后一次', async () => {
  const { engine, graph, links, surfaces } = await fixture(['对比显卡', '硬件预算沙盘', '显卡预算分配', '旅行预算 2200 元']);
  const [a, b, c, travel] = surfaces;
  const [slot] = slotsFor(a);
  assert.throws(() => links.link([a, travel], slot));
  assert.throws(() => localPath(a, slot.ref));
  const count = graph.edges.length;
  links.link([a, b, c], slot);
  assert.equal(localPath(c, slot.ref), '/budgetCap');
  for (let n = 6200; n >= 5700; n -= 10) {
    engine.setValue(a, slot.path, n);
    links.publish(a, slot.path, n, false);
  }
  assert.equal(graph.edges.length, count);
  assert.deepEqual(surfaces.map(s => s.dataModel.budgetCap), [5700, 5700, 5700, 2200]);
  const write = value => engine.applyFrame(engine.createEnvelope('updateDataModel', b.id, { pointer: slot.ref, value }));
  write(5700);
  write(5700);
  assert.equal(graph.edges.length, count + 1);
  assert.equal(graph.edges.at(-1).value, 5700);
  assert.throws(() => write(-10));
  assert.equal(b.dataModel.budgetCap, 5700);
  links.unlink(c, slot);
  write(6200);
  assert.deepEqual(surfaces.map(s => s.dataModel.budgetCap), [6200, 6200, 5700, 2200]);
  assert.equal(graph.edges.at(-2).status, 'superseded');
  assert.ok(graph.edges.at(-2).supersededBy === graph.edges.at(-1).id);
});

test('胶囊切断绑定并冻结数值，工作区存档恢复订阅', async () => {
  const { engine, links, graph, surfaces: [a] } = await fixture(['对比显卡']);
  const [slot] = slotsFor(a);
  links.link([a], slot);
  const frozen = engine.exportSurfaceBundle(a.id, { snapshot: true });
  const live = engine.exportSurfaceBundle(a.id);
  assert.ok(!JSON.stringify(frozen).includes('@mem/'));
  assert.ok(JSON.stringify(live).includes('@mem/hardware/budget'));
  engine.applyFrame(engine.createEnvelope('updateDataModel', a.id, { pointer: slot.ref, value: 5800 }));
  assert.equal(frozen[1].payload.data.budgetCap, 6500);
  const restored = new A2UIEngine();
  const copy = await restored.streamFrames(live, null, 0);
  new MemoryLinks(restored, graph).restore(copy);
  assert.equal(copy.dataModel.budgetCap, 5800);
});

test('并排核算只替换主硬件，不重复加钱，不混用旅行分项', async () => {
  const { surfaces: [matrix, budget, trip] } = await fixture(['对比显卡', '硬件预算分配', '旅行预算']);
  const plan = hardwarePlan(matrix, budget);
  assert.equal(plan.total, 6299 + 2210);
  assert.equal(plan.remaining, -2009);
  assert.equal(hardwarePlan(budget, matrix).remaining, -2009);
  assert.equal(hardwarePlan(matrix, trip), null);
  assert.equal(budget.dataModel.budgetItems[0].amount, 4030);
});

test('同域并存多条生效记忆时提交联动报错不污染图谱，且工作区恢复保留协议流', async () => {
  const { engine, graph, links, surfaces: [a] } = await fixture(['对比显卡']);
  const [slot] = slotsFor(a);
  links.link([a], slot);
  // Simulate migrated/coexisting duplicate active edges in the same scope
  graph.ingestFact({
    scope: 'hardware',
    predicateKey: 'budget_limit',
    predicate: '硬件预算上限',
    objectLabel: '硬件预算 ¥7,000',
    value: 7000,
    summary: '硬件预算 ¥7,000',
    validFrom: '2026-12-30',
  }, { coexist: true });
  const beforeCount = graph.edges.length;
  assert.throws(() => links.publish(a, slot.path, 5200, true), /多条生效记忆/);
  assert.equal(graph.edges.length, beforeCount);

  const live = engine.exportSurfaceBundle(a.id);
  const restored = new A2UIEngine();
  for (const frame of live) restored.applyFrame(frame, { record: true });
  assert.equal(restored.wireLog.length, live.length);
});
