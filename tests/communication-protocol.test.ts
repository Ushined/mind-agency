/**
 * Communication Protocol Tests
 *
 * Tests for the Structured Communication Protocol that provides typed,
 * structured messaging between agents.
 *
 * Coverage:
 *   - send() — direct, broadcast, group, targeted delivery
 *   - getMessage() — retrieval by ID
 *   - getInbox() — agent inbox with filters (unreadOnly, type, priority, limit)
 *   - acknowledge() — message acknowledgment
 *   - markRead() / markDelivered() / markProcessed() — status transitions
 *   - reply() — threaded reply with correlation
 *   - Typed senders (sendRequest, sendProposal, sendCritique, sendApproval, sendReject, broadcast, delegate)
 *   - Conversation management (getConversation, getConversationsForAgent, closeConversation)
 *   - queryMessages() — filtering by type/from/to/group/priority/status/conversationId/time
 *   - Statistics (getStats)
 *   - Pending/urgent/expired messages
 *   - Format helpers (formatMessageForPrompt, formatInboxForPrompt)
 *   - Priority sorting
 *   - Threading and correlation IDs
 *
 * Source: src/lib/communication-protocol.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  AUDIT_DIR: path.join(__dirname, '.test-data', '.mind', 'audit'),
  GROUPS_DIR: path.join(__dirname, '.test-data', 'Groups'),
  default: path.join(__dirname, '.test-data'),
}));

import {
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
  sendRequest,
  sendProposal,
  sendCritique,
  sendApproval,
  sendReject,
  broadcast,
  delegate,
  CommunicationProtocol,
  resetCommunicationProtocolCache,
} from '../src/lib/communication-protocol';
import type { StructuredMessage, MessageType, MessagePriority } from '../src/lib/communication-protocol';

// ── Test Setup ───────────────────────────────────────────

const TEST_MSG_DIR = path.join(__dirname, '.test-data', '.mind', 'messages');

beforeEach(() => {
  resetCommunicationProtocolCache();
  if (fs.existsSync(TEST_MSG_DIR)) {
    for (const f of fs.readdirSync(TEST_MSG_DIR)) {
      fs.unlinkSync(path.join(TEST_MSG_DIR, f));
    }
  }
});

afterEach(() => {
  if (fs.existsSync(TEST_MSG_DIR)) {
    for (const f of fs.readdirSync(TEST_MSG_DIR)) {
      fs.unlinkSync(path.join(TEST_MSG_DIR, f));
    }
  }
  resetCommunicationProtocolCache();
});

// ── Helpers ──────────────────────────────────────────────

function makeMessage(overrides: any = {}): StructuredMessage {
  return send({
    type: 'inform',
    from: 'Alice',
    to: 'Bob',
    subject: 'Test message',
    content: 'This is a test message content.',
    ...overrides,
  });
}

// ── Tests ────────────────────────────────────────────────

describe('Communication Protocol', () => {

  // ──────────────────────────────────────────────
  // Send Message
  // ──────────────────────────────────────────────
  describe('send()', () => {

    it('should send a direct message', () => {
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Please review code',
        content: 'Review the auth module.',
      });

      expect(msg.id).toBeDefined();
      expect(msg.type).toBe('request');
      expect(msg.from).toBe('Alice');
      expect(msg.to).toBe('Bob');
      expect(msg.status).toBe('sent');
      expect(msg.delivery).toBe('direct');
      expect(msg.conversationId).toBeDefined();
      expect(msg.createdAt).toBeDefined();
    });

    it('should send a broadcast message', () => {
      const msg = send({
        type: 'inform',
        from: 'Alice',
        to: '*',
        subject: 'System maintenance',
        content: 'System will be down at 3am.',
      });

      expect(msg.delivery).toBe('broadcast');
      expect(msg.to).toBe('*');
    });

    it('should send a targeted message to multiple recipients', () => {
      const msg = send({
        type: 'proposal',
        from: 'Alice',
        to: ['Bob', 'Charlie', 'Dave'],
        subject: 'New architecture',
        content: 'I propose we switch to microservices.',
      });

      expect(msg.delivery).toBe('targeted');
      expect(Array.isArray(msg.to)).toBe(true);
      expect((msg.to as string[]).length).toBe(3);
    });

    it('should set priority', () => {
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Urgent fix needed',
        content: 'Production is down!',
        priority: 'critical',
      });

      expect(msg.priority).toBe('critical');
    });

    it('should default priority to normal', () => {
      const msg = send({
        type: 'inform',
        from: 'Alice',
        to: 'Bob',
        subject: 'FYI',
        content: 'Just letting you know.',
      });

      expect(msg.priority).toBe('normal');
    });

    it('should include metadata', () => {
      const msg = send({
        type: 'delegate',
        from: 'Alice',
        to: 'Bob',
        subject: 'Deploy to staging',
        content: 'Please deploy version 1.2.3.',
        metadata: { version: '1.2.3', env: 'staging' },
      });

      expect(msg.metadata).toEqual({ version: '1.2.3', env: 'staging' });
    });

    it('should include deadline', () => {
      const deadline = new Date(Date.now() + 3600000).toISOString();
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Complete by deadline',
        content: 'Finish the report.',
        deadline,
      });

      expect(msg.deadline).toBe(deadline);
    });

    it('should persist message to disk', () => {
      const msg = makeMessage();
      const retrieved = getMessage(msg.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(msg.id);
    });
  });

  // ──────────────────────────────────────────────
  // getMessage()
  // ──────────────────────────────────────────────
  describe('getMessage()', () => {

    it('should retrieve message by ID', () => {
      const msg = makeMessage();
      const retrieved = getMessage(msg.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.subject).toBe('Test message');
    });

    it('should return null for non-existent message', () => {
      const retrieved = getMessage('non_existent');
      expect(retrieved).toBeNull();
    });
  });

  // ──────────────────────────────────────────────
  // getInbox()
  // ──────────────────────────────────────────────
  describe('getInbox()', () => {

    it('should return messages addressed to agent', () => {
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Msg 1', content: 'Content 1' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Msg 2', content: 'Content 2' });
      send({ type: 'inform', from: 'Bob', to: 'Alice', subject: 'Msg 3', content: 'Content 3' });

      const inbox = getInbox('Bob');
      expect(inbox.length).toBe(2);
    });

    it('should not include own messages', () => {
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Msg 1', content: 'Content 1' });
      send({ type: 'inform', from: 'Bob', to: 'Alice', subject: 'Msg 2', content: 'Content 2' });

      const inbox = getInbox('Alice');
      expect(inbox.length).toBe(1);
      expect(inbox[0].from).toBe('Bob');
    });

    it('should filter by type', () => {
      send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'Req', content: 'Do this' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Info', content: 'FYI' });

      const requests = getInbox('Bob', { type: 'request' });
      expect(requests.length).toBe(1);
      expect(requests[0].type).toBe('request');
    });

    it('should filter by priority', () => {
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Low', content: 'Low prio', priority: 'low' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'High', content: 'High prio', priority: 'high' });

      const highPrio = getInbox('Bob', { priority: 'high' });
      expect(highPrio.length).toBe(1);
      expect(highPrio[0].priority).toBe('high');
    });

    it('should sort by priority then time', () => {
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Normal 1', content: 'C1', priority: 'normal' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Critical', content: 'C2', priority: 'critical' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'Normal 2', content: 'C3', priority: 'normal' });

      const inbox = getInbox('Bob');
      expect(inbox[0].priority).toBe('critical');
    });

    it('should limit results', () => {
      for (let i = 0; i < 5; i++) {
        send({ type: 'inform', from: 'Alice', to: 'Bob', subject: `Msg ${i}`, content: `C${i}` });
      }

      const inbox = getInbox('Bob', { limit: 2 });
      expect(inbox.length).toBe(2);
    });
  });

  // ──────────────────────────────────────────────
  // Acknowledge and Status Transitions
  // ──────────────────────────────────────────────
  describe('acknowledge() and status transitions', () => {

    it('should acknowledge a message', () => {
      const msg = makeMessage();
      const acked = acknowledge(msg.id, 'Bob', 'Got it');

      expect(acked).not.toBeNull();
      expect(acked!.status).toBe('acknowledged');
      expect(acked!.acknowledgedAt).toBeDefined();
      expect(acked!.metadata!.acknowledgment_note).toBe('Got it');
      expect(acked!.metadata!.acknowledged_by).toBe('Bob');
    });

    it('should mark message as read', () => {
      const msg = makeMessage();
      const read = markRead(msg.id);

      expect(read!.status).toBe('read');
      expect(read!.readAt).toBeDefined();
    });

    it('should mark message as delivered', () => {
      const msg = makeMessage();
      const delivered = markDelivered(msg.id);

      expect(delivered!.status).toBe('delivered');
      expect(delivered!.deliveredAt).toBeDefined();
    });

    it('should mark message as processed with result', () => {
      const msg = makeMessage();
      const processed = markProcessed(msg.id, 'Task completed successfully');

      expect(processed!.status).toBe('processed');
      expect(processed!.metadata!.processing_result).toBe('Task completed successfully');
    });

    it('should return null when acknowledging non-existent message', () => {
      const result = acknowledge('non_existent', 'Bob');
      expect(result).toBeNull();
    });
  });

  // ──────────────────────────────────────────────
  // reply()
  // ──────────────────────────────────────────────
  describe('reply()', () => {

    it('should create a reply with correct threading', () => {
      const original = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Original request',
        content: 'Please do X.',
      });

      const replyMsg = reply(original.id, 'Bob', 'Done, here is the result.');

      expect(replyMsg).not.toBeNull();
      expect(replyMsg!.type).toBe('response');
      expect(replyMsg!.replyTo).toBe(original.id);
      expect(replyMsg!.conversationId).toBe(original.conversationId);
      expect(replyMsg!.from).toBe('Bob');
      expect(replyMsg!.to).toBe('Alice');
    });

    it('should set correlationId to original message ID', () => {
      const original = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Request',
        content: 'Do something.',
      });

      const replyMsg = reply(original.id, 'Bob', 'Done.');
      expect(replyMsg!.correlationId).toBe(original.id);
    });

    it('should preserve correlationId from parent if set', () => {
      const original = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Request',
        content: 'Do something.',
        correlationId: 'custom_corr_id',
      });

      const replyMsg = reply(original.id, 'Bob', 'Done.');
      expect(replyMsg!.correlationId).toBe('custom_corr_id');
    });

    it('should allow custom reply type', () => {
      const original = send({
        type: 'proposal',
        from: 'Alice',
        to: 'Bob',
        subject: 'My proposal',
        content: 'I propose X.',
      });

      const replyMsg = reply(original.id, 'Bob', 'I disagree because...', {
        type: 'critique',
      });

      expect(replyMsg!.type).toBe('critique');
    });

    it('should return null when replying to non-existent message', () => {
      const result = reply('non_existent', 'Bob', 'Reply');
      expect(result).toBeNull();
    });

    it('should maintain conversation thread across multiple replies', () => {
      const msg1 = send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'Start', content: 'C1' });
      const msg2 = reply(msg1.id, 'Bob', 'C2');
      const msg3 = reply(msg2!.id, 'Alice', 'C3');
      const msg4 = reply(msg3!.id, 'Bob', 'C4');

      const conv = getConversation(msg1.conversationId);
      expect(conv).not.toBeNull();
      expect(conv!.messages.length).toBe(4);
      expect(conv!.messages[0].content).toBe('C1');
      expect(conv!.messages[3].content).toBe('C4');
    });
  });

  // ──────────────────────────────────────────────
  // Typed Senders
  // ──────────────────────────────────────────────
  describe('Typed Senders', () => {

    it('sendRequest should create request type message', () => {
      const msg = sendRequest('Alice', 'Bob', 'Review code', 'Please review auth module.');
      expect(msg.type).toBe('request');
      expect(msg.delivery).toBe('direct');
    });

    it('sendRequest should support deadline', () => {
      const deadline = new Date(Date.now() + 7200000).toISOString();
      const msg = sendRequest('Alice', 'Bob', 'Fix bug', 'Fix the login bug.', { deadline });
      expect(msg.deadline).toBe(deadline);
    });

    it('sendProposal should create proposal type message', () => {
      const msg = sendProposal('Alice', 'Bob', 'New architecture', 'I propose microservices.');
      expect(msg.type).toBe('proposal');
    });

    it('sendProposal to multiple recipients should use targeted delivery', () => {
      const msg = sendProposal('Alice', ['Bob', 'Charlie'], 'New arch', 'Microservices.');
      expect(msg.delivery).toBe('targeted');
    });

    it('sendCritique should create critique type with high priority', () => {
      const msg = sendCritique('Alice', 'Bob', 'Code review', 'The error handling is insufficient.');
      expect(msg.type).toBe('critique');
      expect(msg.priority).toBe('high');
    });

    it('sendApproval should create approval reply', () => {
      const original = sendRequest('Alice', 'Bob', 'Approve deploy', 'Can I deploy?');
      const approval = sendApproval('Bob', 'Alice', original.id, 'Looks good, approved.');

      expect(approval).not.toBeNull();
      expect(approval!.type).toBe('approval');
      expect(approval!.replyTo).toBe(original.id);
      expect(approval!.priority).toBe('high');
    });

    it('sendReject should create reject reply with reason', () => {
      const original = sendRequest('Alice', 'Bob', 'Approve deploy', 'Can I deploy?');
      const rejection = sendReject('Bob', 'Alice', original.id, 'Tests are failing.');

      expect(rejection).not.toBeNull();
      expect(rejection!.type).toBe('reject');
      expect(rejection!.metadata!.rejection_reason).toBe('Tests are failing.');
    });

    it('broadcast should create broadcast inform message', () => {
      const msg = broadcast('Alice', 'Announcement', 'Team meeting at 3pm.');
      expect(msg.delivery).toBe('broadcast');
      expect(msg.type).toBe('inform');
      expect(msg.to).toBe('*');
    });

    it('delegate should create delegate type with high priority', () => {
      const msg = delegate('Alice', 'Bob', 'Deploy to prod', 'Deploy version 2.0.');
      expect(msg.type).toBe('delegate');
      expect(msg.priority).toBe('high');
    });
  });

  // ──────────────────────────────────────────────
  // Conversation Management
  // ──────────────────────────────────────────────
  describe('Conversation Management', () => {

    it('should get conversation by ID', () => {
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Discussion',
        content: 'Let us discuss.',
      });

      const conv = getConversation(msg.conversationId);
      expect(conv).not.toBeNull();
      expect(conv!.id).toBe(msg.conversationId);
      expect(conv!.messages.length).toBe(1);
      expect(conv!.participants).toContain('Alice');
      expect(conv!.participants).toContain('Bob');
    });

    it('should get conversations for an agent', () => {
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'C1', content: 'Msg 1' });
      send({ type: 'inform', from: 'Charlie', to: 'Alice', subject: 'C2', content: 'Msg 2' });

      const convs = getConversationsForAgent('Alice');
      expect(convs.length).toBe(2);
    });

    it('should track conversation participants', () => {
      const msg1 = send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'Thread', content: 'M1' });
      reply(msg1.id, 'Bob', 'M2');
      reply(msg1.id, 'Alice', 'M3');

      const conv = getConversation(msg1.conversationId);
      expect(conv!.participants).toContain('Alice');
      expect(conv!.participants).toContain('Bob');
    });

    it('should return null for non-existent conversation', () => {
      const conv = getConversation('non_existent');
      expect(conv).toBeNull();
    });
  });

  // ──────────────────────────────────────────────
  // queryMessages()
  // ──────────────────────────────────────────────
  describe('queryMessages()', () => {

    it('should filter by type', () => {
      send({ type: 'request', from: 'A', to: 'B', subject: 'R', content: 'C' });
      send({ type: 'inform', from: 'A', to: 'B', subject: 'I', content: 'C' });
      send({ type: 'proposal', from: 'A', to: 'B', subject: 'P', content: 'C' });

      const proposals = queryMessages({ type: 'proposal' });
      expect(proposals.length).toBe(1);
      expect(proposals[0].type).toBe('proposal');
    });

    it('should filter by sender', () => {
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'M1', content: 'C' });
      send({ type: 'inform', from: 'Charlie', to: 'Bob', subject: 'M2', content: 'C' });

      const fromAlice = queryMessages({ from: 'Alice' });
      expect(fromAlice.length).toBe(1);
      expect(fromAlice[0].from).toBe('Alice');
    });

    it('should filter by priority', () => {
      send({ type: 'inform', from: 'A', to: 'B', subject: 'Low', content: 'C', priority: 'low' });
      send({ type: 'inform', from: 'A', to: 'B', subject: 'High', content: 'C', priority: 'high' });

      const highPrio = queryMessages({ priority: 'high' });
      expect(highPrio.length).toBe(1);
    });

    it('should filter by status', () => {
      const msg = send({ type: 'inform', from: 'A', to: 'B', subject: 'M', content: 'C' });
      acknowledge(msg.id, 'B');

      const acked = queryMessages({ status: 'acknowledged' });
      expect(acked.length).toBe(1);
    });

    it('should filter by conversation ID', () => {
      const msg1 = send({ type: 'request', from: 'A', to: 'B', subject: 'T1', content: 'C' });
      send({ type: 'inform', from: 'A', to: 'B', subject: 'T2', content: 'C' });
      reply(msg1.id, 'B', 'Reply');

      const convMsgs = queryMessages({ conversationId: msg1.conversationId });
      expect(convMsgs.length).toBe(2);
    });

    it('should limit results', () => {
      for (let i = 0; i < 10; i++) {
        send({ type: 'inform', from: 'A', to: 'B', subject: `M${i}`, content: 'C' });
      }

      const limited = queryMessages({ limit: 3 });
      expect(limited.length).toBe(3);
    });
  });

  // ──────────────────────────────────────────────
  // Statistics
  // ──────────────────────────────────────────────
  describe('getStats()', () => {

    it('should compute communication statistics', () => {
      send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'R1', content: 'C', priority: 'high' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'I1', content: 'C', priority: 'normal' });
      const msg3 = send({ type: 'request', from: 'Bob', to: 'Alice', subject: 'R2', content: 'C', priority: 'critical' });
      acknowledge(msg3.id, 'Alice');

      const stats = getStats();

      expect(stats.totalMessages).toBe(3);
      expect(stats.byType['request']).toBe(2);
      expect(stats.byType['inform']).toBe(1);
      expect(stats.byPriority['high']).toBe(1);
      expect(stats.byPriority['critical']).toBe(1);
      expect(stats.byPriority['normal']).toBe(1);
      expect(stats.byAgent['Alice']).toBe(2);
      expect(stats.byAgent['Bob']).toBe(1);
      expect(stats.ackRate).toBeGreaterThan(0);
    });

    it('should return zero stats when no messages', () => {
      const stats = getStats();
      expect(stats.totalMessages).toBe(0);
      expect(stats.ackRate).toBe(0);
    });

    it('should count active conversations', () => {
      send({ type: 'inform', from: 'A', to: 'B', subject: 'C1', content: 'M' });
      send({ type: 'inform', from: 'A', to: 'B', subject: 'C2', content: 'M' });

      const stats = getStats();
      expect(stats.activeConversations).toBe(2);
    });
  });

  // ──────────────────────────────────────────────
  // Pending/Urgent/Expired Messages
  // ──────────────────────────────────────────────
  describe('Pending, Urgent, and Expired Messages', () => {

    it('should get pending (unread) messages for agent', () => {
      send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'M1', content: 'C' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'M2', content: 'C' });

      const pending = getPendingMessages('Bob');
      expect(pending.length).toBe(2);
    });

    it('should exclude acknowledged messages from pending', () => {
      const msg = send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'M1', content: 'C' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'M2', content: 'C' });
      acknowledge(msg.id, 'Bob');

      const pending = getPendingMessages('Bob');
      expect(pending.length).toBe(1);
    });

    it('should get urgent (high/critical) messages', () => {
      send({ type: 'inform', from: 'A', to: 'B', subject: 'Low', content: 'C', priority: 'low' });
      send({ type: 'request', from: 'A', to: 'B', subject: 'High', content: 'C', priority: 'high' });
      send({ type: 'request', from: 'A', to: 'B', subject: 'Critical', content: 'C', priority: 'critical' });

      const urgent = getUrgentMessages('B');
      expect(urgent.length).toBe(2);
    });

    it('should get expired messages past deadline', () => {
      const pastDeadline = new Date(Date.now() - 3600000).toISOString(); // 1 hour ago
      send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Overdue',
        content: 'Should have been done.',
        deadline: pastDeadline,
      });

      const expired = getExpiredMessages();
      expect(expired.length).toBe(1);
    });

    it('should not include acknowledged messages in expired', () => {
      const pastDeadline = new Date(Date.now() - 3600000).toISOString();
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Overdue',
        content: 'Done.',
        deadline: pastDeadline,
      });
      acknowledge(msg.id, 'Bob');

      const expired = getExpiredMessages();
      expect(expired.length).toBe(0);
    });
  });

  // ──────────────────────────────────────────────
  // Format Helpers
  // ──────────────────────────────────────────────
  describe('Format Helpers', () => {

    it('should format message for agent prompt', () => {
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Review code',
        content: 'Please review the auth module.',
        priority: 'high',
      });

      const formatted = formatMessageForPrompt(msg);
      expect(formatted).toContain('请求');
      expect(formatted).toContain('Alice');
      expect(formatted).toContain('Review code');
      expect(formatted).toContain('Please review the auth module.');
    });

    it('should include deadline in formatted message', () => {
      const deadline = new Date(Date.now() + 3600000).toISOString();
      const msg = send({
        type: 'request',
        from: 'Alice',
        to: 'Bob',
        subject: 'Urgent',
        content: 'Do this now.',
        priority: 'critical',
        deadline,
      });

      const formatted = formatMessageForPrompt(msg);
      expect(formatted).toContain('截止');
    });

    it('should format inbox for agent prompt', () => {
      send({ type: 'request', from: 'Alice', to: 'Bob', subject: 'Task', content: 'Do X.' });
      send({ type: 'inform', from: 'Alice', to: 'Bob', subject: 'FYI', content: 'Info.' });

      const formatted = formatInboxForPrompt('Bob');
      expect(formatted).toContain('收件箱');
      expect(formatted).toContain('2 条未读消息');
    });

    it('should return empty string for empty inbox', () => {
      const formatted = formatInboxForPrompt('Nobody');
      expect(formatted).toBe('');
    });
  });

  // ──────────────────────────────────────────────
  // Singleton
  // ──────────────────────────────────────────────
  describe('CommunicationProtocol Singleton', () => {

    it('should expose all functions via singleton', () => {
      expect(typeof CommunicationProtocol.send).toBe('function');
      expect(typeof CommunicationProtocol.reply).toBe('function');
      expect(typeof CommunicationProtocol.acknowledge).toBe('function');
      expect(typeof CommunicationProtocol.getMessage).toBe('function');
      expect(typeof CommunicationProtocol.getInbox).toBe('function');
      expect(typeof CommunicationProtocol.queryMessages).toBe('function');
      expect(typeof CommunicationProtocol.getConversation).toBe('function');
      expect(typeof CommunicationProtocol.getStats).toBe('function');
      expect(typeof CommunicationProtocol.sendRequest).toBe('function');
      expect(typeof CommunicationProtocol.sendProposal).toBe('function');
      expect(typeof CommunicationProtocol.sendCritique).toBe('function');
      expect(typeof CommunicationProtocol.broadcast).toBe('function');
      expect(typeof CommunicationProtocol.delegate).toBe('function');
    });
  });

  // ──────────────────────────────────────────────
  // Integration: Full Communication Cycle
  // ──────────────────────────────────────────────
  describe('Integration: Full Communication Cycle', () => {

    it('should handle a complete request-response-acknowledge cycle', () => {
      // Alice sends a request to Bob
      const request = sendRequest('Alice', 'Bob', 'Review PR #42', 'Please review my PR.', {
        priority: 'high',
        deadline: new Date(Date.now() + 86400000).toISOString(),
      });

      // Bob checks his inbox
      const bobInbox = getInbox('Bob');
      expect(bobInbox.length).toBe(1);
      expect(bobInbox[0].id).toBe(request.id);

      // Bob acknowledges the request
      acknowledge(request.id, 'Bob', 'Will review shortly.');

      // Bob sends a response
      const response = reply(request.id, 'Bob', 'PR looks good. Approved for merge.', {
        type: 'response',
      });

      expect(response).not.toBeNull();
      expect(response!.type).toBe('response');
      expect(response!.replyTo).toBe(request.id);
      expect(response!.conversationId).toBe(request.conversationId);

      // Alice checks her inbox for the response
      const aliceInbox = getInbox('Alice');
      expect(aliceInbox.length).toBe(1);
      expect(aliceInbox[0].from).toBe('Bob');

      // Verify conversation thread
      const conv = getConversation(request.conversationId);
      expect(conv!.messages.length).toBe(2);
      expect(conv!.messages[0].type).toBe('request');
      expect(conv!.messages[1].type).toBe('response');

      // Verify stats
      const stats = getStats();
      expect(stats.totalMessages).toBe(2);
      expect(stats.byType['request']).toBe(1);
      expect(stats.byType['response']).toBe(1);
      expect(stats.ackRate).toBe(0.5); // 1 out of 2 acknowledged
    });

    it('should handle a proposal-critique-revise cycle', () => {
      // Alice proposes an architecture
      const proposal = sendProposal('Alice', ['Bob', 'Charlie'], 'Microservices', 'I propose we split the monolith.');

      // Bob critiques
      const bobCritique = reply(proposal.id, 'Bob', 'The migration cost is too high.', {
        type: 'critique',
      });

      // Charlie also critiques
      const charlieCritique = reply(proposal.id, 'Charlie', 'Agree with Bob, also testing complexity.', {
        type: 'critique',
      });

      // Alice revises the proposal
      const revised = reply(proposal.id, 'Alice', 'Revised: phased migration over 6 months.', {
        type: 'proposal',
        subject: 'Re: Microservices (Revised)',
      });

      // Bob approves
      const approval = sendApproval('Bob', 'Alice', revised.id, 'Approved with phased approach.');

      // Verify conversation
      const conv = getConversation(proposal.conversationId);
      expect(conv!.messages.length).toBe(5);
      expect(conv!.messages[0].type).toBe('proposal');
      expect(conv!.messages[1].type).toBe('critique');
      expect(conv!.messages[2].type).toBe('critique');
      expect(conv!.messages[3].type).toBe('proposal');
      expect(conv!.messages[4].type).toBe('approval');
    });
  });
});
