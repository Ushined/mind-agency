/**
 * observation.ts — Structured Observation Mechanism
 *
 * Every tool call MUST return a structured Observation.
 * Agent uses Observation to decide next action.
 *
 * Thought → Action → Tool → Observation → Agent (closes the loop)
 */

import fs from 'fs';
import path from 'path';
import { MIND_DIR, AGENTS_DIR } from './data-dir';

// ── Types ────────────────────────────────────────────────

export interface Observation {
  action: string;
  tool: string;
  input: Record<string, unknown>;
  success: boolean;
  result: string;
  error?: string;
  timestamp: string;
  duration_ms: number;
  agent: string;
}

export interface ObservationTrajectory {
  agent: string;
  task: string;
  startedAt: string;
  completedAt: string;
  observations: Observation[];
  totalToolCalls: number;
  successCount: number;
  failureCount: number;
}

// ── Observation Tracker ──────────────────────────────────

export class ObservationTracker {
  private observations: Observation[] = [];
  private agent: string;
  private task: string;
  private startedAt: string;

  constructor(agent: string, task: string) {
    this.agent = agent;
    this.task = task;
    this.startedAt = new Date().toISOString();
  }

  record(observation: Observation): void {
    this.observations.push(observation);
    this.persist(observation);
  }

  getObservations(): Observation[] {
    return [...this.observations];
  }

  getTrajectory(): ObservationTrajectory {
    const successCount = this.observations.filter(o => o.success).length;
    const failureCount = this.observations.length - successCount;
    return {
      agent: this.agent,
      task: this.task,
      startedAt: this.startedAt,
      completedAt: new Date().toISOString(),
      observations: [...this.observations],
      totalToolCalls: this.observations.length,
      successCount,
      failureCount,
    };
  }

  getLastObservation(): Observation | undefined {
    return this.observations[this.observations.length - 1];
  }

  hasFailures(): boolean {
    return this.observations.some(o => !o.success);
  }

  toToolResult(observation: Observation): { type: string; tool_use_id: string; content: string } {
    const content = observation.success
      ? observation.result
      : `Error: ${observation.error || 'Unknown error'}\nResult: ${observation.result}`;
    return {
      type: 'tool_result',
      tool_use_id: '',
      content,
    };
  }

  formatForAgent(observation: Observation): string {
    const status = observation.success ? '✅' : '❌';
    const inputStr = JSON.stringify(observation.input, null, 2).slice(0, 500);
    const resultStr = observation.result.slice(0, 1000);
    const errorStr = observation.error ? `\n错误: ${observation.error}` : '';
    return `[Observation ${status}]
工具: ${observation.tool}
输入: ${inputStr}
结果: ${resultStr}${errorStr}
时间: ${observation.timestamp}`;
  }

  private persist(observation: Observation): void {
    try {
      const logDir = path.join(MIND_DIR, 'tool-logs');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      const date = new Date().toISOString().slice(0, 10);
      const logFile = path.join(logDir, `${date}.jsonl`);
      fs.appendFileSync(logFile, JSON.stringify(observation) + '\n', 'utf-8');
    } catch (e) {
      console.error('[observation] persist failed:', e);
    }
  }

  persistTrajectory(): void {
    try {
      const trajDir = path.join(MIND_DIR, 'trajectories');
      if (!fs.existsSync(trajDir)) fs.mkdirSync(trajDir, { recursive: true });
      const trajectory = this.getTrajectory();
      const filename = `${this.agent}_${Date.now()}.json`;
      fs.writeFileSync(
        path.join(trajDir, filename),
        JSON.stringify(trajectory, null, 2),
        'utf-8'
      );
    } catch (e) {
      console.error('[observation] persistTrajectory failed:', e);
    }
  }
}

// ── Factory ──────────────────────────────────────────────

const activeTrackers = new Map<string, ObservationTracker>();

export function createTracker(agent: string, task: string): ObservationTracker {
  const tracker = new ObservationTracker(agent, task);
  activeTrackers.set(agent, tracker);
  return tracker;
}

export function getTracker(agent: string): ObservationTracker | undefined {
  return activeTrackers.get(agent);
}

export function removeTracker(agent: string): void {
  const tracker = activeTrackers.get(agent);
  if (tracker) {
    tracker.persistTrajectory();
    activeTrackers.delete(agent);
  }
}

// ── Helper: Create Observation from tool execution ───────

export function createObservation(params: {
  action: string;
  tool: string;
  input: Record<string, unknown>;
  success: boolean;
  result: string;
  error?: string;
  agent: string;
  durationMs: number;
}): Observation {
  return {
    action: params.action,
    tool: params.tool,
    input: params.input,
    success: params.success,
    result: params.result,
    error: params.error,
    timestamp: new Date().toISOString(),
    duration_ms: params.durationMs,
    agent: params.agent,
  };
}
