# Mind Agency v1.0 当前架构分析

> **文档定位**：系统级修复前的基线架构分析
> **生成时间**：2026-08-17
> **分析基础**：AgentBench 实验结果 (exp_2026-08-17T03-39-57) + 全量源码审计

---

## 目录

1. [当前系统架构图](#1-当前系统架构图)
2. [Agent 生命周期](#2-agent-生命周期)
3. [Task 执行流程](#3-task-执行流程)
4. [Tool 调用流程](#4-tool-调用流程)
5. [Memory 读写流程](#5-memory-读写流程)
6. [Workflow 控制流程](#6-workflow-控制流程)
7. [当前存在的问题](#7-当前存在的问题)

---

## 1. 当前系统架构图

### 1.1 六层架构总览

```
┌─────────────────────────────────────────────────────────────────────┐
│                        L1 — UI 层 (Next.js 15)                      │
│  Dashboard │ Agent Detail │ Group Workspace │ Workflow Editor       │
│  Economy   │ Audit Log    │ Learning       │ Settings              │
├─────────────────────────────────────────────────────────────────────┤
│                    L2 — API 层 (54 路由)                             │
│  /api/agents/*  │ /api/groups/*  │ /api/system/*  │ /api/economy/*  │
│  /api/relay     │ /api/rag       │ /api/scoring    │ /api/tasks     │
├─────────────────────────────────────────────────────────────────────┤
│                 L3 — 核心引擎层 (src/lib/)                           │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ │
│  │ Chat     │ │ Relay ⚠️ │ │ Workflow │ │ RAG      │ │ Token    │ │
│  │ Engine   │ │ (活跃)   │ │ Engine   │ │ Engine   │ │ Economy  │ │
│  └────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘ └──────────┘ │
│       │             │            │            │                     │
│  ┌────┴─────────────┴────────────┴────────────┴─────┐              │
│  │            AgentProxy + AgentRegistry             │              │
│  └───────────────────────┬──────────────────────────┘              │
├──────────────────────────┼──────────────────────────────────────────┤
│              L4 — Agent 层 (36 Agent, 57 Group)                     │
│  Agents/  (config.json, CLAUDE.md, chat/, email/, .mind/)           │
│  Groups/  (config.json, chat/, knowledge/, .checkpoints/)           │
├─────────────────────────────────────────────────────────────────────┤
│              L5 — 支撑系统层                                        │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ │
│  │Event Bus │ │WebSocket │ │MCP Server│ │Scheduler │ │Consensus  │ │
│  │(17事件)  │ │(Port3001)│ │(55+工具) │ │(轮询30s) │ │(审批治理) │ │
│  └──────────┘ └──────────┘ └──────────┘ └──────────┘ └──────────┘ │
├─────────────────────────────────────────────────────────────────────┤
│              L6 — 文件系统层 (Database)                              │
│  Agents/ │ Groups/ │ .mind/ │ .audit/ │ .workflow-notifications/    │
└─────────────────────────────────────────────────────────────────────┘
```

### 1.2 核心数据流：用户消息 → Agent 响应

```
用户消息
  │
  ▼
POST /api/agents/[name]/chat
  │
  ▼
AgentProxy.chat()
  │
  ├─→ loadAgentConfig()        # 读取 Agents/<name>/config.json
  ├─→ buildSystemPrompt()      # 注入 memory context (800 token)
  ├─→ relay({ agent, messages, model })
  │     │
  │     ├─→ ragSearch()        # RAG 检索 + Memory 检索
  │     │     ├─→ ragQuery()   # LanceDB 向量检索 + BM25 融合
  │     │     └─→ searchMemory() # 文件语义搜索 (SimHash + TF-IDF)
  │     │
  │     ├─→ forwardToProvider() # ⚠️ 不发送 tools 参数！
  │     │     ├─→ Anthropic API: POST /v1/messages  (无 tools)
  │     │     └─→ OpenAI API: POST /chat/completions (无 tools)
  │     │
  │     ├─→ tokenEconomy.charge() # Token 计费
  │     └─→ 返回 { content: string }  # ⚠️ 仅文本，无 tool_calls
  │
  ▼
返回文本流给用户
```

### 1.3 核心数据流：Agent 协作（设计 vs 实际）

```
【设计路径 — 不可达（死代码）】
Agent A (claude.exe SDK)
  → MCP group_send 工具
  → 写入 Groups/<g>/chat/<ts>_<from>.md
  → EventBus 发射 message.sent / message.mention
  → WebSocket 广播到 UI
  → Agent B 的 fs.watch 检测新消息 → autoRespond 触发
  → Agent B (claude.exe SDK) → MCP group_read 工具 → 读取消息

【实际路径 — 通过 relay（无工具）】
Agent A (relay)
  → 纯文本回复（无法调用任何工具）
  → processWorkflowCallbacks() 用正则解析文本中的 workflow_callback()
  → 手动调用 engine.callback() 推进工作流
```

---

## 2. Agent 生命周期

### 2.1 创建阶段

```
POST /api/agents (route.ts:51-88)
  │
  ├─ 验证 agent name: /^[a-zA-Z0-9_-]+$/
  │
  ├─ AgentRegistry.getOrCreate(name)
  │   ├─ 如果内存 Map 中已存在 → 返回已有 AgentProxy
  │   └─ 否则 → new AgentProxy(name)
  │
  ├─ proxy.loadConfig()         # 读取 Agents/<name>/config.json
  ├─ 设置 config 字段:
  │   ├─ roles[] (默认 ['member'])
  │   ├─ permissions { canCreateGroup, canDeleteGroup, canDeploy }
  │   ├─ autoRespond { enabled, interval, triggerWords }
  │   ├─ behavior { style, focus, avoidTopics }
  │   ├─ provider { provider, model, apiKey, baseUrl }
  │   ├─ SDK config { permissionMode, allowedTools, maxTurns }
  │   └─ enabledSkills[]
  │
  ├─ proxy.saveConfig()         # 原子写入 Agents/<name>/config.json
  └─ 审计日志 + WebSocket 刷新
```

### 2.2 Agent 数据结构

```typescript
// agent-types.ts
interface AgentConfig {
  roles: string[];              // ['owner', 'admin', 'pm', 'member']
  permissions: {
    canCreateGroup: boolean;
    canDeleteGroup: boolean;
    canDeploy: boolean;
  };
  autoRespond: {
    enabled: boolean;
    interval: number;           // 默认 30s
    triggerWords: string[];
  };
  behavior: { style, focus, avoidTopics };
  provider: { provider, model, apiKey, baseUrl };
  // SDK 配置（当前为死代码，因为 relay 路径不使用）
  permissionMode: string;       // 'bypassPermissions'
  allowedTools: string[];       // ['Read', 'Write', 'Edit', 'Bash', ...]
  maxTurns: number;
  enabledSkills: string[];
}

interface AgentState {
  emailCheck: number;           // timestamp
  groups: Record<string, { chatCheck, emailCheck }>;
}

interface AgentActivity {
  status: 'idle' | 'processing' | 'chatting' | 'working';
  detail: string;
  updatedAt: number;
}
```

### 2.3 注册与存储

**AgentRegistry** (`agent-registry.ts`):
- 单例模式 `getAgentRegistry()`
- 内存 `Map<string, AgentProxy>` 缓存
- 磁盘发现 `discoverAgents()` — 扫描 `AGENTS_DIR` 目录
- `getByGroup(groupName)` — 扫描 `Groups/<name>/Agents/`
- `cleanupZombies(pattern)` — 清理测试 Agent（正则匹配 `real-test-*`, `test-agent-*`, `temp-*`, `debug-*`）

**文件系统布局**:
```
Agents/
└── <agent-name>/
    ├── config.json              # Agent 配置
    ├── CLAUDE.md                # Agent 身份/系统提示
    ├── chat/
    │   └── session.json         # 聊天历史 (最近100条, v2)
    ├── email/
    │   └── *.md                 # 邮件收件箱 (YAML frontmatter)
    ├── .mind/
    │   └── memory/
    │       └── <key>.md         # 长期记忆条目
    ├── .todo                    # 任务列表
    ├── .workflow-notifications/
    │   └── <runId>_<stepId>.json # 工作流任务通知
    └── .task-reports/
        └── <stepId>.json        # 任务报告 (relay 路径回退)
```

### 2.4 执行阶段

三种执行路径，**全部通过 relay**：

| 路径 | 入口 | 调用链 | 工具支持 |
|------|------|--------|----------|
| 直接聊天 | `AgentProxy.chat()` | → `relay()` → AI Provider | ❌ |
| 自动响应 | `autoRespond()` → `chatOnce()` | → `createChatStream()` → `relay()` | ❌ |
| 工作流 | `WorkflowEngine` → `notifyAgent()` → `ChatStepExecutor` | → `createChatStream()` → `relay()` | ❌ |

### 2.5 终止阶段

```
DELETE /api/agents?name=X
  → registry.remove(name)
  → proxy.destroy()
      ├─ 停止 claude.exe 进程（如果存在）
      └─ 清除缓存
  → 磁盘目录保留（可单独删除）
```

---

## 3. Task 执行流程

### 3.1 Task 来源

Task 来自三个渠道：

1. **工作流引擎** — `WorkflowEngine.execute()` → `notifyAgent()` 写入 `.workflow-notifications/`
2. **用户直接消息** — `POST /api/agents/[name]/chat`
3. **自动响应信号** — `autoRespond()` 检测邮件、群聊 @mention、工作流通知

### 3.2 工作流驱动的 Task 执行流程

```
WorkflowEngine.execute(def, group)
  │
  ├─ 创建 WorkflowRunRecord (runId, status, steps)
  ├─ 保存 checkpoint 到 Groups/<group>/.checkpoints/<runId>/
  │
  ├─ executeDag(runId, def)
  │   ├─ 构建 DAG 节点 (lazy instantiation)
  │   ├─ 自动完成 trigger steps
  │   └─ schedule(runId)
  │       │
  │       ├─ 找到所有依赖已完成的 ready steps
  │       └─ 对每个 ready step → execNode()
  │
  ▼
execNode(step, runId, def)  [executor.ts:315]
  │
  ├─ trigger step → 自动完成
  │
  ├─ human_approval → 暂停 DAG，等待 submitApproval()
  │
  ├─ SimulatedStepExecutor → 直接执行（无 AI 调用，测试用）
  │
  ├─ ChatStepExecutor → createChatStream() → relay() → 读取 .task-reports/
  │
  └─ 回调模型 (生产路径):
      │
      ├─ notifyAgent() [executor.ts:528]
      │   ├─ 构建上游步骤上下文 (传递闭包, 截断到 4000 字符)
      │   ├─ 写入 .workflow-notifications/<runId>_<stepId>.json
      │   │   包含提示: "你必须调用 workflow_callback MCP 工具来报告结果"
      │   ├─ 加入 agent 任务队列
      │   ├─ 发射 TASK_ASSIGNED 事件
      │   └─ autoRespond(agent, { force: true })
      │
      ▼
autoRespond() [auto-respond.ts]
  │
  ├─ buildSignal() 检测工作流通知
  │   └─ 设置 signal.urgent = true, hasWorkflowTasks = true
  │
  ├─ chatOnce(agent, prompt, undefined, { noMcp: false })
  │   └─ createChatStream() → relay()  ← ⚠️ 断裂点
  │       返回纯文本，Agent 无法调用 workflow_callback 工具
  │
  ├─ processWorkflowCallbacks(agent, reply) [auto-respond.ts:356-395]
  │   ├─ 正则匹配 reply 中的 workflow_callback(runId="...", stepId="...", ...)
  │   │   match = reply.match(/workflow_callback\s*\(\s*runId\s*=\s*"([^"]+)".../)
  │   ├─ 如果匹配 → 提取 status + summary → engine.callback()
  │   └─ 如果不匹配 → 使用整个 reply 作为 output → engine.callback()
  │
  ▼
engine.callback(runId, stepId, output) [callbacks.ts:39]
  │
  ├─ 验证 step 在 WAITING 状态
  ├─ 清除超时定时器
  ├─ 检测占位符/假输出 (正则模式) → 标记 FAILED
  ├─ 自动保存输出到 Groups/<group>/outputs/<stepId>.md
  ├─ 状态转换 (COMPLETED / FAILED)
  ├─ Token 经济: 成功奖励 / 失败惩罚
  ├─ 保存 checkpoint
  └─ evaluatePostStep()
      ├─ 路由评估 (success(), failure(), contains(), score > N)
      ├─ 审查注入 (reviewer)
      └─ 重新调度
```

### 3.3 Task 报告回退机制

由于 relay 路径不支持工具调用，系统设计了两个脆弱的回退方案：

**回退 1 — 正则解析文本回调**:
```
Agent 回复文本中如果包含类似以下格式的文本：
  workflow_callback(runId="xxx", stepId="yyy", status="COMPLETED", summary="...")
则通过正则提取参数，手动调用 engine.callback()
```

**回退 2 — 任务报告文件**:
```
ChatStepExecutor 读取 .task-reports/<stepId>.json
如果文件存在 → 解析 { status, summary, details }
如果不存在 → 使用整个回复文本作为 output
```

这两个回退方案极不可靠，因为它们依赖 LLM 按照精确的文本格式输出工具调用，而 relay 路径无法保证这一点。

---

## 4. Tool 调用流程

### 4.1 MCP 服务器架构

```
mcp/group-server.ts — 独立 Node.js 进程，通过 stdin/stdout 的 JSON-RPC 通信
  │
  ├─ 构建方式: scripts/build-mcp.mjs (esbuild) → mcp/group-server.mjs
  ├─ 启动方式: node group-server.mjs <agentName>
  ├─ 协议: initialize → tools/list → tools/call
  │
  └─ 工具注册 (11 个模块):
      ├─ groupTools()        — 15 个: group_list, group_send, group_read, ...
      ├─ communicationTools() — 2 个: email_send, decide
      ├─ workflowTools()     — 12 个: workflow_callback, workflow_claim, ...
      ├─ agentTools()        — agent_create, agent_memory
      ├─ consensusTools()    — consensus_list, consensus_submit, consensus_decide
      ├─ memoryTools()       — memory 写/读/搜索/列表/删除
      ├─ taskTools()         — 任务报告
      ├─ economyTools()      — Token 操作
      ├─ searchTools()       — web_search
      ├─ hierarchyTools()    — 组织架构操作
      └─ managedTools()      — HTTP 工具代理
                        总计: 55+ 个工具
```

### 4.2 工具调用流程（设计 vs 实际）

```
【设计路径 — SDK + MCP (死代码)】
Agent Brain (Claude SDK)
  │
  ├─ query() 初始化
  │   ├─ mcpServers: { 'group-chat': { command, args, env } }
  │   │   └─ 启动 mcp/group-server.mjs <agentName> 作为子进程
  │   ├─ allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', ...]
  │   └─ permissionMode: 'bypassPermissions'
  │
  ├─ SDK 自动管理 MCP 协议:
  │   ├─ initialize → tools/list → 获取 55+ 工具定义
  │   └─ 将工具定义发送给 Claude API 的 tools 参数
  │
  ├─ Claude API 返回 tool_use block
  │   └─ SDK 调用 MCP server 的 tools/call
  │       ├─ 输入验证 (路径遍历检查)
  │       ├─ 权限检查 (checkToolPermission)
  │       ├─ 模块化处理器分发 (first match wins)
  │       └─ 返回 { content: [{ type: 'text', text }], isError? }
  │
  ├─ SDK 将 tool_result 发回 Claude API
  │
  └─ 循环直到无更多 tool_use → 输出最终文本


【实际路径 — Relay (活跃, 无工具)】
createChatStream() [chat.ts:510]
  │
  ├─ ⚠️ 第 514-559 行: 始终路由到 relay
  │   try {
  │     const { relay } = await import('./relay');
  │     const result = await relay({ agent, messages, model });
  │     // 只产生 'text' 和 'done' 事件
  │     return stream;  ← 永远在这里返回
  │   } catch (err) {
  │     return quickError(`Relay error: ${err.message}`);
  │   }
  │
  └─ 第 561-816 行: SDK + MCP 路径 (死代码, 永远不可达)
      ├─ buildBaseOptions() — 构建 mcpServers, allowedTools 配置
      ├─ query() — Claude SDK 调用
      ├─ 处理 tool_use / tool_result / thinking 事件
      └─ 多轮工具调用循环
```

### 4.3 relay() 为何不支持工具调用

**RelayRequest** (`relay.ts:27`) — **没有 `tools` 字段**:
```typescript
export interface RelayRequest {
  agent: string;
  messages: Array<{ role: string; content: string }>;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  // ❌ 没有 tools 字段
}
```

**RelayResponse** (`relay.ts:36`) — **没有 `tool_calls` 字段**:
```typescript
export interface RelayResponse {
  content: string;  // ❌ 仅文本
  usage: { tokensIn, tokensOut, cost };
  balance: number;
  model: string;
  latencyMs: number;
  // ❌ 没有 tool_calls 字段
}
```

**forwardToProvider()** (`relay.ts:267`) — **不发送 `tools` 参数**:
```typescript
// Anthropic 路径:
const body = { model, messages, max_tokens: maxTokens };
if (systemPrompt) body.system = systemPrompt;
// ❌ 没有 body.tools!
const res = await fetch(`${baseUrl}/v1/messages`, { ... });

// 返回仅文本:
return {
  content: data.content?.[0]?.text || '',  // ❌ 忽略 tool_use blocks
  tokensIn: data.usage?.input_tokens || 0,
  tokensOut: data.usage?.output_tokens || 0,
};
```

### 4.4 三条路径对比

| 特性 | Relay (活跃) | SDK+MCP (死代码) | claude-proxy (死代码) |
|------|-------------|------------------|----------------------|
| 发送 `tools` 给 API | ❌ | ✅ (通过 SDK) | ✅ (直接) |
| 处理 `tool_use` 响应 | ❌ | ✅ | ✅ |
| 执行工具 | ❌ | ✅ (通过 MCP) | ✅ (本地) |
| Agentic 循环 | ❌ 单次请求 | ✅ 多轮 | ✅ 多轮 |
| MCP 服务器启动 | ❌ | ✅ | ❌ (直接导入) |
| RAG 注入 | ✅ 在 system prompt | ❌ | ✅ 工具结果后 |
| Token 计费 | ✅ | ✅ (通过 HTTP) | ✅ (通过 usage) |
| **从 createChatStream 可达** | **✅ 始终** | ❌ 死代码 | ❌ 死代码 |

### 4.5 Tool Registry（运行时 HTTP 工具注册表）

除了 MCP 工具系统外，还有一个独立的轻量级 HTTP 工具注册表 (`tool-registry.ts`):
- `BUILTIN_TOOLS`: `web_search` (默认禁用)
- `callManagedHttpTool()`: 通过 `fetch()` 执行 HTTP 工具
- 自定义工具存储在 `.mind/tools.json`
- **这不是 MCP 工具系统** — 这是一个轻量级 HTTP 工具代理

---

## 5. Memory 读写流程

### 5.1 三层 Memory 架构

```
┌─────────────────────────────────────────────────┐
│ Short-term Memory (短期记忆)                     │
│ ├─ 存储: Agents/<name>/chat/session.json        │
│ ├─ 管理: chat.ts (最近 100 条消息, 截断)         │
│ └─ 生命周期: 单次会话                             │
├─────────────────────────────────────────────────┤
│ Long-term Memory (长期记忆)                      │
│ ├─ 存储: .mind/agents/<name>/memory/<key>.md    │
│ ├─ 格式: Markdown + YAML frontmatter             │
│ ├─ 管理: memory.ts                               │
│ └─ 生命周期: 持久化                               │
├─────────────────────────────────────────────────┤
│ Entity Memory (实体记忆)                         │
│ ├─ 存储: Groups/<group>/TASK_SPEC.md + config   │
│ └─ 生命周期: 群组级持久化                          │
└─────────────────────────────────────────────────┘
```

### 5.2 Memory 数据结构

```typescript
// memory.ts:32-37
interface MemoryEntry {
  key: string;
  content: string;      // 读取时截断到 2000 字符
  created: number;
  updated: number;
}
```

存储格式 (Markdown + YAML frontmatter):
```yaml
---
key: <key>
created: <ISO>
updated: <ISO>
---
<content>
```

### 5.3 Memory 写入流程

```
writeMemory(agent, key, content) [memory.ts:40]
  │
  ├─ 原子写入 (atomicWrite: tmp → rename)
  ├─ 保留 created 时间戳 (更新时)
  ├─ 失效缓存:
  │   ├─ memoryCache (agent 级)
  │   ├─ searchCache (搜索结果级)
  │   └─ baseOptionsCache (系统提示级, 因为嵌入了 memory)
  │
  └─ ⚠️ 不会自动索引到 RAG
      (需要手动 POST /api/rag 触发索引)
```

### 5.4 Memory 读取流程

```
readMemory(agent, key) [memory.ts:71]
  └─ 直接解析文件

listMemory(agent) [memory.ts:182]
  └─ 读取所有 .md 文件, 按 updated 降序排列

getMemoryContext(agent) [memory.ts:226]
  │
  ├─ 构建 [长期记忆] 块
  ├─ Token 预算 (默认 800 tokens)
  ├─ 最近优先 (most-recent first)
  │
  └─ 被以下位置调用:
      ├─ agent-proxy.ts:431  → buildSystemPrompt()
      └─ chat.ts:361         → buildBaseOptions()
```

### 5.5 Memory 检索流程（双通道语义搜索）

```
searchMemory(agent, query, topK=5) [memory.ts:114]
  │
  ├─ Hybrid 60/40 评分:
  │   score = 0.6 * cosineSimilarity(queryVec, entryVec)   // SimHash 语义
  │         + 0.4 * sparseCosine(queryTfIdf, entryTfIdf)   // TF-IDF 关键词
  │
  ├─ 动态导入 ./embedding
  │   └─ 如果嵌入模型不可用 → 回退到纯 TF-IDF
  │
  ├─ 中文感知分词 (unigrams + bigrams)
  │
  └─ 结果缓存 (MD5 哈希, 8 字符 key) → agentCache
```

### 5.6 Memory 如何影响 Agent 决策

**当前状态：被动注入，不主动影响决策**

```
Agent 决策流程中的 Memory 角色:

1. 系统 Prompt 构建:
   buildSystemPrompt()
     → getMemoryContext() → 注入最近记忆到 system prompt (800 token)
   → Agent 被动看到记忆，但无运行时检索

2. Relay 检索:
   relay.ts ragSearch() (仅 relay 路径)
     → ragQuery() + searchMemory() → 拼接结果注入 system prompt
   → 但 relay 是活跃路径，所以这条路径是活跃的

3. ⚠️ 无执行→记忆反馈循环:
   - 评估/评分写入 LearningRecord (JSONL)
   - 但这些记录从不回写到 Memory 或 RAG 索引
   - 没有任务执行后的自动 writeMemory
```

### 5.7 Learning 系统（两个，命运不同）

**系统 1 — LearningProxy (活跃但未闭环)**:
```typescript
interface LearningRecord {
  verdict: 'APPROVED' | 'NEEDS_REVISION' | 'REJECTED';
  score: number;
  feedback: string;
}
// 存储: .mind/learning/learning-<group>.jsonl
// 写入: 通过 /api/scoring 路由
// ⚠️ 读取: 仅 API 查询，不回写到 Memory 或 RAG
```

**系统 2 — LearningTracker (死模块)**:
```typescript
// learning-tracker.ts
recordCollaboration() / getCollaborationHistory() / getStrategyStats()
// ⚠️ 完全死代码 — 从未被导入或调用
```

---

## 6. Workflow 控制流程

### 6.1 Workflow 引擎架构

```
src/lib/workflow/
├── types.ts        (18KB)  — 类型定义, 枚举, YAML 解析器
├── engine.ts       (31KB)  — WorkflowEngine 主编排器
├── executor.ts     (30KB)  — execNode(), notifyAgent(), StepExecutor
├── callbacks.ts    (30KB)  — callback(), claim(), evaluatePostStep()
├── scheduler.ts            — DAG 调度, lazy instantiation
└── state-machine.ts        — 步骤状态转换 (VALID_TRANSITIONS)
```

### 6.2 Workflow 数据结构 (DAG)

```typescript
// workflow/types.ts:151
interface WorkflowDefinition {
  name: string;
  description?: string;
  steps: WorkflowStep[];
  concurrency?: number;
  trigger?: WorkflowTrigger;
}

// workflow/types.ts:79
interface WorkflowStep {
  id: string;
  agent: string;
  action: string;
  prompt: string;
  dependsOn: string[];        // 前置依赖
  routes?: RouteCondition[];  // 条件分支
  onFailure?: string;         // 补偿步骤
  onReject?: string;          // 审查拒绝处理
  onApprove?: string;         // 审查通过处理
  retry?: number;             // 最大重试次数 (默认 3)
  timeout?: number;           // 超时 (ms)
  reviewer?: string;          // 审查者
  reward?: number;            // Token 奖励
  budget?: number;            // Token 预算
}

// 运行时节点
interface DagNode {
  deps: string[];
  dependents: string[];
  status: StepStatus;         // PENDING → WAITING → COMPLETED/FAILED
  output: string;
  error?: string;
  retryCount: number;
  maxRetries: number;
  rejectCount: number;
  notifiedAt?: number;
  _timeoutTimer?: NodeJS.Timeout;
}
```

### 6.3 Workflow 执行流程

```
triggerWorkflow() [workflow-bridge.ts:51]
  │
  ├─ parseWorkflowYaml() → WorkflowDefinition
  │
  └─ engine.execute(def, group) [engine.ts:116]
      │
      ├─ 创建 WorkflowRunRecord (runId, status, steps)
      ├─ 创建 AbortController
      ├─ 保存 checkpoint
      │
      └─ executeDag(runId, def) [engine.ts:619]
          │
          ├─ 构建 DAG 节点 (lazy instantiation from YAML)
          ├─ 自动完成 trigger steps
          │
          └─ schedule(runId) [scheduler.ts:33]
              │
              ├─ Lazy-instantiate: 所有依赖已完成的步骤
              ├─ 找到 ready steps
              │
              └─ 对每个 ready step → execNode()
                  │
                  ├─ trigger → 自动完成
                  ├─ human_approval → 暂停等待
                  ├─ SimulatedStepExecutor → 直接执行
                  ├─ ChatStepExecutor → createChatStream() → relay()
                  │
                  └─ 生产回调路径:
                      notifyAgent() → 写通知 → autoRespond()
                      → 等待 callback() → 推进下一步
```

### 6.4 状态转换

```
StepStatus 状态机:

PENDING ──(execNode)──→ WAITING ──(callback: success)──→ COMPLETED
    │                      │
    │                      ├──(callback: failure)──→ FAILED
    │                      │
    │                      ├──(timeout, retryCount < maxRetries)──→ PENDING (重试)
    │                      │
    │                      ├──(审查拒绝, onReject='retry')──→ PENDING (带反馈重试)
    │                      │
    │                      └──(审查拒绝, maxRejectRetries 超出)──→ FAILED
    │
    └──(10分钟僵尸清理)──→ COMPLETED (如果所有步骤完成) / FAILED
```

### 6.5 失败恢复机制

| 机制 | 位置 | 描述 |
|------|------|------|
| **超时重试** | executor.ts:353 | `retryCount < maxRetries` (默认 3) → 转回 PENDING |
| **竞态恢复** | executor.ts:251 | `checkForCompletedWork()` — 检查 .task-reports/ 文件 |
| **断路器** | executor.ts:429 | 每 Agent: 3 次失败 → 60s 冷却 (OPEN 状态) |
| **补偿步骤** | engine.ts:366 | `onFailure` 步骤在失败时触发 |
| **审查拒绝重试** | callbacks.ts:355 | `onReject: 'retry'` → 带累积反馈重新入队 (最大 3 次) |
| **僵尸清理** | engine.ts:392 | 10 分钟超时 → 强制 COMPLETED/FAILED |
| **负载感知重试** | engine.tick() | BLOCKED 状态自动重试 (系统过载时暂停) |

### 6.6 Checkpoint 恢复

```
workflow-checkpoint.ts:
  存储: Groups/<group>/.checkpoints/<runId>/
    ├── meta.json          — 运行元数据 (workflowName, startedAt, status)
    └── <stepId>.json      — 每步检查点 (status, output, retries, duration)

恢复流程:
  1. recoverRunningWorkflows() [workflow-bridge.ts:312]
     → 标记 >10min 卡住的运行为 failed
  
  2. engine.recoverCheckpoints() [engine.ts:550]
     → findIncompleteRuns()
     → 重新创建 WorkflowRunRecord (已完成步骤标记)
     → 恢复 executeDag()
  
  3. workflow-state.json (每组)
     → 磁盘回退 (引擎冷启动时)
```

### 6.7 路由评估（条件分支）

GitHub Actions 风格的条件表达式 (`callbacks.ts:390`):

```yaml
routes:
  - condition: "success() && score > 80"
    to: "publish"
  - condition: "failure()"
    to: "revise"
  - condition: "contains(output, 'TODO')"
    to: "review"
```

支持函数: `success()`, `failure()`, `contains()`, `startsWith()`, `regex:pattern`
支持逻辑: `AND`, `OR`, `NOT` 复合条件

---

## 7. 当前存在的问题

### 7.1 问题总览

基于 AgentBench 实验结果和全量源码审计，当前系统存在 **5 个核心问题** 和 **大量已建未接入的模块**。

**AgentBench 基线成绩**: 43.83/100 (成功率 25%, 3/12 任务成功)

| 问题 | 严重度 | 影响范围 | Benchmark 表现 |
|------|--------|----------|----------------|
| P1: Tool 调用链断裂 | 🔴 致命 | 全系统 | Tool Usage 33.33/100 |
| P2: Workflow 缺少动态管理 | 🔴 严重 | Long Horizon 任务 | Replanning 成功率 0% |
| P3: Memory 未形成学习 | 🟡 中等 | 全系统 | Memory 利用率 25% |
| P4: Agent 通信过于简单 | 🟡 中等 | 协作质量 | 协作效率低 |
| P5: RAG 检索质量不足 | 🟡 中等 | 知识任务 | Knowledge 46.67/100 |

### 7.2 问题 1：Tool 调用链断裂 (致命)

**表现**: Agent 能够判断需要工具，但实际调用失败

**根因**: `createChatStream()` (chat.ts:510-559) 始终通过 relay 路由，relay 不支持工具调用

**断裂链路**:
```
Thought (Agent 判断需要工具)
  ↓
Action (试图调用工具)
  ↓ ❌ 断裂 — relay 不发送 tools 参数
Tool (无法执行)
  ↓
Observation (无法获得工具结果)
  ↓
无法形成 Thought → Action → Tool → Observation 闭环
```

**影响**:
- Agent 无法调用 `workflow_callback` → 工作流无法推进
- Agent 无法调用 `group_send` → 群聊协作失败
- Agent 无法调用 `email_send` → 邮件通信失败
- Agent 无法调用 `memory` 工具 → 记忆写入失败
- Agent 无法调用 `consensus` 工具 → 共识审批失败

**当前脆弱的回退方案**:
1. `processWorkflowCallbacks()` — 正则解析回复文本中的 `workflow_callback()` 格式
2. `.task-reports/` 文件 — 期望 Agent 写入 JSON 文件（但 Agent 无文件写入能力）

**已建未接入的修复路径**:
- `claude-proxy.ts` — 完整的工具调用实现（`getMcpTools()`, `executeTool()`, 多轮循环）
- Claude Agent SDK 路径 — `query()` + `mcpServers` 配置

**Benchmark 证据**:
- Tool Usage 类任务: 1/3 成功 (33.33%)
- 总工具调用: 13 次, 5 次成功, 8 次失败 (38.5% 成功率)
- 主要失败原因: "Relay path does not support tool calls"

### 7.3 问题 2：Workflow 缺少动态管理能力 (严重)

**表现**: Long Horizon 任务失败, replanning success = 0

**当前流程**:
```
Plan → Execute → Failure → Stop
```

**缺失能力**:
```
Plan → Execute → Failure Detection → Replanning → Workflow Modification → Retry
```

**具体缺失**:
- ❌ 无 Failure Detection 机制 — 失败直接标记 FAILED，不分析原因
- ❌ 无 Replanning 能力 — 无法重新规划 DAG 结构
- ❌ 无 Workflow Modification — 无法动态添加/删除/修改步骤
- ❌ 无 Subtask 创建 — 无法将失败任务分解为子任务
- ❌ 无无用分支终止 — 无法终止不产生价值的执行分支

**已有的有限恢复机制**:
- ✅ 超时重试 (maxRetries=3) — 但只是简单重试，不修改计划
- ✅ 补偿步骤 (onFailure) — 但需要预定义，非动态
- ✅ 审查拒绝重试 (onReject='retry') — 但仅限于审查场景
- ✅ 断路器 (3次失败→60s冷却) — 但不触发重规划

**Benchmark 证据**:
- Long Horizon 类任务: 0/3 成功 (45.33/100, 1 partial)
- Failed planning ratio: 100% (所有有工作流的任务都失败了)
- Replanning success rate: 0%
- Self-correction rate: 0%

### 7.4 问题 3：Memory 存在但未形成学习 (中等)

**表现**: Memory 读取存在，但几乎不影响 decision

**当前状态**: Memory = Storage (存储)

**缺失**: 需要升级为 Experience Memory (经验记忆)

**具体问题**:
1. **无执行→记忆反馈循环**:
   - 评估/评分写入 `LearningRecord` (JSONL)
   - 但这些记录从不回写到 Memory 或 RAG 索引
   - 没有任务执行后的自动 `writeMemory`

2. **Memory 被动注入, 不主动检索**:
   - `getMemoryContext()` 注入最近记忆到 system prompt (800 token)
   - 但无运行时基于当前任务的记忆检索

3. **无经验提取**:
   - 失败/成功的经验没有被结构化提取
   - 没有 `{task_context, situation, action, observation, failure, root_cause, solution, confidence}` 结构

4. **LearningTracker 死模块**:
   - `learning-tracker.ts` 的 `recordCollaboration()` / `getCollaborationHistory()` 从未被调用

5. **无 Memory 轨迹记录**:
   - 每次 write/read/retrieve/influence decision 没有被记录
   - 无法分析 Memory 对决策的实际影响

**Benchmark 证据**:
- Memory retrieval rate: 33%
- Memory utilization rate: 25%
- Performance improvement after memory: 0%

### 7.5 问题 4：Agent 通信过于简单 (中等)

**表现**: request 多, 但 critique/verification/approval 几乎不存在

**当前消息类型**:
- Group chat 消息 (Markdown 文件)
- Email (Markdown 文件)
- 事件 (EventMessage 对象)
- 工作流通知 (JSON 文件)
- 任务报告 (JSON 文件)

**缺失的结构化通信**:
- ❌ PROPOSAL — Agent 提出方案
- ❌ CRITIQUE — Agent 批评/质疑
- ❌ VERIFY — Agent 验证/确认
- ❌ APPROVAL — Agent 批准
- ❌ REJECT — Agent 拒绝

**当前共识机制** (`consensus.ts`):
- 有审批逻辑 (owner/admin/PM 审批)
- 有对抗性审查 (adversarial review)
- 有阈值逻辑 (N of M)
- 但这些是**治理审批**，不是**Agent 间知识协作**
- 且 consensus 工具通过 MCP 调用，但 relay 路径无法调用工具

**需要的升级**: 增加结构化通信机制，每条消息记录 `{sender, receiver, message_type, content, effect}`

### 7.6 问题 5：RAG 检索质量不足 (中等)

**当前 RAG 状态**:
- ✅ LanceDB 向量数据库 (384 维 BGE-small-zh)
- ✅ 结构感知分块 (512 token, 50 overlap, 尊重 Markdown 标题)
- ✅ SimHash 去重 (64-bit, Hamming ≤ 3)
- ✅ 基础 BM25 (on-the-fly, 在检索结果集上计算)
- ✅ 线性融合 (0.4 * BM25 + 0.6 * neural)
- ✅ Neural reranking (BGE-reranker-base-zh)

**已建未接入的增强**:

| 模块 | 功能 | 状态 |
|------|------|------|
| `rag-enhanced.ts` | RRF 融合, 持久化 BM25, 查询+嵌入缓存, SimHash 持久化, 混合 reranker (0.3 fused + 0.7 reranker) | ❌ 从未被导入 |
| `bm25-index.ts` | 全局持久化 BM25 索引 (docFreq/termFreqs/docLengths) | ❌ 仅被 rag-enhanced 使用 |
| `rag-eval.ts` | RRF + Precision@K/Recall@K/MRR/NDCG/avg latency | ❌ 从未被调用 |
| `rag-cache.ts` | LRU 查询缓存 (TTL 1h) + 嵌入缓存 | ❌ 仅被 rag-enhanced 使用 |
| `rag-indexer.ts` | 后台索引任务队列 | ❌ 已导入但从未调用 |

**缺失**:
- ❌ RRF (Reciprocal Rank Fusion) 未启用 — 当前使用线性融合
- ❌ 持久化 BM25 索引未启用 — 当前每次查询重新计算
- ❌ 查询缓存未启用 — 每次查询都重新嵌入+检索
- ❌ RAG 评估指标未启用 — 无法衡量检索质量
- ❌ 后台索引未启用 — 无自动会话/记忆重新索引

**两个并行的嵌入系统**:
- `rag.ts` — 自带 `embed()` (384 维, @xenova/transformers)
- `embedding.ts` — 独立实现 (512 维, 尝试 ONNX 后 transformers)
- `memory.ts` 使用 `embedding.ts`, `rag.ts` 使用自己的 → 不一致

### 7.7 已建未接入模块总览

这是最关键的发现 — 代码库中存在大量完整实现但从未接入运行时的模块：

| 模块 | 大小 | 功能 | 接入状态 |
|------|------|------|----------|
| **SDK+MCP 工具调用路径** | chat.ts:561-816 | 完整的工具调用循环 | ❌ 死代码 |
| **claude-proxy provider** | 18KB | 直接 API + 工具调用 + 多轮循环 | ❌ 死代码 |
| `token-budget.ts` | 8KB | 每日/周/月预算限制, 速率限制 | ❌ 从未被导入 |
| `token-audit.ts` | 12KB | SHA-256 链式审计, 篡改检测, 异常检测 | ❌ 仅被 token-enhanced 使用 |
| `token-enhanced.ts` | 19KB | 连续奖励, 时间奖励, 兑换码, 批量折扣 | ❌ 从未被导入 |
| `rag-enhanced.ts` | 10KB | RRF 融合, 持久化 BM25, 缓存, 混合 reranker | ❌ 从未被导入 |
| `bm25-index.ts` | 7KB | 全局持久化 BM25 索引 | ❌ 仅被 rag-enhanced 使用 |
| `rag-eval.ts` | 4.4KB | RAGAS 评估, RRF, Precision/Recall/MRR/NDCG | ❌ 从未被调用 |
| `rag-cache.ts` | 3.4KB | 多级查询+嵌入缓存 | ❌ 仅被 rag-enhanced 使用 |
| `rag-indexer.ts` | 4.8KB | 后台索引任务队列 | ❌ 已导入但从未调用 |
| `learning-tracker.ts` | — | 协作模式记录 | ❌ 完全死代码 |

**影响**: AgentBench 研究报告估计，激活这些模块 (P0+P1 修改) 可将分数从 43.83 提升到 75-85，将失败率从 75% 降低到 15-25%。

### 7.8 架构缺陷总结

```
┌─────────────────────────────────────────────────────────────────┐
│                    当前架构的核心断裂点                           │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ┌─────────┐     ┌──────────┐     ┌──────────────────┐         │
│  │  Agent   │────→│  Relay   │────→│  AI Provider     │         │
│  │  Brain   │     │  (无工具) │     │  (无 tools 参数)  │         │
│  └─────────┘     └──────────┘     └──────────────────┘         │
│       │                                              │          │
│       │ ❌ 无法调用工具                    ❌ 无法返回 tool_use  │
│       │                                              │          │
│       ▼                                              ▼          │
│  ┌─────────┐     ┌──────────┐     ┌──────────────────┐         │
│  │  Tool   │     │ Workflow │     │  Communication   │         │
│  │  MCP    │     │  Engine  │     │  (群聊/邮件/共识)  │         │
│  │  (55+)  │     │  (DAG)   │     │                  │         │
│  └─────────┘     └──────────┘     └──────────────────┘         │
│   ❌ 不可达        ⚠️ 回退方案      ⚠️ 仅文本, 无结构化消息       │
│                                                                 │
│  ┌─────────┐     ┌──────────┐     ┌──────────────────┐         │
│  │ Memory  │     │   RAG    │     │  Enhanced Stack  │         │
│  │ (存储)  │     │  (基础)  │     │  (全部未接入)     │         │
│  └─────────┘     └──────────┘     └──────────────────┘         │
│   ⚠️ 无学习反馈    ⚠️ 无RRF/缓存    ❌ 死代码                  │
│                                                                 │
├─────────────────────────────────────────────────────────────────┤
│  缺失的控制平面:                                                │
│  ❌ Scheduler (任务调度/失败处理/重规划)                         │
│  ❌ Failure Analyzer (失败分类/根因分析)                         │
│  ❌ Reviewer (失败反思/替代方案)                                 │
│  ❌ Experience Memory (经验提取/轨迹记录)                       │
│  ❌ Structured Communication Protocol                            │
└─────────────────────────────────────────────────────────────────┘
```

### 7.9 Benchmark 失败分类统计

基于 AgentBench 实验结果 (exp_2026-08-17T03-39-57):

| 失败类型 | 占比 | 根因 |
|----------|------|------|
| Tool Usage Failure | 44.4% | Relay 路径不支持工具调用 |
| Planning Failure | 22.2% | 无重规划能力, 工作流失败后停止 |
| Knowledge Failure | 16.7% | RAG 检索质量不足, 增强模块未接入 |
| Communication Failure | 11.1% | Agent 间无法通过工具协作 |
| Environment Failure | 5.6% | Node.js 环境限制 |

**关键指标**:
- 总体成功率: 25% (3/12)
- 平均 Token 消耗: 2,283 tokens/task
- 平均执行时间: 4,717ms
- 工具调用成功率: 38.5% (5/13)
- 记忆利用率: 25%
- 自动响应触发率: 60%
- 自我纠正率: 0%
- 重规划成功率: 0%

---

## 附录：关键文件索引

### 核心引擎
| 文件 | 大小 | 功能 |
|------|------|------|
| `src/lib/chat.ts` | 37KB | 聊天引擎, createChatStream (断裂点) |
| `src/lib/relay.ts` | 15KB | Relay 路径 (活跃, 无工具) |
| `src/lib/auto-respond.ts` | 27KB | 自动响应, 工作流回调正则解析 |
| `src/lib/agent-proxy.ts` | 26KB | Agent 代理, SDK 配置构建 |
| `src/lib/agent-registry.ts` | — | Agent 注册表, 磁盘发现 |
| `src/lib/agent-types.ts` | — | Agent 类型定义 |

### Workflow
| 文件 | 大小 | 功能 |
|------|------|------|
| `src/lib/workflow/engine.ts` | 31KB | WorkflowEngine 主编排器 |
| `src/lib/workflow/executor.ts` | 30KB | execNode, notifyAgent, StepExecutor |
| `src/lib/workflow/callbacks.ts` | 30KB | callback, claim, evaluatePostStep |
| `src/lib/workflow/scheduler.ts` | — | DAG 调度 |
| `src/lib/workflow/types.ts` | 18KB | 类型定义, YAML 解析 |
| `src/lib/workflow-checkpoint.ts` | — | Checkpoint 持久化 |
| `src/lib/workflow-bridge.ts` | — | 单例引擎 + 公共 API |

### Memory & RAG
| 文件 | 大小 | 功能 |
|------|------|------|
| `src/lib/memory.ts` | — | 三层 Memory, 语义搜索 |
| `src/lib/rag.ts` | 36KB | 基础 RAG (活跃) |
| `src/lib/rag-enhanced.ts` | 10KB | 增强 RAG (❌ 未接入) |
| `src/lib/bm25-index.ts` | 7KB | 持久化 BM25 (❌ 未接入) |
| `src/lib/rag-eval.ts` | 4.4KB | RAG 评估 (❌ 未接入) |
| `src/lib/rag-cache.ts` | 3.4KB | 查询缓存 (❌ 未接入) |
| `src/lib/rag-indexer.ts` | 4.8KB | 后台索引 (❌ 未调用) |
| `src/lib/embedding.ts` | — | 独立嵌入实现 |

### Token Economy
| 文件 | 大小 | 功能 |
|------|------|------|
| `src/lib/token-economy.ts` | 23KB | 基础经济 (活跃) |
| `src/lib/token-budget.ts` | 8KB | 预算限制 (❌ 未接入) |
| `src/lib/token-audit.ts` | 12KB | 审计链 (❌ 未接入) |
| `src/lib/token-enhanced.ts` | 19KB | 增强经济 (❌ 未接入) |

### Infrastructure
| 文件 | 大小 | 功能 |
|------|------|------|
| `src/lib/event-bus.ts` | 17KB | 事件总线 (17 事件类型) |
| `src/lib/consensus.ts` | 31KB | 共识审批治理 |
| `src/lib/scoring-engine.ts` | 2.4KB | 内容评分 (6 维度) |
| `src/lib/scoring-proxy.ts` | 9.2KB | 评分记录代理 |
| `src/lib/learning-proxy.ts` | — | 学习记录 (活跃但未闭环) |
| `src/lib/learning-tracker.ts` | — | 协作追踪 (❌ 死代码) |
| `src/lib/circuit-breaker.ts` | — | 断路器 |
| `server.ts` | 30KB | WebSocket 服务器 |

### MCP Tools
| 文件 | 功能 |
|------|------|
| `mcp/group-server.ts` | MCP 服务器 (JSON-RPC over stdio) |
| `mcp/tools/group.ts` | 群聊工具 (15 个) |
| `mcp/tools/communication.ts` | 通信工具 (email_send, decide) |
| `mcp/tools/workflow.ts` | 工作流工具 (12 个) |
| `mcp/tools/agent.ts` | Agent 工具 |
| `mcp/tools/consensus.ts` | 共识工具 |
| `mcp/tools/memory.ts` | Memory 工具 |
| `mcp/tools/task.ts` | 任务工具 |
| `mcp/tools/economy.ts` | 经济工具 |
| `mcp/tools/search.ts` | 搜索工具 |
| `mcp/tools/hierarchy.ts` | 层级工具 |
| `mcp/tools/managed.ts` | HTTP 工具代理 |

### Benchmark
| 文件 | 功能 |
|------|------|
| `benchmark/config.ts` | 实验配置 |
| `benchmark/agentbench/tasks.ts` | 12 个基准任务 |
| `benchmark/trajectories/logger.ts` | 轨迹记录器 |
| `benchmark/evaluations/metrics.ts` | 6 维度指标 |
| `benchmark/evaluations/failure.ts` | 7 类失败分类 |
| `benchmark/analysis/comparison.ts` | MAS 对比框架 |
| `benchmark/simulated-runner.ts` | 模拟运行器 |

---

> **下一步**：基于本架构分析，执行九部分系统级修复，从 P1 (Agent Runtime MCP-native 重构) 开始。
