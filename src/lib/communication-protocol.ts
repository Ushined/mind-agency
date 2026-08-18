// @ts-nocheck
/**
 * Structured Communication Protocol — v1.0
 *
 * Provides typed, structured messaging between agents.
 * Replaces ad-hoc free-text communication with a protocol that supports
 * message types, priority, threading, acknowledgment, and routing.
 *
 * Architecture:
 *   Agent A → Protocol.send(message) → MessageStore → Event Bus → Agent B
 *   Agent B → Protocol.acknowledge(messageId) → MessageStore → Event Bus → Agent A
 *   Agent B → Protocol.reply(messageId, response) → MessageStore → Event Bus → Agent A
 *
 * Message types:
 *   REQUEST    — Ask another agent to do something
 *   RESPONSE   — Reply to a request
 *   PROPOSAL   — Propose a solution or approach
 *   CRITIQUE   — Critique or question another agent's work
 *   VERIFY     — Verify or confirm a claim
 *   APPROVAL   — Approve another agent's output
 *   REJECT     — Reject with reasoning
 *   INFORM     — Share information (no action expected)
 *   DELEGATE   — Delegate a task to another agent
 *   STATUS     — Report status update
 *
 * Storage: .mind/messages/<id>.json
 * Index:   .mind/messages/index.json (conversation threading)
 *
 * Integration:
 *   - Event Bus: emits message.sent, message.received, message.acknowledged
 *   - Scheduler: delegates can create tasks
 *   - Reviewer: proposals/critiques can trigger reviews
 *   - Experience Memory: communication patterns recorded as lessons
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { MIND_DIR } from './data-dir';
import { atomicWrite } from './atomic';
import { EventType, createEvent, getEventBus } from './event-bus';

// ── Types ────────────────────────────────────────────────

export type MessageType =
  | 'request'
  | 'response'
  | 'proposal'
  | 'critique'
  | 'verify'
  | 'approval'
  | 'reject'
  | 'inform'
  | 'delegate'
  | 'status';

export type MessagePriority = 'critical' | 'high' | 'normal' | 'low';

export type MessageStatus = 'sent' | 'delivered' | 'read' | 'acknowledged' | 'processed' | 'failed';

export type DeliveryMode = 'direct' | 'broadcast' | 'group' | 'targeted';

export interface StructuredMessage {
  id: string;
  type: MessageType;
  priority: MessagePriority;
  delivery: DeliveryMode;

  // Routing
  from: string;
  to: string | string[];     // agent name, array of names, or '*' for broadcast
  group?: string;             // group context (if delivery is 'group' or 'targeted')

  // Content
  subject: string;            // short summary
  content: string;            // full message body
  metadata?: Record<string, unknown>;  // structured data payload

  // Threading
  conversationId: string;     // groups messages in a conversation
  replyTo?: string;           // message ID this replies to
  correlationId?: string;     // links request-response pairs

  // Lifecycle
  status: MessageStatus;
  createdAt: string;
  deliveredAt?: string;
  readAt?: string;
  acknowledgedAt?: string;

  // Deadline (optional)
  deadline?: string;          // ISO timestamp for time-sensitive messages

  // Attachments (references to files)
  attachments?: string[];     // file paths
}

export interface Conversation {
  id: string;
  participants: string[];
  messages: StructuredMessage[];
  startedAt: string;
  lastActivityAt: string;
  status: 'active' | 'closed' | 'abandoned';
  topic?: string;
}

export interface MessageQuery {
  type?: MessageType;
  from?: string;
  to?: string;
  group?: string;
  priority?: MessagePriority;
  status?: MessageStatus;
  conversationId?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface CommunicationStats {
  totalMessages: number;
  byType: Record<string, number>;
  byPriority: Record<string, number>;
  byStatus: Record<string, number>;
  byAgent: Record<string, number>;
  activeConversations: number;
  avgResponseTime?: number;
  ackRate: number;
}

// ── Constants ────────────────────────────────────────────

const MSG_DIR = path.join(MIND_DIR, 'messages');
const INDEX_FILE = path.join(MSG_DIR, 'index.json');

const PRIORITY_WEIGHT: Record<MessagePriority, number> = {
  critical: 4,
  high: 3,
  normal: 2,
  low: 1,
};

// ── Storage ──────────────────────────────────────────────

function ensureDir(): void {
  if (!fs.existsSync(MSG_DIR)) fs.mkdirSync(MSG_DIR, { recursive: true });
}

function msgPath(id: string): string {
  return path.join(MSG_DIR, `${id}.json`);
}

function generateId(): string {
  return `msg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function generateConversationId(): string {
  return `conv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

// ── Index Management ─────────────────────────────────────

interface MessageIndex {
  conversations: Record<string, {
    id: string;
    participants: string[];
    messageIds: string[];
    startedAt: string;
    lastActivityAt: string;
    topic?: string;
  }>;
  agentInbox: Record<string, string[]>;  // agent → message IDs
  lastUpdated: string;
}

let indexCache: MessageIndex | null = null;

function loadIndex(): MessageIndex {
  if (indexCache) return indexCache;
  if (!fs.existsSync(INDEX_FILE)) {
    indexCache = { conversations: {}, agentInbox: {}, lastUpdated: new Date().toISOString() };
    return indexCache;
  }
  try {
    indexCache = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf-8'));
  } catch {
    indexCache = { conversations: {}, agentInbox: {}, lastUpdated: new Date().toISOString() };
  }
  return indexCache;
}

function saveIndex(): void {
  if (!indexCache) return;
  indexCache.lastUpdated = new Date().toISOString();
  ensureDir();
  atomicWrite(INDEX_FILE, JSON.stringify(indexCache, null, 2));
}

function invalidateIndex(): void {
  indexCache = null;
}

/** Clear only the in-process message index so a storage reset/reload is visible. */
export function resetCommunicationProtocolCache(): void {
  invalidateIndex();
}

function indexMessage(msg: StructuredMessage): void {
  const index = loadIndex();

  // Index in conversation
  if (!index.conversations[msg.conversationId]) {
    const participants = msg.delivery === 'broadcast'
      ? [msg.from]
      : Array.isArray(msg.to) ? [msg.from, ...msg.to] : [msg.from, msg.to];
    index.conversations[msg.conversationId] = {
      id: msg.conversationId,
      participants: [...new Set(participants)],
      messageIds: [],
      startedAt: msg.createdAt,
      lastActivityAt: msg.createdAt,
      topic: msg.subject,
    };
  }
  index.conversations[msg.conversationId].messageIds.push(msg.id);
  index.conversations[msg.conversationId].lastActivityAt = msg.createdAt;

  // Index in agent inboxes
  const recipients = msg.delivery === 'broadcast'
    ? getAllAgentNames()
    : Array.isArray(msg.to) ? msg.to : [msg.to];

  for (const agent of recipients) {
    if (!index.agentInbox[agent]) index.agentInbox[agent] = [];
    index.agentInbox[agent].push(msg.id);
  }

  saveIndex();
}

function getAllAgentNames(): string[] {
  try {
    const agentsDir = path.join(MIND_DIR, 'agents');
    if (!fs.existsSync(agentsDir)) return [];
    return fs.readdirSync(agentsDir).filter(f =>
      fs.statSync(path.join(agentsDir, f)).isDirectory()
    );
  } catch {
    return [];
  }
}

// ── Core: Send Message ───────────────────────────────────

export function send(params: {
  type: MessageType;
  from: string;
  to: string | string[];
  subject: string;
  content: string;
  priority?: MessagePriority;
  delivery?: DeliveryMode;
  group?: string;
  metadata?: Record<string, unknown>;
  replyTo?: string;
  correlationId?: string;
  conversationId?: string;
  deadline?: string;
  attachments?: string[];
}): StructuredMessage {
  ensureDir();

  // Determine delivery mode
  let delivery: DeliveryMode = params.delivery || 'direct';
  if (!params.delivery) {
    if (params.to === '*') delivery = 'broadcast';
    else if (Array.isArray(params.to) && params.to.length > 1) delivery = 'targeted';
    else if (params.group) delivery = 'group';
  }

  // Determine conversation ID
  let conversationId = params.conversationId;
  if (!conversationId) {
    if (params.replyTo) {
      const parent = getMessage(params.replyTo);
      conversationId = parent?.conversationId || generateConversationId();
    } else {
      conversationId = generateConversationId();
    }
  }

  // Determine correlation ID
  let correlationId = params.correlationId;
  if (!correlationId && params.replyTo) {
    const parent = getMessage(params.replyTo);
    correlationId = parent?.correlationId || params.replyTo;
  }

  const now = new Date().toISOString();

  const message: StructuredMessage = {
    id: generateId(),
    type: params.type,
    priority: params.priority || 'normal',
    delivery,
    from: params.from,
    to: params.to,
    group: params.group,
    subject: params.subject,
    content: params.content,
    metadata: params.metadata,
    conversationId,
    replyTo: params.replyTo,
    correlationId,
    status: 'sent',
    createdAt: now,
    deadline: params.deadline,
    attachments: params.attachments,
  };

  // Persist message
  atomicWrite(msgPath(message.id), JSON.stringify(message, null, 2));

  // Index message
  indexMessage(message);

  // Emit event bus event
  try {
    const bus = getEventBus();
    bus.emit(createEvent(EventType.MESSAGE_SENT, {
      messageId: message.id,
      type: message.type,
      from: message.from,
      to: message.to,
      subject: message.subject,
      priority: message.priority,
      conversationId: message.conversationId,
    }, message.from));
  } catch (e) {
    console.error('[protocol] Event bus emit error:', e);
  }

  console.log(
    `[protocol] Message sent: ${message.id} (${message.type}/${message.priority}) ` +
    `${message.from} → ${Array.isArray(message.to) ? message.to.join(',') : message.to}: ${message.subject.slice(0, 60)}`
  );

  return message;
}

// ── Core: Receive Messages ───────────────────────────────

export function getInbox(agentName: string, options: {
  unreadOnly?: boolean;
  type?: MessageType;
  priority?: MessagePriority;
  limit?: number;
} = {}): StructuredMessage[] {
  const index = loadIndex();
  const messageIds = index.agentInbox[agentName] || [];

  let messages: StructuredMessage[] = [];
  for (const id of messageIds) {
    const msg = getMessage(id);
    if (!msg) continue;
    if (msg.from === agentName) continue;  // skip own messages
    if (options.unreadOnly && msg.status === 'acknowledged') continue;
    if (options.type && msg.type !== options.type) continue;
    if (options.priority && msg.priority !== options.priority) continue;
    messages.push(msg);
  }

  // Sort by priority (desc) then by time (asc)
  messages.sort((a, b) => {
    const prioDiff = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
    if (prioDiff !== 0) return prioDiff;
    return a.createdAt.localeCompare(b.createdAt);
  });

  if (options.limit) messages = messages.slice(0, options.limit);

  return messages;
}

export function getMessage(id: string): StructuredMessage | null {
  const p = msgPath(id);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

export function queryMessages(query: MessageQuery): StructuredMessage[] {
  ensureDir();
  const results: StructuredMessage[] = [];

  for (const f of fs.readdirSync(MSG_DIR)) {
    if (!f.endsWith('.json') || f === 'index.json') continue;
    try {
      const msg = JSON.parse(fs.readFileSync(path.join(MSG_DIR, f), 'utf-8'));
      if (query.type && msg.type !== query.type) continue;
      if (query.from && msg.from !== query.from) continue;
      if (query.to) {
        const recipients = Array.isArray(msg.to) ? msg.to : [msg.to];
        if (!recipients.includes(query.to)) continue;
      }
      if (query.group && msg.group !== query.group) continue;
      if (query.priority && msg.priority !== query.priority) continue;
      if (query.status && msg.status !== query.status) continue;
      if (query.conversationId && msg.conversationId !== query.conversationId) continue;
      if (query.since && msg.createdAt < query.since) continue;
      if (query.until && msg.createdAt > query.until) continue;
      results.push(msg);
    } catch {}
  }

  results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return query.limit ? results.slice(0, query.limit) : results;
}

// ── Core: Acknowledge Message ────────────────────────────

export function acknowledge(messageId: string, agentName: string, note?: string): StructuredMessage | null {
  const msg = getMessage(messageId);
  if (!msg) return null;

  const now = new Date().toISOString();
  msg.status = 'acknowledged';
  msg.acknowledgedAt = now;

  if (note && msg.metadata) {
    msg.metadata.acknowledgment_note = note;
    msg.metadata.acknowledged_by = agentName;
  } else if (note) {
    msg.metadata = { acknowledgment_note: note, acknowledged_by: agentName };
  }

  atomicWrite(msgPath(messageId), JSON.stringify(msg, null, 2));

  // Emit event
  try {
    const bus = getEventBus();
    bus.emit(createEvent(EventType.MESSAGE_ACKNOWLEDGED, {
      messageId,
      acknowledgedBy: agentName,
      type: msg.type,
      from: msg.from,
    }, agentName));
  } catch {}

  console.log(`[protocol] Message ${messageId} acknowledged by ${agentName}`);
  return msg;
}

export function markRead(messageId: string): StructuredMessage | null {
  const msg = getMessage(messageId);
  if (!msg) return null;

  msg.status = 'read';
  msg.readAt = new Date().toISOString();

  atomicWrite(msgPath(messageId), JSON.stringify(msg, null, 2));
  return msg;
}

export function markDelivered(messageId: string): StructuredMessage | null {
  const msg = getMessage(messageId);
  if (!msg) return null;

  if (msg.status === 'sent') {
    msg.status = 'delivered';
    msg.deliveredAt = new Date().toISOString();
    atomicWrite(msgPath(messageId), JSON.stringify(msg, null, 2));
  }
  return msg;
}

export function markProcessed(messageId: string, result?: string): StructuredMessage | null {
  const msg = getMessage(messageId);
  if (!msg) return null;

  msg.status = 'processed';
  if (result && msg.metadata) {
    msg.metadata.processing_result = result;
  } else if (result) {
    msg.metadata = { processing_result: result };
  }

  atomicWrite(msgPath(messageId), JSON.stringify(msg, null, 2));
  console.log(`[protocol] Message ${messageId} processed`);
  return msg;
}

// ── Core: Reply ──────────────────────────────────────────

export function reply(
  messageId: string,
  from: string,
  content: string,
  options: {
    type?: MessageType;
    subject?: string;
    priority?: MessagePriority;
    metadata?: Record<string, unknown>;
  } = {},
): StructuredMessage | null {
  const parent = getMessage(messageId);
  if (!parent) return null;

  const replyType = options.type || (parent.type === 'request' ? 'response' : 'inform');
  const replySubject = options.subject || `Re: ${parent.subject}`;

  return send({
    type: replyType,
    from,
    to: parent.from,
    subject: replySubject,
    content,
    priority: options.priority || parent.priority,
    delivery: 'direct',
    group: parent.group,
    metadata: options.metadata,
    replyTo: messageId,
    conversationId: parent.conversationId,
    correlationId: parent.correlationId || messageId,
  });
}

// ── Convenience: Typed Senders ───────────────────────────

export function sendRequest(
  from: string,
  to: string | string[],
  subject: string,
  content: string,
  options: { priority?: MessagePriority; deadline?: string; group?: string; metadata?: Record<string, unknown> } = {},
): StructuredMessage {
  return send({
    type: 'request',
    from, to, subject, content,
    priority: options.priority || 'normal',
    delivery: Array.isArray(to) ? 'targeted' : 'direct',
    group: options.group,
    deadline: options.deadline,
    metadata: options.metadata,
  });
}

export function sendProposal(
  from: string,
  to: string | string[],
  subject: string,
  content: string,
  options: { priority?: MessagePriority; group?: string; metadata?: Record<string, unknown> } = {},
): StructuredMessage {
  return send({
    type: 'proposal',
    from, to, subject, content,
    priority: options.priority || 'normal',
    delivery: Array.isArray(to) ? 'targeted' : 'direct',
    group: options.group,
    metadata: options.metadata,
  });
}

export function sendCritique(
  from: string,
  to: string,
  subject: string,
  content: string,
  options: { priority?: MessagePriority; replyTo?: string; metadata?: Record<string, unknown> } = {},
): StructuredMessage {
  return send({
    type: 'critique',
    from, to, subject, content,
    priority: options.priority || 'high',
    delivery: 'direct',
    replyTo: options.replyTo,
    metadata: options.metadata,
  });
}

export function sendApproval(
  from: string,
  to: string,
  messageId: string,
  note?: string,
): StructuredMessage | null {
  return reply(messageId, from, note || 'Approved.', {
    type: 'approval',
    subject: `Approval: ${getMessage(messageId)?.subject || ''}`,
    priority: 'high',
  });
}

export function sendReject(
  from: string,
  to: string,
  messageId: string,
  reason: string,
): StructuredMessage | null {
  return reply(messageId, from, reason, {
    type: 'reject',
    subject: `Rejected: ${getMessage(messageId)?.subject || ''}`,
    priority: 'high',
    metadata: { rejection_reason: reason },
  });
}

export function broadcast(
  from: string,
  subject: string,
  content: string,
  options: { priority?: MessagePriority; group?: string; metadata?: Record<string, unknown> } = {},
): StructuredMessage {
  return send({
    type: 'inform',
    from,
    to: '*',
    subject,
    content,
    priority: options.priority || 'normal',
    delivery: 'broadcast',
    group: options.group,
    metadata: options.metadata,
  });
}

export function delegate(
  from: string,
  to: string,
  subject: string,
  content: string,
  options: { priority?: MessagePriority; deadline?: string; metadata?: Record<string, unknown> } = {},
): StructuredMessage {
  return send({
    type: 'delegate',
    from, to, subject, content,
    priority: options.priority || 'high',
    delivery: 'direct',
    deadline: options.deadline,
    metadata: options.metadata,
  });
}

// ── Conversation Management ──────────────────────────────

export function getConversation(conversationId: string): Conversation | null {
  const index = loadIndex();
  const conv = index.conversations[conversationId];
  if (!conv) return null;

  const messages: StructuredMessage[] = [];
  for (const id of conv.messageIds) {
    const msg = getMessage(id);
    if (msg) messages.push(msg);
  }

  messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  return {
    id: conv.id,
    participants: conv.participants,
    messages,
    startedAt: conv.startedAt,
    lastActivityAt: conv.lastActivityAt,
    status: 'active',
    topic: conv.topic,
  };
}

export function getConversationsForAgent(agentName: string): Conversation[] {
  const index = loadIndex();
  const conversations: Conversation[] = [];

  for (const conv of Object.values(index.conversations)) {
    if (conv.participants.includes(agentName)) {
      const full = getConversation(conv.id);
      if (full) conversations.push(full);
    }
  }

  conversations.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  return conversations;
}

export function closeConversation(conversationId: string): boolean {
  const index = loadIndex();
  const conv = index.conversations[conversationId];
  if (!conv) return false;

  // Mark conversation as closed in index
  // (In a full implementation, we'd add a status field to the index entry)
  conv.lastActivityAt = new Date().toISOString();
  saveIndex();

  console.log(`[protocol] Conversation ${conversationId} closed`);
  return true;
}

// ── Statistics ───────────────────────────────────────────

export function getStats(): CommunicationStats {
  const all = queryMessages({});
  const index = loadIndex();

  const byType: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const byAgent: Record<string, number> = {};

  let acknowledged = 0;
  let responseTimes: number[] = [];

  for (const msg of all) {
    byType[msg.type] = (byType[msg.type] || 0) + 1;
    byPriority[msg.priority] = (byPriority[msg.priority] || 0) + 1;
    byStatus[msg.status] = (byStatus[msg.status] || 0) + 1;
    byAgent[msg.from] = (byAgent[msg.from] || 0) + 1;

    if (msg.status === 'acknowledged' || msg.status === 'processed') {
      acknowledged++;
      if (msg.acknowledgedAt) {
        const responseTime = new Date(msg.acknowledgedAt).getTime() - new Date(msg.createdAt).getTime();
        responseTimes.push(responseTime);
      }
    }
  }

  const avgResponseTime = responseTimes.length > 0
    ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length / 1000)  // seconds
    : undefined;

  const activeConversations = Object.values(index.conversations).filter(c => {
    const lastActivity = new Date(c.lastActivityAt).getTime();
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    return lastActivity > dayAgo;
  }).length;

  return {
    totalMessages: all.length,
    byType,
    byPriority,
    byStatus,
    byAgent,
    activeConversations,
    avgResponseTime,
    ackRate: all.length > 0 ? acknowledged / all.length : 0,
  };
}

// ── Pending Messages (for auto-respond integration) ─────

export function getPendingMessages(agentName: string): StructuredMessage[] {
  return getInbox(agentName, { unreadOnly: true });
}

export function getUrgentMessages(agentName: string): StructuredMessage[] {
  return getInbox(agentName).filter(m =>
    (m.priority === 'critical' || m.priority === 'high') &&
    m.status !== 'acknowledged' &&
    m.status !== 'processed'
  );
}

export function getExpiredMessages(): StructuredMessage[] {
  const all = queryMessages({});
  const now = Date.now();
  return all.filter(m =>
    m.deadline &&
    new Date(m.deadline).getTime() < now &&
    m.status !== 'acknowledged' &&
    m.status !== 'processed'
  );
}

// ── Format Message for Agent Prompt ──────────────────────

export function formatMessageForPrompt(msg: StructuredMessage): string {
  const priorityLabel = msg.priority === 'critical' ? '🔴紧急' :
    msg.priority === 'high' ? '🟡重要' : '';
  const typeLabel = {
    request: '请求',
    response: '回复',
    proposal: '提案',
    critique: '批评',
    verify: '验证',
    approval: '批准',
    reject: '拒绝',
    inform: '通知',
    delegate: '委派',
    status: '状态',
  }[msg.type] || msg.type;

  const lines = [
    `[消息 ${typeLabel} ${priorityLabel}]`,
    `来自: ${msg.from}`,
    `主题: ${msg.subject}`,
  ];

  if (msg.deadline) {
    lines.push(`截止: ${msg.deadline}`);
  }

  if (msg.replyTo) {
    lines.push(`回复消息: ${msg.replyTo}`);
  }

  lines.push('', msg.content);

  if (msg.metadata && Object.keys(msg.metadata).length > 0) {
    lines.push('', '元数据:', JSON.stringify(msg.metadata, null, 2));
  }

  return lines.join('\n');
}

export function formatInboxForPrompt(agentName: string): string {
  const pending = getPendingMessages(agentName);
  if (pending.length === 0) return '';

  const lines = [`[收件箱] (${pending.length} 条未读消息)`];
  for (const msg of pending) {
    lines.push(formatMessageForPrompt(msg));
    lines.push('---');
  }

  return lines.join('\n');
}

// ── Singleton ────────────────────────────────────────────

export const CommunicationProtocol = {
  send,
  reply,
  acknowledge,
  markRead,
  markDelivered,
  markProcessed,
  getMessage,
  getInbox,
  queryMessages,
  getConversation,
  getConversationsForAgent,
  closeConversation,
  getStats,
  getPendingMessages,
  getUrgentMessages,
  getExpiredMessages,
  formatMessageForPrompt,
  formatInboxForPrompt,
  // Typed senders
  sendRequest,
  sendProposal,
  sendCritique,
  sendApproval,
  sendReject,
  broadcast,
  delegate,
};
