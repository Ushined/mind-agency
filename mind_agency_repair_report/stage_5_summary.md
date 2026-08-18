# P5: Reviewer 机制 — 阶段总结

## 阶段目标

为 Mind Agency 添加输出质量门控系统（Reviewer），在 Agent 任务完成前审查输出质量。建立 **输出 → 审查 → 通过/返工/失败** 的质量闭环，确保只有通过审查的输出才被标记为完成。低质量输出（占位符、空回复、禁止内容）自动触发返工，返工轮次耗尽则标记失败。

**核心原则：** Reviewer provides analysis. Scheduler has final decision authority.

## 实现思路

### 问题诊断

Benchmark 和架构分析发现 Agent 输出存在严重的质量问题：

1. **占位符回复通过完成：** "Agent acknowledged task"、"EMPTY_REPLY"、"COMPLETED ACTION:write_file AGENT:coder" 等占位符回复直接通过 completeTask 标记为完成
2. **禁止内容未过滤：** "As an AI language model"、"I cannot fulfill" 等拒绝性回复直接进入下游任务
3. **无质量评估：** Agent 输出无论质量如何都被接受，没有完整性、清晰度、可操作性、相关性评估
4. **无返工机制：** 输出质量不达标时没有重新执行的路径，Agent 无法根据反馈改进

### 设计决策

```
                    ┌─────────────────────┐
                    │   Agent completes   │
                    │   task with output  │
                    └─────────┬───────────┘
                              │
                              ▼
                    ┌─────────────────────┐
                    │  Scheduler          │
                    │  completeTask()     │
                    └─────────┬───────────┘
                              │
                    ┌─────────▼───────────┐
                    │  Reviewer.review()  │
                    │  (3 strategies)     │
                    └─────────┬───────────┘
                              │
              ┌───────────────┼───────────────┐
              │               │               │
              ▼               ▼               ▼
     ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
     │  approved    │ │ needs_revision│ │   rejected   │
     │  → complete  │ │ → rework     │ │ → rework/    │
     │              │ │   (feedback) │ │   fail       │
     └──────────────┘ └──────────────┘ └──────────────┘
```

**关键选择：3种审查策略**

| 策略 | 适用场景 | 检查项 | 性能 |
|------|----------|--------|------|
| rule_based | 快速检查 | 占位符/长度/禁止内容/关键词/格式 | O(n) |
| scoring | 质量评估 | 完整性/清晰度/可操作性/相关性 | O(n) |
| comprehensive | 深度审查 | 规则+评分全部 | O(n) |

**默认策略：comprehensive**，minScore=60，maxReviewRounds=2。

**返工机制设计：**

返工不是简单的重试，而是注入审查反馈的智能重试：
- 返工提示词 = 原始任务描述 + 【审查反馈】（结果/评分/问题详情）+ 改进建议 + 重新完成指令
- Agent 收到返工提示词后能看到具体问题和改进方向，有针对性地改进
- 返工轮次限制（默认2轮）避免无限循环

## 文件清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/lib/reviewer.ts` | 新建 | Reviewer 核心模块（3种策略 + 持久化 + 统计） |
| `src/lib/scheduler-control.ts` | 修改 | 5处集成：ManagedTask 审查字段、completeTask 质量门控、triggerRework 返工、markTaskFailedByReview 失败、Experience Memory 经验记录 |
| `tests/reviewer.test.ts` | 新建 | 50+ 单元测试 |
| `mind_agency_repair_report/repair_trajectory/p5_reviewer.json` | 新建 | P5 修复轨迹 |

## Review 数据结构

```typescript
interface ReviewResult {
  id: string;
  taskId: string;
  verdict: 'approved' | 'rejected' | 'needs_revision';
  score: number;          // 0-100 normalized
  maxScore: number;       // 100
  strategy: 'rule_based' | 'scoring' | 'comprehensive';
  criteria: ReviewCriterion[];
  feedback: string;       // 人类可读的反馈
  suggestions: string[];  // 改进建议
  output_preview: string; // 输出预览（前500字符）
  agent: string;
  timestamp: string;
  reviewRound: number;    // 审查轮次
}

interface ReviewCriterion {
  name: string;           // placeholder_check, length_check, ...
  passed: boolean;
  score: number;
  maxScore: number;
  message: string;        // 具体问题描述
}
```

## 审查标准

### 规则审查（Rule-Based）

| 标准 | 分值 | 检查内容 |
|------|------|----------|
| placeholder_check | 25 | 占位符模式检测（4种模式） |
| length_check | 25 | 长度范围（minLength ~ maxLength） |
| forbidden_content_check | 25 | 禁止短语和模式检测 |
| required_keywords_check | 25 | 必需关键词覆盖率 |
| format_check | 25 | 格式验证（JSON/Markdown/Code） |

### 评分审查（Scoring）

| 标准 | 分值 | 评分维度 |
|------|------|----------|
| completeness | 25 | 任务描述关键词覆盖率 |
| clarity | 25 | 输出结构（标题/列表/段落/代码块） |
| actionability | 25 | 可执行性（动作动词/文件路径/代码引用/结果） |
| relevance | 25 | 与任务描述的相关性 |

### 裁决规则

```
if (placeholder_check 失败 || forbidden_content_check 失败):
    verdict = 'rejected'  // 关键失败，自动拒绝
elif (score >= minScore):
    verdict = 'approved'
elif (score >= minScore - 20):
    verdict = 'needs_revision'
else:
    verdict = 'rejected'
```

## Scheduler 集成

### completeTask 质量门控流程

```
completeTask(taskId, result)
  │
  ├─ reviewRound = task.reviewHistory.length + 1
  ├─ reviewResult = Reviewer.review(taskId, result, ...)
  ├─ task.reviewHistory.push(reviewRecord)
  │
  ├─ if verdict === 'approved':
  │    └─ markTaskCompleted(task, result, reviewResult)
  │         ├─ 更新状态 → completed
  │         ├─ 释放 Agent → idle
  │         ├─ 任务队列完成
  │         ├─ 记录经验（success/recovery + review lesson）
  │         └─ 检查父任务恢复
  │
  ├─ if verdict === 'needs_revision' || 'rejected':
  │    ├─ if reviewRound < maxReviewRounds:
  │    │    └─ triggerRework(task, result, reviewResult)
  │    │         ├─ 构建返工提示词（原始描述 + 审查反馈 + 建议）
  │    │         ├─ 状态 → replanning → scheduled
  │    │         ├─ 重新分发到任务队列
  │    │         ├─ 记录 modify_workflow 决策
  │    │         └─ 记录返工经验到 Experience Memory
  │    │
  │    └─ else (轮次耗尽):
  │         └─ markTaskFailedByReview(task, result, reviewResult)
  │              ├─ 状态 → failed
  │              ├─ 释放 Agent → idle
  │              ├─ 任务队列标记 failed
  │              ├─ 记录失败经验到 Experience Memory
  │              └─ 发送 TASK_BLOCKED 事件
  │
  └─ if reviewer 出错: fail-open → markTaskCompleted(task, result, null)
```

### Experience Memory 集成（P5.4）

审查结果通过 `recordLesson()` 记录为 Experience Memory 的 `lesson` 类型经验：

| 触发点 | 经验内容 | 标签 |
|--------|----------|------|
| triggerRework | 返工触发：任务描述、轮次、评分、问题 | review, rework_needed, verdict, agent |
| markTaskCompleted (返工后通过) | 返工成功：返工轮次、最终评分、首次问题 | review, rework_success, agent |
| markTaskFailedByReview | 审查耗尽：总轮次、最终评分、问题 | review, review_exhausted, failure, agent |

## 完整数据流

```
Agent 输出 result
    │
    ▼
Scheduler.completeTask(taskId, result)
    │
    ├──→ Reviewer.review() ──→ .mind/reviews/<id>.json (持久化)
    │         │
    │         ├── approved ──→ markTaskCompleted()
    │         │                   ├──→ Experience Memory (success/recovery + lesson)
    │         │                   ├──→ Task Queue (completed)
    │         │                   └──→ Parent task resume
    │         │
    │         ├── needs_revision/rejected (轮次未耗尽)
    │         │                   └──→ triggerRework()
    │         │                        ├──→ Experience Memory (rework_needed lesson)
    │         │                        ├──→ Task Queue (re-enqueue with feedback)
    │         │                        └──→ Decision Log (modify_workflow)
    │         │
    │         └── needs_revision/rejected (轮次耗尽)
    │                             └──→ markTaskFailedByReview()
    │                                  ├──→ Experience Memory (review_exhausted lesson)
    │                                  ├──→ Task Queue (failed)
    │                                  └──→ EventBus (TASK_BLOCKED)
    │
    └──→ (reviewer error) ──→ fail-open → markTaskCompleted()
```

## 测试覆盖

### 测试统计

| 测试类别 | 测试数量 | 覆盖范围 |
|----------|----------|----------|
| 规则审查 | 15 | 占位符(4) + 长度(3) + 禁止内容(2) + 关键词(2) + 格式(4) |
| 评分审查 | 5 | 完整性 + 清晰度 + 可操作性 + 相关性 + 低分 |
| 综合审查 | 2 | 组合标准 + 自定义标准 |
| 裁决判定 | 6 | approved + rejected(placeholder) + rejected(forbidden) + needs_revision + 低质量 + 空输出 |
| 反馈和建议 | 5 | 通过反馈 + 拒绝反馈 + 长度建议 + 禁止内容建议 + 格式建议 + 去重 |
| 审查轮次 | 2 | 轮次跟踪 + 多轮审查 |
| 持久化和检索 | 5 | 按ID + 不存在 + 按任务 + 无审查 + 最近 + 限制 |
| 统计 | 5 | 基本统计 + 按策略 + 按Agent + 按拒绝标准 + 空统计 |
| 便捷函数 | 5 | quickReview + deepReview(3) + 自定义配置 |
| 格式化反馈 | 4 | 通过 + 拒绝 + 修改 + 建议 + 轮次 |
| 单例 | 2 | 函数暴露 + DEFAULT_CONFIG |
| 集成测试 | 1 | 完整返工周期（3轮：拒绝→改进→通过） |
| 边缘案例 | 5 | 空白 + 超长描述 + 中文 + 纯代码 + 正则字符 |
| **合计** | **62** | |

## 遗留问题

1. **测试未运行：** Node.js 未安装在当前环境中，所有测试标记为"待测试"。需要在有 Node.js 的环境中运行 `npx vitest tests/reviewer.test.ts` 验证。

2. **ES Module 兼容性：** scheduler-control.ts 中使用动态 `require()` 调用 reviewer 模块（与 P3/P4 保持一致），在 ESM 环境下可能需要改为动态 `import()`。

3. **审查策略可配置性：** 当前 reviewConfig 通过 createTask 参数传入，但还没有 API 端点暴露审查配置。后续可在 Agent/Group 配置中添加默认 reviewConfig。

4. **LLM 审查策略未实现：** 当前3种策略都是基于规则的。未来可添加 LLM-based 审查策略，使用 LLM 对输出进行语义级质量评估。

## 与前后阶段的衔接

### P4 → P5 衔接
- P4 的 Experience Memory 为 P5 提供了 `recordLesson()` API，审查结果通过此 API 记录为经验
- P5 的审查经验丰富了 Experience Memory 的内容类型（lesson 类型新增 review 相关标签）
- Agent 未来执行任务时可通过 `getExperienceContext()` 检索到审查相关经验

### P5 → P6 衔接
- P5 的 Reviewer 审查单 Agent 输出，P6 的通信协议升级将涉及多 Agent 协作的输出合并审查
- 返工机制（triggerRework）中的反馈注入模式可作为 P6 结构化通信协议的参考
- 审查历史（reviewHistory）为 P6 的多 Agent 共识机制提供质量评估基础
