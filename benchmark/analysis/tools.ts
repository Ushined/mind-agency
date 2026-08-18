/**
 * MAS Benchmark Platform — Tool/MCP Call Analysis Module
 * Analyzes tool invocation patterns, selection accuracy, and failure recovery.
 */

import type { ToolTraceEntry, ToolAnalysis, ToolStats } from '../types';
import { writeFileSync } from 'fs';

// Mapping of common tools to their intended purpose keywords. Used to estimate
// tool selection accuracy by checking whether the stated purpose matches the
// tool's intended use.
const TOOL_INTENT_MAP: Record<string, string[]> = {
  web_search: ['search', 'find', 'look up', 'lookup', 'query', 'retrieve', 'information', 'web', 'online'],
  web_fetch: ['fetch', 'read', 'url', 'page', 'content', 'scrape'],
  code_exec: ['execute', 'run', 'compute', 'calculate', 'code', 'script', 'eval'],
  file_read: ['read', 'file', 'open', 'load', 'view'],
  file_write: ['write', 'save', 'create', 'store', 'update', 'modify'],
  file_edit: ['edit', 'modify', 'change', 'update', 'replace', 'patch'],
  shell: ['shell', 'command', 'execute', 'run', 'terminal', 'cli', 'bash', 'powershell'],
  memory: ['memory', 'recall', 'remember', 'store', 'retrieve'],
  calendar: ['calendar', 'schedule', 'event', 'meeting', 'appointment'],
  mail: ['mail', 'email', 'send', 'message', 'inbox'],
  task: ['task', 'todo', 'assign', 'track', 'checklist'],
  calculator: ['calculate', 'compute', 'math', 'arithmetic', 'sum', 'average'],
  browser: ['browser', 'navigate', 'click', 'scroll', 'page', 'screenshot'],
  search: ['search', 'find', 'query', 'lookup'],
  database: ['database', 'sql', 'query', 'insert', 'select', 'db'],
  api: ['api', 'request', 'call', 'endpoint', 'http'],
  translator: ['translate', 'translation', 'language'],
  image: ['image', 'generate', 'picture', 'photo', 'render'],
};

const DEFAULT_INTENT_KEYWORDS = ['use', 'call', 'invoke', 'perform', 'execute', 'get', 'do'];

function normalizeText(text: string): string {
  return (text || '').toLowerCase().trim();
}

function tokenize(text: string): Set<string> {
  return new Set(
    normalizeText(text)
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 0),
  );
}

// Jaccard similarity between two token sets, in [0, 1].
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}

function parseTime(value: string): number {
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

export class ToolAnalyzer {
  private traces: ToolTraceEntry[] = [];

  /**
   * Record a tool call.
   */
  recordToolCall(params: {
    agent_id: string;
    tool: string;
    purpose: string;
    success: boolean;
    failure_reason: string | null;
    execution_time_ms: number;
    task_id?: string;
  }): void {
    const entry: ToolTraceEntry = {
      time: new Date().toISOString(),
      ...params,
    };
    this.traces.push(entry);
  }

  /**
   * Analyze tool usage patterns.
   *
   * Calculates:
   * - total_calls, success_rate
   * - tool_selection_accuracy: calls where purpose matched tool's intended use / total calls
   * - unnecessary_calls: calls that did not contribute to task completion
   * - repeated_calls: duplicate calls with same tool + similar purpose within 60s
   * - failure_recovery_rate: calls that succeeded after a previous failure of same tool
   * - by_tool: per-tool stats with common failure reasons
   */
  analyze(): ToolAnalysis {
    const totalCalls = this.traces.length;
    const successCount = this.traces.filter((t) => t.success).length;
    const successRate = totalCalls > 0 ? successCount / totalCalls : 0;

    return {
      total_calls: totalCalls,
      success_rate: successRate,
      tool_selection_accuracy: this.calculateToolSelectionAccuracy(),
      unnecessary_calls: this.detectUnnecessaryCalls(),
      repeated_calls: this.detectRepeatedCalls(),
      failure_recovery_rate: this.calculateFailureRecoveryRate(),
      by_tool: this.buildPerToolStats(),
    };
  }

  /**
   * Estimate tool selection accuracy: fraction of calls whose stated purpose
   * matches the tool's intended use (per TOOL_INTENT_MAP).
   */
  private calculateToolSelectionAccuracy(): number {
    if (this.traces.length === 0) return 0;
    let matches = 0;
    for (const trace of this.traces) {
      const normalizedTool = normalizeText(trace.tool);
      const intentKeywords =
        TOOL_INTENT_MAP[normalizedTool] ?? TOOL_INTENT_MAP[trace.tool.toLowerCase()] ?? null;
      const purpose = normalizeText(trace.purpose);
      if (intentKeywords) {
        if (intentKeywords.some((kw) => purpose.includes(kw))) {
          matches++;
        }
      } else {
        // Unknown tool: accept if purpose contains a generic action verb.
        if (DEFAULT_INTENT_KEYWORDS.some((kw) => purpose.includes(kw))) {
          matches++;
        }
      }
    }
    return matches / this.traces.length;
  }

  /**
   * Detect unnecessary calls: same tool called 3+ times with similar purpose
   * within the same task. Calls beyond the first two in a similar cluster are
   * counted as unnecessary.
   */
  private detectUnnecessaryCalls(): number {
    // Group by task_id + tool.
    const groups = new Map<string, ToolTraceEntry[]>();
    for (const trace of this.traces) {
      const taskId = trace.task_id ?? 'unknown';
      const key = `${taskId}::${normalizeText(trace.tool)}`;
      const list = groups.get(key) ?? [];
      list.push(trace);
      groups.set(key, list);
    }

    let unnecessary = 0;
    for (const [, group] of groups) {
      if (group.length < 3) continue;
      // Cluster by purpose similarity.
      const clusters: ToolTraceEntry[][] = [];
      for (const trace of group) {
        const traceTokens = tokenize(trace.purpose);
        let placed = false;
        for (const cluster of clusters) {
          const representative = cluster[0];
          const repTokens = tokenize(representative.purpose);
          if (jaccardSimilarity(traceTokens, repTokens) >= 0.5) {
            cluster.push(trace);
            placed = true;
            break;
          }
        }
        if (!placed) clusters.push([trace]);
      }

      for (const cluster of clusters) {
        if (cluster.length >= 3) {
          // Calls beyond the first two in a similar cluster are unnecessary.
          unnecessary += cluster.length - 2;
        }
      }
    }
    return unnecessary;
  }

  /**
   * Detect repeated calls: same tool + similar purpose within a 60-second window.
   */
  private detectRepeatedCalls(): number {
    const sorted = [...this.traces].sort(
      (a, b) => parseTime(a.time) - parseTime(b.time),
    );
    let repeated = 0;
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      const aTime = parseTime(a.time);
      for (let j = i + 1; j < sorted.length; j++) {
        const b = sorted[j];
        const dt = parseTime(b.time) - aTime;
        if (dt > 60_000) break; // sorted by time; no need to check further
        if (normalizeText(a.tool) !== normalizeText(b.tool)) continue;
        // Only compare within the same task (or unknown-task calls).
        if (a.task_id !== b.task_id && a.task_id && b.task_id) continue;
        if (jaccardSimilarity(tokenize(a.purpose), tokenize(b.purpose)) >= 0.7) {
          repeated++;
        }
      }
    }
    return repeated;
  }

  /**
   * Compute failure recovery rate: of all tool failures, the fraction that were
   * followed by a successful call of the same tool within the same task.
   */
  private calculateFailureRecoveryRate(): number {
    const failures = this.traces.filter((t) => !t.success);
    if (failures.length === 0) return 0;

    const sorted = [...this.traces].sort(
      (a, b) => parseTime(a.time) - parseTime(b.time),
    );
    let recovered = 0;
    for (const failure of failures) {
      const failureTime = parseTime(failure.time);
      const recoveredBySameTool = sorted.some(
        (t) =>
          t !== failure &&
          t.success &&
          normalizeText(t.tool) === normalizeText(failure.tool) &&
          t.task_id === failure.task_id &&
          parseTime(t.time) >= failureTime,
      );
      if (recoveredBySameTool) recovered++;
    }
    return recovered / failures.length;
  }

  /**
   * Build per-tool statistics including common failure reasons.
   */
  private buildPerToolStats(): Record<string, ToolStats> {
    const byTool: Record<string, ToolStats> = {};
    for (const trace of this.traces) {
      const tool = trace.tool;
      if (!byTool[tool]) {
        byTool[tool] = {
          calls: 0,
          successes: 0,
          failures: 0,
          avg_execution_time_ms: 0,
          common_failures: [],
        };
      }
      const stats = byTool[tool];
      stats.calls++;
      if (trace.success) stats.successes++;
      else stats.failures++;
      stats.avg_execution_time_ms += trace.execution_time_ms;
    }

    // Finalize averages and collect common failure reasons.
    for (const tool of Object.keys(byTool)) {
      const stats = byTool[tool];
      stats.avg_execution_time_ms =
        stats.calls > 0 ? stats.avg_execution_time_ms / stats.calls : 0;

      const failureReasons = new Map<string, number>();
      for (const trace of this.traces) {
        if (trace.tool === tool && !trace.success && trace.failure_reason) {
          const reason = normalizeText(trace.failure_reason);
          failureReasons.set(reason, (failureReasons.get(reason) ?? 0) + 1);
        }
      }
      stats.common_failures = [...failureReasons.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([reason]) => reason);
    }

    return byTool;
  }

  /**
   * Get all tool traces recorded for a specific task.
   */
  getTracesForTask(taskId: string): ToolTraceEntry[] {
    return this.traces.filter((t) => t.task_id === taskId);
  }

  /**
   * Serialize all traces to JSONL.
   */
  toJSONL(): string {
    return (
      this.traces.map((t) => JSON.stringify(t)).join('\n') +
      (this.traces.length > 0 ? '\n' : '')
    );
  }

  /**
   * Save traces to a file in JSONL format.
   */
  saveToFile(filepath: string): void {
    writeFileSync(filepath, this.toJSONL(), 'utf-8');
  }
}
