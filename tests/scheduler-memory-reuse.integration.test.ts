import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const { enqueueTask } = vi.hoisted(() => ({ enqueueTask: vi.fn() }));
const testMindDir = path.join(__dirname, '.test-data', '.mind');

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  GROUPS_DIR: path.join(__dirname, '.test-data', 'Groups'),
  MCP_DIR: path.join(__dirname, '.test-data', 'MCP'),
  SRC_DIR: path.join(__dirname, '..', 'src'),
  default: path.join(__dirname, '.test-data'),
}));
vi.mock('../src/lib/task-queue', () => ({ enqueueTask, completeTask: vi.fn(), loadTaskQueue: vi.fn(() => []) }));
vi.mock('../src/lib/agency', () => ({ getAgency: vi.fn(() => ({ getAgents: vi.fn(() => [{ name: 'researcher' }]) })) }));
vi.mock('../src/lib/agent-registry', () => ({ getAgentRegistry: vi.fn(() => ({ getByGroup: vi.fn(() => []) })) }));
vi.mock('../src/lib/event-bus', () => ({
  getEventBus: vi.fn(() => ({ emit: vi.fn(), subscribe: vi.fn() })),
  EventType: { TASK_BLOCKED: 'task.blocked', TASK_COMPLETED: 'task.completed', AGENT_STATUS_CHANGED: 'agent.status.changed' },
  createEvent: vi.fn(() => ({})),
}));

import { getScheduler, resetScheduler } from '../src/lib/scheduler-control';
import { invalidateCache, recordExperience } from '../src/lib/experience-memory';

const expDir = path.join(testMindDir, 'experiences');
beforeEach(() => {
  resetScheduler();
  enqueueTask.mockClear();
  fs.rmSync(expDir, { recursive: true, force: true });
  invalidateCache();
});
afterEach(() => {
  fs.rmSync(expDir, { recursive: true, force: true });
  invalidateCache();
});

describe('Scheduler memory reuse integration', () => {
  it('retrieves a prior fallback recovery and marks the dispatch decision', async () => {
    recordExperience({
      type: 'recovery', task_description: 'Retrieve test information', agent: 'researcher',
      tool: 'fallback_mock', failure_type: 'tool_failure', root_cause: 'api_unavailable',
      severity: 'medium', action_taken: 'fallback_mock', action_result: 'succeeded',
      lesson: 'Primary tool timed out; use fallback_mock for test information.',
      tags: ['recovery', 'fallback_mock'],
    });

    const scheduler = getScheduler();
    const task = scheduler.createTask({
      description: 'Retrieve test information', assignedAgent: 'researcher',
      workflowRunId: 'run_1', workflowStepId: 'step_1',
    });
    await scheduler.dispatchTask(task.id);

    const decision = scheduler.getTask(task.id)!.decisions.at(-1)!;
    expect(decision.memoryUsed).toBe(true);
    expect(decision.reason).toContain('experience context');
    expect(enqueueTask).toHaveBeenCalledOnce();
    expect(enqueueTask.mock.calls[0][1].prompt).toContain('fallback_mock');
  });
});
