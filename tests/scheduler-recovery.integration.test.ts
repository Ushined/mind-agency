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
vi.mock('../src/lib/agency', () => ({ getAgency: vi.fn(() => ({ getAgents: vi.fn(() => [{ name: 'researcher' }]) })) }));
vi.mock('../src/lib/agent-registry', () => ({ getAgentRegistry: vi.fn(() => ({ getByGroup: vi.fn(() => []) })) }));
vi.mock('../src/lib/event-bus', () => ({
  getEventBus: vi.fn(() => ({ emit: vi.fn(), subscribe: vi.fn() })),
  EventType: { TASK_BLOCKED: 'task.blocked', TASK_COMPLETED: 'task.completed', AGENT_STATUS_CHANGED: 'agent.status.changed' },
  createEvent: vi.fn(() => ({})),
}));

import { getScheduler, resetScheduler } from '../src/lib/scheduler-control';

beforeEach(() => resetScheduler());

describe('Scheduler recovery integration', () => {
  it('records a failed primary observation, replans, and accepts a fallback success', () => {
    const scheduler = getScheduler();
    const task = scheduler.createTask({
      description: 'Compute 17 × 23',
      assignedAgent: 'researcher',
      maxRetries: 1,
      reviewConfig: { strategy: 'rule_based', minLength: 1 },
    });

    scheduler.reportObservation(task.id, {
      action: 'tool_call:primary_mock', tool: 'primary_mock', input: {},
      success: false, result: '', error: 'timeout', agent: 'researcher',
      timestamp: new Date().toISOString(), duration_ms: 1,
    });

    const afterFailure = scheduler.getTask(task.id)!;
    expect(afterFailure.observations).toHaveLength(1);
    expect(afterFailure.decisions.at(-1)?.action).toBe('retry');
    expect(afterFailure.state).toBe('replanning');

    // Deterministic fallback tool result. The scheduler owns the retry/replan
    // decision; this fixture supplies the next approved action execution.
    scheduler.reportObservation(task.id, {
      action: 'tool_call:fallback_mock', tool: 'fallback_mock', input: {},
      success: true, result: '391', agent: 'researcher',
      timestamp: new Date().toISOString(), duration_ms: 1,
    });
    scheduler.completeTask(task.id, '391');

    const recovered = scheduler.getTask(task.id)!;
    expect(recovered.observations).toHaveLength(2);
    expect(recovered.observations.at(-1)?.success).toBe(true);
    expect(recovered.state).toBe('completed');
  });
});
