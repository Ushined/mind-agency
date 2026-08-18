/**
 * failure-analyzer.ts — Failure Analysis Module
 *
 * All failures must pass through Failure Analyzer before entering Memory.
 *
 * Input:  Observation
 * Output: { failure_type, root_cause, severity, impact, repair_cost, suggested_action }
 *
 * Failure Categories:
 *   1. Tool Failure       — API unavailable, wrong parameter, permission denied, etc.
 *   2. Planning Failure   — Missing dependency, invalid workflow, impossible plan
 *   3. Knowledge Failure  — No relevant docs, insufficient context, stale info
 *   4. Environment Failure— Runtime error, file system, network, config
 *   5. Communication Failure — Agent not found, busy, message delivery failed
 *
 * Architecture:
 *   Observation → Failure Analyzer → { analysis } → Scheduler (decision)
 *                                     ↓
 *                                 Experience Extraction → Memory
 */

import fs from 'fs';
import path from 'path';
import { MIND_DIR } from './data-dir';
import type { Observation } from './observation';

// ── Types ────────────────────────────────────────────────

export type FailureType =
  | 'tool_failure'
  | 'planning_failure'
  | 'knowledge_failure'
  | 'environment_failure'
  | 'communication_failure';

export type FailureSeverity = 'low' | 'medium' | 'high' | 'critical';

export type RootCause =
  | 'api_unavailable'
  | 'tool_unavailable'
  | 'wrong_parameter'
  | 'permission_denied'
  | 'rate_limited'
  | 'resource_exhausted'
  | 'missing_dependency'
  | 'circular_dependency'
  | 'invalid_workflow'
  | 'impossible_plan'
  | 'planning_timeout'
  | 'no_relevant_docs'
  | 'insufficient_context'
  | 'stale_information'
  | 'ambiguous_query'
  | 'embedding_failure'
  | 'runtime_error'
  | 'file_system_error'
  | 'network_failure'
  | 'process_crash'
  | 'config_error'
  | 'agent_not_found'
  | 'agent_busy'
  | 'message_delivery_failed'
  | 'consensus_rejected'
  | 'communication_timeout'
  | 'empty_output'
  | 'placeholder_output'
  | 'unknown';

export interface FailureAnalysis {
  failure_type: FailureType;
  root_cause: RootCause;
  severity: FailureSeverity;
  impact: string;
  repair_cost: 'low' | 'medium' | 'high';
  suggested_action: string;
  details: {
    error_message: string;
    tool_name: string;
    agent: string;
    pattern_matched: string;
    similar_past_failures: number;
  };
  timestamp: string;
}

// ── Root Cause Patterns ──────────────────────────────────

interface PatternEntry {
  pattern: RegExp;
  rootCause: RootCause;
  failureType: FailureType;
  severity: FailureSeverity;
  suggestedAction: string;
  repairCost: 'low' | 'medium' | 'high';
}

const ROOT_CAUSE_PATTERNS: PatternEntry[] = [
  // Planning timeouts must be checked before the generic API timeout rule.
  {
    pattern: /planning\s*timeout|workflow\s*timeout|step\s*timeout|max.*turns?.*exceeded/i,
    rootCause: 'planning_timeout',
    failureType: 'planning_failure',
    severity: 'high',
    suggestedAction: 'increase_timeout_or_simplify_task',
    repairCost: 'medium',
  },
  // ── Tool Failure: API unavailable ──
  {
    pattern: /timeout|timed?\s*out|ETIMEDOUT|deadline\s*exceeded/i,
    rootCause: 'api_unavailable',
    failureType: 'tool_failure',
    severity: 'medium',
    suggestedAction: 'retry_with_backoff',
    repairCost: 'low',
  },
  {
    pattern: /ECONNREFUSED|ECONNRESET|connection\s*(refused|reset|failed)|unreachable/i,
    rootCause: 'api_unavailable',
    failureType: 'tool_failure',
    severity: 'high',
    suggestedAction: 'check_api_endpoint',
    repairCost: 'medium',
  },
  {
    pattern: /5\d{2}\s|internal\s*server\s*error|service\s*unavailable|bad\s*gateway|gateway\s*timeout/i,
    rootCause: 'api_unavailable',
    failureType: 'tool_failure',
    severity: 'high',
    suggestedAction: 'retry_after_delay',
    repairCost: 'low',
  },

  // ── Tool Failure: Tool unavailable ──
  {
    pattern: /unknown\s*tool|tool\s*not\s*found|tool\s*not\s*registered|unrecognized\s*tool/i,
    rootCause: 'tool_unavailable',
    failureType: 'tool_failure',
    severity: 'medium',
    suggestedAction: 'check_tool_registry',
    repairCost: 'low',
  },
  {
    pattern: /tool\s*not\s*available|tool\s*disabled|tool\s*not\s*enabled/i,
    rootCause: 'tool_unavailable',
    failureType: 'tool_failure',
    severity: 'medium',
    suggestedAction: 'enable_tool_in_config',
    repairCost: 'low',
  },

  // ── Tool Failure: Wrong parameter ──
  {
    pattern: /invalid\s*(parameter|argument|input)|wrong\s*(parameter|argument)|missing\s*(required\s*)?(parameter|field|argument)|expected\s*(type|string|number|object)/i,
    rootCause: 'wrong_parameter',
    failureType: 'tool_failure',
    severity: 'low',
    suggestedAction: 'validate_input_schema',
    repairCost: 'low',
  },
  {
    pattern: /type\s*mismatch|cannot\s*read\s*properties|undefined\s*is\s*not|JSON\.parse/i,
    rootCause: 'wrong_parameter',
    failureType: 'tool_failure',
    severity: 'low',
    suggestedAction: 'fix_parameter_type',
    repairCost: 'low',
  },

  // ── Tool Failure: Permission denied ──
  {
    pattern: /permission\s*denied|not\s*authorized|forbidden|access\s*denied|403/i,
    rootCause: 'permission_denied',
    failureType: 'tool_failure',
    severity: 'high',
    suggestedAction: 'check_agent_permissions',
    repairCost: 'medium',
  },

  // ── Tool Failure: Rate limited ──
  {
    pattern: /rate\s*limit|too\s*many\s*requests|429|throttl/i,
    rootCause: 'rate_limited',
    failureType: 'tool_failure',
    severity: 'low',
    suggestedAction: 'retry_with_backoff',
    repairCost: 'low',
  },

  // ── Tool Failure: Resource exhausted ──
  {
    pattern: /disk\s*full|no\s*space|ENOMEM|out\s*of\s*memory|resource\s*exhausted|ENOSPC/i,
    rootCause: 'resource_exhausted',
    failureType: 'tool_failure',
    severity: 'critical',
    suggestedAction: 'free_resources',
    repairCost: 'high',
  },

  // ── Planning Failure: Missing dependency ──
  {
    pattern: /missing\s*dependency|dependency\s*not\s*met|prerequisite\s*not\s*completed|deps?\s*not\s*satisfied/i,
    rootCause: 'missing_dependency',
    failureType: 'planning_failure',
    severity: 'medium',
    suggestedAction: 'check_upstream_steps',
    repairCost: 'medium',
  },

  // ── Planning Failure: Invalid workflow ──
  {
    pattern: /invalid\s*workflow|malformed\s*(yaml|workflow)|missing\s*(step|field)|parse\s*error.*workflow/i,
    rootCause: 'invalid_workflow',
    failureType: 'planning_failure',
    severity: 'medium',
    suggestedAction: 'validate_workflow_definition',
    repairCost: 'medium',
  },


  // ── Planning Failure: Empty/Placeholder output ──
  {
    pattern: /empty\s*output|no\s*work\s*performed|placeholder\s*output|EMPTY_REPLY/i,
    rootCause: 'empty_output',
    failureType: 'planning_failure',
    severity: 'medium',
    suggestedAction: 'retry_with_better_prompt',
    repairCost: 'low',
  },

  // ── Knowledge Failure: No relevant docs ──
  {
    pattern: /no\s*(relevant|matching|found)\s*(docs?|documents?|results?|context)|empty\s*search\s*results?|nothing\s*found/i,
    rootCause: 'no_relevant_docs',
    failureType: 'knowledge_failure',
    severity: 'medium',
    suggestedAction: 'expand_search_or_index_more',
    repairCost: 'medium',
  },

  // ── Knowledge Failure: Insufficient context ──
  {
    pattern: /insufficient\s*(context|information|data)|not\s*enough\s*(info|context|data)|cannot\s*(determine|answer|resolve)\s*from/i,
    rootCause: 'insufficient_context',
    failureType: 'knowledge_failure',
    severity: 'medium',
    suggestedAction: 'retrieve_more_context',
    repairCost: 'medium',
  },

  // ── Knowledge Failure: Embedding failure ──
  {
    pattern: /embedding\s*(failed|error)|vector\s*(search\s*)?failed|model.*not.*loaded|ONNX|transformers?\s*error/i,
    rootCause: 'embedding_failure',
    failureType: 'knowledge_failure',
    severity: 'high',
    suggestedAction: 'check_embedding_model',
    repairCost: 'high',
  },

  // ── Environment Failure: Runtime error ──
  {
    pattern: /TypeError|ReferenceError|SyntaxError|RangeError|uncaught\s*exception|unhandled\s*(error|rejection)/i,
    rootCause: 'runtime_error',
    failureType: 'environment_failure',
    severity: 'high',
    suggestedAction: 'fix_code_error',
    repairCost: 'high',
  },

  // ── Environment Failure: File system error ──
  {
    pattern: /ENOENT|EACCES|EPERM|EISDIR|file\s*not\s*found|permission\s*denied.*file|cannot\s*(write|read|access)/i,
    rootCause: 'file_system_error',
    failureType: 'environment_failure',
    severity: 'medium',
    suggestedAction: 'check_file_permissions',
    repairCost: 'low',
  },

  // ── Environment Failure: Network failure ──
  {
    pattern: /ENOTFOUND|DNS|getaddrinfo|SSL|CERT|certificate|TLS/i,
    rootCause: 'network_failure',
    failureType: 'environment_failure',
    severity: 'high',
    suggestedAction: 'check_network_config',
    repairCost: 'medium',
  },

  // ── Environment Failure: Config error ──
  {
    pattern: /api\s*key.*(missing|invalid|not.*set)|no\s*api\s*key|config.*missing|settings.*not.*found/i,
    rootCause: 'config_error',
    failureType: 'environment_failure',
    severity: 'critical',
    suggestedAction: 'configure_api_key',
    repairCost: 'low',
  },

  // ── Communication Failure: Agent not found ──
  {
    pattern: /agent\s*not\s*found|unknown\s*agent|agent\s*(does\s*not\s*exist|not\s*registered)/i,
    rootCause: 'agent_not_found',
    failureType: 'communication_failure',
    severity: 'medium',
    suggestedAction: 'verify_agent_name',
    repairCost: 'low',
  },

  // ── Communication Failure: Agent busy ──
  {
    pattern: /agent\s*(busy|occupied|processing)|queue\s*full|cannot\s*dispatch/i,
    rootCause: 'agent_busy',
    failureType: 'communication_failure',
    severity: 'low',
    suggestedAction: 'wait_and_retry',
    repairCost: 'low',
  },

  // ── Communication Failure: Message delivery ──
  {
    pattern: /message\s*(delivery\s*)?failed|failed\s*to\s*(send|deliver)|notification\s*failed/i,
    rootCause: 'message_delivery_failed',
    failureType: 'communication_failure',
    severity: 'medium',
    suggestedAction: 'check_message_channel',
    repairCost: 'low',
  },

  // ── Communication Failure: Consensus rejected ──
  {
    pattern: /consensus\s*rejected|approval\s*denied|rejected\s*by\s*(reviewer|admin)|vote\s*failed/i,
    rootCause: 'consensus_rejected',
    failureType: 'communication_failure',
    severity: 'medium',
    suggestedAction: 'address_reviewer_feedback',
    repairCost: 'medium',
  },

  // ── Communication Failure: Timeout ──
  {
    pattern: /no\s*response|communication\s*timeout|reply\s*timeout|waiting.*response.*timed?\s*out/i,
    rootCause: 'communication_timeout',
    failureType: 'communication_failure',
    severity: 'medium',
    suggestedAction: 'check_agent_availability',
    repairCost: 'low',
  },
];

// ── Tool → Failure Type mapping ──────────────────────────

function inferFailureTypeFromTool(toolName: string, error: string): FailureType | null {
  const lower = toolName.toLowerCase();
  const errLower = error.toLowerCase();

  if (lower.includes('workflow') || lower.includes('callback')) {
    return 'planning_failure';
  }
  if (lower.includes('group') || lower.includes('email') || lower.includes('communication') || lower.includes('consensus')) {
    return 'communication_failure';
  }
  if (lower.includes('search') || lower.includes('memory') || lower.includes('rag')) {
    if (errLower.includes('no') && errLower.includes('found')) return 'knowledge_failure';
    return 'knowledge_failure';
  }
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('command')) {
    if (errLower.includes('enoent') || errLower.includes('eacces')) return 'environment_failure';
    return 'environment_failure';
  }
  return null;
}

// ── Failure Analyzer ─────────────────────────────────────

export class FailureAnalyzer {
  private analysisHistory: FailureAnalysis[] = [];
  private failurePatternCounts: Map<string, number> = new Map();

  /**
   * Analyze a failed Observation and produce structured failure analysis.
   */
  analyze(observation: Observation): FailureAnalysis {
    const errorMsg = observation.error || observation.result || 'Unknown error';
    const toolName = observation.tool || 'unknown';
    const agent = observation.agent || 'unknown';

    // Match against root cause patterns
    let matched: PatternEntry | null = null;
    for (const entry of ROOT_CAUSE_PATTERNS) {
      if (entry.pattern.test(errorMsg)) {
        matched = entry;
        break;
      }
    }

    // If no pattern matched, infer from tool name
    let failureType: FailureType;
    let rootCause: RootCause;
    let severity: FailureSeverity;
    let suggestedAction: string;
    let repairCost: 'low' | 'medium' | 'high';

    if (matched) {
      failureType = matched.failureType;
      rootCause = matched.rootCause;
      severity = matched.severity;
      suggestedAction = matched.suggestedAction;
      repairCost = matched.repairCost;
    } else {
      // Infer from tool name
      const inferred = inferFailureTypeFromTool(toolName, errorMsg);
      failureType = inferred || 'tool_failure';
      rootCause = 'unknown';
      severity = 'medium';
      suggestedAction = 'investigate_manually';
      repairCost = 'medium';
    }

    // Escalate severity based on failure history
    const patternKey = `${failureType}:${rootCause}`;
    const count = (this.failurePatternCounts.get(patternKey) || 0) + 1;
    this.failurePatternCounts.set(patternKey, count);
    if (count >= 3 && severity === 'low') severity = 'medium';
    if (count >= 5 && severity === 'medium') severity = 'high';

    // Assess impact
    const impact = this.assessImpact(failureType, rootCause, observation);

    // Assess repair cost based on severity and failure type
    if (severity === 'critical') repairCost = 'high';
    else if (severity === 'high' && failureType === 'environment_failure') repairCost = 'high';

    const analysis: FailureAnalysis = {
      failure_type: failureType,
      root_cause: rootCause,
      severity,
      impact,
      repair_cost: repairCost,
      suggested_action: suggestedAction,
      details: {
        error_message: errorMsg.slice(0, 500),
        tool_name: toolName,
        agent,
        pattern_matched: matched?.pattern.source || 'none',
        similar_past_failures: count - 1,
      },
      timestamp: new Date().toISOString(),
    };

    this.analysisHistory.push(analysis);
    this.persistAnalysis(analysis);

    return analysis;
  }

  /**
   * Assess the impact of a failure on downstream tasks.
   */
  private assessImpact(type: FailureType, cause: RootCause, obs: Observation): string {
    const impacts: Record<FailureType, string> = {
      tool_failure: `Tool "${obs.tool}" failed — agent cannot complete current action. Downstream workflow steps may be blocked.`,
      planning_failure: `Planning failure — workflow cannot proceed. All dependent steps are blocked until plan is fixed.`,
      knowledge_failure: `Knowledge retrieval failed — agent lacks information to make decisions. Output quality will degrade.`,
      environment_failure: `Environment error — system may be unstable. Other agents and tasks may be affected.`,
      communication_failure: `Communication failed — collaboration between agents is broken. Multi-agent coordination is broken.`,
    };

    const causeImpacts: Partial<Record<RootCause, string>> = {
      api_unavailable: ' API provider may be down. All API-dependent operations are affected.',
      config_error: ' System configuration is broken. No tasks can proceed until fixed.',
      permission_denied: ' Agent lacks required permissions. Security policy may need updating.',
      resource_exhausted: ' System resources are depleted. All tasks may fail until resources are freed.',
      empty_output: ' Agent produced no useful output. Task needs re-prompting.',
    };

    return impacts[type] + (causeImpacts[cause] || '');
  }

  /**
   * Get suggested scheduler action from analysis.
   */
  getSuggestedAction(analysis: FailureAnalysis): string {
    const actionMap: Record<RootCause, string> = {
      api_unavailable: 'retry',
      tool_unavailable: 'replace_agent',
      wrong_parameter: 'retry',
      permission_denied: 'replace_agent',
      rate_limited: 'retry',
      resource_exhausted: 'abort',
      missing_dependency: 'modify_workflow',
      circular_dependency: 'modify_workflow',
      invalid_workflow: 'modify_workflow',
      impossible_plan: 'modify_workflow',
      planning_timeout: 'modify_workflow',
      no_relevant_docs: 'create_subtask',
      insufficient_context: 'create_subtask',
      stale_information: 'create_subtask',
      ambiguous_query: 'retry',
      embedding_failure: 'abort',
      runtime_error: 'abort',
      file_system_error: 'retry',
      network_failure: 'retry',
      process_crash: 'abort',
      config_error: 'abort',
      agent_not_found: 'replace_agent',
      agent_busy: 'retry',
      message_delivery_failed: 'retry',
      consensus_rejected: 'modify_workflow',
      communication_timeout: 'retry',
      empty_output: 'retry',
      placeholder_output: 'retry',
      unknown: 'retry',
    };

    return actionMap[analysis.root_cause] || 'retry';
  }

  /**
   * Get failure statistics.
   */
  getStats(): {
    total: number;
    byType: Record<string, number>;
    byRootCause: Record<string, number>;
    bySeverity: Record<string, number>;
    recurringFailures: Array<{ pattern: string; count: number }>;
  } {
    const byType: Record<string, number> = {};
    const byRootCause: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};

    for (const a of this.analysisHistory) {
      byType[a.failure_type] = (byType[a.failure_type] || 0) + 1;
      byRootCause[a.root_cause] = (byRootCause[a.root_cause] || 0) + 1;
      bySeverity[a.severity] = (bySeverity[a.severity] || 0) + 1;
    }

    const recurringFailures = Array.from(this.failurePatternCounts.entries())
      .filter(([, count]) => count > 1)
      .map(([pattern, count]) => ({ pattern, count }))
      .sort((a, b) => b.count - a.count);

    return {
      total: this.analysisHistory.length,
      byType,
      byRootCause,
      bySeverity,
      recurringFailures,
    };
  }

  getHistory(): FailureAnalysis[] {
    return [...this.analysisHistory];
  }

  getRecentFailures(limit = 10): FailureAnalysis[] {
    return this.analysisHistory.slice(-limit);
  }

  /**
   * Find similar past failures for pattern detection.
   */
  findSimilar(toolName: string, rootCause: RootCause): FailureAnalysis[] {
    return this.analysisHistory.filter(
      a => a.details.tool_name === toolName && a.root_cause === rootCause
    );
  }

  // ── Persistence ──

  private persistAnalysis(analysis: FailureAnalysis): void {
    try {
      const logDir = path.join(MIND_DIR, 'failure-analysis');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      const date = new Date().toISOString().slice(0, 10);
      const logFile = path.join(logDir, `${date}.jsonl`);
      fs.appendFileSync(logFile, JSON.stringify(analysis) + '\n', 'utf-8');
    } catch (e) {
      console.error('[failure-analyzer] persist:', e);
    }
  }
}

// ── Singleton ────────────────────────────────────────────

let analyzerInstance: FailureAnalyzer | null = null;

export function getFailureAnalyzer(): FailureAnalyzer {
  if (!analyzerInstance) {
    analyzerInstance = new FailureAnalyzer();
  }
  return analyzerInstance;
}

/** Reset process-local analysis history; primarily used by isolated runs. */
export function resetFailureAnalyzer(): void {
  analyzerInstance = null;
}

// ── Convenience: Analyze and get suggested action ─────────

export function analyzeFailure(observation: Observation): FailureAnalysis {
  return getFailureAnalyzer().analyze(observation);
}

export function suggestAction(observation: Observation): string {
  const analysis = getFailureAnalyzer().analyze(observation);
  return getFailureAnalyzer().getSuggestedAction(analysis);
}
