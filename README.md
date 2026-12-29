# 织境 · Loom 2028

> **告别固定菜单 App 与纯文字聊天框——说出意图，界面当场为你长出来。**
>
> A local-first **Malleable Cognitive OS** previewing the 2028 AI software paradigm: **A2UI v1.0 Generative UI** × **Bi-Temporal Memory Graph** × **Browser WebGPU Local AI** × **WebMCP**.

🌐 **在线直接体验（无需安装，打开即用）：[https://woxiao498.github.io/loom-2028/](https://woxiao498.github.io/loom-2028/)**

![织境 · Loom 2028 预览](docs/preview.png)

---

## 这是干什么的？

今天，我们为了做预算要开记账软件、比方案要开 Excel、拆项目要开 Notion、专心干活要开番茄钟；而和 AI 聊天又只能盯着一长串纯文本来回复制粘贴。

**Loom 2028** 把四项目前仍在前沿协议与早期落地的技术整合进一个零依赖本地工作台，让你提前体验两年后的软件形态：

1. **意图即软件（A2UI v1.0 流式生成式界面）**
   说出你想解决的事（比方案、分预算、排里程碑、开专注倒计时），它不吐大段文字，而是按安全白名单组件流式拼装出一个**能拖滑块、能算分、能勾选、能计时**的活体微应用。用完可存进「胶囊库」复用，也可以一键「用完即焚」。
2. **界面可随时原位改造（Malleable Software）**
   生成的工具觉得少了个功能？直接在微应用底部输入「加个预算红线 / 加个雷达图 / 转成时间轴」，系统下发标准 A2UI `patchSurface` 差分补丁原位变形，已填好的滑块与数据不会丢失。
3. **会更新、能倒带的个人记忆（Bi-Temporal Memory Graph）**
   参考 Graphiti 双时间知识图谱范式：每条个人事实都记录生效时间与退位时间。当你改了预算或工作流，旧记录不会被粗暴抹掉，而是自动标为「已退位（Superseded）」。新生成的微应用只引用当下有效事实，你还可以拖动「认知时间旅行轴」回看过去任意一天你的想法是如何演进的。
4. **浏览器直跑本机显卡 AI + WebMCP 协议**
   - **本地中文语义向量**：点击顶栏引擎按钮，可在独立 Web Worker 中加载 `Xenova/bge-small-zh-v1.5`（约 23 MB，支持官方源 / `HF-Mirror` 切换，自动缓存进浏览器），用真实 512 维向量检索个人记忆。
   - **本地 WebGPU 大模型**：通过 `@mlc-ai/web-llm` 直接调用本机独立显卡运行 `Qwen2.5-1.5B` / `Qwen3.5-2B` / `Qwen3-1.7B` / `Qwen3-0.6B`，自动探测 Chrome 内置 AI（`LanguageModel`），也可自由接入 DeepSeek / OpenAI / 本地 Ollama。
   - **WebMCP 工具暴露**：自动将当前活体微应用的读写动作编译为标准 JSON Schema 工具（并在支持的浏览器中注册到 `navigator.modelContext`），点击右上角「透视镜」可实时查看 A2UI 流、手改 JSON 热更新画布，或以 Agent 视角试调工具。

---

## 快速开始

### 方式一：浏览器直接在线用（推荐）
直接访问 **[https://woxiao498.github.io/loom-2028/](https://woxiao498.github.io/loom-2028/)**（推荐新版 Chrome / Edge 以获得完整 WebGPU 硬件加速）。
- 数据自动保存在你自己的浏览器本地 `localStorage`，不上传任何服务器。
- 进入「胶囊库」点击「清空为空白大脑」即可清除内置的 3 个月演示记忆，开始记录属于你自己的个人工作台。

### 方式二：本地运行完整版（Node.js 零依赖，带磁盘 JSON 持久化与无 CORS API 代理）

前置要求：**Node.js >= 20**（无需 `npm install`，零第三方依赖）。

```bash
git clone https://github.com/woxiao498/loom-2028.git
cd loom-2028
node server.mjs
```

打开浏览器访问 `http://127.0.0.1:4288`（Windows 用户也可以直接双击 `启动织境2028.bat`）。

本地运行额外提供：
- 个人记忆图谱、胶囊与微应用自动持久化落盘至 `data/loom-state.json`（已被 `.gitignore` 忽略，保护个人隐私）。
- 内置 `/api/llm-proxy` 透明代理，连接不支持浏览器 CORS 的外部 OpenAI 兼容接口或本地 Ollama 无障碍。

---

## 目录结构

```text
loom-2028/
├── server.mjs                    # Node.js 零依赖静态服务、磁盘持久化与 LLM 代理
├── 启动织境2028.bat               # Windows 一键双击启动器
├── docs/preview.png              # 界面预览图
└── public/
    ├── index.html                # 聚焦式工作台主结构
    ├── styles.css                # 晨曦工作台 / 暗室石墨双主题设计系统
    └── js/
        ├── a2ui-engine.js        # A2UI v1.0 协议解析器与 14 种响应式交互组件目录
        ├── ai-runtime.js         # 三轨运行时（极速编译器 / WebLLM / Chrome AI / API）
        ├── embedding-worker.js   # Transformers.js v3.8 WebGPU/WASM 独立向量 Worker
        ├── memory-graph.js       # 双时间认知记忆图谱、冲突自动退位与混合检索器
        ├── graph-canvas.js       # HiDPI 物理力导向图谱画布（含时间旅行切片）
        ├── webmcp-bridge.js      # WebMCP 工具自动编译、原生探测与实时试调器
        └── app.js                # 应用状态编排与双端持久化协调
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源，欢迎 Fork、改造组件目录或接入你自己的 Agent 后端。
