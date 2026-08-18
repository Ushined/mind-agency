/**
 * MAS Benchmark Platform — Memory Analysis Module
 * Analyzes memory access patterns, utilization, and failures.
 */

import type { MemoryTraceEntry, MemoryAnalysis, MemoryFailureCase } from '../types';
import { writeFileSync } from 'fs';

// Keywords used to heuristically detect task success from free-text future_effect.
const SUCCESS_KEYWORDS = [
  'success', 'succeeded', 'completed', 'improved', 'correct', 'helped',
  'enabled', 'contributed', 'achieved', 'resolved', 'effective', 'beneficial',
  'accurate', 'right', 'good',
];

const FAILURE_KEYWORDS = [
  'fail', 'failed', 'stale', 'outdated', 'irrelevant', 'wrong', 'incorrect',
  'no effect', 'no impact', 'useless', 'harmful', 'conflict', 'contradict',
  'inconsistent', 'missing', 'not found', 'expired', 'old', 'obsolete',
];

const STALE_KEYWORDS = ['stale', 'outdated', 'expired', 'old', 'obsolete'];
const CONFLICT_KEYWORDS = ['conflict', 'contradict', 'inconsistent', 'disagree'];
const MISSING_INDICATORS = ['', 'not found', 'missing', 'null', 'undefined', 'none', 'empty'];

function normalizeText(text: string): string {
  return (text || '').toLowerCase().trim();
}

function containsAny(text: string, keywords: string[]): boolean {
  const normalized = normalizeText(text);
  return keywords.some((kw) => normalized.includes(kw));
}

export class MemoryAnalyzer {
  private traces: MemoryTraceEntry[] = [];

  /**
   * Record a memory operation.
   */
  recordMemoryAccess(params: {
    agent_id: string;
    memory_type: 'short_term' | 'long_term' | 'entity';
    operation: 'read' | 'write' | 'delete';
    key: string;
    retrieved_information: string;
    used_in_decision: boolean;
    future_effect: string;
    task_id?: string;
  }): void {
    const entry: MemoryTraceEntry = {
      time: new Date().toISOString(),
      ...params,
    };
    this.traces.push(entry);
  }

  /**
   * Analyze memory usage patterns.
   *
   * Calculates:
   * - retrieval_frequency: total reads
   * - write_frequency: total writes
   * - utilization_rate: reads where used_in_decision=true / total reads
   * - performance_improvement: success rate of tasks that used memory minus
   *   the success rate of tasks that did not benefit from memory
   * - failure_cases: array of MemoryFailureCase
   */
  analyze(): MemoryAnalysis {
    const reads = this.traces.filter((t) => t.operation === 'read');
    const writes = this.traces.filter((t) => t.operation === 'write');

    const retrievalFrequency = reads.length;
    const writeFrequency = writes.length;

    const utilizedReads = reads.filter((t) => t.used_in_decision).length;
    const utilizationRate = reads.length > 0 ? utilizedReads / reads.length : 0;

    const performanceImprovement = this.calculatePerformanceImprovement();
    const failureCases = this.detectFailures();

    return {
      retrieval_frequency: retrievalFrequency,
      write_frequency: writeFrequency,
      utilization_rate: utilizationRate,
      performance_improvement: performanceImprovement,
      failure_cases: failureCases,
    };
  }

  /**
   * Calculate performance improvement attributable to memory.
   *
   * (tasks with memory that succeeded / total tasks with memory)
   *   - (tasks without memory that succeeded / total tasks without memory)
   *
   * Success is inferred heuristically from future_effect text. Returns a value
   * in [-1, 1].
   */
  private calculatePerformanceImprovement(): number {
    // Group traces by task_id.
    const tasksWithMemory = new Map<string, MemoryTraceEntry[]>();
    for (const trace of this.traces) {
      const taskId = trace.task_id;
      if (!taskId) continue;
      const list = tasksWithMemory.get(taskId) ?? [];
      list.push(trace);
      tasksWithMemory.set(taskId, list);
    }

    if (tasksWithMemory.size === 0) return 0;

    // Determine success per task heuristically: a task is considered successful
    // if any of its memory traces reports a positive future_effect without
    // negative indicators.
    const isTaskSuccessful = (traces: MemoryTraceEntry[]): boolean =>
      traces.some(
        (t) =>
          containsAny(t.future_effect, SUCCESS_KEYWORDS) &&
          !containsAny(t.future_effect, FAILURE_KEYWORDS),
      );

    let memorySuccessCount = 0;
    for (const [, traces] of tasksWithMemory) {
      if (isTaskSuccessful(traces)) memorySuccessCount++;
    }
    const successRateWithMemory = memorySuccessCount / tasksWithMemory.size;

    // Tasks that recorded memory but never used it in a decision serve as the
    // "without memory" baseline. When no such tasks exist, a neutral 0.5
    // baseline is assumed.
    const noEffectTasks: string[] = [];
    for (const [taskId, traces] of tasksWithMemory) {
      const anyUsed = traces.some((t) => t.used_in_decision);
      if (!anyUsed) noEffectTasks.push(taskId);
    }

    let baselineSuccessRate: number;
    if (noEffectTasks.length > 0) {
      let baselineSuccess = 0;
      for (const taskId of noEffectTasks) {
        const traces = tasksWithMemory.get(taskId) ?? [];
        if (isTaskSuccessful(traces)) baselineSuccess++;
      }
      baselineSuccessRate = baselineSuccess / noEffectTasks.length;
    } else {
      baselineSuccessRate = 0.5;
    }

    return successRateWithMemory - baselineSuccessRate;
  }

  /**
   * Detect memory failures from recorded traces.
   *
   * Detects: stale_memory, irrelevant_retrieval, missing_memory, conflicting_memory.
   */
  private detectFailures(): MemoryFailureCase[] {
    const failures: MemoryFailureCase[] = [];

    for (const trace of this.traces) {
      const taskId = trace.task_id ?? 'unknown';
      const info = normalizeText(trace.retrieved_information);

      // stale_memory: info was old / expired.
      if (
        containsAny(trace.future_effect, STALE_KEYWORDS) ||
        (trace.operation === 'read' && containsAny(trace.retrieved_information, STALE_KEYWORDS))
      ) {
        failures.push({
          task_id: taskId,
          agent_id: trace.agent_id,
          failure_type: 'stale_memory',
          description: `Agent ${trace.agent_id} used stale memory at key "${trace.key}". Future effect: ${trace.future_effect}`,
        });
        continue;
      }

      // missing_memory: read returned nothing useful.
      if (trace.operation === 'read' && MISSING_INDICATORS.includes(info)) {
        failures.push({
          task_id: taskId,
          agent_id: trace.agent_id,
          failure_type: 'missing_memory',
          description: `Agent ${trace.agent_id} read key "${trace.key}" but no information was available.`,
        });
        continue;
      }

      // conflicting_memory: info conflicts with existing knowledge.
      if (
        containsAny(trace.future_effect, CONFLICT_KEYWORDS) ||
        containsAny(trace.retrieved_information, CONFLICT_KEYWORDS)
      ) {
        failures.push({
          task_id: taskId,
          agent_id: trace.agent_id,
          failure_type: 'conflicting_memory',
          description: `Agent ${trace.agent_id} encountered conflicting memory at key "${trace.key}". Future effect: ${trace.future_effect}`,
        });
        continue;
      }

      // irrelevant_retrieval: info was retrieved but not used in any decision.
      if (
        trace.operation === 'read' &&
        !trace.used_in_decision &&
        !MISSING_INDICATORS.includes(info) &&
        info.length > 0
      ) {
        failures.push({
          task_id: taskId,
          agent_id: trace.agent_id,
          failure_type: 'irrelevant_retrieval',
          description: `Agent ${trace.agent_id} retrieved key "${trace.key}" but did not use it in any decision.`,
        });
      }
    }

    return failures;
  }

  /**
   * Get all memory traces recorded for a specific task.
   */
  getTracesForTask(taskId: string): MemoryTraceEntry[] {
    return this.traces.filter((t) => t.task_id === taskId);
  }

  /**
   * Serialize all traces to JSONL (one JSON object per line).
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
