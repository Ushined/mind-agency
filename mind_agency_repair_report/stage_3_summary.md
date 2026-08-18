# P3: Failure Analyzer — 阶段总结

## 阶段目标

为 Mind Agency 的 Scheduler 控制平面增加深度失败分析能力，使所有失败在进入决策流程前都经过结构化分析，从而驱动精确的恢复策略而非粗暴的重试。

**核心原则：** All failures must pass through Failure Analyzer before entering Memory.

## 实现思路

### 问题诊断

P2 的 Scheduler 控制平面虽然集成了 Failure Analyzer 的调用，但存在两个关键 bug：

1. **参数丢失 bug：** `handleFailure()` 调用 `decideAction(task, failureRecord, analysis?.suggested_action)` 传了 3 个参数，但 `decideAction` 方法签名只有 2 个参数 `(task, failure)`，第三个参数被完全忽略。

2. **类型不匹配 bug：** `analysis.suggested_action` 的值是 `'retry_with_backoff'`、`'check_api_endpoint'` 这样的详细动作描述，而不是 SchedulerAction 枚举值 `'retry'`、`'replace_agent'` 等。正确的获取方式是调用 `analyzer.getSuggestedAction(analysis)`。

**结果：** Failure Analyzer 的分析结果形同虚设，所有决策都走旧的启发式逻辑。

### 修复方案

```
Observation → Failure Analyzer → { analysis } → getSuggestedAction() → suggestedAction
                    ↓                                                        ↓
              { failure_type, root_cause, severity,          decideAction(task, failure,
                impact, repair_cost, details }                  suggestedAction, analysis)
                                                                         ↓
                                                              三级决策优先级：
                                                              1. Critical/MaxRetries → abort
                                                              2. FA建议 + 升级规则
                                                              3. 启发式回退
```

## 文件清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/lib/failure-analyzer.ts` | 已有（P3前创建） | Failure Analyzer 模块主体，26种根因模式匹配 |
| `src/lib/scheduler-control.ts` | 修改 | 修复 handleFailure 集成、增强 decideAction、添加类型和方法 |
| `tests/failure-analyzer.test.ts` | 新建 | 50+ 单元测试，覆盖所有失败类型和根因 |
| `tests/scheduler-control.test.ts` | 新建 | 30+ 集成测试，验证 Scheduler-FA 集成和升级逻辑 |
| `mind_agency_repair_report/repair_trajectory/p3_failure_analyzer.json` | 新建 | P3 修复轨迹文档 |

## 代码变更要点

### 1. handleFailure 修复 (scheduler-control.ts)

**Before (buggy):**
```typescript
let analysis: any = null;
try {
  const { getFailureAnalyzer } = require('./failure-analyzer');
  analysis = getFailureAnalyzer().analyze(observation);
} catch (e) { ... }

// BUG: suggested_action 是 'retry_with_backoff'，不是 'retry'
const decision = this.decideAction(task, failureRecord, analysis?.suggested_action);
```

**After (fixed):**
```typescript
let analysis: FailureAnalysisSummary | null = null;
let suggestedAction: string | undefined;
try {
  const { getFailureAnalyzer } = require('./failure-analyzer');
  const analyzer = getFailureAnalyzer();
  analysis = analyzer.analyze(observation) as FailureAnalysisSummary;
  suggestedAction = analyzer.getSuggestedAction(analysis);  // 正确获取 SchedulerAction
} catch (e) { ... }

const decision = this.decideAction(task, failureRecord, suggestedAction, analysis);
```

### 2. decideAction 增强 (scheduler-control.ts)

**Before:** 4个固定规则，无升级机制
```typescript
private decideAction(task: ManagedTask, failure: FailureRecord): SchedulerDecision {
  if (failure.severity === 'critical' || task.retryCount >= task.maxRetries) → abort
  if (poolEntry.failureCount >= 3) → replace_agent
  if (failure.failureType === 'workflow_failure') → modify_workflow
  if (failure.failureType === 'knowledge_failure') → create_subtask
  default → retry
}
```

**After:** 三级优先级 + 升级规则
```typescript
private decideAction(
  task: ManagedTask,
  failure: FailureRecord,
  suggestedAction?: string,
  analysis?: FailureAnalysisSummary | null,
): SchedulerDecision {
  // Priority 1: Critical/MaxRetries → abort (always)
  
  // Priority 2: FA suggested action + escalation
  if (suggestedAction && analysis) {
    // Escalation Rule 1: 3+ similar failures, retry → replace_agent/modify_workflow
    // Escalation Rule 2: 5+ similar failures → abort/modify_workflow
    // Escalation Rule 3: high repair_cost + high severity → abort
    
    switch (effectiveAction) {
      case 'abort' → ... (含 analysis 上下文)
      case 'replace_agent' → ... (含 similar_past_failures)
      case 'modify_workflow' → ... (含 error_message in prompt)
      case 'create_subtask' → ... (含 root_cause in description)
      case 'retry' → ... (含 attempt count + similar count)
    }
  }
  
  // Priority 3: Fallback heuristic (FA unavailable)
}
```

### 3. 升级规则详情

| 规则 | 条件 | 升级动作 |
|------|------|----------|
| Rule 1 | similar_past_failures >= 3 AND suggestedAction == 'retry' | tool_failure → replace_agent; planning/knowledge → modify_workflow |
| Rule 2 | similar_past_failures >= 5 AND (retry OR replace_agent) | high repair_cost → abort; 其他 → modify_workflow |
| Rule 3 | repair_cost == 'high' AND severity in ['high', 'critical'] | → abort |

## 测试覆盖

### failure-analyzer.test.ts (50+ 用例)

| 测试组 | 用例数 | 覆盖内容 |
|--------|--------|----------|
| Tool Failure — API unavailable | 3 | timeout, ECONNREFUSED, 500 errors |
| Tool Failure — Wrong parameter | 2 | missing parameter, type mismatch |
| Tool Failure — Permission denied | 1 | 403 Forbidden |
| Tool Failure — Rate limited | 1 | 429 |
| Tool Failure — Resource exhausted | 1 | ENOMEM (critical) |
| Planning Failure | 4 | missing_dependency, invalid_workflow, planning_timeout, empty_output |
| Knowledge Failure | 3 | no_relevant_docs, insufficient_context, embedding_failure |
| Environment Failure | 4 | runtime_error, file_system_error, config_error, network_failure |
| Communication Failure | 3 | agent_not_found, agent_busy, consensus_rejected |
| Severity Escalation | 3 | low→medium@3, medium→high@5, 不同模式独立追踪 |
| getSuggestedAction | 17 | 所有根因→调度动作映射 |
| Impact Assessment | 4 | 每种失败类型的影响描述 |
| Statistics | 5 | total, byType, byRootCause, bySeverity, recurringFailures |
| findSimilar | 2 | 按工具+根因查找, 空结果 |
| History | 2 | 完整历史, 限制数量 |
| Fallback inference | 5 | workflow/group/search/bash/default |
| Details field | 4 | 消息截断, 工具名, 模式源, none |
| Repair Cost | 3 | critical→high, env+high→high, rate_limited→low |
| Singleton | 3 | 实例复用, 便捷函数 |
| Persistence | 1 | JSONL 文件写入 |

### scheduler-control.test.ts (30+ 用例)

| 测试组 | 用例数 | 覆盖内容 |
|--------|--------|----------|
| Task Lifecycle | 4 | 创建, 活跃/完成, 状态更新, 终态时间戳 |
| Failure Handling — Basic | 3 | FA 集成, api_unavailable, missing_dependency |
| Decision: retry | 2 | rate_limited, timeout |
| Decision: replace_agent | 2 | permission_denied, tool_unavailable |
| Decision: modify_workflow | 2 | missing_dependency, invalid_workflow |
| Decision: create_subtask | 2 | no_relevant_docs, insufficient_context |
| Decision: abort | 4 | resource_exhausted, config_error, runtime_error, max_retries |
| Escalation Logic | 2 | 3+ similar→replace_agent, high cost+severity→abort |
| Failure Statistics | 2 | getFailureStats, getRecentFailures |
| Agent Pool | 3 | 状态更新, 失败计数, 可用Agent |
| Branch Management | 2 | 创建, 终止 |
| Scheduler Stats | 2 | 任务计数, 重试计数 |
| Decision Log | 2 | 全部日志, 按任务过滤 |
| Complete Task | 1 | 完成后释放Agent |

## 执行结果

### Before (P2 状态)
- `handleFailure` 调用 Failure Analyzer 但结果被忽略
- `decideAction` 使用粗糙的启发式分类（6类）
- 无升级机制（相同失败反复出现不会改变策略）
- `analysis.suggested_action` 类型不匹配（'retry_with_backoff' vs 'retry'）
- 无失败统计查询接口

### After (P3 状态)
- `handleFailure` 正确调用 `getSuggestedAction()` 获取调度动作
- `decideAction` 使用 Failure Analyzer 的精确分析（5类26根因）
- 三级升级规则（3次/5次/高成本+高严重度）
- 每个决策的 `reason` 字段包含完整的分析上下文
- `getFailureStats()` 和 `getRecentFailures()` 暴露失败统计

## 验证检查

- [x] failure-analyzer.ts 模块完整（26种根因模式 + 建议动作映射）
- [x] handleFailure 正确调用 getSuggestedAction（不再使用 analysis.suggested_action）
- [x] decideAction 接受 4 个参数并使用 analysis 做决策
- [x] 升级规则正确实现（3次/5次/高成本+高严重度）
- [x] 回退逻辑保留（Failure Analyzer 不可用时使用启发式）
- [x] FailureAnalysisSummary 类型定义完整
- [x] getFailureStats/getRecentFailures 方法添加
- [x] failure-analyzer.test.ts 创建（50+ 用例）
- [x] scheduler-control.test.ts 创建（30+ 用例）
- [x] p3_failure_analyzer.json 修复轨迹记录
- [ ] 测试实际运行（Node.js 未安装，待环境就绪）
- [ ] TypeScript 编译验证（待 Node.js + tsc 环境）

## 遗留问题与下一步

### 遗留问题
1. **测试未运行：** Node.js 未安装，无法运行 vitest 验证测试通过。测试代码已按项目现有模式编写，待环境就绪后可运行。
2. **ES 模块 require() 兼容性：** 使用动态 `require('./failure-analyzer')` 在 scheduler-control.ts 中避免循环依赖，在 ES 模块环境中可能需要改用动态 `import()`。P2 中已有类似模式，暂保持一致。

### 下一步 (P4: Experience Memory)
P3 的 Failure Analyzer 产生了结构化的失败分析数据，但这些数据目前只持久化到 `.mind/failure-analysis/` 日志文件中。P4 将升级 Memory 系统为 Experience Memory，让 Agent 能够从过去的失败中学习：
- 将 Failure Analysis 转化为 Experience 条目
- Agent 执行前检索相关 Experience（"上次遇到类似情况怎么处理的？"）
- 成功的恢复策略也记录为正向 Experience
- Experience Memory 与 RAG 系统集成，支持语义检索
