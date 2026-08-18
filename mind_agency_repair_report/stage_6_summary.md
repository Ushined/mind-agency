# P6: Structured Communication Protocol — 阶段总结

## 阶段目标

将 Mind Agency 的 Agent 通信从 ad-hoc 自由文本升级为结构化通信协议。建立 **类型化消息 → 线程化对话 → 确认机制 → 统计监控** 的完整通信体系，使 Agent 能够程序化区分请求、提案、批评和批准，支持多轮对话线程和可靠的请求-响应关联。

**核心原则：** Agents communicate through structured, typed messages with threading and acknowledgment.

## 实现思路

### 问题诊断

架构分析和代码探索发现 Agent 通信存在5个关键问题：

1. **无消息类型：** 所有消息都是自由文本，Agent 无法程序化区分请求和通知
2. **无优先级：** 只有任务队列有优先级，普通消息无紧急程度区分
3. **无确认机制：** fire-and-forget 文件写入，发送方不知道消息是否被处理
4. **无线程：** 扁平时序流，无对话上下文，无回复关联
5. **事件总线只服务 UI：** Agent 无法订阅事件，只能通过目录轮询

### 设计决策

```
                    ┌─────────────────────┐
                    │   Agent A           │
                    │   (sender)          │
                    └─────────┬───────────┘
                              │ send({type, priority, ...})
                              ▼
                    ┌─────────────────────┐
                    │  Communication      │
                    │  Protocol           │
                    │  .mind/messages/    │
                    └─────────┬───────────┘
                              │
              ┌───────────────┼───────────────┐
              │               │               │
              ▼               ▼               ▼
     ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
     │  Message     │ │  Event Bus   │ │  Index       │
     │  Store       │ │  (events)    │ │  (conversations)│
     └──────────────┘ └──────────────┘ └──────────────┘
                              │
                              ▼
                    ┌─────────────────────┐
                    │   Agent B           │
                    │   (receiver)        │
                    │   getInbox() →      │
                    │   acknowledge() →   │
                    │   reply()           │
                    └─────────────────────┘
```

**关键选择：独立模块 vs 修改现有通信**

| 方案 | 优点 | 缺点 |
|------|------|------|
| 独立模块 | 不侵入现有 group chat/email；提供统一协议层；可渐进集成 | 现有通信渠道需要适配 |
| 修改现有 | 直接改进现有通信 | 侵入性大；group chat 和 email 格式不兼容 |

**选择独立模块**：创建统一的 Communication Protocol 层，提供结构化消息 API。现有 group chat 和 email 可通过适配层接入，后续逐步迁移。

## 文件清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/lib/communication-protocol.ts` | 新建 | 结构化通信协议核心模块（10种消息类型 + 线程 + 确认 + 查询 + 统计） |
| `src/lib/event-bus.ts` | 修改 | 添加 MESSAGE_RECEIVED 和 MESSAGE_ACKNOWLEDGED 事件类型 |
| `tests/communication-protocol.test.ts` | 新建 | 55+ 单元测试 |
| `mind_agency_repair_report/repair_trajectory/p6_communication_protocol.json` | 新建 | P6 修复轨迹 |

## 消息数据结构

```typescript
interface StructuredMessage {
  id: string;
  type: MessageType;           // request, response, proposal, critique, ...
  priority: MessagePriority;   // critical, high, normal, low
  delivery: DeliveryMode;      // direct, broadcast, group, targeted

  // 路由
  from: string;
  to: string | string[];       // agent name, array, or '*' for broadcast
  group?: string;

  // 内容
  subject: string;
  content: string;
  metadata?: Record<string, unknown>;

  // 线程
  conversationId: string;      // 对话线程ID
  replyTo?: string;            // 回复的消息ID
  correlationId?: string;      // 请求-响应关联ID

  // 生命周期
  status: MessageStatus;       // sent → delivered → read → acknowledged → processed
  createdAt: string;
  acknowledgedAt?: string;

  // 截止时间
  deadline?: string;
}
```

## 10种消息类型

| 类型 | 用途 | 典型场景 |
|------|------|----------|
| REQUEST | 请求另一个 Agent 执行操作 | "请审查这段代码" |
| RESPONSE | 回复请求 | "审查完成，有一个问题" |
| PROPOSAL | 提出方案或方法 | "建议切换到微服务架构" |
| CRITIQUE | 批评或质疑 | "迁移成本太高" |
| VERIFY | 验证或确认 | "我验证了测试通过" |
| APPROVAL | 批准 | "批准部署" |
| REJECT | 拒绝并说明原因 | "拒绝，测试未通过" |
| INFORM | 分享信息（无需操作） | "系统将于3am维护" |
| DELEGATE | 委派任务 | "请部署版本1.2.3" |
| STATUS | 状态报告 | "部署进度50%" |

## 便捷发送函数

| 函数 | 类型 | 默认优先级 | 特殊功能 |
|------|------|------------|----------|
| sendRequest() | REQUEST | normal | 支持 deadline |
| sendProposal() | PROPOSAL | normal | 多目标自动 targeted |
| sendCritique() | CRITIQUE | high | 支持 replyTo |
| sendApproval() | APPROVAL | high | 自动 reply 到原消息 |
| sendReject() | REJECT | high | 包含 rejection_reason |
| broadcast() | INFORM | normal | to='*' |
| delegate() | DELEGATE | high | 支持 deadline |

## 消息生命周期

```
sent → delivered → read → acknowledged → processed
  │                                  │
  └────── (or) ──────────────────────┘ failed
```

- **sent**: 消息已创建并持久化
- **delivered**: 消息已投递到收件人（markDelivered）
- **read**: 消息已被阅读（markRead）
- **acknowledged**: 消息已被确认处理（acknowledge，含确认者和备注）
- **processed**: 消息处理完成（markProcessed，含处理结果）

## 对话线程

```
Alice ──REQUEST──→ Bob    (conversationId: conv_001)
  Bob ──RESPONSE──→ Alice (replyTo: msg_1, conversationId: conv_001)
Alice ──CRITIQUE──→ Bob   (replyTo: msg_2, conversationId: conv_001)
  Bob ──APPROVAL──→ Alice (replyTo: msg_3, conversationId: conv_001)
```

- **conversationId**: 同一对话的所有消息共享
- **replyTo**: 指向直接父消息
- **correlationId**: 链接请求-响应对（默认为原始消息ID）

## 完整数据流

```
Agent A 调用 sendRequest()
    │
    ├──→ 创建 StructuredMessage (type=request, priority=normal)
    ├──→ 持久化到 .mind/messages/<id>.json
    ├──→ 更新索引 (conversation + agentInbox)
    ├──→ 触发 MESSAGE_SENT 事件
    │
    ▼
Agent B 通过 getInbox() 或 getPendingMessages() 检索
    │
    ├──→ 按优先级排序的消息列表
    ├──→ formatInboxForPrompt() 格式化为提示词
    │
    ▼
Agent B 处理消息
    │
    ├──→ acknowledge(messageId, agent, note)
    │    ├──→ 更新状态 → acknowledged
    │    ├──→ 触发 MESSAGE_ACKNOWLEDGED 事件
    │    └──→ 记录确认者和备注
    │
    ├──→ reply(messageId, from, content, {type: response})
    │    ├──→ 创建回复消息（继承 conversationId）
    │    ├──→ 设置 replyTo 和 correlationId
    │    └──→ Agent A 收件箱中出现回复
    │
    └──→ markProcessed(messageId, result)
         └──→ 更新状态 → processed
```

## 测试覆盖

| 测试类别 | 测试数量 | 覆盖范围 |
|----------|----------|----------|
| send() | 8 | 直连/广播/多目标/优先级/默认/元数据/截止时间/持久化 |
| getMessage() | 2 | 检索/不存在 |
| getInbox() | 6 | 收件箱/排除自己/按类型/按优先级/排序/限制 |
| acknowledge + 状态 | 5 | 确认/已读/已投递/已处理/不存在 |
| reply() | 6 | 线程/关联ID/继承关联/自定义类型/不存在/多轮对话 |
| Typed Senders | 9 | 所有便捷函数 |
| 对话管理 | 4 | 按ID检索/按Agent/参与者/不存在 |
| queryMessages() | 6 | 按类型/发送方/优先级/状态/对话ID/限制 |
| 统计 | 3 | 基本统计/空统计/活跃对话 |
| Pending/Urgent/Expired | 5 | 待处理/排除已确认/紧急/超时/排除已确认超时 |
| 格式化 | 4 | 消息格式化/截止时间/收件箱格式化/空收件箱 |
| 单例 | 1 | 函数暴露 |
| 集成测试 | 2 | 请求-响应-确认周期 + 提案-批评-修改-批准周期 |
| **合计** | **61** | |

## 遗留问题

1. **测试未运行：** Node.js 未安装在当前环境中，所有测试标记为"待测试"。

2. **现有通信集成：** 当前 group chat 和 email 仍然是独立的通信渠道，未接入 Communication Protocol。后续需要创建适配层，将现有 group_send/email_send 工具映射到 CommunicationProtocol.send()。

3. **Agent 事件订阅：** 事件总线仍然主要服务 WebSocket UI 客户端。Agent 无法直接订阅事件，需要扩展 EventBus 支持程序化订阅（非 WebSocket）。

4. **auto-respond 集成：** formatInboxForPrompt() 已提供 Agent 提示词注入能力，但 auto-respond.ts 尚未集成此功能。后续需要修改 buildSignal() 检查 Communication Protocol 的待处理消息。

5. **Scheduler 集成：** delegate() 消息类型可以触发 Scheduler 创建任务，但此集成尚未实现。后续需要在 Scheduler 的事件订阅中添加 MESSAGE_SENT 处理，对 delegate 类型消息自动创建任务。

## 与前后阶段的衔接

### P5 → P6 衔接
- P5 的 Reviewer 审查单 Agent 输出，P6 的通信协议为多 Agent 协作审查提供结构化消息支持
- P5 的返工反馈注入模式（triggerRework）启发了 P6 的 formatMessageForPrompt 设计
- P6 的 PROPOSAL/CRITIQUE 消息类型为 P5 的 Reviewer 提供了多 Agent 协作审查的通信基础

### P6 → P7 衔接
- P6 的通信协议为 RAG 系统提供了新的知识来源（Agent 间对话可作为 RAG 索引内容）
- P7 的 BM25+RRF 搜索可用于检索相关的历史对话
- 通信协议的 metadata 字段可存储 RAG 检索上下文
