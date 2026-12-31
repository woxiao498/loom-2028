/**
 * WebMCP (Web Model Context Protocol) Bridge & Live Tool Inspector
 *
 * Exposes active A2UI Surfaces and Bi-Temporal Memory Graph operations as
 * structured JSON-Schema tools for browser-native AI agents.
 * Detects and registers against native `navigator.modelContext` (Chrome 149+ Origin Trial)
 * when available, while providing an identical in-app execution inspector today.
 */

import { localPath } from './a2ui-engine.js';

export class WebMCPBridge {
  constructor({ engine, memoryGraph, onSurfaceMutated, onMemoryMutated, writeFact }) {
    this.engine = engine;
    this.memoryGraph = memoryGraph;
    this.onSurfaceMutated = onSurfaceMutated;
    this.onMemoryMutated = onMemoryMutated;
    this.writeFact = writeFact;
    this.tools = new Map();
    this.callLog = [];
    this.nativeSupported = Boolean(typeof navigator !== 'undefined' && navigator.modelContext?.registerTool);
  }

  rebuildToolsForSurface(surface) {
    this.tools.clear();

    // 1. Always-on Memory Graph tools
    this.register({
      name: 'loom_query_memory_at_date',
      description: '按双时间认知图谱检索指定历史日期或当前有效的个人事实（自动忽略已退位旧事实）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索意图关键词，例如：显卡预算、后期合成、专注节拍' },
          asOfDate: { type: 'string', description: '可选 ISO 日期 YYYY-MM-DD，留空表示今天' },
        },
        required: ['query'],
      },
      sampleArgs: { query: '预算与后期合成路线', asOfDate: '2026-12-29' },
      execute: async (args) => {
        const hits = this.memoryGraph.retrieveHybrid(args.query || '', {
          asOfDate: args.asOfDate || null,
          topK: 4,
        });
        return {
          ok: true,
          asOfDate: args.asOfDate || new Date().toISOString().slice(0, 10),
          mode: this.memoryGraph.embeddingMode,
          matches: hits.map((h) => ({
            id: h.edge.id,
            summary: h.edge.summary,
            scope: h.edge.scope,
            validFrom: h.edge.validFrom,
            score: h.score,
          })),
        };
      },
    });

    this.register({
      name: 'loom_ingest_bitemporal_fact',
      description: '写入个人事实，同领域更新保留历史，模糊冲突需确认。',
      inputSchema: {
        type: 'object',
        properties: {
          fact: { type: 'string', description: '自然语言事实描述，例如：硬件升级预算上限调整为 7200 元' },
        },
        required: ['fact'],
      },
      sampleArgs: { fact: '硬件升级预算上限调整为 7200 元' },
      execute: async (args) => {
        const parsed = this.memoryGraph.parseFactTextHeuristic(args.fact || '');
        const res = this.writeFact ? await this.writeFact(parsed) : this.memoryGraph.ingestFact(parsed);
        if (!res?.edge) return { ok: false, pending: res?.pending?.map(e => e.id), error: '待确认或已取消' };
        this.onMemoryMutated?.(res);
        return {
          ok: true,
          createdEdgeId: res.edge.id,
          summary: res.edge.summary,
          supersededCount: res.supersededEdges.length,
          supersededIds: res.supersededEdges.map((e) => e.id),
        };
      },
    });

    if (!surface) return;

    // 2. Dynamic surface state tool
    this.register({
      name: 'loom_update_surface_pointer',
      description: `直接通过 JSON Pointer 修改当前微应用「${surface.title}」的数据模型并触发实时重算与重绘。`,
      inputSchema: {
        type: 'object',
        properties: {
          pointer: { type: 'string', description: 'JSON Pointer 路径，例如 /budgetCap 或 /criteria/0/weight' },
          value: { description: '要写入的新数值、布尔值或字符串' },
        },
        required: ['pointer', 'value'],
      },
      sampleArgs: surface.dataModel?.budgetCap != null
        ? { pointer: '/budgetCap', value: 5200 }
        : Array.isArray(surface.dataModel?.criteria)
          ? { pointer: '/criteria/0/weight', value: 60 }
          : { pointer: '/focus/workMinutes', value: 45 },
      execute: async (args) => {
        const path = localPath(surface, args.pointer);
        this.engine.applyFrame(
          this.engine.createEnvelope('updateDataModel', surface.id, {
            pointer: args.pointer,
            value: args.value,
            origin: 'webmcp_agent_call',
          })
        );
        this.onSurfaceMutated?.(surface, path);
        return {
          ok: true,
          surfaceId: surface.id,
          pointer: args.pointer,
          newValue: args.value,
          derived: surface.dataModel.derived || {},
        };
      },
    });

    // 3. Domain-specific tools generated automatically from Surface schema
    if (Array.isArray(surface.dataModel?.options)) {
      this.register({
        name: 'loom_add_decision_option',
        description: `向「${surface.title}」决策矩阵动态追加一个候选方案并重算排名。`,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '候选方案名称' },
            price: { type: 'number', description: '参考价格（人民币）' },
            note: { type: 'string', description: '一句话特点' },
          },
          required: ['name'],
        },
        sampleArgs: { name: 'Mac Mini M4 Pro 本地工作站', price: 9999, note: '统一内存大、极静音，但超出当前预算红线' },
        execute: async (args) => {
          const scores = {};
          for (const c of surface.dataModel.criteria || []) {
            scores[c.id] = 78;
          }
          surface.dataModel.options.push({
            id: `opt_${Date.now().toString(36)}`,
            name: args.name,
            price: typeof args.price === 'number' ? args.price : 4500,
            note: args.note || '由 WebMCP Agent 动态追加',
            scores,
            pros: ['Agent 自动补充候选'],
            cons: ['需进一步核对实测数据'],
          });
          this.engine.applyFrame(
            this.engine.createEnvelope('updateDataModel', surface.id, {
              pointer: '/options',
              value: surface.dataModel.options,
              origin: 'webmcp_agent_call',
            })
          );
          this.onSurfaceMutated?.(surface, '/options');
          return {
            ok: true,
            optionCount: surface.dataModel.options.length,
            winner: surface.dataModel.derived?.winnerName,
          };
        },
      });
    }

    if (Array.isArray(surface.dataModel?.tasks)) {
      this.register({
        name: 'loom_toggle_checklist_task',
        description: `勾选或取消勾选「${surface.title}」中的指定任务项。`,
        inputSchema: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '任务索引（从 0 开始）' },
            done: { type: 'boolean', description: '是否完成' },
          },
          required: ['index', 'done'],
        },
        sampleArgs: { index: 0, done: true },
        execute: async (args) => {
          const idx = Number(args.index);
          const task = surface.dataModel.tasks[idx];
          if (!task) return { ok: false, error: `任务索引 ${idx} 不存在` };
          task.done = Boolean(args.done);
          this.engine.applyFrame(
            this.engine.createEnvelope('updateDataModel', surface.id, {
              pointer: `/tasks/${idx}/done`,
              value: task.done,
              origin: 'webmcp_agent_call',
            })
          );
          this.onSurfaceMutated?.(surface, `/tasks/${idx}/done`);
          return {
            ok: true,
            task: task.title,
            done: task.done,
            tasksPct: surface.dataModel.derived?.tasksPct,
          };
        },
      });
    }
  }

  register(toolDef) {
    this.tools.set(toolDef.name, toolDef);
    if (this.nativeSupported) {
      try {
        navigator.modelContext.registerTool({
          name: toolDef.name,
          description: toolDef.description,
          inputSchema: toolDef.inputSchema,
          execute: args => this.invoke(toolDef.name, args),
        });
      } catch {
        // Ignore duplicate registration errors in origin-trial builds
      }
    }
  }

  listTools() {
    return [...this.tools.values()];
  }

  async invoke(toolName, args) {
    const tool = this.tools.get(toolName);
    if (!tool) {
      return { ok: false, error: `Tool "${toolName}" is not registered.` };
    }
    const started = performance.now();
    try {
      const result = await tool.execute(args || {});
      const entry = {
        id: `call_${Date.now().toString(36)}`,
        at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        toolName,
        args,
        result,
        latencyMs: Math.round(performance.now() - started),
      };
      this.callLog.unshift(entry);
      if (this.callLog.length > 20) this.callLog.pop();
      return result;
    } catch (err) {
      const result = { ok: false, error: err?.message || String(err) };
      this.callLog.unshift({
        id: `call_${Date.now().toString(36)}`,
        at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        toolName,
        args,
        result,
        latencyMs: Math.round(performance.now() - started),
      });
      return result;
    }
  }
}
