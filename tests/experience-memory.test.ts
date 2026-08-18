/**
 * Experience Memory Tests
 *
 * Tests for the Experience Memory system that allows agents to learn
 * from past failures and successes.
 *
 * Coverage:
 *   - recordExperience / getExperience / updateExperience / deleteExperience
 *   - listExperiences with filters (agent, type, failureType, rootCause)
 *   - searchExperiences (semantic search with TF-IDF fallback)
 *   - getRelevantExperiences (high-level retrieval)
 *   - getExperienceContext (formatted context for system prompts)
 *   - extractFromFailureAnalysis (Failure Analyzer integration)
 *   - recordRecovery (recovery outcome recording)
 *   - recordSuccess / recordLesson
 *   - getStats (statistics)
 *   - Query helpers (byAgent, byFailureType, byRootCause)
 *   - getFailureRecoveryRate (recovery rate calculation)
 *
 * Source: src/lib/experience-memory.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  default: path.join(__dirname, '.test-data'),
}));

import {
  recordExperience,
  getExperience,
  updateExperience,
  deleteExperience,
  listExperiences,
  searchExperiences,
  getRelevantExperiences,
  getExperienceContext,
  extractFromFailureAnalysis,
  recordRecovery,
  recordSuccess,
  recordLesson,
  getStats,
  getExperiencesByAgent,
  getExperiencesByFailureType,
  getExperiencesByRootCause,
  getFailureRecoveryRate,
  invalidateCache,
  ExperienceMemory,
} from '../src/lib/experience-memory';

// ── Test Setup ───────────────────────────────────────────

const TEST_EXP_DIR = path.join(__dirname, '.test-data', '.mind', 'experiences');

beforeEach(() => {
  // Clean up experiences directory before each test
  if (fs.existsSync(TEST_EXP_DIR)) {
    for (const f of fs.readdirSync(TEST_EXP_DIR)) {
      fs.unlinkSync(path.join(TEST_EXP_DIR, f));
    }
  }
  invalidateCache();
});

afterEach(() => {
  // Clean up after each test
  if (fs.existsSync(TEST_EXP_DIR)) {
    for (const f of fs.readdirSync(TEST_EXP_DIR)) {
      fs.unlinkSync(path.join(TEST_EXP_DIR, f));
    }
  }
  invalidateCache();
});

// ── Helper ──────────────────────────────────────────────

function makeFailureAnalysis(overrides: Record<string, any> = {}) {
  return {
    failure_type: 'tool_failure',
    root_cause: 'api_unavailable',
    severity: 'medium',
    impact: 'Tool failed',
    repair_cost: 'low' as const,
    suggested_action: 'retry',
    details: {
      error_message: 'timeout after 30000ms',
      tool_name: 'search_web',
      agent: 'test-agent',
      pattern_matched: 'timeout',
      similar_past_failures: 0,
    },
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────

describe('Experience Memory', () => {

  // ──────────────────────────────────────────────
  // recordExperience
  // ──────────────────────────────────────────────
  describe('recordExperience', () => {
    it('should record a failure experience with auto-generated id', () => {
      const exp = recordExperience({
        type: 'failure',
        task_description: 'Search the web for information',
        agent: 'researcher',
        tool: 'search_web',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        severity: 'medium',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'API timeout occurred, retry with backoff',
        tags: ['tool_failure', 'api_unavailable'],
      });

      expect(exp.id).toMatch(/^exp_\d+/);
      expect(exp.type).toBe('failure');
      expect(exp.agent).toBe('researcher');
      expect(exp.timestamp).toBeDefined();
      expect(fs.existsSync(path.join(TEST_EXP_DIR, `${exp.id}.json`))).toBe(true);
    });

    it('should accept custom id and timestamp', () => {
      const exp = recordExperience({
        id: 'custom_exp_001',
        type: 'success',
        task_description: 'Custom task',
        agent: 'agent-a',
        action_taken: 'direct execution',
        action_result: 'succeeded',
        lesson: 'Task completed successfully',
        tags: [],
        timestamp: '2026-01-01T00:00:00.000Z',
      });

      expect(exp.id).toBe('custom_exp_001');
      expect(exp.timestamp).toBe('2026-01-01T00:00:00.000Z');
    });

    it('should default tags to empty array', () => {
      const exp = recordExperience({
        type: 'lesson',
        task_description: 'General learning',
        agent: 'agent-a',
        action_taken: 'learned',
        action_result: 'succeeded',
        lesson: 'Always validate inputs',
      });

      expect(exp.tags).toEqual([]);
    });
  });

  // ──────────────────────────────────────────────
  // getExperience
  // ──────────────────────────────────────────────
  describe('getExperience', () => {
    it('should retrieve an experience by id', () => {
      const exp = recordExperience({
        type: 'failure',
        task_description: 'Test task',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Test lesson',
        tags: [],
      });

      const retrieved = getExperience(exp.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.id).toBe(exp.id);
      expect(retrieved?.lesson).toBe('Test lesson');
    });

    it('should return null for non-existent id', () => {
      const result = getExperience('nonexistent_id');
      expect(result).toBeNull();
    });
  });

  // ──────────────────────────────────────────────
  // updateExperience
  // ──────────────────────────────────────────────
  describe('updateExperience', () => {
    it('should update an existing experience', () => {
      const exp = recordExperience({
        type: 'failure',
        task_description: 'Test task',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Initial lesson',
        tags: ['initial'],
      });

      const updated = updateExperience(exp.id, {
        lesson: 'Updated lesson',
        action_result: 'partial',
        tags: ['updated', 'partial'],
      });

      expect(updated?.lesson).toBe('Updated lesson');
      expect(updated?.action_result).toBe('partial');
      expect(updated?.tags).toContain('updated');
    });

    it('should preserve id when updating', () => {
      const exp = recordExperience({
        type: 'failure',
        task_description: 'Test',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });

      const updated = updateExperience(exp.id, { lesson: 'New lesson' });
      expect(updated?.id).toBe(exp.id);
    });

    it('should return null for non-existent experience', () => {
      const result = updateExperience('nonexistent', { lesson: 'test' });
      expect(result).toBeNull();
    });
  });

  // ──────────────────────────────────────────────
  // deleteExperience
  // ──────────────────────────────────────────────
  describe('deleteExperience', () => {
    it('should delete an existing experience', () => {
      const exp = recordExperience({
        type: 'failure',
        task_description: 'Test',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });

      expect(deleteExperience(exp.id)).toBe(true);
      expect(getExperience(exp.id)).toBeNull();
    });

    it('should return false for non-existent experience', () => {
      expect(deleteExperience('nonexistent')).toBe(false);
    });
  });

  // ──────────────────────────────────────────────
  // listExperiences
  // ──────────────────────────────────────────────
  describe('listExperiences', () => {
    it('should list all experiences sorted by timestamp desc', () => {
      const exp1 = recordExperience({
        type: 'failure',
        task_description: 'Task 1',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson 1',
        tags: [],
        timestamp: '2026-01-01T00:00:00.000Z',
      });
      const exp2 = recordExperience({
        type: 'success',
        task_description: 'Task 2',
        agent: 'agent-b',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'Lesson 2',
        tags: [],
        timestamp: '2026-01-02T00:00:00.000Z',
      });

      const list = listExperiences();
      expect(list.length).toBe(2);
      expect(list[0].id).toBe(exp2.id); // More recent first
    });

    it('should filter by agent', () => {
      recordExperience({
        type: 'failure',
        task_description: 'Task 1',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson 1',
        tags: [],
      });
      recordExperience({
        type: 'success',
        task_description: 'Task 2',
        agent: 'agent-b',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'Lesson 2',
        tags: [],
      });

      const list = listExperiences({ agent: 'agent-a' });
      expect(list.length).toBe(1);
      expect(list[0].agent).toBe('agent-a');
    });

    it('should filter by type', () => {
      recordExperience({
        type: 'failure',
        task_description: 'Task 1',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson 1',
        tags: [],
      });
      recordExperience({
        type: 'success',
        task_description: 'Task 2',
        agent: 'agent-a',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'Lesson 2',
        tags: [],
      });

      const list = listExperiences({ type: 'failure' });
      expect(list.length).toBe(1);
      expect(list[0].type).toBe('failure');
    });

    it('should filter by failureType', () => {
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'planning_failure',
        root_cause: 'missing_dependency',
        action_taken: 'modify_workflow',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });

      const list = listExperiences({ failureType: 'tool_failure' });
      expect(list.length).toBe(1);
      expect(list[0].failure_type).toBe('tool_failure');
    });

    it('should filter by rootCause', () => {
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'rate_limited',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });

      const list = listExperiences({ rootCause: 'rate_limited' });
      expect(list.length).toBe(1);
      expect(list[0].root_cause).toBe('rate_limited');
    });
  });

  // ──────────────────────────────────────────────
  // extractFromFailureAnalysis
  // ──────────────────────────────────────────────
  describe('extractFromFailureAnalysis', () => {
    it('should create a failure experience from analysis', () => {
      const analysis = makeFailureAnalysis();
      const exp = extractFromFailureAnalysis(analysis, 'Search the web for data');

      expect(exp.type).toBe('failure');
      expect(exp.task_description).toBe('Search the web for data');
      expect(exp.agent).toBe('test-agent');
      expect(exp.tool).toBe('search_web');
      expect(exp.failure_type).toBe('tool_failure');
      expect(exp.root_cause).toBe('api_unavailable');
      expect(exp.severity).toBe('medium');
      expect(exp.action_taken).toBe('retry');
      expect(exp.action_result).toBe('failed');
      expect(exp.lesson).toContain('tool_failure');
      expect(exp.lesson).toContain('api_unavailable');
      expect(exp.tags).toContain('tool_failure');
      expect(exp.tags).toContain('api_unavailable');
    });

    it('should include recurrence tag for recurring failures', () => {
      const analysis = makeFailureAnalysis({
        details: {
          error_message: 'timeout',
          tool_name: 'search_web',
          agent: 'test-agent',
          pattern_matched: 'timeout',
          similar_past_failures: 3,
        },
      });
      const exp = extractFromFailureAnalysis(analysis, 'Test task');

      expect(exp.tags).toContain('recurring');
      expect(exp.lesson).toContain('已发生 4 次');
    });
  });

  // ──────────────────────────────────────────────
  // recordRecovery
  // ──────────────────────────────────────────────
  describe('recordRecovery', () => {
    it('should record a successful recovery linked to failure', () => {
      const analysis = makeFailureAnalysis();
      const failureExp = extractFromFailureAnalysis(analysis, 'Test task');

      const recoveryExp = recordRecovery(
        failureExp.id,
        'retry_with_backoff',
        'succeeded',
        'test-agent',
        'Retry after 5s delay succeeded',
      );

      expect(recoveryExp).not.toBeNull();
      expect(recoveryExp?.type).toBe('recovery');
      expect(recoveryExp?.action_taken).toBe('retry_with_backoff');
      expect(recoveryExp?.action_result).toBe('succeeded');
      expect(recoveryExp?.related_experience_id).toBe(failureExp.id);
      expect(recoveryExp?.lesson).toContain('恢复成功');
    });

    it('should record a partial recovery', () => {
      const failureExp = extractFromFailureAnalysis(makeFailureAnalysis(), 'Test task');

      const recoveryExp = recordRecovery(
        failureExp.id,
        'replace_agent',
        'partial',
        'test-agent',
      );

      expect(recoveryExp?.action_result).toBe('partial');
      expect(recoveryExp?.lesson).toContain('部分恢复');
    });

    it('should record a failed recovery', () => {
      const failureExp = extractFromFailureAnalysis(makeFailureAnalysis(), 'Test task');

      const recoveryExp = recordRecovery(
        failureExp.id,
        'modify_workflow',
        'failed',
        'test-agent',
      );

      expect(recoveryExp?.action_result).toBe('failed');
      expect(recoveryExp?.lesson).toContain('恢复失败');
    });

    it('should return null for non-existent failure experience', () => {
      const result = recordRecovery('nonexistent', 'retry', 'succeeded', 'agent');
      expect(result).toBeNull();
    });
  });

  // ──────────────────────────────────────────────
  // recordSuccess
  // ──────────────────────────────────────────────
  describe('recordSuccess', () => {
    it('should record a success experience', () => {
      const exp = recordSuccess(
        'Complete data analysis',
        'analyst-agent',
        'used pandas for data processing',
        'python_exec',
        'Analysis completed in 2.3s',
      );

      expect(exp.type).toBe('success');
      expect(exp.action_result).toBe('succeeded');
      expect(exp.lesson).toContain('成功方法');
      expect(exp.tags).toContain('success');
    });
  });

  // ──────────────────────────────────────────────
  // recordLesson
  // ──────────────────────────────────────────────
  describe('recordLesson', () => {
    it('should record a general lesson', () => {
      const exp = recordLesson(
        'agent-a',
        'Always validate API response before processing',
        'API integration task',
        ['api', 'validation'],
      );

      expect(exp.type).toBe('lesson');
      expect(exp.lesson).toBe('Always validate API response before processing');
      expect(exp.tags).toContain('lesson');
      expect(exp.tags).toContain('api');
    });
  });

  // ──────────────────────────────────────────────
  // searchExperiences
  // ──────────────────────────────────────────────
  describe('searchExperiences', () => {
    it('should return matching experiences sorted by score', async () => {
      recordExperience({
        type: 'failure',
        task_description: 'Search the web for weather data',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'API timeout when searching for weather data',
        tags: ['tool_failure'],
      });
      recordExperience({
        type: 'success',
        task_description: 'Write a report about the project',
        agent: 'agent-b',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'Report writing completed successfully',
        tags: ['success'],
      });

      const results = await searchExperiences('web search API timeout');
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].experience.lesson).toContain('API timeout');
    });

    it('should filter by agent', async () => {
      recordExperience({
        type: 'failure',
        task_description: 'Search the web',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'API timeout',
        tags: [],
      });
      recordExperience({
        type: 'failure',
        task_description: 'Search the web',
        agent: 'agent-b',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'API timeout',
        tags: [],
      });

      const results = await searchExperiences('search web', { agent: 'agent-a' });
      expect(results.length).toBe(1);
      expect(results[0].experience.agent).toBe('agent-a');
    });

    it('should filter by type', async () => {
      recordExperience({
        type: 'failure',
        task_description: 'API call failed',
        agent: 'agent-a',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'API timeout',
        tags: [],
      });
      recordExperience({
        type: 'success',
        task_description: 'API call succeeded',
        agent: 'agent-a',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'API call worked',
        tags: [],
      });

      const results = await searchExperiences('API', { type: 'success' });
      expect(results.length).toBe(1);
      expect(results[0].experience.type).toBe('success');
    });

    it('should return empty for no matches', async () => {
      const results = await searchExperiences('nonexistent query xyz123');
      expect(results).toEqual([]);
    });
  });

  // ──────────────────────────────────────────────
  // getRelevantExperiences
  // ──────────────────────────────────────────────
  describe('getRelevantExperiences', () => {
    it('should return relevant experiences for a task', async () => {
      recordExperience({
        type: 'failure',
        task_description: 'Fetch data from REST API',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'REST API endpoint was down, retried with backoff',
        tags: [],
      });

      const results = await getRelevantExperiences('Fetch data from REST API', 'agent-a');
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].task_description).toContain('REST API');
    });
  });

  // ──────────────────────────────────────────────
  // getExperienceContext
  // ──────────────────────────────────────────────
  describe('getExperienceContext', () => {
    it('should return formatted context string for prompts', async () => {
      recordExperience({
        type: 'failure',
        task_description: 'Search web for data',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Web search API timed out, use retry with backoff',
        tags: [],
      });

      const ctx = await getExperienceContext('Search web for data', 'agent-a');
      expect(ctx).toContain('[经验记忆]');
      expect(ctx).toContain('failure');
      expect(ctx).toContain('api_unavailable');
    });

    it('should return empty string when no experiences', async () => {
      const ctx = await getExperienceContext('unknown task', 'agent-a');
      expect(ctx).toBe('');
    });

    it('should respect maxTokens limit', async () => {
      // Record many experiences
      for (let i = 0; i < 20; i++) {
        recordExperience({
          type: 'lesson',
          task_description: `Task ${i} with a fairly long description to consume tokens`,
          agent: 'agent-a',
          action_taken: 'learned',
          action_result: 'succeeded',
          lesson: `Lesson ${i}: This is a detailed lesson that takes up a fair amount of token space to ensure we hit the limit`,
          tags: [],
        });
      }

      const ctx = await getExperienceContext('Task', 'agent-a', 100);
      // Should be truncated
      expect(ctx.length).toBeLessThan(500);
    });
  });

  // ──────────────────────────────────────────────
  // getStats
  // ──────────────────────────────────────────────
  describe('getStats', () => {
    it('should return comprehensive statistics', () => {
      extractFromFailureAnalysis(makeFailureAnalysis(), 'Task 1');
      recordSuccess('Task 2', 'agent-a', 'direct');
      recordLesson('agent-b', 'Always check inputs');

      const stats = getStats();
      expect(stats.total).toBe(3);
      expect(stats.byType['failure']).toBe(1);
      expect(stats.byType['success']).toBe(1);
      expect(stats.byType['lesson']).toBe(1);
      expect(stats.byAgent['test-agent']).toBe(1);
      expect(stats.byAgent['agent-a']).toBe(1);
      expect(stats.byAgent['agent-b']).toBe(1);
      expect(stats.byFailureType['tool_failure']).toBe(1);
      expect(stats.byRootCause['api_unavailable']).toBe(1);
      expect(stats.byActionResult['failed']).toBe(1);
      expect(stats.byActionResult['succeeded']).toBe(2);
    });

    it('should return zero stats for empty memory', () => {
      const stats = getStats();
      expect(stats.total).toBe(0);
    });
  });

  // ──────────────────────────────────────────────
  // Query Helpers
  // ──────────────────────────────────────────────
  describe('Query Helpers', () => {
    it('getExperiencesByAgent should filter by agent', () => {
      recordExperience({
        type: 'success',
        task_description: 'Task 1',
        agent: 'agent-a',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'Lesson 1',
        tags: [],
      });
      recordExperience({
        type: 'success',
        task_description: 'Task 2',
        agent: 'agent-b',
        action_taken: 'direct',
        action_result: 'succeeded',
        lesson: 'Lesson 2',
        tags: [],
      });

      const results = getExperiencesByAgent('agent-a');
      expect(results.length).toBe(1);
      expect(results[0].agent).toBe('agent-a');
    });

    it('getExperiencesByFailureType should filter by failure type', () => {
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'api_unavailable',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'planning_failure',
        root_cause: 'missing_dependency',
        action_taken: 'modify_workflow',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });

      const results = getExperiencesByFailureType('planning_failure');
      expect(results.length).toBe(1);
      expect(results[0].failure_type).toBe('planning_failure');
    });

    it('getExperiencesByRootCause should filter by root cause', () => {
      recordExperience({
        type: 'failure',
        task_description: 'Task',
        agent: 'agent-a',
        failure_type: 'tool_failure',
        root_cause: 'rate_limited',
        action_taken: 'retry',
        action_result: 'failed',
        lesson: 'Lesson',
        tags: [],
      });

      const results = getExperiencesByRootCause('rate_limited');
      expect(results.length).toBe(1);
      expect(results[0].root_cause).toBe('rate_limited');
    });
  });

  // ──────────────────────────────────────────────
  // getFailureRecoveryRate
  // ──────────────────────────────────────────────
  describe('getFailureRecoveryRate', () => {
    it('should calculate recovery rate for all failures', () => {
      // Failure 1 → recovered
      const f1 = extractFromFailureAnalysis(makeFailureAnalysis(), 'Task 1');
      recordRecovery(f1.id, 'retry', 'succeeded', 'agent-a');

      // Failure 2 → failed recovery
      const f2 = extractFromFailureAnalysis(
        makeFailureAnalysis({
          root_cause: 'rate_limited',
          details: { error_message: '429', tool_name: 'api', agent: 'agent-a', pattern_matched: '429', similar_past_failures: 0 },
        }),
        'Task 2',
      );
      recordRecovery(f2.id, 'retry', 'failed', 'agent-a');

      // Failure 3 → no recovery attempted
      extractFromFailureAnalysis(
        makeFailureAnalysis({
          root_cause: 'config_error',
          details: { error_message: 'api key missing', tool_name: 'api', agent: 'agent-a', pattern_matched: 'config', similar_past_failures: 0 },
        }),
        'Task 3',
      );

      const rate = getFailureRecoveryRate();
      expect(rate.total).toBe(3);
      expect(rate.recovered).toBe(1);
      expect(rate.failed).toBe(2); // 1 failed recovery + 1 no recovery
      expect(rate.rate).toBeCloseTo(1 / 3, 2);
    });

    it('should filter by root cause', () => {
      const f1 = extractFromFailureAnalysis(
        makeFailureAnalysis({ root_cause: 'api_unavailable' }),
        'Task 1',
      );
      recordRecovery(f1.id, 'retry', 'succeeded', 'agent-a');

      const f2 = extractFromFailureAnalysis(
        makeFailureAnalysis({ root_cause: 'rate_limited' }),
        'Task 2',
      );

      const rate = getFailureRecoveryRate('api_unavailable');
      expect(rate.total).toBe(1);
      expect(rate.recovered).toBe(1);
      expect(rate.rate).toBe(1);
    });

    it('should handle zero failures', () => {
      const rate = getFailureRecoveryRate();
      expect(rate.total).toBe(0);
      expect(rate.rate).toBe(0);
    });
  });

  // ──────────────────────────────────────────────
  // ExperienceMemory singleton
  // ──────────────────────────────────────────────
  describe('ExperienceMemory singleton', () => {
    it('should provide all methods through the singleton', () => {
      expect(typeof ExperienceMemory.record).toBe('function');
      expect(typeof ExperienceMemory.get).toBe('function');
      expect(typeof ExperienceMemory.update).toBe('function');
      expect(typeof ExperienceMemory.delete).toBe('function');
      expect(typeof ExperienceMemory.list).toBe('function');
      expect(typeof ExperienceMemory.search).toBe('function');
      expect(typeof ExperienceMemory.getRelevant).toBe('function');
      expect(typeof ExperienceMemory.getContext).toBe('function');
      expect(typeof ExperienceMemory.extractFromFailure).toBe('function');
      expect(typeof ExperienceMemory.recordRecovery).toBe('function');
      expect(typeof ExperienceMemory.recordSuccess).toBe('function');
      expect(typeof ExperienceMemory.recordLesson).toBe('function');
      expect(typeof ExperienceMemory.getStats).toBe('function');
      expect(typeof ExperienceMemory.getByAgent).toBe('function');
      expect(typeof ExperienceMemory.getByFailureType).toBe('function');
      expect(typeof ExperienceMemory.getByRootCause).toBe('function');
      expect(typeof ExperienceMemory.getRecoveryRate).toBe('function');
    });

    it('should work through the singleton API', () => {
      const exp = ExperienceMemory.record({
        type: 'lesson',
        task_description: 'Test',
        agent: 'agent-a',
        action_taken: 'learned',
        action_result: 'succeeded',
        lesson: 'Test lesson',
        tags: [],
      });

      const retrieved = ExperienceMemory.get(exp.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.lesson).toBe('Test lesson');
    });
  });
});
