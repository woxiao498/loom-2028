import { getByPointer, projectBindings, validBoundValue } from './a2ui-engine.js';
import { budgetScope, SCOPE_LABELS } from './memory-graph.js';

// Only these numeric fields can publish. A generated component cannot grant
// itself a subscription by spelling a path in its props.
export function slotsFor(surface) {
  const slots = [];
  const scope = budgetScope(surface.intent);
  if (scope !== 'unspecified' && Number.isFinite(surface.dataModel.budgetCap)) {
    slots.push({ path: '/budgetCap', scope, key: 'budget_limit', ref: `@mem/${scope}/budget`,
      label: SCOPE_LABELS[scope] + '预算' });
  }
  if (Number.isFinite(surface.dataModel.focus?.workMinutes)) {
    slots.push({ path: '/focus/workMinutes', scope: 'focus', key: 'focus_habit',
      ref: '@mem/focus/workMinutes', label: '专注时长' });
  }
  return slots;
}

export function formatSlot(slot, value) {
  return slot.key === 'budget_limit' ? '¥' + value.toLocaleString('zh-CN') : value + ' 分钟';
}

// Compare the winning option against the actual plan, replacing the core item
// once. Only the known hardware template has this meaning for its first row.
export function hardwarePlan(primary, peer) {
  if (!primary || !peer || [primary, peer].some(s => budgetScope(s.intent) !== 'hardware')) return null;
  const [matrix, budget] = primary.dataModel.options ? [primary, peer] : [peer, primary];
  const { budgetItems, budgetCap } = budget.dataModel;
  const index = budgetItems?.findIndex(item => item.id === 'b1' && item.label?.includes('主力硬件'));
  const { options, derived } = matrix.dataModel;
  const winner = options?.[derived?.winnerIndex];
  if (!(index >= 0) || !Number.isFinite(winner?.price) || winner.price < 0) return null;
  const extras = budgetItems.reduce((sum, item, i) => sum + (i === index ? 0 : Number(item.amount)), 0);
  const total = winner.price + extras;
  return { budget, index, winner, extras, total, remaining: budgetCap - total };
}

export class MemoryLinks {
  constructor(engine, graph) {
    this.engine = engine;
    this.graph = graph;
  }

  subscribers(slot) {
    return [...this.engine.surfaces.values()].filter(s => s.memoryBindings[slot.path] === slot.ref);
  }

  current(slot) {
    const edges = this.graph.edges.filter(e => e.status === 'active' &&
      e.scope === slot.scope && e.predicateKey === slot.key && e.value != null &&
      this.graph.entities.get(e.source)?.label === '我（个人认知核心）');
    if (edges.length > 1) throw new Error('该领域有多条生效记忆，请先确认要替代的记录');
    return edges[0];
  }

  initialValue(surface, slot) {
    return this.current(slot)?.value ?? getByPointer(this.subscribers(slot)[0]?.dataModel || surface.dataModel, slot.path);
  }

  link(surfaces, slot) {
    if (!surfaces.length || surfaces.some(s => !slotsFor(s).some(t => t.ref === slot.ref))) {
      throw new Error('这两张画布没有相同的记忆字段');
    }
    const value = this.initialValue(surfaces[0], slot);
    if (!validBoundValue(slot.path, value)) throw new Error('当前记忆的数值不适合联动');
    for (const s of surfaces) {
      s.memoryBindings[slot.path] = slot.ref;
      projectBindings(s.components, s.memoryBindings, true);
      this.engine.setValue(s, slot.path, value);
    }
    return value;
  }

  unlink(surface, slot) {
    projectBindings(surface.components, { [slot.path]: slot.ref }, false);
    delete surface.memoryBindings[slot.path];
  }

  // Splice controls back into the local data model after a patch or hydration.
  restore(surface) {
    const slots = slotsFor(surface);
    for (const [path, ref] of Object.entries(surface.memoryBindings)) {
      const slot = slots.find(t => t.ref === ref && t.path === path);
      if (!slot) {
        this.unlink(surface, { path, ref });
        continue;
      }
      try {
        this.link([surface], slot);
      } catch {
        this.unlink(surface, slot);
      }
    }
  }

  broadcast(slot, value, source) {
    const targets = this.subscribers(slot);
    for (const s of targets) {
      if (s !== source && getByPointer(s.dataModel, slot.path) !== value) {
        this.engine.setValue(s, slot.path, value);
      }
    }
    return targets.length;
  }

  // Direct graph writes (including WebMCP) also drive all open surfaces.
  receive(edge) {
    if (this.graph.entities.get(edge.source)?.label !== '我（个人认知核心）') return 0;
    for (const surface of this.engine.surfaces.values()) {
      const slot = slotsFor(surface).find(t => t.key === edge.predicateKey && t.scope === edge.scope &&
        surface.memoryBindings[t.path] === t.ref);
      if (!slot) continue;
      if (!validBoundValue(slot.path, edge.value)) return 0;
      return this.broadcast(slot, edge.value);
    }
    return 0;
  }

  publish(surface, path, value, commit) {
    const ref = surface.memoryBindings[path];
    if (!ref) return null;
    const slot = slotsFor(surface).find(t => t.ref === ref);
    if (!slot || !validBoundValue(path, value)) throw new Error('联动值超出范围');
    const count = this.broadcast(slot, value, surface);
    if (!commit || this.current(slot)?.value === value) return null;
    const summary = `${slot.label}调整为 ${formatSlot(slot, value)}`;
    const result = this.graph.ingestFact({
      scope: slot.scope, predicateKey: slot.key, predicate: slot.label, value, summary,
      objectLabel: formatSlot(slot, value), episode: '来自联动画布 · ' + surface.title,
    });
    return { result, slot, count };
  }
}
