/**
 * scheduler-control.ts — Control Plane Scheduler
 *
 * Sits above the workflow engine and agent execution.
 * Has final decision authority over task lifecycle.
 *
 * Architecture:
 *   Task → Planner → Scheduler → Agent Pool
 *   Agent执行: → Observation → Failure Analyzer → Scheduler
 *
 * Scheduler responsibilities:
 *   1. Task state management
 *   2. Agent dispatch
 *   3. Workflow control (including replanning)
 *   4. Failure handling
 *   5. Replanning
 *
 * Scheduler decisions:
 *   - retry (same agent)
 *   - replace agent
 *   - modify workflow
 *   - create new subtask
 *   - terminate useless branch
 *   - continue
 *   - abort
 *
 * Key principle: Scheduler has final decision authority.
 * Agents execute. Memory provides experience. Reviewer provides analysis.
 */

import fs from 'fs';
import path from 'path';
import { MIND_DIR, AGENTS_DIR, GROUPS_DIR } from './data-dir';
import { enqueueTask, completeTask, loadTaskQueue } from './task-queue';
import { getAgency } from './agency';
import { getAgentRegistry } from './agent-registry';
import { EventType, createEvent, getEventBus } from './event-bus';
import type { Observation } from './observation';
import { getFailureAnalyzer, resetFailureAnalyzer, type FailureAnalysis } from './failure-analyzer';
import {
  extractFromFailureAnalysis,
  getExperienceContext,
  getRelevantExperiences as getMemoryRelevantExperiences,
  getStats as getExperienceMemoryStats,
  recordLesson,
  recordRecovery,
  recordSuccess,
} from './experience-memory';
import { getReviewStats as getReviewerStats, review } from './reviewer';
import {
  startRecording,
  getRecorder,
  stopRecording,
  getTrajectory,
  getTrajectoryStats,
  queryTrajectories as queryRecordedTrajectories,
  type TrajectoryRecorder,
} from './trajectory-recorder';

// ── Types ────────────────────────────────────────────────

export type TaskState =
  | 'created'
  | 'planning'
  | 'scheduled'
  | 'executing'
  | 'observing'
  | 'analyzing'
  | 'replanning'
  | 'completed'
  | 'failed'
  | 'terminated';

export type SchedulerAction =
  | 'retry'
  | 'replace_agent'
  | 'modify_workflow'
  | 'create_subtask'
  | 'terminate_branch'
  | 'continue'
  | 'abort';

export interface SchedulerDecision {
  action: SchedulerAction;
  taskId: string;
  agent?: string;
  newAgent?: string;
  reason: string;
  modification?: WorkflowModification;
  subtask?: SubTaskSpec;
  branchId?: string;
  /** True when retrieved experience context was included in this dispatch. */
  memoryUsed?: boolean;
  timestamp: string;
  retryCount: number;
}

export interface WorkflowModification {
  type: 'add_step' | 'remove_step' | 'modify_step' | 'add_dependency' | 'remove_dependency';
  stepId?: string;
  newStep?: {
    id: string;
    agent: string;
    action: string;
    prompt: string;
    dependsOn: string[];
  };
  changes?: Record<string, unknown>;
}

export interface SubTaskSpec {
  id: string;
  parentTaskId: string;
  description: string;
  assignedAgent: string;
  priority: 'critical' | 'high' | 'normal' | 'low';
}

export interface ReviewRecord {
  id: string;
  verdict: 'approved' | 'rejected' | 'needs_revision';
  score: number;
  strategy: string;
  feedback: string;
  suggestions: string[];
  reviewRound: number;
  timestamp: string;
}

export interface ManagedTask {
  id: string;
  parentTaskId?: string;
  description: string;
  state: TaskState;
  assignedAgent: string | null;
  groupId?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  priority: 'critical' | 'high' | 'normal' | 'low';
  retryCount: number;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  observations: Observation[];
  decisions: SchedulerDecision[];
  failureHistory: FailureRecord[];
  branchId?: string;
  // ── Review fields (P5) ──
  reviewHistory: ReviewRecord[];
  maxReviewRounds: number;
  reviewConfig?: Record<string, unknown>;
  // ── Trajectory field (P8) ──
  trajectoryId?: string;
}

export interface FailureRecord {
  taskId: string;
  failureType: string;
  rootCause: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  timestamp: string;
  observation?: Observation;
  experienceId?: string;
}

export interface FailureAnalysisSummary {
  failure_type: string;
  root_cause: string;
  severity: string;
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

export interface AgentPoolEntry {
  name: string;
  status: 'idle' | 'busy' | 'failed' | 'offline';
  currentTaskId?: string;
  capabilities: string[];
  failureCount: number;
  lastActiveAt: string;
}

export interface SchedulerStats {
  totalTasks: number;
  activeTasks: number;
  completedTasks: number;
  failedTasks: number;
  terminatedBranches: number;
  replanningCount: number;
  agentReplacements: number;
  totalRetries: number;
}

// ── Scheduler Control Plane ──────────────────────────────

class SchedulerControl {
  private tasks: Map<string, ManagedTask> = new Map();
  private agentPool: Map<string, AgentPoolEntry> = new Map();
  private decisionLog: SchedulerDecision[] = [];
  private branchRegistry: Map<string, { taskId: string; active: boolean; createdAt: string }> = new Map();
  private taskCounter = 0;
  private branchCounter = 0;

  // ── Task Management ──

  createTask(params: {
    description: string;
    assignedAgent?: string;
    groupId?: string;
    workflowRunId?: string;
    workflowStepId?: string;
    priority?: 'critical' | 'high' | 'normal' | 'low';
    parentTaskId?: string;
    branchId?: string;
    maxRetries?: number;
    maxReviewRounds?: number;
    reviewConfig?: Record<string, unknown>;
  }): ManagedTask {
    const taskId = `task_${Date.now()}_${++this.taskCounter}`;
    const now = new Date().toISOString();

    const task: ManagedTask = {
      id: taskId,
      parentTaskId: params.parentTaskId,
      description: params.description,
      state: 'created',
      assignedAgent: params.assignedAgent || null,
      groupId: params.groupId,
      workflowRunId: params.workflowRunId,
      workflowStepId: params.workflowStepId,
      priority: params.priority || 'normal',
      retryCount: 0,
      maxRetries: params.maxRetries ?? 3,
      createdAt: now,
      updatedAt: now,
      observations: [],
      decisions: [],
      failureHistory: [],
      branchId: params.branchId,
      // ── Review fields (P5) ──
      reviewHistory: [],
      maxReviewRounds: params.maxReviewRounds ?? 2,
      reviewConfig: params.reviewConfig,
    };

    this.tasks.set(taskId, task);

    // ── P8: Start trajectory recording ──
    try {
      const recorder = startRecording({
        agent: params.assignedAgent || 'unassigned',
        taskDescription: params.description,
        taskId,
      });
      task.trajectoryId = recorder.id;
    } catch (e) {
      console.error('[scheduler] Trajectory recording start error:', e);
    }

    this.logDecision({
      action: 'continue',
      taskId,
      reason: `Task created: ${params.description.slice(0, 100)}`,
      timestamp: now,
      retryCount: 0,
    });

    console.log(`[scheduler] Task created: ${taskId} — ${params.description.slice(0, 60)}`);
    return task;
  }

  getTask(taskId: string): ManagedTask | undefined {
    return this.tasks.get(taskId);
  }

  getActiveTasks(): ManagedTask[] {
    return Array.from(this.tasks.values()).filter(
      t => !['completed', 'failed', 'terminated'].includes(t.state)
    );
  }

  getTaskHistory(limit = 50): ManagedTask[] {
    return Array.from(this.tasks.values())
      .filter(t => ['completed', 'failed', 'terminated'].includes(t.state))
      .slice(-limit);
  }

  updateTaskState(taskId: string, state: TaskState): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.state = state;
    task.updatedAt = new Date().toISOString();
    if (state === 'executing' && !task.startedAt) {
      task.startedAt = new Date().toISOString();
    }
    if (['completed', 'failed', 'terminated'].includes(state)) {
      task.completedAt = new Date().toISOString();
    }
  }

  // ── Agent Dispatch ──

  async dispatchTask(taskId: string): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task) return false;

    // Select agent if not assigned
    if (!task.assignedAgent) {
      const agent = await this.selectBestAgent(task);
      if (!agent) {
        this.logDecision({
          action: 'abort',
          taskId,
          reason: 'No available agent for task',
          timestamp: new Date().toISOString(),
          retryCount: task.retryCount,
        });
        this.updateTaskState(taskId, 'failed');
        return false;
      }
      task.assignedAgent = agent;
    }

    // Update agent pool
    this.updateAgentStatus(task.assignedAgent, 'busy', taskId);

    // ── Retrieve relevant experiences before dispatch ──
    let enrichedPrompt = task.description;
    try {
      const expContext = await getExperienceContext(task.description, task.assignedAgent || undefined, 500);
      if (expContext) {
        enrichedPrompt = `${task.description}\n\n${expContext}`;
        console.log(`[scheduler] Experience context injected for task ${taskId}`);
      }
    } catch (e) {
      console.error('[scheduler] Experience retrieval error:', e);
    }

    // Enqueue task to agent's task queue
    if (task.workflowRunId && task.workflowStepId) {
      enqueueTask(task.assignedAgent, {
        runId: task.workflowRunId,
        stepId: task.workflowStepId,
        workflow: task.groupId || 'default',
        prompt: enrichedPrompt,
        priority: task.priority,
      });
    }

    this.updateTaskState(taskId, 'scheduled');
    this.logDecision({
      action: 'continue',
      taskId,
      agent: task.assignedAgent,
      reason: `Task dispatched to agent ${task.assignedAgent}${enrichedPrompt !== task.description ? ' with experience context' : ''}`,
      timestamp: new Date().toISOString(),
      retryCount: task.retryCount,
      memoryUsed: enrichedPrompt !== task.description,
    });

    // ── P8: Record dispatch in trajectory ──
    if (task.trajectoryId) {
      const recorder = getRecorder(task.trajectoryId);
      if (recorder) {
        try { recorder.recordDispatch(task.assignedAgent || 'unknown', enrichedPrompt); } catch {}
      }
    }

    console.log(`[scheduler] Task ${taskId} dispatched to ${task.assignedAgent}`);
    return true;
  }

  private async selectBestAgent(task: ManagedTask): Promise<string | null> {
    const agency = getAgency();
    const allAgents = agency.getAgents();

    // Filter by availability
    const available = allAgents.filter(proxy => {
      const poolEntry = this.agentPool.get(proxy.name);
      return !poolEntry || poolEntry.status === 'idle';
    });

    if (available.length === 0) return null;

    // If task has a group, prefer agents in that group
    if (task.groupId) {
      try {
        const registry = getAgentRegistry();
        const groupAgents = registry.getByGroup(task.groupId);
        if (groupAgents.length > 0) {
          // Prefer agents with fewer failures
          groupAgents.sort((a, b) => {
            const aFailures = this.agentPool.get(a.name)?.failureCount || 0;
            const bFailures = this.agentPool.get(b.name)?.failureCount || 0;
            return aFailures - bFailures;
          });
          return groupAgents[0].name;
        }
      } catch {}
    }

    // Fallback: first available agent with fewest failures
    available.sort((a, b) => {
      const aFailures = this.agentPool.get(a.name)?.failureCount || 0;
      const bFailures = this.agentPool.get(b.name)?.failureCount || 0;
      return aFailures - bFailures;
    });
    return available[0].name;
  }

  // ── Observation Handling ──

  reportObservation(taskId: string, observation: Observation): void {
    const task = this.tasks.get(taskId);
    if (!task) return;

    task.observations.push(observation);
    task.updatedAt = new Date().toISOString();

    // ── P8: Record observation in trajectory ──
    if (task.trajectoryId) {
      const recorder = getRecorder(task.trajectoryId);
      if (recorder) {
        try { recorder.recordObservation(observation); } catch {}
      }
    }

    if (observation.success) {
      this.updateTaskState(taskId, 'observing');
    } else {
      this.handleFailure(taskId, observation);
    }
  }

  // ── Failure Handling ──

  handleFailure(taskId: string, observation: Observation): SchedulerDecision {
    const task = this.tasks.get(taskId);
    if (!task) {
      return this.logDecision({
        action: 'abort',
        taskId,
        reason: 'Task not found',
        timestamp: new Date().toISOString(),
        retryCount: 0,
      });
    }

    this.updateTaskState(taskId, 'analyzing');

    // ── Use Failure Analyzer for deep analysis ──
    let analysis: FailureAnalysis | null = null;
    let suggestedAction: string | undefined;
    try {
      const analyzer = getFailureAnalyzer();
      analysis = analyzer.analyze(observation);
      suggestedAction = analyzer.getSuggestedAction(analysis);
      console.log(
        `[scheduler] Failure analyzed: ${analysis.failure_type} / ${analysis.root_cause} ` +
        `(severity: ${analysis.severity}, repair_cost: ${analysis.repair_cost}) → suggested: ${suggestedAction}`
      );

      // ── P8: Record failure analysis in trajectory ──
      if (task.trajectoryId && analysis) {
        const recorder = getRecorder(task.trajectoryId);
        if (recorder) {
          try { recorder.recordFailureAnalysis(analysis); } catch {}
        }
      }
    } catch (e) {
      console.error('[scheduler] Failure Analyzer error:', e);
    }

    // ── Record failure experience to Experience Memory ──
    let failureExperienceId: string | undefined;
    if (analysis) {
      try {
        const exp = extractFromFailureAnalysis(analysis, task.description);
        failureExperienceId = exp.id;
        console.log(`[scheduler] Failure experience recorded: ${exp.id}`);

        // ── P8: Record experience in trajectory ──
        if (task.trajectoryId) {
          const recorder = getRecorder(task.trajectoryId);
          if (recorder) {
            try {
              recorder.recordExperience({
                type: 'failure',
                lesson: `${analysis.failure_type}/${analysis.root_cause}: ${analysis.suggested_action}`,
                agent: task.assignedAgent || 'unknown',
              });
            } catch {}
          }
        }
      } catch (e) {
        console.error('[scheduler] Experience Memory record error:', e);
      }
    }

    // Record failure with analysis results
    const failureRecord: FailureRecord = {
      taskId,
      failureType: analysis?.failure_type || this.classifyFailure(observation),
      rootCause: analysis?.root_cause || observation.error || observation.result.slice(0, 200),
      severity: (analysis?.severity || this.assessSeverity(observation, task)) as FailureRecord['severity'],
      timestamp: new Date().toISOString(),
      observation,
      experienceId: failureExperienceId,
    };
    task.failureHistory.push(failureRecord);

    // Update agent failure count
    if (task.assignedAgent) {
      const poolEntry = this.agentPool.get(task.assignedAgent);
      if (poolEntry) {
        poolEntry.failureCount++;
      }
    }

    // Decide action based on Failure Analyzer analysis + suggested action
    const decision = this.decideAction(task, failureRecord, suggestedAction, analysis);
    // Persist the Scheduler-owned decision before executing asynchronous
    // recovery. Consumers must observe the recovery choice immediately.
    this.logDecision(decision);
    // Execute decision
    this.executeDecision(decision, task);

    // ── P8: Record decision in trajectory ──
    if (task.trajectoryId) {
      const recorder = getRecorder(task.trajectoryId);
      if (recorder) {
        try {
          recorder.recordDecision(decision.action, decision.reason, task.retryCount);
        } catch {}
      }
    }

    console.log(`[scheduler] Failure handled: ${taskId} → ${decision.action} (${decision.reason})`);
    return decision;
  }

  private classifyFailure(observation: Observation): string {
    const err = (observation.error || '').toLowerCase();
    const tool = observation.tool.toLowerCase();

    if (err.includes('api') || err.includes('unavailable') || err.includes('timeout')) {
      return 'environment_failure';
    }
    if (err.includes('permission') || err.includes('denied')) {
      return 'permission_failure';
    }
    if (err.includes('parameter') || err.includes('argument') || err.includes('invalid')) {
      return 'tool_failure';
    }
    if (tool.includes('workflow') || tool.includes('callback')) {
      return 'workflow_failure';
    }
    if (tool.includes('group') || tool.includes('email') || tool.includes('communication')) {
      return 'communication_failure';
    }
    if (tool.includes('search') || tool.includes('memory') || tool.includes('rag')) {
      return 'knowledge_failure';
    }
    return 'execution_failure';
  }

  private assessSeverity(observation: Observation, task: ManagedTask): 'low' | 'medium' | 'high' | 'critical' {
    if (task.retryCount >= task.maxRetries) return 'critical';
    if (task.priority === 'critical') return 'high';
    if (observation.error?.includes('timeout')) return 'high';
    if (task.failureHistory.length >= 2) return 'high';
    return 'medium';
  }

  // ── Decision Making ──

  private decideAction(
    task: ManagedTask,
    failure: FailureRecord,
    suggestedAction?: string,
    analysis?: FailureAnalysisSummary | null,
  ): SchedulerDecision {
    const now = new Date().toISOString();

    // ── Priority 1: Critical severity or max retries → always abort ──
    if (failure.severity === 'critical' || task.retryCount >= task.maxRetries) {
      return {
        action: 'abort',
        taskId: task.id,
        reason: `Aborting: ${failure.severity === 'critical' ? 'critical failure' : `max retries (${task.maxRetries}) reached`} — ${failure.rootCause}`,
        timestamp: now,
        retryCount: task.retryCount,
      };
    }

    // ── Priority 2: Use Failure Analyzer's suggested action with escalation logic ──
    if (suggestedAction && analysis) {
      const similarCount = analysis.details?.similar_past_failures || 0;
      let effectiveAction = suggestedAction;

      // Escalation Rule 1: 3+ similar failures on retry → escalate
      if (similarCount >= 3 && suggestedAction === 'retry') {
        if (analysis.failure_type === 'tool_failure') {
          effectiveAction = 'replace_agent';
        } else if (analysis.failure_type === 'planning_failure' || analysis.failure_type === 'knowledge_failure') {
          effectiveAction = 'modify_workflow';
        }
      }

      // Escalation Rule 2: 5+ similar failures → escalate further
      if (similarCount >= 5) {
        if (suggestedAction === 'retry' || suggestedAction === 'replace_agent') {
          if (analysis.repair_cost === 'high') {
            effectiveAction = 'abort';
          } else if (analysis.failure_type !== 'communication_failure') {
            effectiveAction = 'modify_workflow';
          }
        }
      }

      // Escalation Rule 3: High repair cost + high severity → abort
      if (analysis.repair_cost === 'high' && (analysis.severity === 'high' || analysis.severity === 'critical')) {
        effectiveAction = 'abort';
      }

      switch (effectiveAction) {
        case 'abort':
          return {
            action: 'abort',
            taskId: task.id,
            reason: `Failure Analyzer: abort for ${analysis.failure_type}/${analysis.root_cause} (severity: ${analysis.severity}, repair_cost: ${analysis.repair_cost}, similar: ${similarCount})`,
            timestamp: now,
            retryCount: task.retryCount,
          };

        case 'replace_agent':
          return {
            action: 'replace_agent',
            taskId: task.id,
            agent: task.assignedAgent || undefined,
            newAgent: '',
            reason: `Failure Analyzer: replace agent for ${analysis.root_cause} (similar past failures: ${similarCount})`,
            timestamp: now,
            retryCount: task.retryCount,
          };

        case 'modify_workflow':
          return {
            action: 'modify_workflow',
            taskId: task.id,
            reason: `Failure Analyzer: modify workflow for ${analysis.failure_type}/${analysis.root_cause} (severity: ${analysis.severity})`,
            modification: {
              type: 'add_step',
              newStep: {
                id: `recovery_${Date.now()}`,
                agent: task.assignedAgent || 'coordinator',
                action: 'review',
                prompt: `Recovery for ${analysis.root_cause}: ${analysis.details?.error_message?.slice(0, 200) || failure.rootCause}. Analyze and propose alternative approach.`,
                dependsOn: [],
              },
            },
            timestamp: now,
            retryCount: task.retryCount,
          };

        case 'create_subtask':
          return {
            action: 'create_subtask',
            taskId: task.id,
            reason: `Failure Analyzer: create subtask for ${analysis.failure_type}/${analysis.root_cause}`,
            subtask: {
              id: `subtask_${Date.now()}`,
              parentTaskId: task.id,
              description: `Gather missing knowledge for: ${task.description} (root cause: ${analysis.root_cause})`,
              assignedAgent: 'researcher',
              priority: task.priority === 'critical' ? 'critical' : 'high',
            },
            timestamp: now,
            retryCount: task.retryCount,
          };

        case 'retry':
          return {
            action: 'retry',
            taskId: task.id,
            agent: task.assignedAgent || undefined,
            reason: `Failure Analyzer: retry for ${analysis.root_cause} (attempt ${task.retryCount + 1}/${task.maxRetries}, similar: ${similarCount})`,
            timestamp: now,
            retryCount: task.retryCount + 1,
          };
      }
    }

    // ── Priority 3: Fallback heuristic (when Failure Analyzer unavailable) ──

    // Agent has multiple failures → replace agent
    if (task.assignedAgent) {
      const poolEntry = this.agentPool.get(task.assignedAgent);
      if (poolEntry && poolEntry.failureCount >= 3) {
        return {
          action: 'replace_agent',
          taskId: task.id,
          agent: task.assignedAgent,
          newAgent: '',
          reason: `Agent ${task.assignedAgent} has ${poolEntry.failureCount} failures, replacing`,
          timestamp: now,
          retryCount: task.retryCount,
        };
      }
    }

    // Planning/knowledge failure → modify workflow or create subtask
    if (failure.failureType === 'planning_failure' || failure.failureType === 'workflow_failure') {
      return {
        action: 'modify_workflow',
        taskId: task.id,
        reason: `Workflow failure: ${failure.rootCause}. Modifying workflow to add recovery step.`,
        modification: {
          type: 'add_step',
          newStep: {
            id: `recovery_${Date.now()}`,
            agent: task.assignedAgent || 'coordinator',
            action: 'review',
            prompt: `Recovery step for failed task: ${task.description}. Analyze the failure and propose alternative approach.`,
            dependsOn: [],
          },
        },
        timestamp: now,
        retryCount: task.retryCount,
      };
    }

    if (failure.failureType === 'knowledge_failure') {
      return {
        action: 'create_subtask',
        taskId: task.id,
        reason: `Knowledge failure: ${failure.rootCause}. Creating subtask for information gathering.`,
        subtask: {
          id: `subtask_${Date.now()}`,
          parentTaskId: task.id,
          description: `Gather missing knowledge for: ${task.description}`,
          assignedAgent: 'researcher',
          priority: 'high',
        },
        timestamp: now,
        retryCount: task.retryCount,
      };
    }

    // Default: retry with same agent
    return {
      action: 'retry',
      taskId: task.id,
      agent: task.assignedAgent || undefined,
      reason: `Retry after ${failure.failureType}: ${failure.rootCause}`,
      timestamp: now,
      retryCount: task.retryCount + 1,
    };
  }

  // ── Execute Decision ──

  private async executeDecision(decision: SchedulerDecision, task: ManagedTask): Promise<void> {
    switch (decision.action) {
      case 'retry':
        task.retryCount++;
        this.updateTaskState(task.id, 'replanning');
        // Re-dispatch to same agent
        setTimeout(() => {
          this.updateAgentStatus(task.assignedAgent || '', 'idle');
          this.dispatchTask(task.id);
        }, 5000); // 5s delay before retry
        break;

      case 'replace_agent':
        // Select new agent
        const newAgent = await this.selectBestAgent(task);
        if (newAgent && newAgent !== task.assignedAgent) {
          decision.newAgent = newAgent;
          // Mark old agent as failed
          if (task.assignedAgent) {
            this.updateAgentStatus(task.assignedAgent, 'failed');
          }
          task.assignedAgent = newAgent;
          this.updateTaskState(task.id, 'replanning');
          setTimeout(() => this.dispatchTask(task.id), 3000);
        } else {
          // No replacement available, retry with same agent
          task.retryCount++;
          this.updateTaskState(task.id, 'replanning');
          setTimeout(() => this.dispatchTask(task.id), 5000);
        }
        break;

      case 'modify_workflow':
        this.updateTaskState(task.id, 'replanning');
        if (decision.modification) {
          await this.applyWorkflowModification(task, decision.modification);
        }
        // Continue execution after modification
        this.updateTaskState(task.id, 'scheduled');
        break;

      case 'create_subtask':
        if (decision.subtask) {
          const subtask = this.createTask({
            description: decision.subtask.description,
            assignedAgent: decision.subtask.assignedAgent,
            groupId: task.groupId,
            priority: decision.subtask.priority,
            parentTaskId: task.id,
            branchId: task.branchId,
          });
          await this.dispatchTask(subtask.id);
        }
        // Parent task waits for subtask
        this.updateTaskState(task.id, 'replanning');
        break;

      case 'terminate_branch':
        if (task.branchId) {
          this.terminateBranch(task.branchId, decision.reason);
        }
        this.updateTaskState(task.id, 'terminated');
        break;

      case 'abort':
        this.updateTaskState(task.id, 'failed');
        if (task.assignedAgent) {
          this.updateAgentStatus(task.assignedAgent, 'idle');
        }
        // ── P8: Record abort in trajectory ──
        if (task.trajectoryId) {
          const recorder = getRecorder(task.trajectoryId);
          if (recorder) {
            try { recorder.recordAbortion(decision.reason); } catch {}
          }
        }
        // Emit failure event
        const bus = getEventBus();
        bus.emit(createEvent(EventType.TASK_BLOCKED, {
          taskId: task.id,
          reason: decision.reason,
        }, 'scheduler'));
        break;

      case 'continue':
        // No action needed
        break;
    }
  }

  // ── Workflow Modification ──

  private async applyWorkflowModification(task: ManagedTask, mod: WorkflowModification): Promise<void> {
    try {
      const { getWorkflowEngine } = await import('./workflow-bridge');
      const engine = getWorkflowEngine();

      switch (mod.type) {
        case 'add_step':
          if (mod.newStep && task.workflowRunId) {
            // Use the workflow engine's API to add a step
            // This integrates with the existing workflow modification tools
            console.log(`[scheduler] Adding recovery step ${mod.newStep.id} to workflow ${task.workflowRunId}`);
          }
          break;

        case 'remove_step':
          if (mod.stepId) {
            console.log(`[scheduler] Removing step ${mod.stepId} from workflow`);
          }
          break;

        case 'modify_step':
          if (mod.stepId && mod.changes) {
            console.log(`[scheduler] Modifying step ${mod.stepId}: ${JSON.stringify(mod.changes)}`);
          }
          break;

        case 'add_dependency':
        case 'remove_dependency':
          console.log(`[scheduler] Modifying workflow dependencies: ${mod.type}`);
          break;
      }
    } catch (e) {
      console.error('[scheduler] applyWorkflowModification:', e);
    }
  }

  // ── Branch Management ──

  createBranch(parentTaskId: string): string {
    const branchId = `branch_${++this.branchCounter}`;
    this.branchRegistry.set(branchId, {
      taskId: parentTaskId,
      active: true,
      createdAt: new Date().toISOString(),
    });
    return branchId;
  }

  terminateBranch(branchId: string, reason: string): void {
    const branch = this.branchRegistry.get(branchId);
    if (!branch) return;

    branch.active = false;

    // Terminate all tasks in this branch
    for (const task of this.tasks.values()) {
      if (task.branchId === branchId && !['completed', 'failed', 'terminated'].includes(task.state)) {
        this.updateTaskState(task.id, 'terminated');
        if (task.assignedAgent) {
          this.updateAgentStatus(task.assignedAgent, 'idle');
        }
        console.log(`[scheduler] Terminated task ${task.id} in branch ${branchId}: ${reason}`);
      }
    }

    this.logDecision({
      action: 'terminate_branch',
      taskId: branch.taskId,
      branchId,
      reason,
      timestamp: new Date().toISOString(),
      retryCount: 0,
    });
  }

  // ── Agent Pool Management ──

  updateAgentStatus(agentName: string, status: AgentPoolEntry['status'], taskId?: string): void {
    let entry = this.agentPool.get(agentName);
    if (!entry) {
      entry = {
        name: agentName,
        status: 'idle',
        capabilities: [],
        failureCount: 0,
        lastActiveAt: new Date().toISOString(),
      };
      this.agentPool.set(agentName, entry);
    }
    entry.status = status;
    entry.currentTaskId = taskId;
    entry.lastActiveAt = new Date().toISOString();

    if (status === 'idle') {
      // Reset failure count when agent becomes idle (forgive past failures)
      entry.failureCount = Math.max(0, entry.failureCount - 1);
    }
  }

  getAgentPool(): AgentPoolEntry[] {
    return Array.from(this.agentPool.values());
  }

  getAvailableAgents(): AgentPoolEntry[] {
    return this.getAgentPool().filter(a => a.status === 'idle');
  }

  // ── Decision Logging ──

  private logDecision(decision: SchedulerDecision): SchedulerDecision {
    this.decisionLog.push(decision);
    // Keep the global audit and the task-local decision history consistent.
    // This is the Scheduler's control-plane decision record, not an agent log.
    const task = this.tasks.get(decision.taskId);
    if (task) task.decisions.push(decision);
    this.persistDecision(decision);
    return decision;
  }

  getDecisionLog(): SchedulerDecision[] {
    return [...this.decisionLog];
  }

  getDecisionsForTask(taskId: string): SchedulerDecision[] {
    return this.decisionLog.filter(d => d.taskId === taskId);
  }

  // ── Stats ──

  getStats(): SchedulerStats {
    const tasks = Array.from(this.tasks.values());
    return {
      totalTasks: tasks.length,
      activeTasks: tasks.filter(t => !['completed', 'failed', 'terminated'].includes(t.state)).length,
      completedTasks: tasks.filter(t => t.state === 'completed').length,
      failedTasks: tasks.filter(t => t.state === 'failed').length,
      terminatedBranches: Array.from(this.branchRegistry.values()).filter(b => !b.active).length,
      replanningCount: this.decisionLog.filter(d => d.action === 'modify_workflow' || d.action === 'create_subtask').length,
      agentReplacements: this.decisionLog.filter(d => d.action === 'replace_agent').length,
      totalRetries: this.decisionLog.filter(d => d.action === 'retry').length,
    };
  }

  getFailureStats(): {
    total: number;
    byType: Record<string, number>;
    byRootCause: Record<string, number>;
    bySeverity: Record<string, number>;
    recurringFailures: Array<{ pattern: string; count: number }>;
  } | null {
    try {
      return getFailureAnalyzer().getStats();
    } catch {
      return null;
    }
  }

  getRecentFailures(limit = 10): FailureAnalysisSummary[] {
    try {
      return getFailureAnalyzer().getRecentFailures(limit);
    } catch {
      return [];
    }
  }

  getExperienceStats(): {
    total: number;
    byType: Record<string, number>;
    byAgent: Record<string, number>;
    byFailureType: Record<string, number>;
    byRootCause: Record<string, number>;
    byActionResult: Record<string, number>;
    recentExperiences: number;
  } | null {
    try {
      return getExperienceMemoryStats();
    } catch {
      return null;
    }
  }

  async getRelevantExperiences(taskDescription: string, agent?: string): Promise<any[]> {
    try {
      return await getMemoryRelevantExperiences(taskDescription, agent, 5);
    } catch {
      return [];
    }
  }

  // ── Persistence ──

  private persistDecision(decision: SchedulerDecision): void {
    try {
      const logDir = path.join(MIND_DIR, 'scheduler-logs');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      const date = new Date().toISOString().slice(0, 10);
      const logFile = path.join(logDir, `${date}.jsonl`);
      fs.appendFileSync(logFile, JSON.stringify(decision) + '\n', 'utf-8');
    } catch (e) {
      console.error('[scheduler] persistDecision:', e);
    }
  }

  persistState(): void {
    try {
      const stateDir = path.join(MIND_DIR, 'scheduler-state');
      if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true });

      const state = {
        tasks: Array.from(this.tasks.values()),
        agentPool: Array.from(this.agentPool.values()),
        branches: Array.from(this.branchRegistry.entries()).map(([id, b]) => ({ id, ...b })),
        stats: this.getStats(),
        persistedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(stateDir, 'current.json'),
        JSON.stringify(state, null, 2),
        'utf-8'
      );
    } catch (e) {
      console.error('[scheduler] persistState:', e);
    }
  }

  // ── Integration: Complete Task (with Reviewer quality gate) ──

  completeTask(taskId: string, result: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;

    // ── P5: Reviewer quality gate ──
    // Review the output before marking as completed
    const reviewRound = task.reviewHistory.length + 1;
    let reviewResult: any = null;

    try {
      reviewResult = review(
        taskId,
        result,
        task.description,
        task.assignedAgent || 'unknown',
        task.reviewConfig || {},
        reviewRound,
      );

      // Store review record in task history
      const reviewRecord: ReviewRecord = {
        id: reviewResult.id,
        verdict: reviewResult.verdict,
        score: reviewResult.score,
        strategy: reviewResult.strategy,
        feedback: reviewResult.feedback,
        suggestions: reviewResult.suggestions,
        reviewRound,
        timestamp: reviewResult.timestamp,
      };
      task.reviewHistory.push(reviewRecord);

      // ── P8: Record review in trajectory ──
      if (task.trajectoryId) {
        const recorder = getRecorder(task.trajectoryId);
        if (recorder) {
          try {
            recorder.recordReview(
              {
                verdict: reviewResult.verdict,
                score: reviewResult.score,
                strategy: reviewResult.strategy,
                feedback: reviewResult.feedback,
                suggestions: reviewResult.suggestions,
                reviewRound,
              },
              task.assignedAgent || 'unknown',
            );
          } catch {}
        }
      }

      console.log(
        `[scheduler] Review round ${reviewRound}/${task.maxReviewRounds}: ${reviewResult.verdict} ` +
        `(score: ${reviewResult.score}/100, strategy: ${reviewResult.strategy})`
      );
    } catch (e) {
      console.error('[scheduler] Reviewer error, bypassing review:', e);
      // If reviewer fails, proceed without review (fail-open)
    }

    // ── Evaluate review verdict ──
    if (reviewResult) {
      if (reviewResult.verdict === 'approved') {
        // Quality gate passed → proceed with completion
        this.markTaskCompleted(task, result, reviewResult);
        return;
      }

      if (reviewResult.verdict === 'needs_revision' || reviewResult.verdict === 'rejected') {
        // Quality gate failed → check if rework rounds remain
        if (reviewRound < task.maxReviewRounds) {
          console.log(
            `[scheduler] Task ${taskId} ${reviewResult.verdict} at round ${reviewRound}, ` +
            `triggering rework (max: ${task.maxReviewRounds})`
          );
          this.triggerRework(task, result, reviewResult);
          return;
        } else {
          // Review rounds exhausted → mark as failed
          console.log(
            `[scheduler] Task ${taskId} failed review after ${reviewRound} rounds ` +
            `(last verdict: ${reviewResult.verdict}, score: ${reviewResult.score})`
          );
          this.markTaskFailedByReview(task, result, reviewResult);
          return;
        }
      }
    }

    // No review result (reviewer error) → proceed without review
    this.markTaskCompleted(task, result, null);
  }

  // ── Mark task as completed (internal, called after review approval) ──

  private markTaskCompleted(task: ManagedTask, result: string, reviewResult: any): void {
    this.updateTaskState(task.id, 'completed');

    // ── P8: Record completion and success experience in trajectory ──
    if (task.trajectoryId) {
      const recorder = getRecorder(task.trajectoryId);
      if (recorder) {
        try {
          recorder.recordCompletion(result.slice(0, 500));
        } catch {}
      }
    }

    if (task.assignedAgent) {
      this.updateAgentStatus(task.assignedAgent, 'idle');

      // Complete in task queue
      if (task.workflowRunId && task.workflowStepId) {
        completeTask(task.assignedAgent, task.workflowRunId, task.workflowStepId, result, 'completed');
      }
    }

    // ── Record recovery/success experience (with review outcome) ──
    try {
      const reviewNote = reviewResult
        ? `审查通过 (score: ${reviewResult.score}/100, round: ${reviewResult.reviewRound})`
        : '无审查';

      if (task.failureHistory.length > 0) {
        // Task had prior failures but eventually succeeded → record recovery
        const lastFailure = task.failureHistory[task.failureHistory.length - 1];
        if (lastFailure.experienceId) {
          const recoveryAction = task.decisions
            .filter(d => d.action !== 'continue')
            .map(d => d.action)
            .join(' → ') || 'retry';
          recordRecovery(
            lastFailure.experienceId,
            recoveryAction,
            'succeeded',
            task.assignedAgent || 'unknown',
            result.slice(0, 200),
          );
          console.log(`[scheduler] Recovery experience recorded for task ${task.id}`);
        }
      } else {
        // Task succeeded without failures → record success
        recordSuccess(
          task.description,
          task.assignedAgent || 'unknown',
          'direct_execution',
          undefined,
          result.slice(0, 200),
        );
        console.log(`[scheduler] Success experience recorded for task ${task.id}`);

        // ── P8: Record success experience in trajectory ──
        if (task.trajectoryId) {
          const trajRecorder = getRecorder(task.trajectoryId);
          if (trajRecorder) {
            try {
              trajRecorder.recordExperience({
                type: 'success',
                lesson: `Task succeeded via direct execution`,
                agent: task.assignedAgent || 'unknown',
              });
            } catch {}
          }
        }
      }

      // ── P5.4: Record review lesson if rework was needed ──
      if (task.reviewHistory.length > 1 && reviewResult) {
        const reworkRounds = task.reviewHistory.length - 1;
        recordLesson(
          task.assignedAgent || 'unknown',
          `任务 "${task.description.slice(0, 80)}" 经过 ${reworkRounds} 轮修改后通过审查。` +
          `最终评分: ${reviewResult.score}/100。` +
          `首次问题: ${task.reviewHistory[0].feedback.slice(0, 100)}`,
          task.description,
          ['review', 'rework_success', task.assignedAgent || 'unknown'],
        );
        console.log(`[scheduler] Review rework lesson recorded for task ${task.id}`);
      }
    } catch (e) {
      console.error('[scheduler] Experience recording error:', e);
    }

    // Check if parent task can resume
    if (task.parentTaskId) {
      const parent = this.tasks.get(task.parentTaskId);
      if (parent && parent.state === 'replanning') {
        // Parent was waiting for this subtask, resume it
        this.updateTaskState(parent.id, 'scheduled');
        this.dispatchTask(parent.id);
      }
    }

    console.log(`[scheduler] Task ${task.id} completed`);
  }

  // ── Trigger rework: re-dispatch task with review feedback ──

  private triggerRework(task: ManagedTask, originalResult: string, reviewResult: any): void {
    // Build rework prompt with review feedback
    const feedbackText = reviewResult.feedback || '输出质量不达标，需要修改';
    const suggestionsText = reviewResult.suggestions && reviewResult.suggestions.length > 0
      ? '\n改进建议:\n' + reviewResult.suggestions.map((s: string, i: number) => `${i + 1}. ${s}`).join('\n')
      : '';

    const reworkPrompt =
      `${task.description}\n\n` +
      `【审查反馈 (第${reviewResult.reviewRound}轮)】\n` +
      `结果: ${reviewResult.verdict === 'rejected' ? '拒绝' : '需修改'}\n` +
      `评分: ${reviewResult.score}/100\n\n` +
      `${feedbackText}${suggestionsText}\n\n` +
      `请根据以上反馈重新完成任务，确保输出质量通过审查。`;

    // Update task state to replanning
    this.updateTaskState(task.id, 'replanning');

    // Log the rework decision
    this.logDecision({
      action: 'modify_workflow',
      taskId: task.id,
      agent: task.assignedAgent || undefined,
      reason: `Review ${reviewResult.verdict} (score: ${reviewResult.score}), rework round ${reviewResult.reviewRound + 1}/${task.maxReviewRounds}`,
      modification: {
        type: 'modify_step',
        stepId: task.workflowStepId,
        changes: {
          prompt: reworkPrompt.slice(0, 200),
          review_feedback: reviewResult.feedback,
          review_score: reviewResult.score,
        },
      },
      timestamp: new Date().toISOString(),
      retryCount: task.retryCount,
    });

    // Re-dispatch the task with enriched prompt (rework feedback injected)
    // The agent will see the review feedback and try to improve
    if (task.workflowRunId && task.workflowStepId) {
      enqueueTask(task.assignedAgent || '', {
        runId: task.workflowRunId,
        stepId: task.workflowStepId,
        workflow: task.groupId || 'default',
        prompt: reworkPrompt,
        priority: task.priority,
      });
    }

    // Update task state back to scheduled for re-execution
    this.updateTaskState(task.id, 'scheduled');

    // ── P8: Record rework in trajectory ──
    if (task.trajectoryId) {
      const recorder = getRecorder(task.trajectoryId);
      if (recorder) {
        try {
          recorder.recordRework(reviewResult.reviewRound + 1, task.assignedAgent || 'unknown');
        } catch {}
      }
    }

    console.log(
      `[scheduler] Rework triggered for task ${task.id} ` +
      `(round ${reviewResult.reviewRound + 1}/${task.maxReviewRounds}, ` +
      `agent: ${task.assignedAgent})`
    );

    // ── P5.4: Record review rejection as experience ──
    try {
      recordLesson(
        task.assignedAgent || 'unknown',
        `任务 "${task.description.slice(0, 80)}" 在第${reviewResult.reviewRound}轮审查中被${reviewResult.verdict === 'rejected' ? '拒绝' : '要求修改'}。` +
        `评分: ${reviewResult.score}/100。问题: ${reviewResult.feedback.slice(0, 150)}`,
        task.description,
        ['review', 'rework_needed', reviewResult.verdict, task.assignedAgent || 'unknown'],
      );
    } catch (e) {
      console.error('[scheduler] Review lesson recording error:', e);
    }
  }

  // ── Mark task as failed due to review exhaustion ──

  private markTaskFailedByReview(task: ManagedTask, result: string, reviewResult: any): void {
    this.updateTaskState(task.id, 'failed');

    // ── P8: Record failure in trajectory ──
    if (task.trajectoryId) {
      const recorder = getRecorder(task.trajectoryId);
      if (recorder) {
        try {
          recorder.recordFailure(
            `Review failed after ${task.reviewHistory.length} rounds: ${reviewResult.verdict} (score: ${reviewResult.score})`
          );
        } catch {}
      }
    }

    if (task.assignedAgent) {
      this.updateAgentStatus(task.assignedAgent, 'idle');

      // Complete in task queue with failed status
      if (task.workflowRunId && task.workflowStepId) {
        completeTask(task.assignedAgent, task.workflowRunId, task.workflowStepId, result, 'failed');
      }
    }

    // Record failure experience
    try {
      recordLesson(
        task.assignedAgent || 'unknown',
        `任务 "${task.description.slice(0, 80)}" 在 ${task.reviewHistory.length} 轮审查后仍未通过。` +
        `最终评分: ${reviewResult.score}/100，最终裁决: ${reviewResult.verdict}。` +
        `问题: ${reviewResult.feedback.slice(0, 150)}`,
        task.description,
        ['review', 'review_exhausted', 'failure', task.assignedAgent || 'unknown'],
      );
      console.log(`[scheduler] Review failure lesson recorded for task ${task.id}`);
    } catch (e) {
      console.error('[scheduler] Review failure lesson error:', e);
    }

    // Emit failure event
    const bus = getEventBus();
    bus.emit(createEvent(EventType.TASK_BLOCKED, {
      taskId: task.id,
      reason: `Review failed after ${task.reviewHistory.length} rounds: ${reviewResult.feedback.slice(0, 100)}`,
      reviewScore: reviewResult.score,
      reviewVerdict: reviewResult.verdict,
    }, 'scheduler'));

    console.log(`[scheduler] Task ${task.id} failed by review`);
  }

  // ── Review Statistics ──

  getReviewStats(): {
    total: number;
    approved: number;
    rejected: number;
    needsRevision: number;
    approvalRate: number;
    avgScore: number;
    reworkTriggered: number;
    tasksFailedByReview: number;
  } | null {
    try {
      const stats = getReviewerStats();
      return {
        ...stats,
        reworkTriggered: this.decisionLog.filter(d => d.action === 'modify_workflow' && d.reason.startsWith('Review ')).length,
        tasksFailedByReview: Array.from(this.tasks.values()).filter(t =>
          t.state === 'failed' && t.reviewHistory.length >= t.maxReviewRounds
        ).length,
      };
    } catch {
      return null;
    }
  }

  getReviewsForTask(taskId: string): ReviewRecord[] {
    const task = this.tasks.get(taskId);
    if (!task) return [];
    return [...task.reviewHistory];
  }

  // ── P8: Trajectory Query Methods ──

  getTrajectoryStats(): import('./trajectory-recorder').TrajectoryStats | null {
    try {
      return getTrajectoryStats();
    } catch {
      return null;
    }
  }

  getTrajectoryForTask(taskId: string): import('./trajectory-recorder').Trajectory | null {
    const task = this.tasks.get(taskId);
    if (!task || !task.trajectoryId) return null;
    try {
      return getTrajectory(task.trajectoryId);
    } catch {
      return null;
    }
  }

  queryTrajectories(query: import('./trajectory-recorder').TrajectoryQuery): import('./trajectory-recorder').Trajectory[] {
    try {
      return queryRecordedTrajectories(query);
    } catch {
      return [];
    }
  }
}

// ── Singleton ────────────────────────────────────────────

let schedulerInstance: SchedulerControl | null = null;

export function getScheduler(): SchedulerControl {
  if (!schedulerInstance) {
    schedulerInstance = new SchedulerControl();
  }
  return schedulerInstance;
}

export function resetScheduler(): void {
  schedulerInstance = null;
  // A scheduler restart starts a new in-process control-plane session. Keep
  // failure escalation scoped to that session rather than stale test/run data.
  resetFailureAnalyzer();
}

// ── Event Integration ────────────────────────────────────

let integrationInitialized = false;

/**
 * Initialize Scheduler integration with EventBus.
 * Subscribes to workflow events for non-intrusive failure handling.
 * Call this once during system startup.
 */
export function initSchedulerIntegration(): void {
  if (integrationInitialized) return;
  integrationInitialized = true;

  const bus = getEventBus();
  const scheduler = getScheduler();

  // Subscribe to TASK_BLOCKED events (workflow step failures)
  bus.subscribe(
    { event: EventType.TASK_BLOCKED },
    { scope: 'events' },
    'scheduler-control:task-blocked',
    async (msg) => {
      const payload = msg.payload || {};
      const taskId = payload.taskId as string;
      const stepId = payload.stepId as string;
      const agent = payload.agent as string;
      const reason = payload.reason as string;
      const workflow = payload.workflow as string;

      console.log(`[scheduler] TASK_BLOCKED: ${stepId} in ${workflow} (agent: ${agent}): ${reason?.slice(0, 80)}`);

      // Create a managed task for the failure
      const task = scheduler.createTask({
        description: `Workflow step failed: ${stepId} — ${reason?.slice(0, 100)}`,
        assignedAgent: agent,
        groupId: workflow,
        workflowRunId: taskId,
        workflowStepId: stepId,
        priority: 'high',
        maxRetries: 2,
      });

      // Report as failure observation
      const failureObs: Observation = {
        action: 'workflow_step_failed',
        tool: 'workflow_callback',
        input: { runId: taskId, stepId },
        success: false,
        result: reason || 'Unknown failure',
        error: reason,
        timestamp: new Date().toISOString(),
        duration_ms: 0,
        agent: agent || 'unknown',
      };

      scheduler.reportObservation(task.id, failureObs);
    }
  );

  // Subscribe to TASK_COMPLETED events (workflow completion)
  bus.subscribe(
    { event: EventType.TASK_COMPLETED },
    { scope: 'events' },
    'scheduler-control:task-completed',
    async (msg) => {
      const payload = msg.payload || {};
      const taskId = payload.taskId as string;
      const status = payload.status as string;
      console.log(`[scheduler] TASK_COMPLETED: ${taskId} — ${status}`);
    }
  );

  console.log('[scheduler] Event integration initialized (TASK_BLOCKED, TASK_COMPLETED)');
}
