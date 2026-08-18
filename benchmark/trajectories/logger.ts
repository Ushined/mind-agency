/**
 * MAS Benchmark Platform — Trajectory Logger
 * Records every step of agent execution for analysis and replay.
 *
 * Concurrency: Uses a simple operation queue to ensure safe concurrent use.
 * In Node.js single-threaded environment, synchronous operations are inherently
 * atomic, but the queue provides a foundation for safe re-entrant and
 * future async use.
 */

import type { TrajectoryStep } from '../types';
import { writeFileSync } from 'fs';

/**
 * Maximum length for reasoning_summary.
 * Prevents accidentally logging the model's full private chain of thought.
 * A proper summary should be well under this limit.
 */
const MAX_REASONING_SUMMARY_LENGTH = 500;

export class TrajectoryLogger {
  private steps: TrajectoryStep[] = [];
  private readonly taskId: string;
  private readonly startTime: number;
  private stepCounter: number = 0;

  // ------------------------------------------------------------------
  // Concurrency safety: simple operation queue
  // Ensures operations are processed in order, safe for concurrent use.
  // ------------------------------------------------------------------
  private _queue: Array<() => void> = [];
  private _processing: boolean = false;

  constructor(taskId: string) {
    this.taskId = taskId;
    this.startTime = Date.now();
  }

  /**
   * Enqueue an operation for serialized execution.
   * The queue is drained synchronously before returning, so callers
   * using the synchronous interface see effects immediately.
   */
  private _execute(fn: () => void): void {
    this._queue.push(fn);
    if (!this._processing) {
      this._processQueue();
    }
  }

  private _processQueue(): void {
    this._processing = true;
    try {
      while (this._queue.length > 0) {
        const fn = this._queue.shift()!;
        fn();
      }
    } finally {
      this._processing = false;
    }
  }

  /**
   * Log a single trajectory step.
   *
   * IMPORTANT: `reasoning_summary` must NOT contain the model's full private
   * chain of thought. It should be a high-level summary of strategy and
   * decision rationale, e.g.:
   *   "Agent decided to call search tool because current knowledge was
   *    insufficient to answer the user's question."
   *
   * If the provided summary exceeds MAX_REASONING_SUMMARY_LENGTH, it will be
   * truncated — this is a safeguard against accidentally leaking full CoT.
   *
   * Each step receives an auto-incrementing `step_index` and an ISO 8601
   * timestamp.
   */
  logStep(params: {
    agent_id: string;
    agent_role: string;
    agent_goal: string;
    input_context: string;
    /** High-level strategy + decision reason — NOT full chain of thought. */
    reasoning_summary: string;
    action: string;
    tool_called?: string | null;
    tool_input?: Record<string, any> | null;
    tool_output?: string | null;
    observation: string;
    next_decision: string;
    token_cost: number;
    execution_time_ms: number;
    success: boolean;
  }): void {
    this._execute(() => {
      // Sanitize reasoning_summary — truncate if too long (likely full CoT)
      let reasoning = params.reasoning_summary;
      if (reasoning.length > MAX_REASONING_SUMMARY_LENGTH) {
        reasoning =
          reasoning.slice(0, MAX_REASONING_SUMMARY_LENGTH) +
          '... [truncated — full chain of thought should not be logged]';
      }

      const step: TrajectoryStep = {
        step_index: this.stepCounter++,
        time: new Date().toISOString(),
        agent_id: params.agent_id,
        agent_role: params.agent_role,
        agent_goal: params.agent_goal,
        input_context: params.input_context,
        reasoning_summary: reasoning,
        action: params.action,
        tool_called: params.tool_called ?? null,
        tool_input: params.tool_input ?? null,
        tool_output: params.tool_output ?? null,
        observation: params.observation,
        next_decision: params.next_decision,
        token_cost: params.token_cost,
        execution_time_ms: params.execution_time_ms,
        success: params.success,
      };

      this.steps.push(step);
    });
  }

  /** Get all recorded steps (returns a shallow copy of the array). */
  getSteps(): TrajectoryStep[] {
    return [...this.steps];
  }

  /** Get the total number of recorded steps. */
  getStepCount(): number {
    return this.steps.length;
  }

  /** Export all steps as JSONL (one JSON object per line). */
  toJSONL(): string {
    return this.steps.map((step) => JSON.stringify(step)).join('\n');
  }

  /** Save the trajectory as a JSONL file. */
  saveToFile(filepath: string): void {
    writeFileSync(filepath, this.toJSONL(), 'utf-8');
  }

  /** Clear all recorded steps and reset the step counter. */
  clear(): void {
    this._execute(() => {
      this.steps = [];
      this.stepCounter = 0;
    });
  }
}
