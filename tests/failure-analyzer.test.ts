/**
 * Failure Analyzer Tests
 *
 * Tests for the failure analysis module that classifies failures,
 * assesses severity/impact, and suggests recovery actions.
 *
 * Coverage:
 *   - Pattern matching for all 5 failure types
 *   - Root cause identification (26 root causes)
 *   - Severity escalation based on recurring patterns
 *   - getSuggestedAction mapping (root cause → scheduler action)
 *   - Statistics aggregation
 *   - findSimilar pattern detection
 *   - Fallback inference from tool name
 *
 * Source: src/lib/failure-analyzer.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';
import fs from 'fs';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  default: path.join(__dirname, '.test-data'),
}));

import {
  FailureAnalyzer,
  getFailureAnalyzer,
  analyzeFailure,
  suggestAction,
} from '../src/lib/failure-analyzer';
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

function makeAnalyzer(): FailureAnalyzer {
  return new FailureAnalyzer();
}

// ── Tests ────────────────────────────────────────────────

describe('Failure Analyzer', () => {

  // ──────────────────────────────────────────────
  // Tool Failure: API unavailable
  // ──────────────────────────────────────────────
  describe('Tool Failure — API unavailable', () => {
    it('should classify timeout as api_unavailable', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'Request timeout after 30000ms',
        tool: 'search_web',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('api_unavailable');
      expect(analysis.severity).toBe('medium');
      expect(analysis.suggested_action).toBe('retry_with_backoff');
    });

    it('should classify connection refused as api_unavailable with high severity', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'ECONNREFUSED: Connection refused',
        tool: 'search_web',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('api_unavailable');
      expect(analysis.severity).toBe('high');
    });

    it('should classify 500 errors as api_unavailable', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: '500 Internal Server Error',
        tool: 'api_call',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.root_cause).toBe('api_unavailable');
      expect(analysis.severity).toBe('high');
    });
  });

  // ──────────────────────────────────────────────
  // Tool Failure: Wrong parameter
  // ──────────────────────────────────────────────
  describe('Tool Failure — Wrong parameter', () => {
    it('should classify missing parameter as wrong_parameter', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'Missing required parameter: query',
        tool: 'search',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('wrong_parameter');
      expect(analysis.severity).toBe('low');
      expect(analysis.suggested_action).toBe('validate_input_schema');
    });

    it('should classify type mismatch as wrong_parameter', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'TypeError: cannot read properties of undefined',
        tool: 'file_write',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.root_cause).toBe('wrong_parameter');
    });
  });

  // ──────────────────────────────────────────────
  // Tool Failure: Permission denied
  // ──────────────────────────────────────────────
  describe('Tool Failure — Permission denied', () => {
    it('should classify 403 as permission_denied', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: '403 Forbidden: permission denied',
        tool: 'file_delete',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('permission_denied');
      expect(analysis.severity).toBe('high');
      expect(analysis.suggested_action).toBe('check_agent_permissions');
    });
  });

  // ──────────────────────────────────────────────
  // Tool Failure: Rate limited
  // ──────────────────────────────────────────────
  describe('Tool Failure — Rate limited', () => {
    it('should classify 429 as rate_limited', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: '429 Too Many Requests — rate limit exceeded',
        tool: 'api_call',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('rate_limited');
      expect(analysis.severity).toBe('low');
    });
  });

  // ──────────────────────────────────────────────
  // Tool Failure: Resource exhausted
  // ──────────────────────────────────────────────
  describe('Tool Failure — Resource exhausted', () => {
    it('should classify out of memory as resource_exhausted with critical severity', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'ENOMEM: out of memory',
        tool: 'process_data',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('resource_exhausted');
      expect(analysis.severity).toBe('critical');
      expect(analysis.repair_cost).toBe('high');
    });
  });

  // ──────────────────────────────────────────────
  // Planning Failure
  // ──────────────────────────────────────────────
  describe('Planning Failure', () => {
    it('should classify missing dependency', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'dependency not met: prerequisite not completed',
        tool: 'workflow_run',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('planning_failure');
      expect(analysis.root_cause).toBe('missing_dependency');
      expect(analysis.severity).toBe('medium');
    });

    it('should classify invalid workflow', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'invalid workflow: missing step definition',
        tool: 'workflow_run',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('planning_failure');
      expect(analysis.root_cause).toBe('invalid_workflow');
    });

    it('should classify planning timeout', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'planning timeout: max turns exceeded',
        tool: 'workflow_run',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('planning_failure');
      expect(analysis.root_cause).toBe('planning_timeout');
      expect(analysis.severity).toBe('high');
    });

    it('should classify empty output', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'empty output: no work performed',
        tool: 'workflow_run',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('planning_failure');
      expect(analysis.root_cause).toBe('empty_output');
    });
  });

  // ──────────────────────────────────────────────
  // Knowledge Failure
  // ──────────────────────────────────────────────
  describe('Knowledge Failure', () => {
    it('should classify no relevant docs', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'no relevant docs found in search results',
        tool: 'rag_search',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('knowledge_failure');
      expect(analysis.root_cause).toBe('no_relevant_docs');
    });

    it('should classify insufficient context', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'insufficient context to answer the question',
        tool: 'rag_search',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('knowledge_failure');
      expect(analysis.root_cause).toBe('insufficient_context');
    });

    it('should classify embedding failure', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'embedding failed: ONNX model not loaded',
        tool: 'rag_search',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('knowledge_failure');
      expect(analysis.root_cause).toBe('embedding_failure');
      expect(analysis.severity).toBe('high');
      expect(analysis.repair_cost).toBe('high');
    });
  });

  // ──────────────────────────────────────────────
  // Environment Failure
  // ──────────────────────────────────────────────
  describe('Environment Failure', () => {
    it('should classify runtime error', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'TypeError: x is not a function',
        tool: 'bash',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('environment_failure');
      expect(analysis.root_cause).toBe('runtime_error');
      expect(analysis.severity).toBe('high');
    });

    it('should classify file system error (ENOENT)', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'ENOENT: no such file or directory',
        tool: 'bash',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('environment_failure');
      expect(analysis.root_cause).toBe('file_system_error');
      expect(analysis.severity).toBe('medium');
    });

    it('should classify config error as critical', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'api key missing: no api key configured',
        tool: 'api_call',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('environment_failure');
      expect(analysis.root_cause).toBe('config_error');
      expect(analysis.severity).toBe('critical');
    });

    it('should classify network failure (DNS)', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'ENOTFOUND: DNS lookup failed getaddrinfo',
        tool: 'bash',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('environment_failure');
      expect(analysis.root_cause).toBe('network_failure');
    });
  });

  // ──────────────────────────────────────────────
  // Communication Failure
  // ──────────────────────────────────────────────
  describe('Communication Failure', () => {
    it('should classify agent not found', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'agent not found: unknown agent does not exist',
        tool: 'group_message',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('communication_failure');
      expect(analysis.root_cause).toBe('agent_not_found');
    });

    it('should classify agent busy', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'agent busy: queue full, cannot dispatch',
        tool: 'group_message',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('communication_failure');
      expect(analysis.root_cause).toBe('agent_busy');
      expect(analysis.severity).toBe('low');
    });

    it('should classify consensus rejected', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'consensus rejected by reviewer',
        tool: 'consensus_vote',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('communication_failure');
      expect(analysis.root_cause).toBe('consensus_rejected');
    });
  });

  // ──────────────────────────────────────────────
  // Severity Escalation
  // ──────────────────────────────────────────────
  describe('Severity Escalation', () => {
    it('should escalate low → medium after 3 similar failures', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
      });

      // First 2 occurrences: stays low
      analyzer.analyze(obs);
      analyzer.analyze(obs);
      let analysis = analyzer.analyze(obs); // 3rd occurrence

      expect(analysis.severity).toBe('medium');
      expect(analysis.details.similar_past_failures).toBe(2);
    });

    it('should escalate medium → high after 5 similar failures', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: '429 rate limit exceeded',
        tool: 'api_call',
      });

      for (let i = 0; i < 4; i++) analyzer.analyze(obs);
      const analysis = analyzer.analyze(obs); // 5th occurrence

      // Was escalated to medium at 3rd, now escalated to high at 5th
      expect(analysis.severity).toBe('high');
      expect(analysis.details.similar_past_failures).toBe(4);
    });

    it('should track different failure patterns separately', () => {
      const analyzer = makeAnalyzer();
      const timeoutObs = makeObservation({
        error: 'timeout after 30000ms',
        tool: 'api_call',
      });
      const paramObs = makeObservation({
        error: 'missing required parameter: query',
        tool: 'api_call',
      });

      analyzer.analyze(timeoutObs);
      analyzer.analyze(timeoutObs);
      const analysis = analyzer.analyze(paramObs); // Different pattern

      expect(analysis.details.similar_past_failures).toBe(0);
      expect(analysis.severity).toBe('low'); // wrong_parameter is low
    });
  });

  // ──────────────────────────────────────────────
  // getSuggestedAction
  // ──────────────────────────────────────────────
  describe('getSuggestedAction', () => {
    const testCases: Array<{ error: string; tool: string; expectedAction: string }> = [
      { error: 'timeout after 30000ms', tool: 'api_call', expectedAction: 'retry' },
      { error: 'unknown tool: tool not found', tool: 'unknown_tool', expectedAction: 'replace_agent' },
      { error: 'missing required parameter', tool: 'api_call', expectedAction: 'retry' },
      { error: '403 permission denied', tool: 'api_call', expectedAction: 'replace_agent' },
      { error: '429 rate limit', tool: 'api_call', expectedAction: 'retry' },
      { error: 'ENOMEM out of memory', tool: 'process', expectedAction: 'abort' },
      { error: 'dependency not met', tool: 'workflow_run', expectedAction: 'modify_workflow' },
      { error: 'invalid workflow definition', tool: 'workflow_run', expectedAction: 'modify_workflow' },
      { error: 'no relevant docs found', tool: 'rag_search', expectedAction: 'create_subtask' },
      { error: 'insufficient context', tool: 'rag_search', expectedAction: 'create_subtask' },
      { error: 'embedding failed', tool: 'rag_search', expectedAction: 'abort' },
      { error: 'TypeError: not a function', tool: 'bash', expectedAction: 'abort' },
      { error: 'ENOENT file not found', tool: 'bash', expectedAction: 'retry' },
      { error: 'api key missing', tool: 'api_call', expectedAction: 'abort' },
      { error: 'agent not found', tool: 'group_message', expectedAction: 'replace_agent' },
      { error: 'agent busy queue full', tool: 'group_message', expectedAction: 'retry' },
      { error: 'consensus rejected', tool: 'consensus', expectedAction: 'modify_workflow' },
    ];

    testCases.forEach(({ error, tool, expectedAction }) => {
      it(`should suggest "${expectedAction}" for: "${error.slice(0, 40)}"`, () => {
        const analyzer = makeAnalyzer();
        const obs = makeObservation({ error, tool });
        const analysis = analyzer.analyze(obs);
        const action = analyzer.getSuggestedAction(analysis);
        expect(action).toBe(expectedAction);
      });
    });
  });

  // ──────────────────────────────────────────────
  // Impact Assessment
  // ──────────────────────────────────────────────
  describe('Impact Assessment', () => {
    it('should include tool name in tool_failure impact', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'timeout after 30000ms',
        tool: 'search_web',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.impact).toContain('search_web');
      expect(analysis.impact).toContain('Tool');
    });

    it('should mention blocked downstream steps for planning failure', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'invalid workflow definition',
        tool: 'workflow_run',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.impact).toContain('workflow');
      expect(analysis.impact).toContain('blocked');
    });

    it('should mention system instability for environment failure', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'TypeError: not a function',
        tool: 'bash',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.impact).toContain('system');
      expect(analysis.impact).toContain('unstable');
    });

    it('should mention broken coordination for communication failure', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'agent not found: unknown agent',
        tool: 'group_message',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.impact).toContain('collaboration');
      expect(analysis.impact).toContain('broken');
    });
  });

  // ──────────────────────────────────────────────
  // Statistics
  // ──────────────────────────────────────────────
  describe('Statistics', () => {
    it('should track total failures', () => {
      const analyzer = makeAnalyzer();
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'api' }));
      analyzer.analyze(makeObservation({ error: 'ENOENT', tool: 'bash' }));

      const stats = analyzer.getStats();
      expect(stats.total).toBe(2);
    });

    it('should count failures by type', () => {
      const analyzer = makeAnalyzer();
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'api' }));
      analyzer.analyze(makeObservation({ error: '429 rate limit', tool: 'api' }));
      analyzer.analyze(makeObservation({ error: 'ENOENT', tool: 'bash' }));

      const stats = analyzer.getStats();
      expect(stats.byType['tool_failure']).toBe(2);
      expect(stats.byType['environment_failure']).toBe(1);
    });

    it('should count failures by root cause', () => {
      const analyzer = makeAnalyzer();
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'api' }));
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'api' }));
      analyzer.analyze(makeObservation({ error: '429 rate limit', tool: 'api' }));

      const stats = analyzer.getStats();
      expect(stats.byRootCause['api_unavailable']).toBe(2);
      expect(stats.byRootCause['rate_limited']).toBe(1);
    });

    it('should count failures by severity', () => {
      const analyzer = makeAnalyzer();
      analyzer.analyze(makeObservation({ error: '429 rate limit', tool: 'api' })); // low
      analyzer.analyze(makeObservation({ error: 'ENOMEM out of memory', tool: 'process' })); // critical

      const stats = analyzer.getStats();
      expect(stats.bySeverity['low']).toBe(1);
      expect(stats.bySeverity['critical']).toBe(1);
    });

    it('should identify recurring failures', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({ error: 'timeout', tool: 'api' });
      analyzer.analyze(obs);
      analyzer.analyze(obs);
      analyzer.analyze(obs);

      const stats = analyzer.getStats();
      expect(stats.recurringFailures.length).toBeGreaterThan(0);
      expect(stats.recurringFailures[0].count).toBe(3);
    });
  });

  // ──────────────────────────────────────────────
  // findSimilar
  // ──────────────────────────────────────────────
  describe('findSimilar', () => {
    it('should find similar past failures by tool and root cause', () => {
      const analyzer = makeAnalyzer();
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'search_web' }));
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'search_web' }));
      analyzer.analyze(makeObservation({ error: 'ENOENT', tool: 'bash' }));

      const similar = analyzer.findSimilar('search_web', 'api_unavailable');
      expect(similar.length).toBe(2);
    });

    it('should return empty array when no similar failures exist', () => {
      const analyzer = makeAnalyzer();
      const similar = analyzer.findSimilar('nonexistent_tool', 'unknown');
      expect(similar).toEqual([]);
    });
  });

  // ──────────────────────────────────────────────
  // History & Recent Failures
  // ──────────────────────────────────────────────
  describe('History', () => {
    it('should return full history', () => {
      const analyzer = makeAnalyzer();
      analyzer.analyze(makeObservation({ error: 'timeout', tool: 'api' }));
      analyzer.analyze(makeObservation({ error: 'ENOENT', tool: 'bash' }));

      const history = analyzer.getHistory();
      expect(history.length).toBe(2);
    });

    it('should return recent failures with limit', () => {
      const analyzer = makeAnalyzer();
      for (let i = 0; i < 15; i++) {
        analyzer.analyze(makeObservation({ error: `timeout_${i}`, tool: 'api' }));
      }

      const recent = analyzer.getRecentFailures(5);
      expect(recent.length).toBe(5);
    });
  });

  // ──────────────────────────────────────────────
  // Fallback: Infer from tool name
  // ──────────────────────────────────────────────
  describe('Fallback inference', () => {
    it('should infer planning_failure from workflow tool', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'some unrecognized error message',
        tool: 'workflow_callback',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('planning_failure');
      expect(analysis.root_cause).toBe('unknown');
    });

    it('should infer communication_failure from group/email tools', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'some unrecognized error message',
        tool: 'group_chat',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('communication_failure');
    });

    it('should infer knowledge_failure from search/memory tools', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'some unrecognized error message',
        tool: 'memory_search',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('knowledge_failure');
    });

    it('should infer environment_failure from bash/shell tools', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'some unrecognized error message',
        tool: 'bash_exec',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('environment_failure');
    });

    it('should default to tool_failure when no inference possible', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'some completely unrecognized error message',
        tool: 'unknown_tool_xyz',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('tool_failure');
      expect(analysis.root_cause).toBe('unknown');
      expect(analysis.severity).toBe('medium');
      expect(analysis.suggested_action).toBe('investigate_manually');
    });
  });

  // ──────────────────────────────────────────────
  // Details field
  // ──────────────────────────────────────────────
  describe('Details field', () => {
    it('should include error message (truncated)', () => {
      const analyzer = makeAnalyzer();
      const longError = 'A'.repeat(600);
      const obs = makeObservation({ error: longError, tool: 'api' });
      const analysis = analyzer.analyze(obs);

      expect(analysis.details.error_message.length).toBeLessThanOrEqual(500);
    });

    it('should include tool name and agent', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'timeout',
        tool: 'search_web',
        agent: 'researcher-agent',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.details.tool_name).toBe('search_web');
      expect(analysis.details.agent).toBe('researcher-agent');
    });

    it('should include pattern matched source', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({ error: 'timeout', tool: 'api' });
      const analysis = analyzer.analyze(obs);

      expect(analysis.details.pattern_matched).not.toBe('none');
    });

    it('should show "none" when no pattern matched', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({
        error: 'completely unrecognized error xyz123',
        tool: 'unknown_tool_xyz',
      });
      const analysis = analyzer.analyze(obs);

      expect(analysis.details.pattern_matched).toBe('none');
    });
  });

  // ──────────────────────────────────────────────
  // Repair Cost
  // ──────────────────────────────────────────────
  describe('Repair Cost', () => {
    it('should set high repair cost for critical severity', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({ error: 'ENOMEM out of memory', tool: 'process' });
      const analysis = analyzer.analyze(obs);

      expect(analysis.severity).toBe('critical');
      expect(analysis.repair_cost).toBe('high');
    });

    it('should set high repair cost for high severity environment failures', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({ error: 'TypeError: not a function', tool: 'bash' });
      const analysis = analyzer.analyze(obs);

      expect(analysis.failure_type).toBe('environment_failure');
      expect(analysis.severity).toBe('high');
      expect(analysis.repair_cost).toBe('high');
    });

    it('should set low repair cost for rate_limited', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({ error: '429 rate limit', tool: 'api' });
      const analysis = analyzer.analyze(obs);

      expect(analysis.repair_cost).toBe('low');
    });
  });

  // ──────────────────────────────────────────────
  // Singleton
  // ──────────────────────────────────────────────
  describe('Singleton', () => {
    it('should return the same instance', () => {
      const a1 = getFailureAnalyzer();
      const a2 = getFailureAnalyzer();
      expect(a1).toBe(a2);
    });

    it('analyzeFailure convenience function should work', () => {
      const obs = makeObservation({ error: 'timeout', tool: 'api' });
      const analysis = analyzeFailure(obs);
      expect(analysis.failure_type).toBe('tool_failure');
    });

    it('suggestAction convenience function should work', () => {
      const obs = makeObservation({ error: 'timeout', tool: 'api' });
      const action = suggestAction(obs);
      expect(action).toBe('retry');
    });
  });

  // ──────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────
  describe('Persistence', () => {
    it('should persist analysis to file system', () => {
      const analyzer = makeAnalyzer();
      const obs = makeObservation({ error: 'timeout', tool: 'api' });
      analyzer.analyze(obs);

      const logDir = path.join(__dirname, '.test-data', '.mind', 'failure-analysis');
      const date = new Date().toISOString().slice(0, 10);
      const logFile = path.join(logDir, `${date}.jsonl`);

      expect(fs.existsSync(logFile)).toBe(true);
      const content = fs.readFileSync(logFile, 'utf-8');
      const lines = content.trim().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(1);
      const parsed = JSON.parse(lines[lines.length - 1]);
      expect(parsed.failure_type).toBe('tool_failure');
    });
  });
});
