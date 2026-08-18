# P8: 完整 Trajectory 记录 — 阶段总结

## 阶段目标

将 Mind Agency 中分散的日志系统（tool-logs、failure-analysis、review-logs、audit-logs）统一为单一关联的 Trajectory 记录，完整捕获 Agent 任务从创建到完成的全生命周期。实现 **创建 → 执行 → 失败分析 → 决策 → 审查 → 学习 → 完成** 的全链路可追溯。

**核心原则：** Every task has a story. One ID links it all.

## 实现思路

### 问题诊断

P7 之前，Mind Agency 有四个独立的日志系统：

| 日志系统 | 位置 | 记录内容 | 问题 |
|---------|------|---------|------|
| tool-logs | `.mind/agents/<agent>/tool-logs/` | 工具调用和结果 | 与任务无关联 |
| failure-analysis | `.mind/failure-analysis/` | 失败类型和根因 | 与执行上下文脱节 |
| review-logs | `.mind/reviews/` | 审查裁决和评分 | 不知道被审查的任务经历了什么 |
| audit-logs | `.mind/audit/` | 文件操作审计 | 只有操作，没有上下文 |

**根本问题：** 这些系统没有共享的关联 ID，无法重建一个任务的完整执行轨迹。

### 设计决策

```
                    ┌─────────────────────┐
                    │    Scheduler        │
                    │  createTask()       │
                    │  → startRecording() │
                    └─────────┬───────────┘
                              │ trajectoryId
                    ┌─────────▼───────────┐
                    │   MCP Runtime       │
                    │  thinking → record  │
                    │  tool_call → record │
                    │  tool_result → record│
                    │  completion → record│
                    └─────────┬───────────┘
                              │
              ┌───────────────┼───────────────┐
              │               │               │
              ▼               ▼               ▼
     ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
     │  Failure     │ │  Reviewer    │ │  Experience  │
     │  Analyzer    │ │  (review)    │ │  Memory      │
     │  → record    │ │  → record    │ │  → record    │
     └──────────────┘ └──────────────┘ └──────────────┘
                              │
                    ┌─────────▼───────────┐
                    │  .mind/trajectories/ │
                    │  <trajectoryId>.json │
                    │  index.json          │
                    └─────────────────────┘
```

**关键选择：独立模块 vs 嵌入现有系统**

选择独立模块 `trajectory-recorder.ts`，原因：
1. 不侵入现有模块的接口
2. 通过 Scheduler 作为中心编排点注入
3. MCP Runtime 通过参数接收 recorder，无需全局状态
4. 所有生命周期事件通过 convenience methods 记录，类型安全

## 实现内容

### 1. TrajectoryRecorder 核心模块 (`src/lib/trajectory-recorder.ts`)

**14 个生命周期阶段：**

| # | 阶段 | 触发点 | 关键数据 |
|---|------|--------|---------|
| 1 | `task_created` | Scheduler.createTask() | agent, role, goal, description |
| 2 | `dispatched` | Scheduler.dispatchTask() | agent, enriched prompt |
| 3 | `thinking` | MCP Runtime 收到 thinking block | reasoning summary (截断至500字符) |
| 4 | `tool_call` | MCP Runtime 收到 tool_use block | tool name, input parameters |
| 5 | `tool_result` | MCP Runtime 工具执行完成 | tool name, output, success, duration, error |
| 6 | `observation` | Scheduler.reportObservation() | action, tool, success, result, error, duration |
| 7 | `failure_analyzed` | Scheduler.handleFailure() 调用 Failure Analyzer | failure_type, root_cause, severity, suggested_action |
| 8 | `decision` | Scheduler.handleFailure() 做出决策 | action (retry/replace/abort), reason, retry count |
| 9 | `review` | Scheduler.completeTask() 调用 Reviewer | verdict, score, strategy, feedback, suggestions |
| 10 | `rework` | Scheduler.triggerRework() | review round number |
| 11 | `experience` | Experience Memory 记录经验 | type (failure/success/recovery), lesson |
| 12 | `completed` | markTaskCompleted() | result summary, token cost |
| 13 | `failed` | markTaskFailedByReview() / recordFailure() | failure reason |
| 14 | `aborted` | executeDecision() abort case | abort reason |

**聚合指标：**
- `totalSteps` — 总步骤数
- `totalToolCalls` — 工具调用次数
- `totalFailures` — 失败次数
- `totalRetries` — 重试次数
- `totalReviewRounds` — 审查轮数
- `finalReviewScore` — 最终审查评分
- `finalVerdict` — 最终审查裁决
- `totalTokenCost` — 总 Token 消耗
- `totalExecutionTimeMs` — 总执行时间

**存储与索引：**
- 每条轨迹持久化到 `.mind/trajectories/<trajectoryId>.json`
- 索引文件 `.mind/trajectories/index.json` 包含：
  - `trajectories` — 所有轨迹的摘要（ID、agent、状态、步数）
  - `byAgent` — 按 agent 分组的轨迹 ID 列表
  - `byTask` — 按 taskId 映射到轨迹 ID

### 2. MCP Runtime 集成 (`src/lib/mcp-runtime.ts`)

在 `MCPRuntimeOptions` 中添加 `trajectoryRecorder` 参数：

```typescript
export interface MCPRuntimeOptions {
  // ... existing fields ...
  trajectoryRecorder?: TrajectoryRecorder;
}
```

记录点：
- **thinking** — 收到 LLM thinking block 时
- **tool_call** — 收到 tool_use block 时（工具名 + 输入参数）
- **tool_result** — 工具执行完成后（结果 + 成功/失败 + 耗时 + 错误）
- **completed** — 执行成功时（结果 + token 消耗）
- **failed** — 执行异常时（错误信息）

### 3. Scheduler 集成 (`src/lib/scheduler-control.ts`)

在 `ManagedTask` 接口中添加 `trajectoryId` 字段：

```typescript
export interface ManagedTask {
  // ... existing fields ...
  trajectoryId?: string;  // P8: Link to trajectory
}
```

记录点（11 个）：
1. **createTask()** — 调用 `startRecording()` 创建新轨迹
2. **dispatchTask()** — 调用 `recorder.recordDispatch()` 记录任务分发
3. **reportObservation()** — 调用 `recorder.recordObservation()` 记录观察结果
4. **handleFailure()** — 调用 `recorder.recordFailureAnalysis()` 记录失败分析
5. **handleFailure()** — 调用 `recorder.recordExperience()` 记录失败经验
6. **handleFailure()** — 调用 `recorder.recordDecision()` 记录恢复决策
7. **completeTask()** — 调用 `recorder.recordReview()` 记录审查结果
8. **triggerRework()** — 调用 `recorder.recordRework()` 记录返工
9. **markTaskCompleted()** — 调用 `recorder.recordCompletion()` 记录完成
10. **markTaskCompleted()** — 调用 `recorder.recordExperience()` 记录成功经验
11. **markTaskFailedByReview()** — 调用 `recorder.recordFailure()` 记录审查失败
12. **executeDecision()** — 调用 `recorder.recordAbortion()` 记录中止

### 4. 查询与统计 API

新增 Scheduler 方法：
- `getTrajectoryStats()` — 全局轨迹统计
- `getTrajectoryForTask(taskId)` — 获取任务的完整轨迹
- `queryTrajectories(query)` — 按 agent/status/stage/时间范围查询

模块级函数：
- `getTrajectory(id)` — 从文件加载完整轨迹
- `getTrajectoryByTaskId(taskId)` — 通过 taskId 查找轨迹
- `queryTrajectories(query)` — 多条件过滤查询
- `getTrajectoriesForAgent(agent, limit)` — 获取 agent 的所有轨迹
- `getTrajectoryStats()` — 全局统计（成功率、失败率、返工率、平均指标）
- `formatTrajectorySummary(traj)` — 生成人类可读的轨迹摘要

### 5. 测试 (`tests/trajectory-recorder.test.ts`)

28 个测试用例，覆盖：
- 构造函数（初始化、可选参数、初始步骤、持久化）
- recordStep 核心（步骤添加、指标累加、状态转换）
- 生命周期阶段记录器（7 个 convenience methods）
- 状态转换（completed / failed / aborted）
- 模块级函数（startRecording / getRecorder / stopRecording）
- 查询函数（按 agent / status / limit 过滤）
- 统计（多轨迹聚合统计）
- 格式化（formatTrajectorySummary 输出验证）

## Before/After 对比

| 维度 | Before (P7) | After (P8) |
|------|------------|------------|
| 日志系统 | 4 个独立系统，无关联 | 1 个统一轨迹，全生命周期关联 |
| 关联 ID | 无 | trajectoryId 贯穿所有阶段 |
| 可回放 | 不可能 | 完整步骤序列可回放 |
| 聚合指标 | 无（各系统独立） | 每轨迹 9 项聚合 + 全局 12 项统计 |
| 查询 | 逐文件扫描 | 索引 + 多条件过滤 |
| 调试 | 需要跨 4 个系统关联 | 单文件查看完整轨迹 |
| 基准测试 | 无轨迹级数据 | 完整执行轨迹可用于分析 |

## 文件清单

| 文件 | 操作 | 说明 |
|------|------|------|
| `src/lib/trajectory-recorder.ts` | 创建 | 核心模块，813 行 |
| `tests/trajectory-recorder.test.ts` | 创建 | 测试套件，420 行 |
| `src/lib/mcp-runtime.ts` | 修改 | 添加 trajectoryRecorder 集成 |
| `src/lib/scheduler-control.ts` | 修改 | 添加 12 个记录点 + 3 个查询 API |
| `mind_agency_repair_report/repair_trajectory/p8_trajectory_recording.json` | 创建 | 修复轨迹文档 |
| `mind_agency_repair_report/stage_8_summary.md` | 创建 | 本阶段总结 |

## 下一阶段

P8 完成。接下来进入 **P9: 测试 + before/after 对比报告**，将运行所有测试并生成完整的系统级 before/after 对比报告。
