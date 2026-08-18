/**
 * MAS Benchmark Platform — Workflow Trajectory Logger
 * Records DAG execution process, including node status transitions,
 * failures, retries, and recovery.
 *
 * Node status transitions:
 *   pending → in_progress → waiting → completed / failed
 *   (failed nodes may be retried: failed → pending → in_progress → completed)
 */

import type { WorkflowTrace, WorkflowNode, WorkflowEdge } from '../types';
import { writeFileSync } from 'fs';

/**
 * Internal mutable state for tracking an in-progress workflow.
 * Kept separate from the immutable WorkflowTrace that is produced on
 * finalization.
 */
interface WorkflowInternalState {
  /** Deep-copied node list (mutated as the workflow progresses). */
  nodes: WorkflowNode[];
  /** Deep-copied edge list. */
  edges: WorkflowEdge[];
  /** Quick lookup from node ID to node object. */
  nodeMap: Map<string, WorkflowNode>;
  /** Set of node IDs that have experienced at least one failure. */
  nodeFailures: Set<string>;
  /** Whether the workflow has had any failure (even if recovered). */
  hadFailure: boolean;
  /** Whether the workflow recovered from a failure (a failed node was
   *  retried and eventually completed). */
  recovered: boolean;
  /** Failure reasons keyed by node ID. */
  failureReasons: Map<string, string[]>;
  /** Execution order tracked as nodes complete. */
  internalExecutionOrder: string[];
  /** Total retries across all nodes. */
  retryCount: number;
}

/** Metadata persisted after finalization, used for statistics. */
interface WorkflowMeta {
  hadFailure: boolean;
  recovered: boolean;
}

export class WorkflowLogger {
  private traces: WorkflowTrace[] = [];
  private workflowStates: Map<string, WorkflowInternalState> = new Map();
  private workflowMeta: Map<string, WorkflowMeta> = new Map();

  /**
   * Start tracking a workflow.
   * The provided nodes and edges are deep-copied so the caller's originals
   * are not mutated.
   */
  startWorkflow(workflowId: string, nodes: WorkflowNode[], edges: WorkflowEdge[]): void {
    // Deep-copy nodes (all fields are primitives, so shallow copy per node suffices)
    const copiedNodes: WorkflowNode[] = nodes.map((n) => ({ ...n }));
    const copiedEdges: WorkflowEdge[] = edges.map((e) => ({ ...e }));

    const nodeMap = new Map<string, WorkflowNode>();
    for (const node of copiedNodes) {
      nodeMap.set(node.id, node);
    }

    const state: WorkflowInternalState = {
      nodes: copiedNodes,
      edges: copiedEdges,
      nodeMap,
      nodeFailures: new Set(),
      hadFailure: false,
      recovered: false,
      failureReasons: new Map(),
      internalExecutionOrder: [],
      retryCount: 0,
    };

    this.workflowStates.set(workflowId, state);
    this.workflowMeta.set(workflowId, { hadFailure: false, recovered: false });
  }

  /**
   * Update a node's status.
   *
   * Valid statuses: 'pending' | 'in_progress' | 'waiting' | 'completed' | 'failed' | 'skipped'
   * If the node previously failed and is now marked 'completed', the workflow
   * is flagged as having recovered.
   */
  updateNode(workflowId: string, nodeId: string, status: string, durationMs?: number): void {
    const state = this.workflowStates.get(workflowId);
    if (!state) return;

    const node = state.nodeMap.get(nodeId);
    if (!node) return;

    node.status = status as WorkflowNode['status'];

    if (durationMs !== undefined) {
      node.duration_ms = durationMs;
    }

    // Track execution order as nodes complete
    if (status === 'completed' && !state.internalExecutionOrder.includes(nodeId)) {
      state.internalExecutionOrder.push(nodeId);
    }

    // Detect recovery: a node that previously failed is now completed
    if (status === 'completed' && state.nodeFailures.has(nodeId)) {
      state.recovered = true;
      this.workflowMeta.set(workflowId, {
        hadFailure: state.hadFailure,
        recovered: true,
      });
    }
  }

  /**
   * Record a node failure.
   * Sets the node's status to 'failed', stores the reason, and marks the
   * workflow as having experienced a failure.
   */
  recordFailure(workflowId: string, nodeId: string, reason: string): void {
    const state = this.workflowStates.get(workflowId);
    if (!state) return;

    const node = state.nodeMap.get(nodeId);
    if (node) {
      node.status = 'failed';
    }

    state.nodeFailures.add(nodeId);
    state.hadFailure = true;

    // Store failure reason for potential analysis
    const reasons = state.failureReasons.get(nodeId) ?? [];
    reasons.push(reason);
    state.failureReasons.set(nodeId, reasons);

    this.workflowMeta.set(workflowId, {
      hadFailure: true,
      recovered: state.recovered,
    });
  }

  /**
   * Record a retry for a node.
   * Increments the node's retry counter and the workflow's total retry count,
   * and resets the node's status to 'pending' so it can be re-executed.
   */
  recordRetry(workflowId: string, nodeId: string): void {
    const state = this.workflowStates.get(workflowId);
    if (!state) return;

    const node = state.nodeMap.get(nodeId);
    if (node) {
      node.retries++;
      node.status = 'pending';
    }

    state.retryCount++;

    this.workflowMeta.set(workflowId, {
      hadFailure: state.hadFailure,
      recovered: state.recovered,
    });
  }

  /**
   * Finalize a workflow trace.
   *
   * Computes `failed_nodes` from nodes whose final status is 'failed',
   * sets the execution order and total duration, adds the trace to the
   * internal list, and returns it.
   *
   * @throws Error if the workflow ID is not found (never started or already finalized).
   */
  finalizeWorkflow(
    workflowId: string,
    executionOrder: string[],
    totalDurationMs: number,
  ): WorkflowTrace {
    const state = this.workflowStates.get(workflowId);
    if (!state) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    // Compute failed_nodes: nodes whose final status is 'failed'
    const failedNodes: string[] = [];
    for (const node of state.nodes) {
      if (node.status === 'failed') {
        failedNodes.push(node.id);
      }
    }

    const trace: WorkflowTrace = {
      workflow_id: workflowId,
      nodes: state.nodes,
      edges: state.edges,
      execution_order: executionOrder,
      failed_nodes: failedNodes,
      retry_count: state.retryCount,
      total_duration_ms: totalDurationMs,
    };

    this.traces.push(trace);

    // Persist final recovery metadata for statistics
    this.workflowMeta.set(workflowId, {
      hadFailure: state.hadFailure,
      recovered: state.recovered,
    });

    // Remove from in-progress states (the finalized trace is now in this.traces)
    this.workflowStates.delete(workflowId);

    return trace;
  }

  /** Get all finalized traces (returns a shallow copy of the array). */
  getTraces(): WorkflowTrace[] {
    return [...this.traces];
  }

  /**
   * Get the trace for a specific workflow.
   * Searches both finalized traces and in-progress workflows.
   * For in-progress workflows, a partial trace is constructed with the
   * current state (total_duration_ms will be 0 until finalized).
   */
  getTrace(workflowId: string): WorkflowTrace | undefined {
    // Check finalized traces first
    const finalized = this.traces.find((t) => t.workflow_id === workflowId);
    if (finalized) return finalized;

    // Check in-progress workflows
    const state = this.workflowStates.get(workflowId);
    if (state) {
      const failedNodes: string[] = [];
      for (const node of state.nodes) {
        if (node.status === 'failed') {
          failedNodes.push(node.id);
        }
      }
      return {
        workflow_id: workflowId,
        nodes: state.nodes,
        edges: state.edges,
        execution_order: [...state.internalExecutionOrder],
        failed_nodes: failedNodes,
        retry_count: state.retryCount,
        total_duration_ms: 0,
      };
    }

    return undefined;
  }

  /** Save all finalized traces as a JSONL file (one trace per line). */
  saveToFile(filepath: string): void {
    const jsonl = this.traces.map((t) => JSON.stringify(t)).join('\n');
    writeFileSync(filepath, jsonl, 'utf-8');
  }

  /**
   * Get workflow execution statistics across all finalized traces.
   *
   * - `avg_nodes`: average number of nodes per workflow.
   * - `avg_failed_nodes`: average number of nodes that ended in FAILED status.
   * - `avg_retries`: average total retries per workflow.
   * - `failed_planning_ratio`: fraction of workflows with at least one node
   *   that ended in FAILED status.
   * - `replanning_success_rate`: of workflows that experienced any failure
   *   (including recovered ones), the fraction that successfully recovered.
   */
  getStats(): {
    total_workflows: number;
    avg_nodes: number;
    avg_failed_nodes: number;
    avg_retries: number;
    failed_planning_ratio: number;
    replanning_success_rate: number;
  } {
    const total = this.traces.length;

    if (total === 0) {
      return {
        total_workflows: 0,
        avg_nodes: 0,
        avg_failed_nodes: 0,
        avg_retries: 0,
        failed_planning_ratio: 0,
        replanning_success_rate: 0,
      };
    }

    let totalNodes = 0;
    let totalFailedNodes = 0;
    let totalRetries = 0;
    let workflowsWithFailedNodes = 0;
    let workflowsWithAnyFailure = 0;
    let workflowsRecovered = 0;

    for (const trace of this.traces) {
      totalNodes += trace.nodes.length;
      totalFailedNodes += trace.failed_nodes.length;
      totalRetries += trace.retry_count;

      const meta = this.workflowMeta.get(trace.workflow_id);
      const hadFailure = meta?.hadFailure ?? false;
      const recovered = meta?.recovered ?? false;

      // Workflows with >= 1 node that ended in FAILED status
      if (trace.failed_nodes.length > 0) {
        workflowsWithFailedNodes++;
      }

      // Workflows that experienced any failure (including recovered ones)
      if (hadFailure || trace.failed_nodes.length > 0) {
        workflowsWithAnyFailure++;
      }

      // Workflows that recovered from a failure
      if (recovered) {
        workflowsRecovered++;
      }
    }

    const failed_planning_ratio = workflowsWithFailedNodes / total;
    const replanning_success_rate =
      workflowsWithAnyFailure > 0
        ? workflowsRecovered / workflowsWithAnyFailure
        : 0;

    return {
      total_workflows: total,
      avg_nodes: totalNodes / total,
      avg_failed_nodes: totalFailedNodes / total,
      avg_retries: totalRetries / total,
      failed_planning_ratio,
      replanning_success_rate,
    };
  }
}
