# P4: Experience Memory — 阶段总结

## 阶段目标

将 Mind Agency 的 Memory 系统升级为 Experience Memory，让 Agent 能够从过去的失败和成功中学习。建立 **失败 → 经验 → 检索 → 学习** 的完整闭环，使 Agent 在执行新任务时自动获得相关经验上下文（"上次遇到类似情况怎么处理的？"），避免重复犯错。

**核心原则：** Agents learn from past failures and successes.

## 实现思路

### 问题诊断

P3 的 Failure Analyzer 产生了结构化的失败分析数据（5类26根因），但这些数据只持久化到 `.mind/failure-analysis/` 日志文件中。存在以下问题：

1. **Agent 无法学习：** 失败分析结果不进入 Agent 可检索的记忆系统，Agent 对过去犯过的错误一无所知
2. **无经验检索：** Agent 执行任务前不检索相关经验，反复犯相同的错误
3. **无恢复记录：** 恢复策略是否成功没有被记录，无法知道"retry 能解决 API 超时"这样的知识
4. **Memory 系统不区分类型：** 现有 memory.ts 是通用 key-value 存储，不区分失败经验和成功经验

### 设计决策

```
                    ┌─────────────────────┐
                    │  Failure Analyzer   │
                    │  (P3: 5类26根因)    │
                    └─────────┬───────────┘
                              │ analysis
                              ▼
                    ┌─────────────────────┐
                    │  Experience Memory  │
                    │  (P4: 记录经验)     │
                    │  .mind/experiences/ │
                    └─────────┬───────────┘
                              │
              ┌───────────────┼───────────────┐
              │               │               │
              ▼               ▼               ▼
     ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
     │  dispatchTask│ │ completeTask │ │  getStats    │
     │  (检索经验)  │ │ (记录结果)   │ │  (监控统计)  │
     └──────────────┘ └──────────────┘ └──────────────┘
```

**关键选择：独立模块 vs RAG 集成**

探索发现 RAG 系统使用单一 LanceDB 表（`mind_rag`），不支持自定义集合，`source` 类型是固定联合类型。两个选项：

| 方案 | 优点 | 缺点 |
|------|------|------|
| 独立模块 | 不侵入 RAG 系统；复用 embedding.ts；与 memory.ts 模式一致 | 不能利用 RAG 的 BM25+RRF 融合 |
| RAG 集成 | 利用 RAG 全套搜索能力 | 需修改 source 类型；增加 RAG 负载 |

**选择独立模块**：与 memory.ts 保持一致的架构模式，复用 embedding.ts 的 BGE+TF-IDF 双通道搜索，避免侵入 RAG 系统。后续可通过扩展 `source` 类型将经验索引到 RAG。

## 文件清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/lib/experience-memory.ts` | 新建 | Experience Memory 核心模块（4种经验类型 + 语义搜索 + 统计） |
| `src/lib/scheduler-control.ts` | 修改 | 3处集成：handleFailure（记录失败）、dispatchTask（检索经验）、completeTask（记录恢复/成功） |
| `tests/experience-memory.test.ts` | 新建 | 40+ 单元测试 |
| `mind_agency_repair_report/repair_trajectory/p4_experience_memory.json` | 新建 | P4 修复轨迹 |

## Experience 数据结构

```typescript
interface Experience {
  id: string;
  type: 'failure' | 'recovery' | 'success' | 'lesson';
  task_description: string;
  agent: string;
  tool?: string;
  // 失败上下文
  failure_type?: string;     // tool_failure, planning_failure, ...
  root_cause?: string;       // api_unavailable, rate_limited, ...
  severity?: string;         // low, medium, high, critical
  // 执行动作和结果
  action_taken: string;      // retry, replace_agent, modify_workflow, ...
  action_result: 'succeeded' | 'failed' | 'partial';
  // 学习
  lesson: string;            // "API超时时retry_with_backoff成功解决"
  // 元数据
  timestamp: string;
  tags: string[];
  related_experience_id?: string;  // recovery → failure 链接
}
```

## 代码变更要点

### 1. handleFailure — 记录失败经验

```typescript
// ── Record failure experience to Experience Memory ──
if (analysis) {
  const { extractFromFailureAnalysis } = require('./experience-memory');
  const exp = extractFromFailureAnalysis(analysis, task.description);
  failureExperienceId = exp.id;
}

const failureRecord: FailureRecord = {
  // ... 分析结果 ...
  experienceId: failureExperienceId,  // 关联到经验条目
};
```

### 2. dispatchTask — 检索相关经验

```typescript
// ── Retrieve relevant experiences before dispatch ──
let enrichedPrompt = task.description;
const { getExperienceContext } = require('./experience-memory');
const expContext = await getExperienceContext(task.description, task.assignedAgent, 500);
if (expContext) {
  enrichedPrompt = `${task.description}\n\n${expContext}`;
  // Agent 收到的提示词包含 [经验记忆] 部分
}
```

### 3. completeTask — 记录恢复/成功经验

```typescript
// ── Record recovery/success experience ──
if (task.failureHistory.length > 0) {
  // 任务之前失败过但最终成功 → 记录恢复经验
  const lastFailure = task.failureHistory[task.failureHistory.length - 1];
  recordRecovery(lastFailure.experienceId, recoveryAction, 'succeeded', agent, result);
} else {
  // 任务直接成功 → 记录成功经验
  recordSuccess(task.description, agent, 'direct_execution', undefined, result);
}
```

### 4. 语义搜索（与 memory.ts 相同模式）

```typescript
// 双通道评分：60% 语义 (BGE-small-zh) + 40% 关键词 (TF-IDF)
const results = experiences.map((exp, i) => ({
  experience: exp,
  score: 0.6 * cosineSimilarity(queryVec, expVecs[i])
       + 0.4 * sparseCosine(queryTfIdf, expTfIdfs[i]),
}));
```

## 数据流

```
1. 任务失败
   Observation → Failure Analyzer → analysis
   analysis → extractFromFailureAnalysis() → Experience(type='failure')
   FailureRecord.experienceId = exp.id

2. Scheduler 决策并执行恢复
   decideAction() → retry/replace_agent/modify_workflow/...

3. 任务重试后成功
   completeTask() → 检测 failureHistory.length > 0
   → recordRecovery(failureExpId, action, 'succeeded', agent)
   → Experience(type='recovery', related_experience_id=failureExpId)

4. 新任务到达
   dispatchTask() → getExperienceContext(taskDescription, agent)
   → 语义搜索 .mind/experiences/ → 匹配相关经验
   → 注入到提示词: "[经验记忆] - [failure] tool_failure/api_unavailable: ..."

5. Agent 执行时利用经验
   Agent 看到经验上下文 → 知道上次 API 超时时 retry 成功了
   → 更有信心地执行任务，或主动采取预防措施
```

## 测试覆盖

### experience-memory.test.ts (40+ 用例)

| 测试组 | 用例数 | 覆盖内容 |
|--------|--------|----------|
| recordExperience | 3 | 自动ID、自定义ID、默认标签 |
| getExperience | 2 | 检索、空结果 |
| updateExperience | 3 | 更新、保留ID、不存在 |
| deleteExperience | 2 | 删除、不存在 |
| listExperiences | 5 | 排序、按Agent/类型/失败类型/根因过滤 |
| searchExperiences | 4 | 语义搜索、按Agent/类型过滤、无结果 |
| getRelevantExperiences | 1 | 相关经验检索 |
| getExperienceContext | 3 | 格式化上下文、空结果、Token限制 |
| extractFromFailureAnalysis | 2 | 分析转化、重复标签 |
| recordRecovery | 4 | 成功/部分/失败恢复、不存在 |
| recordSuccess | 1 | 成功经验 |
| recordLesson | 1 | 教训记录 |
| getStats | 2 | 统计、空统计 |
| Query Helpers | 3 | 按Agent/失败类型/根因 |
| getFailureRecoveryRate | 3 | 恢复率、按根因、零失败 |
| ExperienceMemory 单例 | 2 | 方法完整性、功能验证 |

## 执行结果

### Before (P3 状态)
- Failure Analyzer 分析结果只写入 `.mind/failure-analysis/` 日志
- Agent 执行前不检索任何经验
- 恢复策略成功与否不被记录
- 无恢复率统计
- self-correction rate = 0%（Agent 反复犯相同错误）

### After (P4 状态)
- Failure Analyzer 分析自动转化为 Experience 条目存储到 `.mind/experiences/`
- Agent 执行前自动检索相关经验，注入到提示词
- 任务成功后自动记录恢复经验（链接到失败经验）或成功经验
- 恢复率统计（`getFailureRecoveryRate()`）识别哪些失败类型最难恢复
- 经验统计（`getExperienceStats()`）提供按类型/Agent/根因的全面监控
- 形成 failure → recovery → outcome 的完整经验链

## 验证检查

- [x] experience-memory.ts 模块完整（4种经验类型 + 语义搜索 + 统计）
- [x] handleFailure 集成 Experience Memory（记录失败经验）
- [x] dispatchTask 集成 Experience Memory（检索相关经验注入提示词）
- [x] completeTask 集成 Experience Memory（记录恢复/成功经验）
- [x] FailureRecord 添加 experienceId 字段
- [x] getExperienceStats/getRelevantExperiences 方法添加到 SchedulerControl
- [x] experience-memory.test.ts 创建（40+ 用例）
- [x] p4_experience_memory.json 修复轨迹记录
- [ ] 测试实际运行（Node.js 未安装，待环境就绪）
- [ ] TypeScript 编译验证（待 Node.js + tsc 环境）

## 遗留问题与下一步

### 遗留问题
1. **测试未运行：** Node.js 未安装，无法运行 vitest 验证测试通过。
2. **经验上下文注入位置：** 目前经验上下文注入到 `enrichedPrompt`（任务描述后），通过 `enqueueTask` 传递。如果 Agent 不通过任务队列执行（如直接聊天），则不会获得经验上下文。后续可考虑在 `chat.ts` 的 `buildBaseOptions` 中也注入经验上下文。
3. **RAG 集成未实现：** Experience Memory 目前是独立模块，未索引到 LanceDB 向量库。后续可扩展 `RAGDocument.metadata.source` 联合类型加入 `'experience'`，利用 RAG 的 BM25+RRF 融合搜索。

### 下一步 (P5: Reviewer 机制)
P4 的 Experience Memory 让 Agent 能从失败中学习，但缺少主动的质量控制。P5 将增加 Reviewer 机制：
- Agent 完成任务后，Reviewer 审查输出质量
- Reviewer 可以拒绝低质量输出，触发重做
- Reviewer 的审查标准也记录为 Experience
- 与 Scheduler 集成：Reviewer 拒绝 → 触发 modify_workflow 或 create_subtask
