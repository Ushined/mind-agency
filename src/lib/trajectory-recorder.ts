// @ts-nocheck
/**
 * Trajectory Recorder — v1.0
 *
 * Unified trajectory recording that captures the full lifecycle of agent tasks
 * across all system components. Replaces the disconnected silos of
 * tool-logs, failure-analysis, reviews, and audit with a single correlated
 * trajectory.
 *
 * Architecture:
 *   chat.ts (task created) → mcp-runtime.ts (agent execution)
 *     → scheduler-control.ts (dispatch/observe/decide)
 *       → failure-analyzer.ts (failure analysis)
 *       → reviewer.ts (quality review)
 *       → experience-memory.ts (learning)
 *   Each stage emits a TrajectoryStep with the same trajectoryId.
 *
 * Lifecycle stages captured:
 *   1. task_created    — Task created in Scheduler
 *   2. dispatched      — Task dispatched to agent
 *   3. thinking        — Agent reasoning (LLM thinking blocks)
 *   4. tool_call       — Agent called a tool
 *   5. tool_result     — Tool returned a result
 *   6. observation     — Observation recorded (success or failure)
 *   7. failure_analyzed — Failure Analyzer classified the failure
 *   8. decision        — Scheduler made a decision (retry/replace/abort)
 *   9. review          — Reviewer assessed output quality
 *  10. rework          — Task sent back for rework
 *  11. experience      — Experience recorded in Memory
 *  12. completed       — Task completed successfully
 *  13. failed          — Task failed
 *  14. aborted         — Task aborted
 *
 * Storage: .mind/trajectories/<trajectoryId>.json (unified)
 * Index:   .mind/trajectories/index.json
 *
 * Integration:
 *   - MCPRuntime: onObservation + onComplete callbacks
 *   - Scheduler: createTask, dispatchTask, handleFailure, completeTask
 *   - FailureAnalyzer: analyze()
 *   - Reviewer: review()
 *   - ExperienceMemory: recordExperience()
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { MIND_DIR } from './data-dir';
import { atomicWrite } from './atomic';

// ── Types ────────────────────────────────────────────────

export type TrajectoryStage =
  | 'task_created'
  | 'dispatched'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'observation'
  | 'failure_analyzed'
  | 'decision'
  | 'review'
  | 'rework'
  | 'experience'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface TrajectoryStep {
  stepIndex: number;
  trajectoryId: string;
  taskId?: string;
  stage: TrajectoryStage;
  timestamp: string;
  agent?: string;
  agentRole?: string;
  agentGoal?: string;

  // Execution details
  inputContext?: string;
  reasoningSummary?: string;
  action?: string;
  toolCalled?: string | null;
  toolInput?: Record<string, unknown> | null;
  toolOutput?: string | null;
  observation?: string;
  nextDecision?: string;

  // Lifecycle-specific data
  failureType?: string;
  failureRootCause?: string;
  failureSeverity?: string;
  suggestedAction?: string;
  decisionAction?: string;
  decisionReason?: string;
  reviewVerdict?: string;
  reviewScore?: number;
  reviewStrategy?: string;
  reviewFeedback?: string;
  experienceType?: string;
  experienceLesson?: string;

  // Metrics
  tokenCost?: number;
  executionTimeMs?: number;
  success?: boolean;

  // Raw data for replay
  rawData?: Record<string, unknown>;
}

export interface Trajectory {
  id: string;
  taskId?: string;
  agent: string;
  taskDescription: string;
  startedAt: string;
  completedAt?: string;
  status: 'active' | 'completed' | 'failed' | 'aborted';
  steps: TrajectoryStep[];

  // Aggregated metrics
  totalSteps: number;
  totalToolCalls: number;
  totalFailures: number;
  totalRetries: number;
  totalReviewRounds: number;
  finalReviewScore?: number;
  finalVerdict?: string;
  totalTokenCost: number;
  totalExecutionTimeMs: number;
}

export interface TrajectoryQuery {
  agent?: string;
  status?: Trajectory['status'];
  stage?: TrajectoryStage;
  since?: string;
  until?: string;
  limit?: number;
}

export interface TrajectoryStats {
  totalTrajectories: number;
  activeTrajectories: number;
  completedTrajectories: number;
  failedTrajectories: number;
  avgStepsPerTrajectory: number;
  avgToolCallsPerTrajectory: number;
  avgReviewRounds: number;
  avgTokenCost: number;
  avgExecutionTimeMs: number;
  failureRate: number;
  reworkRate: number;
  byStage: Record<string, number>;
  byAgent: Record<string, number>;
}

// ── Storage ──────────────────────────────────────────────

const TRAJECTORY_DIR = path.join(MIND_DIR, 'trajectories');
const INDEX_FILE = path.join(TRAJECTORY_DIR, 'index.json');

function ensureDir(): void {
  if (!fs.existsSync(TRAJECTORY_DIR)) fs.mkdirSync(TRAJECTORY_DIR, { recursive: true });
}

function trajectoryPath(id: string): string {
  return path.join(TRAJECTORY_DIR, `${id}.json`);
}

function generateId(): string {
  return `traj_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

// ── Index ────────────────────────────────────────────────

interface TrajectoryIndex {
  trajectories: Record<string, {
    id: string;
    taskId?: string;
    agent: string;
    taskDescription: string;
    startedAt: string;
    completedAt?: string;
    status: string;
    stepCount: number;
  }>;
  byAgent: Record<string, string[]>;
  byTask: Record<string, string>;
  lastUpdated: string;
}

let indexCache: TrajectoryIndex | null = null;

function loadIndex(): TrajectoryIndex {
  if (indexCache) return indexCache;
  if (!fs.existsSync(INDEX_FILE)) {
    indexCache = { trajectories: {}, byAgent: {}, byTask: {}, lastUpdated: new Date().toISOString() };
    return indexCache;
  }
  try {
    indexCache = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf-8'));
  } catch {
    indexCache = { trajectories: {}, byAgent: {}, byTask: {}, lastUpdated: new Date().toISOString() };
  }
  return indexCache;
}

function saveIndex(): void {
  if (!indexCache) return;
  indexCache.lastUpdated = new Date().toISOString();
  ensureDir();
  atomicWrite(INDEX_FILE, JSON.stringify(indexCache, null, 2));
}

export function invalidateTrajectoryIndex(): void {
  indexCache = null;
}

// ── TrajectoryRecorder ───────────────────────────────────

export class TrajectoryRecorder {
  private trajectory: Trajectory;
  private stepCounter = 0;

  constructor(params: {
    agent: string;
    taskDescription: string;
    taskId?: string;
    agentRole?: string;
    agentGoal?: string;
  }) {
    const id = generateId();
    const now = new Date().toISOString();

    this.trajectory = {
      id,
      taskId: params.taskId,
      agent: params.agent,
      taskDescription: params.taskDescription,
      startedAt: now,
      status: 'active',
      steps: [],
      totalSteps: 0,
      totalToolCalls: 0,
      totalFailures: 0,
      totalRetries: 0,
      totalReviewRounds: 0,
      totalTokenCost: 0,
      totalExecutionTimeMs: 0,
    };

    // Record initial task_created step
    this.recordStep({
      stage: 'task_created',
      agent: params.agent,
      agentRole: params.agentRole,
      agentGoal: params.agentGoal,
      inputContext: params.taskDescription,
      nextDecision: 'dispatch',
    });

    this.persist();
    this.updateIndex();

    console.log(`[trajectory] Recording started: ${id} (agent: ${params.agent}, task: ${params.taskDescription.slice(0, 60)})`);
  }

  get id(): string {
    return this.trajectory.id;
  }

  get taskId(): string | undefined {
    return this.trajectory.taskId;
  }

  // ── Core: Record Step ──

  recordStep(params: Omit<TrajectoryStep, 'stepIndex' | 'trajectoryId' | 'timestamp'> & {
    timestamp?: string;
  }): TrajectoryStep {
    const step: TrajectoryStep = {
      stepIndex: this.stepCounter++,
      trajectoryId: this.trajectory.id,
      taskId: this.trajectory.taskId,
      timestamp: params.timestamp || new Date().toISOString(),
      ...params,
    };

    this.trajectory.steps.push(step);
    this.trajectory.totalSteps++;

    // Update aggregated metrics
    if (step.stage === 'tool_call' || step.stage === 'tool_result') {
      if (step.stage === 'tool_call') this.trajectory.totalToolCalls++;
    }
    if (step.stage === 'observation' && step.success === false) {
      this.trajectory.totalFailures++;
    }
    if (step.stage === 'decision' && step.decisionAction === 'retry') {
      this.trajectory.totalRetries++;
    }
    if (step.stage === 'review') {
      this.trajectory.totalReviewRounds++;
      this.trajectory.finalReviewScore = step.reviewScore;
      this.trajectory.finalVerdict = step.reviewVerdict;
    }
    if (step.tokenCost) {
      this.trajectory.totalTokenCost += step.tokenCost;
    }
    if (step.executionTimeMs) {
      this.trajectory.totalExecutionTimeMs += step.executionTimeMs;
    }

    // Update status based on stage
    if (step.stage === 'completed') {
      this.trajectory.status = 'completed';
      this.trajectory.completedAt = step.timestamp;
    } else if (step.stage === 'failed') {
      this.trajectory.status = 'failed';
      this.trajectory.completedAt = step.timestamp;
    } else if (step.stage === 'aborted') {
      this.trajectory.status = 'aborted';
      this.trajectory.completedAt = step.timestamp;
    }

    // Persist (debounced in production, synchronous for now)
    this.persist();
    this.updateIndex();

    return step;
  }

  // ── Convenience: Lifecycle Stage Recorders ──

  recordDispatch(agent: string, enrichedPrompt?: string): void {
    this.recordStep({
      stage: 'dispatched',
      agent,
      inputContext: enrichedPrompt?.slice(0, 500),
      nextDecision: 'execute',
    });
  }

  recordThinking(reasoning: string, agent: string): void {
    // Truncate reasoning to prevent leaking full chain-of-thought
    const summary = reasoning.length > 500 ? reasoning.slice(0, 500) + '...' : reasoning;
    this.recordStep({
      stage: 'thinking',
      agent,
      reasoningSummary: summary,
    });
  }

  recordToolCall(toolName: string, toolInput: Record<string, unknown>, agent: string): void {
    this.recordStep({
      stage: 'tool_call',
      agent,
      action: `call_${toolName}`,
      toolCalled: toolName,
      toolInput,
      nextDecision: 'await_result',
    });
  }

  recordToolResult(
    toolName: string,
    result: string,
    success: boolean,
    durationMs: number,
    agent: string,
    error?: string,
  ): void {
    this.recordStep({
      stage: 'tool_result',
      agent,
      toolCalled: toolName,
      toolOutput: result.slice(0, 1000),
      observation: success ? 'Tool succeeded' : `Tool failed: ${error || 'unknown'}`,
      success,
      executionTimeMs: durationMs,
      nextDecision: success ? 'continue' : 'handle_failure',
    });
  }

  recordObservation(observation: {
    action: string;
    tool: string;
    success: boolean;
    result: string;
    error?: string;
    duration_ms: number;
    agent: string;
  }): void {
    this.recordStep({
      stage: 'observation',
      agent: observation.agent,
      action: observation.action,
      toolCalled: observation.tool,
      toolOutput: observation.result.slice(0, 1000),
      observation: observation.success ? 'Success' : `Failed: ${observation.error || 'unknown'}`,
      success: observation.success,
      executionTimeMs: observation.duration_ms,
      nextDecision: observation.success ? 'continue' : 'analyze_failure',
    });
  }

  recordFailureAnalysis(analysis: {
    failure_type: string;
    root_cause: string;
    severity: string;
    suggested_action: string;
    details: { error_message: string; tool_name: string; agent: string; similar_past_failures: number };
  }): void {
    this.recordStep({
      stage: 'failure_analyzed',
      agent: analysis.details.agent,
      failureType: analysis.failure_type,
      failureRootCause: analysis.root_cause,
      failureSeverity: analysis.severity,
      suggestedAction: analysis.suggested_action,
      observation: `${analysis.failure_type}/${analysis.root_cause} (severity: ${analysis.severity})`,
      rawData: analysis,
      nextDecision: 'decide_action',
    });
  }

  recordDecision(action: string, reason: string, retryCount: number): void {
    this.recordStep({
      stage: 'decision',
      decisionAction: action,
      decisionReason: reason,
      observation: `Decision: ${action} (retry ${retryCount})`,
      nextDecision: action === 'abort' ? 'abort' : action === 'retry' ? 're-dispatch' : 'modify',
    });
  }

  recordReview(review: {
    verdict: string;
    score: number;
    strategy: string;
    feedback: string;
    suggestions: string[];
    reviewRound: number;
  }, agent: string): void {
    this.recordStep({
      stage: 'review',
      agent,
      reviewVerdict: review.verdict,
      reviewScore: review.score,
      reviewStrategy: review.strategy,
      reviewFeedback: review.feedback.slice(0, 500),
      observation: `Review round ${review.reviewRound}: ${review.verdict} (score: ${review.score})`,
      nextDecision: review.verdict === 'approved' ? 'complete' : review.verdict === 'rejected' ? 'rework_or_fail' : 'rework',
    });
  }

  recordRework(reviewRound: number, agent: string): void {
    this.recordStep({
      stage: 'rework',
      agent,
      action: 'rework',
      observation: `Rework triggered (round ${reviewRound})`,
      nextDecision: 're-execute',
    });
  }

  recordExperience(exp: {
    type: string;
    lesson: string;
    agent: string;
  }): void {
    this.recordStep({
      stage: 'experience',
      agent: exp.agent,
      experienceType: exp.type,
      experienceLesson: exp.lesson.slice(0, 300),
      observation: `Experience recorded: ${exp.type}`,
    });
  }

  recordCompletion(result: string, tokenCost?: number): void {
    this.recordStep({
      stage: 'completed',
      agent: this.trajectory.agent,
      action: 'complete',
      toolOutput: result.slice(0, 500),
      observation: 'Task completed successfully',
      success: true,
      tokenCost,
      nextDecision: 'done',
    });
    this.persist();
    this.updateIndex();
    console.log(`[trajectory] Recording completed: ${this.trajectory.id} (${this.trajectory.totalSteps} steps)`);
  }

  recordFailure(reason: string): void {
    this.recordStep({
      stage: 'failed',
      agent: this.trajectory.agent,
      action: 'fail',
      observation: `Task failed: ${reason}`,
      success: false,
      nextDecision: 'done',
    });
    this.persist();
    this.updateIndex();
    console.log(`[trajectory] Recording failed: ${this.trajectory.id} (${this.trajectory.totalSteps} steps)`);
  }

  recordAbortion(reason: string): void {
    this.recordStep({
      stage: 'aborted',
      agent: this.trajectory.agent,
      action: 'abort',
      observation: `Task aborted: ${reason}`,
      success: false,
      nextDecision: 'done',
    });
    this.persist();
    this.updateIndex();
    console.log(`[trajectory] Recording aborted: ${this.trajectory.id}`);
  }

  // ── Get Trajectory ──

  getTrajectory(): Trajectory {
    return { ...this.trajectory };
  }

  getSteps(): TrajectoryStep[] {
    return [...this.trajectory.steps];
  }

  getStepsByStage(stage: TrajectoryStage): TrajectoryStep[] {
    return this.trajectory.steps.filter(s => s.stage === stage);
  }

  // ── Persistence ──

  private persist(): void {
    ensureDir();
    atomicWrite(trajectoryPath(this.trajectory.id), JSON.stringify(this.trajectory, null, 2));
  }

  private updateIndex(): void {
    const index = loadIndex();
    const summary = {
      id: this.trajectory.id,
      taskId: this.trajectory.taskId,
      agent: this.trajectory.agent,
      taskDescription: this.trajectory.taskDescription,
      startedAt: this.trajectory.startedAt,
      completedAt: this.trajectory.completedAt,
      status: this.trajectory.status,
      stepCount: this.trajectory.totalSteps,
    };

    index.trajectories[this.trajectory.id] = summary;

    if (this.trajectory.taskId) {
      index.byTask[this.trajectory.taskId] = this.trajectory.id;
    }

    if (!index.byAgent[this.trajectory.agent]) {
      index.byAgent[this.trajectory.agent] = [];
    }
    if (!index.byAgent[this.trajectory.agent].includes(this.trajectory.id)) {
      index.byAgent[this.trajectory.agent].push(this.trajectory.id);
    }

    saveIndex();
  }
}

// ── Active Recorders (per task) ──────────────────────────

const activeRecorders = new Map<string, TrajectoryRecorder>();

export function startRecording(params: {
  agent: string;
  taskDescription: string;
  taskId?: string;
  agentRole?: string;
  agentGoal?: string;
}): TrajectoryRecorder {
  const recorder = new TrajectoryRecorder(params);
  if (params.taskId) {
    activeRecorders.set(params.taskId, recorder);
  }
  activeRecorders.set(recorder.id, recorder);
  return recorder;
}

export function getRecorder(taskIdOrTrajectoryId: string): TrajectoryRecorder | undefined {
  return activeRecorders.get(taskIdOrTrajectoryId);
}

export function stopRecording(taskIdOrTrajectoryId: string): Trajectory | null {
  const recorder = activeRecorders.get(taskIdOrTrajectoryId);
  if (!recorder) return null;
  const trajectory = recorder.getTrajectory();
  activeRecorders.delete(taskIdOrTrajectoryId);
  activeRecorders.delete(recorder.id);
  return trajectory;
}

// ── Query Functions ──────────────────────────────────────

export function getTrajectory(id: string): Trajectory | null {
  const p = trajectoryPath(id);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

export function getTrajectoryByTaskId(taskId: string): Trajectory | null {
  const index = loadIndex();
  const trajectoryId = index.byTask[taskId];
  if (!trajectoryId) return null;
  return getTrajectory(trajectoryId);
}

export function queryTrajectories(query: TrajectoryQuery): Trajectory[] {
  const index = loadIndex();
  let entries = Object.values(index.trajectories);

  if (query.agent) {
    entries = entries.filter(e => e.agent === query.agent);
  }
  if (query.status) {
    entries = entries.filter(e => e.status === query.status);
  }
  if (query.since) {
    entries = entries.filter(e => e.startedAt >= query.since!);
  }
  if (query.until) {
    entries = entries.filter(e => e.startedAt <= query.until!);
  }

  entries.sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  if (query.limit) {
    entries = entries.slice(0, query.limit);
  }

  const trajectories: Trajectory[] = [];
  for (const entry of entries) {
    const full = getTrajectory(entry.id);
    if (full) {
      if (query.stage && !full.steps.some(s => s.stage === query.stage)) continue;
      trajectories.push(full);
    }
  }

  return trajectories;
}

export function getTrajectoriesForAgent(agent: string, limit = 20): Trajectory[] {
  return queryTrajectories({ agent, limit });
}

// ── Statistics ───────────────────────────────────────────

export function getTrajectoryStats(): TrajectoryStats {
  const index = loadIndex();
  const all = Object.values(index.trajectories);

  const byStage: Record<string, number> = {};
  const byAgent: Record<string, number> = {};

  let totalSteps = 0;
  let totalToolCalls = 0;
  let totalReviewRounds = 0;
  let totalTokenCost = 0;
  let totalExecutionTimeMs = 0;
  let completed = 0;
  let failed = 0;
  let withRework = 0;

  for (const entry of all) {
    byAgent[entry.agent] = (byAgent[entry.agent] || 0) + 1;
    totalSteps += entry.stepCount;

    if (entry.status === 'completed') completed++;
    if (entry.status === 'failed') failed++;

    const full = getTrajectory(entry.id);
    if (full) {
      totalToolCalls += full.totalToolCalls;
      totalReviewRounds += full.totalReviewRounds;
      totalTokenCost += full.totalTokenCost;
      totalExecutionTimeMs += full.totalExecutionTimeMs;
      if (full.totalReviewRounds > 1) withRework++;

      for (const step of full.steps) {
        byStage[step.stage] = (byStage[step.stage] || 0) + 1;
      }
    }
  }

  return {
    totalTrajectories: all.length,
    activeTrajectories: all.filter(e => e.status === 'active').length,
    completedTrajectories: completed,
    failedTrajectories: failed,
    avgStepsPerTrajectory: all.length > 0 ? Math.round(totalSteps / all.length) : 0,
    avgToolCallsPerTrajectory: all.length > 0 ? Math.round(totalToolCalls / all.length) : 0,
    avgReviewRounds: all.length > 0 ? Math.round(totalReviewRounds / all.length * 10) / 10 : 0,
    avgTokenCost: all.length > 0 ? Math.round(totalTokenCost / all.length) : 0,
    avgExecutionTimeMs: all.length > 0 ? Math.round(totalExecutionTimeMs / all.length) : 0,
    failureRate: all.length > 0 ? failed / all.length : 0,
    reworkRate: all.length > 0 ? withRework / all.length : 0,
    byStage,
    byAgent,
  };
}

// ── Format Trajectory for Analysis ───────────────────────

export function formatTrajectorySummary(traj: Trajectory): string {
  const lines: string = [
    `Trajectory: ${traj.id}`,
    `Agent: ${traj.agent}`,
    `Task: ${traj.taskDescription.slice(0, 100)}`,
    `Status: ${traj.status}`,
    `Started: ${traj.startedAt}`,
    traj.completedAt ? `Completed: ${traj.completedAt}` : '',
    '',
    `Steps: ${traj.totalSteps}`,
    `Tool Calls: ${traj.totalToolCalls}`,
    `Failures: ${traj.totalFailures}`,
    `Retries: ${traj.totalRetries}`,
    `Review Rounds: ${traj.totalReviewRounds}`,
    traj.finalReviewScore !== undefined ? `Final Review Score: ${traj.finalReviewScore}/100` : '',
    traj.finalVerdict ? `Final Verdict: ${traj.finalVerdict}` : '',
    `Total Token Cost: ${traj.totalTokenCost}`,
    `Total Execution Time: ${traj.totalExecutionTimeMs}ms`,
    '',
    'Steps:',
  ];

  for (const step of traj.steps) {
    const time = step.timestamp.slice(11, 19);
    let detail = '';
    switch (step.stage) {
      case 'task_created':
        detail = `goal: ${(step.agentGoal || '').slice(0, 60)}`;
        break;
      case 'dispatched':
        detail = `agent: ${step.agent}`;
        break;
      case 'thinking':
        detail = `reasoning: ${(step.reasoningSummary || '').slice(0, 60)}`;
        break;
      case 'tool_call':
        detail = `tool: ${step.toolCalled}`;
        break;
      case 'tool_result':
        detail = `tool: ${step.toolCalled}, success: ${step.success}, ${step.executionTimeMs}ms`;
        break;
      case 'observation':
        detail = `action: ${step.action}, success: ${step.success}`;
        break;
      case 'failure_analyzed':
        detail = `${step.failureType}/${step.failureRootCause} (${step.failureSeverity})`;
        break;
      case 'decision':
        detail = `${step.decisionAction}: ${step.decisionReason?.slice(0, 60)}`;
        break;
      case 'review':
        detail = `${step.reviewVerdict} (score: ${step.reviewScore}, round: ${step.nextDecision})`;
        break;
      case 'rework':
        detail = `rework triggered`;
        break;
      case 'experience':
        detail = `${step.experienceType}: ${step.experienceLesson?.slice(0, 60)}`;
        break;
      case 'completed':
        detail = 'task completed';
        break;
      case 'failed':
        detail = 'task failed';
        break;
      case 'aborted':
        detail = 'task aborted';
        break;
    }
    (lines as string[]).push(`  [${time}] ${step.stepIndex}. ${step.stage} — ${detail}`);
  }

  return (lines as string[]).join('\n');
}

// ── Singleton ────────────────────────────────────────────

export const TrajectoryRecorderAPI = {
  startRecording,
  getRecorder,
  stopRecording,
  getTrajectory,
  getTrajectoryByTaskId,
  queryTrajectories,
  getTrajectoriesForAgent,
  getTrajectoryStats,
  formatTrajectorySummary,
};
