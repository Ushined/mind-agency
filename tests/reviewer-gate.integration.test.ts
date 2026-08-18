import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'path';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  GROUPS_DIR: path.join(__dirname, '.test-data', 'Groups'),
  MCP_DIR: path.join(__dirname, '.test-data', 'MCP'),
  SRC_DIR: path.join(__dirname, '..', 'src'),
  default: path.join(__dirname, '.test-data'),
}));
vi.mock('../src/lib/task-queue', () => ({ enqueueTask: vi.fn(), completeTask: vi.fn(), loadTaskQueue: vi.fn(() => []) }));
vi.mock('../src/lib/agency', () => ({ getAgency: vi.fn(() => ({ getAgents: vi.fn(() => [{ name: 'reviewed-agent' }]) })) }));
vi.mock('../src/lib/agent-registry', () => ({ getAgentRegistry: vi.fn(() => ({ getByGroup: vi.fn(() => []) })) }));
vi.mock('../src/lib/event-bus', () => ({
  getEventBus: vi.fn(() => ({ emit: vi.fn(), subscribe: vi.fn() })),
  EventType: { TASK_BLOCKED: 'task.blocked', TASK_COMPLETED: 'task.completed', AGENT_STATUS_CHANGED: 'agent.status.changed' },
  createEvent: vi.fn(() => ({})),
}));

import { getScheduler, resetScheduler } from '../src/lib/scheduler-control';

beforeEach(() => resetScheduler());

describe('Reviewer gate integration', () => {
  it('blocks an obvious placeholder and permits one corrected result', () => {
    const scheduler = getScheduler();
    const task = scheduler.createTask({
      description: 'Write a concise completion statement', assignedAgent: 'reviewed-agent',
      maxReviewRounds: 2, reviewConfig: { strategy: 'rule_based', minLength: 20 },
    });

    scheduler.completeTask(task.id, 'EMPTY_REPLY');
    const rejected = scheduler.getTask(task.id)!;
    expect(rejected.state).not.toBe('completed');
    expect(rejected.reviewHistory.at(-1)?.verdict).toBe('rejected');

    scheduler.completeTask(task.id, 'Task completed with the requested concise statement.');
    const corrected = scheduler.getTask(task.id)!;
    expect(corrected.state).toBe('completed');
    expect(corrected.reviewHistory).toHaveLength(2);
    expect(corrected.reviewHistory.at(-1)?.verdict).toBe('approved');
  });
});
