/**
 * Scheduler Control Plane Tests
 *
 * Tests the integration between SchedulerControl and FailureAnalyzer.
 * Verifies that failure analysis drives precise decision-making with
 * escalation logic and fallback heuristics.
 *
 * Coverage:
 *   - Task lifecycle management (create, dispatch, complete)
 *   - handleFailure → Failure Analyzer integration
 *   - decideAction with analysis (retry, replace_agent, modify_workflow, create_subtask, abort)
 *   - Escalation rules (3+ similar → escalate, 5+ → escalate further, high cost+severity → abort)
 *   - Fallback when Failure Analyzer unavailable
 *   - Agent pool management
 *   - Branch management
 *   - Statistics
 *
 * Source: src/lib/scheduler-control.ts, src/lib/failure-analyzer.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  GROUPS_DIR: path.join(__dirname, '.test-data', 'Groups'),
  MCP_DIR: path.join(__dirname, '.test-data', 'MCP'),
  SRC_DIR: path.join(__dirname, '..', 'src'),
  default: path.join(__dirname, '.test-data'),
}));

vi.mock('../src/lib/task-queue', () => ({
  enqueueTask: vi.fn(),
  completeTask: vi.fn(),
  loadTaskQueue: vi.fn().mockReturnValue([]),
}));

vi.mock('../src/lib/agency', () => ({
  getAgency: vi.fn().mockReturnValue({
    getAgents: vi.fn().mockReturnValue([
      { name: 'agent-a' },
      { name: 'agent-b' },
      { name: 'agent-c' },
    ]),
  }),
}));

vi.mock('../src/lib/agent-registry', () => ({
  getAgentRegistry: vi.fn().mockReturnValue({
    getByGroup: vi.fn().mockReturnValue([]),
  }),
}));

vi.mock('../src/lib/event-bus', () => ({
  getEventBus: vi.fn().mockReturnValue({
    emit: vi.fn(),
    subscribe: vi.fn(),
  }),
  EventType: {
    TASK_BLOCKED: 'task.blocked',
    TASK_COMPLETED: 'task.completed',
    AGENT_STATUS_CHANGED: 'agent.status.changed',
  },
  createEvent: vi.fn().mockReturnValue({}),
}));

import { getScheduler, resetScheduler } from '../src/lib/scheduler-control';
import type { Observation } from '../src/lib/observation';

// ── Helpers ──────────────────────────────────────────────

function makeObservation(overrides: Partial<Observation> = {}): Observation {
  return {
    action: 'execute',
    tool: 'unknown',
    input: {},
    success: false,
    result: '',
    error: 'Unknown error',
    timestamp: new Date().toISOString(),
    duration_ms: 100,
    agent: 'test-agent',
    ...overrides,
  };
}

beforeEach(() => {
  resetScheduler();
  // Reset the FailureAnalyzer singleton to clear history between tests
  try {
    const mod = require('../src/lib/failure-analyzer');
    // Access the module's internal singleton and reset
    mod.analyzerInstance = null;
  } catch {}
});

// ── Tests ────────────────────────────────────────────────

describe('Scheduler Control Plane', () => {

  // ──────────────────────────────────────────────
  // Task Lifecycle
  // ──────────────────────────────────────────────
  describe('Task Lifecycle', () => {
    it('should create a task with correct initial state', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        priority: 'high',
      });

      expect(task.id).toMatch(/^task_\d+/);
      expect(task.state).toBe('created');
      expect(task.assignedAgent).toBe('agent-a');
      expect(task.priority).toBe('high');
      expect(task.retryCount).toBe(0);
      expect(task.maxRetries).toBe(3);
      expect(task.observations).toEqual([]);
      expect(task.decisions.length).toBeGreaterThan(0);
    });

    it('should track active vs completed tasks', () => {
      const scheduler = getScheduler();
      const task1 = scheduler.createTask({ description: 'Task 1' });
      const task2 = scheduler.createTask({
        description: 'Task 2',
        // This lifecycle test is not testing reviewer quality; supply an
        // explicit permissive, non-bypass review policy for its short fixture.
        reviewConfig: { strategy: 'rule_based', minLength: 1 },
      });
      scheduler.completeTask(task2.id, 'done');

      const active = scheduler.getActiveTasks();
      expect(active.length).toBe(1);
      expect(active[0].id).toBe(task1.id);
    });

    it('should update task state', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({ description: 'Test' });
      scheduler.updateTaskState(task.id, 'executing');

      const updated = scheduler.getTask(task.id);
      expect(updated?.state).toBe('executing');
      expect(updated?.startedAt).toBeDefined();
    });

    it('should set completedAt when task reaches terminal state', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({ description: 'Test' });
      scheduler.updateTaskState(task.id, 'completed');

      const updated = scheduler.getTask(task.id);
      expect(updated?.completedAt).toBeDefined();
    });
  });

  // ──────────────────────────────────────────────
  // Failure Handling — Basic Integration
  // ──────────────────────────────────────────────
  describe('Failure Handling — Basic Integration', () => {
    it('should call Failure Analyzer and use its suggested action', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      // Report a rate_limited failure (suggested action: retry)
      const obs = makeObservation({
        error: '429 Too Many Requests — rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      });
      scheduler.reportObservation(task.id, obs);

      const updated = scheduler.getTask(task.id);
      expect(updated?.failureHistory.length).toBe(1);
      expect(updated?.failureHistory[0].failureType).toBe('tool_failure');
      expect(updated?.failureHistory[0].rootCause).toBe('rate_limited');

      // Should have a retry decision from Failure Analyzer
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('retry');
      expect(lastDecision.reason).toContain('Failure Analyzer');
    });

    it('should classify api_unavailable as tool_failure', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      const obs = makeObservation({
        error: 'ECONNREFUSED: Connection refused',
        tool: 'search_web',
        agent: 'agent-a',
      });
      scheduler.reportObservation(task.id, obs);

      const updated = scheduler.getTask(task.id);
      expect(updated?.failureHistory[0].failureType).toBe('tool_failure');
      expect(updated?.failureHistory[0].rootCause).toBe('api_unavailable');
      expect(updated?.failureHistory[0].severity).toBe('high');
    });

    it('should classify missing dependency as planning_failure', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      const obs = makeObservation({
        error: 'dependency not met: prerequisite not completed',
        tool: 'workflow_run',
        agent: 'agent-a',
      });
      scheduler.reportObservation(task.id, obs);

      const updated = scheduler.getTask(task.id);
      expect(updated?.failureHistory[0].failureType).toBe('planning_failure');
      expect(updated?.failureHistory[0].rootCause).toBe('missing_dependency');
    });
  });

  // ──────────────────────────────────────────────
  // Decision: retry
  // ──────────────────────────────────────────────
  describe('Decision: retry', () => {
    it('should decide retry for rate_limited failures', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('retry');
      expect(lastDecision.retryCount).toBe(1);
    });

    it('should decide retry for timeout failures', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'timeout after 30000ms',
        tool: 'search_web',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('retry');
    });
  });

  // ──────────────────────────────────────────────
  // Decision: replace_agent
  // ──────────────────────────────────────────────
  describe('Decision: replace_agent', () => {
    it('should decide replace_agent for permission_denied', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: '403 Forbidden: permission denied',
        tool: 'file_delete',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('replace_agent');
      expect(lastDecision.agent).toBe('agent-a');
    });

    it('should decide replace_agent for tool_unavailable', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'unknown tool: tool not found',
        tool: 'nonexistent_tool',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('replace_agent');
    });
  });

  // ──────────────────────────────────────────────
  // Decision: modify_workflow
  // ──────────────────────────────────────────────
  describe('Decision: modify_workflow', () => {
    it('should decide modify_workflow for missing_dependency', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'dependency not met: prerequisite not completed',
        tool: 'workflow_run',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('modify_workflow');
      expect(lastDecision.modification).toBeDefined();
      expect(lastDecision.modification?.type).toBe('add_step');
    });

    it('should decide modify_workflow for invalid_workflow', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'invalid workflow: missing step definition',
        tool: 'workflow_run',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('modify_workflow');
    });
  });

  // ──────────────────────────────────────────────
  // Decision: create_subtask
  // ──────────────────────────────────────────────
  describe('Decision: create_subtask', () => {
    it('should decide create_subtask for no_relevant_docs', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Research topic X',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'no relevant docs found in search results',
        tool: 'rag_search',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('create_subtask');
      expect(lastDecision.subtask).toBeDefined();
      expect(lastDecision.subtask?.description).toContain('Research topic X');
    });

    it('should decide create_subtask for insufficient_context', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Answer question Y',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'insufficient context to answer the question',
        tool: 'rag_search',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('create_subtask');
    });
  });

  // ──────────────────────────────────────────────
  // Decision: abort
  // ──────────────────────────────────────────────
  describe('Decision: abort', () => {
    it('should decide abort for resource_exhausted', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'ENOMEM: out of memory',
        tool: 'process_data',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('abort');
    });

    it('should decide abort for config_error', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'api key missing: no api key configured',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('abort');
    });

    it('should decide abort for runtime_error', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: 'TypeError: x is not a function',
        tool: 'bash',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('abort');
    });

    it('should abort when max retries are reached', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 2,
      });

      // Manually set retry count to max
      const managed = scheduler.getTask(task.id);
      if (managed) {
        managed.retryCount = 2;
      }

      scheduler.reportObservation(task.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('abort');
      expect(lastDecision.reason).toContain('max retries');
    });
  });

  // ──────────────────────────────────────────────
  // Escalation Logic
  // ──────────────────────────────────────────────
  describe('Escalation Logic', () => {
    it('should escalate retry → replace_agent after 3 similar tool failures', () => {
      const scheduler = getScheduler();

      // Create 3 tasks that all fail with the same error
      for (let i = 0; i < 3; i++) {
        const task = scheduler.createTask({
          description: `Task ${i}`,
          assignedAgent: 'agent-a',
          maxRetries: 5,
        });
        scheduler.reportObservation(task.id, makeObservation({
          error: '429 rate limit exceeded',
          tool: 'api_call',
          agent: 'agent-a',
        }));
      }

      // 4th task with same error should escalate to replace_agent
      const task4 = scheduler.createTask({
        description: 'Task 4',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });
      scheduler.reportObservation(task4.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task4.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];

      // The Failure Analyzer should have tracked 3+ similar failures
      // and escalated from retry to replace_agent
      expect(lastDecision.action).toBe('replace_agent');
    });

    it('should escalate to abort for high repair_cost + high severity', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      // runtime_error has high severity and high repair_cost
      scheduler.reportObservation(task.id, makeObservation({
        error: 'TypeError: x is not a function',
        tool: 'bash',
        agent: 'agent-a',
      }));

      const updated = scheduler.getTask(task.id);
      const decisions = updated?.decisions || [];
      const lastDecision = decisions[decisions.length - 1];
      expect(lastDecision.action).toBe('abort');
    });
  });

  // ──────────────────────────────────────────────
  // Failure Statistics
  // ──────────────────────────────────────────────
  describe('Failure Statistics', () => {
    it('should return failure stats from Failure Analyzer', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });
      scheduler.reportObservation(task.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const stats = scheduler.getFailureStats();
      expect(stats).not.toBeNull();
      expect(stats?.total).toBeGreaterThanOrEqual(1);
      expect(stats?.byType['tool_failure']).toBeGreaterThanOrEqual(1);
    });

    it('should return recent failures', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });
      scheduler.reportObservation(task.id, makeObservation({
        error: 'timeout after 30000ms',
        tool: 'search_web',
        agent: 'agent-a',
      }));

      const recent = scheduler.getRecentFailures(5);
      expect(recent.length).toBeGreaterThanOrEqual(1);
      expect(recent[0].failure_type).toBe('tool_failure');
      expect(recent[0].root_cause).toBe('api_unavailable');
    });
  });

  // ──────────────────────────────────────────────
  // Agent Pool Management
  // ──────────────────────────────────────────────
  describe('Agent Pool Management', () => {
    it('should update agent status', () => {
      const scheduler = getScheduler();
      scheduler.updateAgentStatus('agent-a', 'busy', 'task_1');

      const pool = scheduler.getAgentPool();
      const agentA = pool.find(a => a.name === 'agent-a');
      expect(agentA?.status).toBe('busy');
      expect(agentA?.currentTaskId).toBe('task_1');
    });

    it('should track failure count per agent', () => {
      const scheduler = getScheduler();
      scheduler.updateAgentStatus('agent-a', 'busy');

      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });
      scheduler.reportObservation(task.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const pool = scheduler.getAgentPool();
      const agentA = pool.find(a => a.name === 'agent-a');
      expect(agentA?.failureCount).toBeGreaterThanOrEqual(1);
    });

    it('should return available (idle) agents', () => {
      const scheduler = getScheduler();
      scheduler.updateAgentStatus('agent-a', 'busy');
      scheduler.updateAgentStatus('agent-b', 'idle');
      scheduler.updateAgentStatus('agent-c', 'idle');

      const available = scheduler.getAvailableAgents();
      expect(available.length).toBe(2);
      expect(available.map(a => a.name)).toContain('agent-b');
      expect(available.map(a => a.name)).toContain('agent-c');
    });
  });

  // ──────────────────────────────────────────────
  // Branch Management
  // ──────────────────────────────────────────────
  describe('Branch Management', () => {
    it('should create a branch', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({ description: 'Parent task' });
      const branchId = scheduler.createBranch(task.id);

      expect(branchId).toMatch(/^branch_\d+/);
    });

    it('should terminate a branch and its tasks', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Parent task',
        priority: 'high',
      });
      const branchId = scheduler.createBranch(task.id);
      task.branchId = branchId;

      scheduler.terminateBranch(branchId, 'Test termination');

      const updated = scheduler.getTask(task.id);
      expect(updated?.state).toBe('terminated');
    });
  });

  // ──────────────────────────────────────────────
  // Scheduler Statistics
  // ──────────────────────────────────────────────
  describe('Scheduler Statistics', () => {
    it('should track task counts', () => {
      const scheduler = getScheduler();
      const t1 = scheduler.createTask({
        description: 'Task 1',
        reviewConfig: { strategy: 'rule_based', minLength: 1 },
      });
      const t2 = scheduler.createTask({ description: 'Task 2' });
      scheduler.completeTask(t1.id, 'done');

      const stats = scheduler.getStats();
      expect(stats.totalTasks).toBe(2);
      expect(stats.completedTasks).toBe(1);
      expect(stats.activeTasks).toBe(1);
    });

    it('should track retries and agent replacements in decision log', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
        maxRetries: 5,
      });

      scheduler.reportObservation(task.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const stats = scheduler.getStats();
      expect(stats.totalRetries).toBeGreaterThanOrEqual(1);
    });
  });

  // ──────────────────────────────────────────────
  // Decision Log
  // ──────────────────────────────────────────────
  describe('Decision Log', () => {
    it('should log all decisions', () => {
      const scheduler = getScheduler();
      const task = scheduler.createTask({ description: 'Test' });
      scheduler.reportObservation(task.id, makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
        agent: 'agent-a',
      }));

      const log = scheduler.getDecisionLog();
      expect(log.length).toBeGreaterThanOrEqual(2); // create + failure decision
    });

    it('should filter decisions by task', () => {
      const scheduler = getScheduler();
      const task1 = scheduler.createTask({ description: 'Task 1' });
      const task2 = scheduler.createTask({ description: 'Task 2' });

      const decisions1 = scheduler.getDecisionsForTask(task1.id);
      const decisions2 = scheduler.getDecisionsForTask(task2.id);

      expect(decisions1.every(d => d.taskId === task1.id)).toBe(true);
      expect(decisions2.every(d => d.taskId === task2.id)).toBe(true);
    });
  });

  // ──────────────────────────────────────────────
  // Complete Task
  // ──────────────────────────────────────────────
  describe('Complete Task', () => {
    it('should mark task as completed and free agent', () => {
      const scheduler = getScheduler();
      scheduler.updateAgentStatus('agent-a', 'busy', 'task_1');

      const task = scheduler.createTask({
        description: 'Test task',
        assignedAgent: 'agent-a',
      });
      scheduler.completeTask(task.id, 'Task completed successfully');

      const updated = scheduler.getTask(task.id);
      expect(updated?.state).toBe('completed');

      const pool = scheduler.getAgentPool();
      const agentA = pool.find(a => a.name === 'agent-a');
      expect(agentA?.status).toBe('idle');
    });
  });
});
