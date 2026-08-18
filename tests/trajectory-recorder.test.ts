/**
 * Trajectory Recorder Tests
 *
 * Tests for the unified trajectory recording system that captures the full
 * lifecycle of agent tasks across all system components.
 *
 * Coverage:
 *   - TrajectoryRecorder constructor and initial state
 *   - recordStep (core method)
 *   - Lifecycle stage recorders (recordDispatch, recordThinking, etc.)
 *   - Aggregated metrics (totalSteps, totalToolCalls, totalFailures, etc.)
 *   - Status transitions (active → completed/failed/aborted)
 *   - startRecording / getRecorder / stopRecording
 *   - Persistence (JSON files + index)
 *   - Query functions (getTrajectory, queryTrajectories, getTrajectoriesForAgent)
 *   - Statistics (getTrajectoryStats)
 *   - formatTrajectorySummary
 *
 * Source: src/lib/trajectory-recorder.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  GROUPS_DIR: path.join(__dirname, '.test-data', 'Groups'),
  default: path.join(__dirname, '.test-data'),
}));

import {
  TrajectoryRecorder,
  startRecording,
  getRecorder,
  stopRecording,
  getTrajectory,
  getTrajectoryByTaskId,
  queryTrajectories,
  getTrajectoriesForAgent,
  getTrajectoryStats,
  formatTrajectorySummary,
  invalidateTrajectoryIndex,
} from '../src/lib/trajectory-recorder';

// ── Test Setup ───────────────────────────────────────────

const TEST_TRAJ_DIR = path.join(__dirname, '.test-data', '.mind', 'trajectories');

function cleanupTestDir() {
  if (fs.existsSync(TEST_TRAJ_DIR)) {
    for (const f of fs.readdirSync(TEST_TRAJ_DIR)) {
      try { fs.unlinkSync(path.join(TEST_TRAJ_DIR, f)); } catch {}
    }
  }
  invalidateTrajectoryIndex();
}

beforeEach(() => {
  cleanupTestDir();
});

afterEach(() => {
  cleanupTestDir();
});

// ── Constructor Tests ────────────────────────────────────

describe('TrajectoryRecorder', () => {
  describe('constructor', () => {
    it('should initialize with correct default values', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      const traj = recorder.getTrajectory();

      expect(traj.agent).toBe('test-agent');
      expect(traj.taskDescription).toBe('Test task');
      expect(traj.status).toBe('active');
      expect(traj.steps).toHaveLength(1); // task_created step
      expect(traj.totalSteps).toBe(1);
      expect(traj.totalToolCalls).toBe(0);
      expect(traj.totalFailures).toBe(0);
      expect(traj.totalRetries).toBe(0);
      expect(traj.totalReviewRounds).toBe(0);
      expect(traj.totalTokenCost).toBe(0);
      expect(traj.totalExecutionTimeMs).toBe(0);
      expect(traj.startedAt).toBeDefined();
      expect(traj.completedAt).toBeUndefined();
    });

    it('should accept optional taskId, agentRole, agentGoal', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'researcher',
        taskDescription: 'Research task',
        taskId: 'task_123',
        agentRole: 'researcher',
        agentGoal: 'Find relevant papers',
      });

      const traj = recorder.getTrajectory();

      expect(traj.taskId).toBe('task_123');
      expect(traj.steps[0].agentRole).toBe('researcher');
      expect(traj.steps[0].agentGoal).toBe('Find relevant papers');
    });

    it('should record initial task_created step', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      const steps = recorder.getSteps();
      expect(steps[0].stage).toBe('task_created');
      expect(steps[0].stepIndex).toBe(0);
      expect(steps[0].nextDecision).toBe('dispatch');
    });

    it('should persist trajectory to file system', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      const traj = recorder.getTrajectory();
      const filePath = path.join(TEST_TRAJ_DIR, `${traj.id}.json`);
      expect(fs.existsSync(filePath)).toBe(true);

      const persisted = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(persisted.id).toBe(traj.id);
    });
  });

  // ── recordStep Tests ────────────────────────────────────

  describe('recordStep', () => {
    it('should add step and increment stepCounter', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      const step = recorder.recordStep({
        stage: 'thinking',
        agent: 'test-agent',
        reasoningSummary: 'Analyzing task',
      });

      expect(step.stepIndex).toBe(1);
      expect(step.trajectoryId).toBe(recorder.id);
      expect(step.stage).toBe('thinking');
      expect(recorder.getTrajectory().totalSteps).toBe(2);
    });

    it('should increment totalToolCalls on tool_call stage', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordToolCall('search_web', { query: 'test' }, 'test-agent');
      recorder.recordToolCall('read_file', { path: '/tmp' }, 'test-agent');

      expect(recorder.getTrajectory().totalToolCalls).toBe(2);
    });

    it('should increment totalFailures on failed observation', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordObservation({
        action: 'tool_call:search_web',
        tool: 'search_web',
        success: false,
        result: 'Error',
        error: 'timeout',
        duration_ms: 5000,
        agent: 'test-agent',
      });

      expect(recorder.getTrajectory().totalFailures).toBe(1);
    });

    it('should not increment totalFailures on successful observation', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordObservation({
        action: 'tool_call:search_web',
        tool: 'search_web',
        success: true,
        result: 'OK',
        duration_ms: 1000,
        agent: 'test-agent',
      });

      expect(recorder.getTrajectory().totalFailures).toBe(0);
    });

    it('should increment totalRetries on retry decision', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordDecision('retry', 'API timeout', 1);
      recorder.recordDecision('retry', 'API timeout again', 2);

      expect(recorder.getTrajectory().totalRetries).toBe(2);
    });

    it('should track review rounds and final score', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordReview(
        {
          verdict: 'needs_revision',
          score: 65,
          strategy: 'comprehensive',
          feedback: 'Needs improvement',
          suggestions: ['Add more detail'],
          reviewRound: 1,
        },
        'reviewer',
      );

      const traj = recorder.getTrajectory();
      expect(traj.totalReviewRounds).toBe(1);
      expect(traj.finalReviewScore).toBe(65);
      expect(traj.finalVerdict).toBe('needs_revision');
    });

    it('should accumulate tokenCost and executionTimeMs', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordStep({
        stage: 'tool_result',
        agent: 'test-agent',
        tokenCost: 500,
        executionTimeMs: 1000,
      });

      recorder.recordStep({
        stage: 'tool_result',
        agent: 'test-agent',
        tokenCost: 300,
        executionTimeMs: 2000,
      });

      const traj = recorder.getTrajectory();
      expect(traj.totalTokenCost).toBe(800);
      expect(traj.totalExecutionTimeMs).toBe(3000);
    });
  });

  // ── Lifecycle Stage Recorders ──────────────────────────

  describe('lifecycle stage recorders', () => {
    it('recordDispatch should create dispatched step', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordDispatch('test-agent', 'enriched prompt');

      const steps = recorder.getStepsByStage('dispatched');
      expect(steps).toHaveLength(1);
      expect(steps[0].agent).toBe('test-agent');
    });

    it('recordThinking should truncate long reasoning', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      const longReasoning = 'a'.repeat(600);
      recorder.recordThinking(longReasoning, 'test-agent');

      const steps = recorder.getStepsByStage('thinking');
      expect(steps).toHaveLength(1);
      expect(steps[0].reasoningSummary?.length).toBeLessThanOrEqual(503); // 500 + '...'
    });

    it('recordToolCall should create tool_call step with correct fields', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordToolCall('write_file', { path: '/tmp/test', content: 'hello' }, 'test-agent');

      const steps = recorder.getStepsByStage('tool_call');
      expect(steps).toHaveLength(1);
      expect(steps[0].toolCalled).toBe('write_file');
      expect(steps[0].toolInput).toEqual({ path: '/tmp/test', content: 'hello' });
    });

    it('recordToolResult should create tool_result step with success/failure info', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordToolResult('search_web', 'Found 3 results', true, 1500, 'test-agent');
      recorder.recordToolResult('write_file', 'Permission denied', false, 100, 'test-agent', 'Permission denied');

      const steps = recorder.getStepsByStage('tool_result');
      expect(steps).toHaveLength(2);
      expect(steps[0].success).toBe(true);
      expect(steps[0].executionTimeMs).toBe(1500);
      expect(steps[1].success).toBe(false);
    });

    it('recordFailureAnalysis should store all analysis fields', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordFailureAnalysis({
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        severity: 'high',
        suggested_action: 'retry',
        details: {
          error_message: 'timeout',
          tool_name: 'search_web',
          agent: 'test-agent',
          similar_past_failures: 2,
        },
      });

      const steps = recorder.getStepsByStage('failure_analyzed');
      expect(steps).toHaveLength(1);
      expect(steps[0].failureType).toBe('tool_failure');
      expect(steps[0].failureRootCause).toBe('api_unavailable');
      expect(steps[0].failureSeverity).toBe('high');
      expect(steps[0].suggestedAction).toBe('retry');
    });

    it('recordReview should store review verdict and score', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordReview(
        {
          verdict: 'approved',
          score: 92,
          strategy: 'scoring',
          feedback: 'Good work',
          suggestions: [],
          reviewRound: 1,
        },
        'reviewer',
      );

      const steps = recorder.getStepsByStage('review');
      expect(steps).toHaveLength(1);
      expect(steps[0].reviewVerdict).toBe('approved');
      expect(steps[0].reviewScore).toBe(92);
    });

    it('recordExperience should store experience type and lesson', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordExperience({
        type: 'failure',
        lesson: 'Always check API availability before calling',
        agent: 'test-agent',
      });

      const steps = recorder.getStepsByStage('experience');
      expect(steps).toHaveLength(1);
      expect(steps[0].experienceType).toBe('failure');
    });
  });

  // ── Status Transition Tests ────────────────────────────

  describe('status transitions', () => {
    it('should transition to completed on recordCompletion', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordCompletion('Task done successfully', 5000);

      const traj = recorder.getTrajectory();
      expect(traj.status).toBe('completed');
      expect(traj.completedAt).toBeDefined();
      expect(traj.totalTokenCost).toBe(5000);
    });

    it('should transition to failed on recordFailure', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordFailure('API timeout');

      const traj = recorder.getTrajectory();
      expect(traj.status).toBe('failed');
      expect(traj.completedAt).toBeDefined();
    });

    it('should transition to aborted on recordAbortion', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordAbortion('Max retries exceeded');

      const traj = recorder.getTrajectory();
      expect(traj.status).toBe('aborted');
      expect(traj.completedAt).toBeDefined();
    });
  });
});

// ── Module-Level Function Tests ──────────────────────────

describe('Module-level functions', () => {
  describe('startRecording / getRecorder / stopRecording', () => {
    it('should start recording and return recorder', () => {
      const recorder = startRecording({
        agent: 'test-agent',
        taskDescription: 'Test task',
        taskId: 'task_001',
      });

      expect(recorder).toBeDefined();
      expect(recorder.taskId).toBe('task_001');
    });

    it('should retrieve recorder by taskId', () => {
      const recorder = startRecording({
        agent: 'test-agent',
        taskDescription: 'Test task',
        taskId: 'task_002',
      });

      const retrieved = getRecorder('task_002');
      expect(retrieved).toBeDefined();
      expect(retrieved?.id).toBe(recorder.id);
    });

    it('should retrieve recorder by trajectoryId', () => {
      const recorder = startRecording({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      const retrieved = getRecorder(recorder.id);
      expect(retrieved).toBeDefined();
      expect(retrieved?.id).toBe(recorder.id);
    });

    it('should return undefined for unknown recorder', () => {
      const retrieved = getRecorder('nonexistent');
      expect(retrieved).toBeUndefined();
    });

    it('should stop recording and return trajectory', () => {
      const recorder = startRecording({
        agent: 'test-agent',
        taskDescription: 'Test task',
        taskId: 'task_003',
      });

      recorder.recordCompletion('Done');

      const trajectory = stopRecording('task_003');
      expect(trajectory).toBeDefined();
      expect(trajectory?.status).toBe('completed');

      // Recorder should be removed from active map
      const retrieved = getRecorder('task_003');
      expect(retrieved).toBeUndefined();
    });

    it('should return null when stopping unknown recorder', () => {
      const trajectory = stopRecording('nonexistent');
      expect(trajectory).toBeNull();
    });
  });

  describe('getTrajectory / getTrajectoryByTaskId', () => {
    it('should load trajectory from file by id', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
      });

      recorder.recordCompletion('Done');

      const loaded = getTrajectory(recorder.id);
      expect(loaded).toBeDefined();
      expect(loaded?.id).toBe(recorder.id);
      expect(loaded?.status).toBe('completed');
    });

    it('should return null for nonexistent trajectory', () => {
      const loaded = getTrajectory('nonexistent');
      expect(loaded).toBeNull();
    });

    it('should find trajectory by taskId', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Test task',
        taskId: 'task_lookup_001',
      });

      const loaded = getTrajectoryByTaskId('task_lookup_001');
      expect(loaded).toBeDefined();
      expect(loaded?.id).toBe(recorder.id);
    });
  });

  describe('queryTrajectories', () => {
    it('should filter by agent', () => {
      const r1 = new TrajectoryRecorder({
        agent: 'agent-a',
        taskDescription: 'Task A',
      });
      r1.recordCompletion('Done A');

      const r2 = new TrajectoryRecorder({
        agent: 'agent-b',
        taskDescription: 'Task B',
      });
      r2.recordCompletion('Done B');

      const results = queryTrajectories({ agent: 'agent-a' });
      expect(results).toHaveLength(1);
      expect(results[0].agent).toBe('agent-a');
    });

    it('should filter by status', () => {
      const r1 = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Completed task',
      });
      r1.recordCompletion('Done');

      const r2 = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Failed task',
      });
      r2.recordFailure('Error');

      const completed = queryTrajectories({ status: 'completed' });
      const failed = queryTrajectories({ status: 'failed' });

      expect(completed.some(t => t.id === r1.id)).toBe(true);
      expect(failed.some(t => t.id === r2.id)).toBe(true);
    });

    it('should respect limit', () => {
      for (let i = 0; i < 5; i++) {
        const r = new TrajectoryRecorder({
          agent: 'test-agent',
          taskDescription: `Task ${i}`,
        });
        r.recordCompletion(`Done ${i}`);
      }

      const results = queryTrajectories({ limit: 2 });
      expect(results).toHaveLength(2);
    });
  });

  describe('getTrajectoriesForAgent', () => {
    it('should return trajectories for specific agent', () => {
      const r1 = new TrajectoryRecorder({
        agent: 'special-agent',
        taskDescription: 'Task 1',
      });
      r1.recordCompletion('Done 1');

      const r2 = new TrajectoryRecorder({
        agent: 'special-agent',
        taskDescription: 'Task 2',
      });
      r2.recordCompletion('Done 2');

      const results = getTrajectoriesForAgent('special-agent');
      expect(results.length).toBeGreaterThanOrEqual(2);
      expect(results.every(t => t.agent === 'special-agent')).toBe(true);
    });
  });

  describe('getTrajectoryStats', () => {
    it('should compute aggregate statistics', () => {
      const r1 = new TrajectoryRecorder({
        agent: 'agent-a',
        taskDescription: 'Task 1',
      });
      r1.recordDispatch('agent-a');
      r1.recordToolCall('search', { q: 'test' }, 'agent-a');
      r1.recordToolResult('search', 'results', true, 100, 'agent-a');
      r1.recordCompletion('Done', 500);

      const r2 = new TrajectoryRecorder({
        agent: 'agent-b',
        taskDescription: 'Task 2',
      });
      r2.recordObservation({
        action: 'tool_call:write',
        tool: 'write',
        success: false,
        result: 'Error',
        error: 'permission denied',
        duration_ms: 50,
        agent: 'agent-b',
      });
      r2.recordFailure('Permission denied');

      const stats = getTrajectoryStats();

      expect(stats.totalTrajectories).toBeGreaterThanOrEqual(2);
      expect(stats.completedTrajectories).toBeGreaterThanOrEqual(1);
      expect(stats.failedTrajectories).toBeGreaterThanOrEqual(1);
      expect(stats.failureRate).toBeGreaterThan(0);
      expect(stats.byAgent['agent-a']).toBeGreaterThanOrEqual(1);
      expect(stats.byAgent['agent-b']).toBeGreaterThanOrEqual(1);
      expect(stats.byStage['task_created']).toBeGreaterThanOrEqual(2);
      expect(stats.byStage['completed']).toBeGreaterThanOrEqual(1);
    });
  });

  describe('formatTrajectorySummary', () => {
    it('should produce human-readable summary', () => {
      const recorder = new TrajectoryRecorder({
        agent: 'test-agent',
        taskDescription: 'Search and summarize',
        taskId: 'task_fmt_001',
      });

      recorder.recordDispatch('test-agent');
      recorder.recordToolCall('search_web', { query: 'AI agents' }, 'test-agent');
      recorder.recordToolResult('search_web', 'Found 5 results', true, 200, 'test-agent');
      recorder.recordCompletion('Summary: AI agents are...', 1000);

      const summary = formatTrajectorySummary(recorder.getTrajectory());

      expect(summary).toContain('test-agent');
      expect(summary).toContain('Search and summarize');
      expect(summary).toContain('completed');
      expect(summary).toContain('task_created');
      expect(summary).toContain('dispatched');
      expect(summary).toContain('tool_call');
      expect(summary).toContain('search_web');
      expect(summary).toContain('completed');
    });
  });
});
