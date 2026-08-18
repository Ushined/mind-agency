/**
 * MAS Benchmark Platform — Failure Taxonomy
 * Classifies failed tasks into a taxonomy of failure categories and generates
 * actionable improvement suggestions.
 */

import type {
  TaskResult,
  FailureTaxonomy,
  FailureAnalysisEntry,
  FailureCategory,
  TrajectoryStep,
} from '../types';
import { writeFileSync } from 'fs';

const FAILURE_CATEGORIES: FailureCategory[] = [
  'agent_selection_failure',
  'workflow_planning_failure',
  'communication_failure',
  'memory_utilization_failure',
  'tool_usage_failure',
  'reasoning_failure',
  'resource_inefficiency',
];

const FAILED_STATUSES = new Set(['failure', 'partial', 'timeout', 'error']);

function normalizeText(text: string): string {
  return (text || '').toLowerCase();
}

function avg(values: number[]): number {
  return values.length > 0
    ? values.reduce((a, b) => a + b, 0) / values.length
    : 0;
}

export class FailureAnalyzer {
  private results: TaskResult[];

  constructor(results: TaskResult[]) {
    this.results = results;
  }

  /**
   * Analyze all failures and create a taxonomy.
   *
   * 1. Filter failed/partial/timeout tasks.
   * 2. For each failure, classify into one of 7 categories.
   * 3. For each category: count frequency, collect example task_ids, pick a
   *    representative trajectory.
   * 4. Generate possible_reason and potential_solution for each category.
   */
  analyze(): FailureTaxonomy {
    const failedResults = this.results.filter((r) => FAILED_STATUSES.has(r.status));
    const totalFailures = failedResults.length;
    const totalTasks = this.results.length;
    const failureRate = totalTasks > 0 ? totalFailures / totalTasks : 0;

    // Classify each failure.
    const byCategoryMap = new Map<FailureCategory, TaskResult[]>();
    for (const category of FAILURE_CATEGORIES) {
      byCategoryMap.set(category, []);
    }
    for (const result of failedResults) {
      const category = this.classifyFailure(result);
      byCategoryMap.get(category)!.push(result);
    }

    // Build entries.
    const byCategory = {} as Record<FailureCategory, FailureAnalysisEntry>;
    let mostCommon: FailureCategory = FAILURE_CATEGORIES[0];
    let maxFrequency = -1;
    for (const category of FAILURE_CATEGORIES) {
      const examples = byCategoryMap.get(category)!;
      const frequency = examples.length;
      // Pick the most common category (first wins on ties, matching the
      // priority order in FAILURE_CATEGORIES).
      if (frequency > maxFrequency) {
        maxFrequency = frequency;
        mostCommon = category;
      }
      byCategory[category] = {
        failure_type: category,
        frequency,
        example_tasks: examples.slice(0, 5).map((r) => r.task_id),
        representative_trajectory: this.pickRepresentativeTrajectory(examples),
        possible_reason: this.generatePossibleReason(category, examples),
        potential_solution: this.generateSolution(category, examples),
      };
    }

    return {
      total_failures: totalFailures,
      by_category: byCategory,
      failure_rate: failureRate,
      most_common_failure: mostCommon,
    };
  }

  /**
   * Classify a single failure.
   *
   * Heuristic classification based on:
   * - trajectory patterns (which step failed, what was the action)
   * - tool traces (did tools fail?)
   * - interaction patterns (was communication the issue?)
   * - workflow traces (did planning fail?)
   * - memory traces (was memory the issue?)
   */
  private classifyFailure(result: TaskResult): FailureCategory {
    const scores = new Map<FailureCategory, number>();
    for (const category of FAILURE_CATEGORIES) {
      scores.set(category, 0);
    }
    const addScore = (category: FailureCategory, points: number): void => {
      scores.set(category, (scores.get(category) ?? 0) + points);
    };

    // Precompute averages for resource thresholds.
    const avgTokens = avg(this.results.map((r) => r.total_token_cost));
    const avgTime = avg(this.results.map((r) => r.execution_time_ms));
    const avgToolCalls = avg(this.results.map((r) => r.tool_trace.length));

    // --- A: agent_selection_failure ---
    const wf = result.workflow_trace;
    if (wf && wf.nodes.length === 0) {
      addScore('agent_selection_failure', 4);
    }
    if (result.agent_interactions.length === 0 && result.trajectory.length > 0) {
      addScore('agent_selection_failure', 2);
    }
    for (const step of result.trajectory) {
      const text = normalizeText(`${step.action} ${step.observation} ${step.reasoning_summary}`);
      if (
        text.includes('no agent') ||
        text.includes('unavailable') ||
        text.includes('no available') ||
        text.includes('cannot assign') ||
        text.includes('no capable')
      ) {
        addScore('agent_selection_failure', 3);
        break;
      }
    }

    // --- B: workflow_planning_failure ---
    if (wf) {
      if (wf.failed_nodes.length > 0) {
        addScore('workflow_planning_failure', Math.min(3 + wf.failed_nodes.length, 6));
      }
      if (wf.retry_count > 0) {
        addScore('workflow_planning_failure', 2 + Math.min(wf.retry_count, 3));
      }
      // Check for execution order issues: a node referenced before its
      // dependencies were completed.
      const completedSet = new Set<string>();
      for (const nodeId of wf.execution_order) {
        const node = wf.nodes.find((n) => n.id === nodeId);
        if (!node) {
          addScore('workflow_planning_failure', 2);
          continue;
        }
        for (const edge of wf.edges) {
          if (edge.to === nodeId && !completedSet.has(edge.from)) {
            addScore('workflow_planning_failure', 2);
          }
        }
        completedSet.add(nodeId);
      }
    }

    // --- C: communication_failure ---
    const interactions = result.agent_interactions;
    const requests = interactions.filter((i) => i.message_type === 'request');
    const responses = interactions.filter((i) => i.message_type === 'response');
    const disagreements = interactions.filter((i) => i.message_type === 'disagreement');
    if (disagreements.length > 0) {
      addScore('communication_failure', Math.min(1 + disagreements.length, 4));
    }
    // Requests without matching responses.
    if (requests.length > responses.length) {
      addScore('communication_failure', Math.min((requests.length - responses.length) * 2, 5));
    }
    for (const interaction of interactions) {
      const text = normalizeText(`${interaction.content_summary} ${interaction.purpose}`);
      if (
        text.includes('no response') ||
        text.includes('not delivered') ||
        text.includes('misunderstood') ||
        text.includes('wrong recipient') ||
        text.includes('no reply')
      ) {
        addScore('communication_failure', 3);
        break;
      }
    }

    // --- D: memory_utilization_failure ---
    const memoryReads = result.memory_trace.filter((t) => t.operation === 'read');
    const unusedReads = memoryReads.filter((t) => !t.used_in_decision);
    if (unusedReads.length > 0) {
      addScore('memory_utilization_failure', Math.min(1 + unusedReads.length, 4));
    }
    for (const trace of result.memory_trace) {
      const text = normalizeText(`${trace.retrieved_information} ${trace.future_effect}`);
      if (
        text.includes('stale') ||
        text.includes('outdated') ||
        text.includes('expired') ||
        text.includes('obsolete')
      ) {
        addScore('memory_utilization_failure', 3);
      }
      if (
        text.includes('conflict') ||
        text.includes('contradict') ||
        text.includes('inconsistent')
      ) {
        addScore('memory_utilization_failure', 3);
      }
      if (
        trace.operation === 'read' &&
        normalizeText(trace.retrieved_information).match(/^(not found|missing|null|undefined|none|empty)?$/)
      ) {
        addScore('memory_utilization_failure', 2);
      }
    }

    // --- E: tool_usage_failure ---
    const toolFailures = result.tool_trace.filter((t) => !t.success);
    if (toolFailures.length > 0) {
      addScore('tool_usage_failure', Math.min(2 + toolFailures.length, 5));
    }
    if (avgToolCalls > 0 && result.tool_trace.length > avgToolCalls * 1.5) {
      addScore('tool_usage_failure', 2);
    }
    for (const trace of result.tool_trace) {
      const text = normalizeText(`${trace.purpose} ${trace.failure_reason ?? ''}`);
      if (
        text.includes('wrong tool') ||
        text.includes('incorrect tool') ||
        text.includes('not available') ||
        text.includes('unsupported')
      ) {
        addScore('tool_usage_failure', 3);
        break;
      }
    }

    // --- F: reasoning_failure ---
    const failedReasoningSteps = result.trajectory.filter(
      (s) => !s.success && (s.tool_called === null || s.tool_called === ''),
    );
    if (failedReasoningSteps.length > 0) {
      addScore('reasoning_failure', Math.min(2 + failedReasoningSteps.length, 5));
    }
    if (result.expected_answer && result.final_answer) {
      if (
        normalizeText(result.final_answer).trim() !==
        normalizeText(result.expected_answer).trim()
      ) {
        addScore('reasoning_failure', 3);
      }
    }
    for (const step of result.trajectory) {
      const text = normalizeText(`${step.reasoning_summary} ${step.observation}`);
      if (
        text.includes('hallucinat') ||
        text.includes('wrong conclusion') ||
        text.includes('incorrect logic') ||
        text.includes('flawed') ||
        text.includes('invalid inference')
      ) {
        addScore('reasoning_failure', 3);
        break;
      }
    }

    // --- G: resource_inefficiency ---
    if (avgTokens > 0) {
      if (result.total_token_cost > avgTokens * 2) {
        addScore('resource_inefficiency', 3);
      } else if (result.total_token_cost > avgTokens * 1.5) {
        addScore('resource_inefficiency', 1);
      }
    }
    if (avgTime > 0) {
      if (result.execution_time_ms > avgTime * 2) {
        addScore('resource_inefficiency', 3);
      } else if (result.execution_time_ms > avgTime * 1.5) {
        addScore('resource_inefficiency', 1);
      }
    }
    if (avgToolCalls > 0 && result.tool_trace.length > avgToolCalls * 2) {
      addScore('resource_inefficiency', 2);
    }

    // Pick the category with the highest score. Tie-break order follows
    // FAILURE_CATEGORIES (agent_selection > workflow_planning > communication
    // > memory > tool > reasoning > resource). When all scores are zero,
    // default to reasoning_failure as the fallback.
    let bestCategory: FailureCategory = 'reasoning_failure';
    let bestScore = -1;
    for (const category of FAILURE_CATEGORIES) {
      const score = scores.get(category) ?? 0;
      if (score > bestScore) {
        bestScore = score;
        bestCategory = category;
      }
    }

    if (bestScore <= 0) {
      return 'reasoning_failure';
    }
    return bestCategory;
  }

  /**
   * Pick a representative trajectory: the one from the failed task with the
   * most informative trajectory (longest, with the most failed steps).
   */
  private pickRepresentativeTrajectory(examples: TaskResult[]): TrajectoryStep[] {
    if (examples.length === 0) return [];
    let best = examples[0];
    let bestScore = -1;
    for (const result of examples) {
      const failedSteps = result.trajectory.filter((s) => !s.success).length;
      const score = result.trajectory.length + failedSteps * 2;
      if (score > bestScore) {
        bestScore = score;
        best = result;
      }
    }
    return best.trajectory;
  }

  /**
   * Generate a possible reason for a failure category based on observed examples.
   */
  private generatePossibleReason(category: FailureCategory, examples: TaskResult[]): string {
    switch (category) {
      case 'agent_selection_failure':
        return (
          `Agent selection failed in ${examples.length} task(s). Likely causes: the ` +
          `task requirements did not match any available agent's capabilities, multiple ` +
          `agents were overloaded simultaneously, or the selection heuristic lacked the ` +
          `context needed to pick a competent agent. Example tasks: ` +
          `${examples.slice(0, 3).map((r) => r.task_id).join(', ')}.`
        );

      case 'workflow_planning_failure':
        return (
          `Workflow planning failed in ${examples.length} task(s). Likely causes: the ` +
          `generated DAG contained a cycle or missing dependency, steps were ordered ` +
          `incorrectly, or the plan was incomplete and omitted a required sub-task. ` +
          `Failed nodes were present in ` +
          `${examples.filter((r) => (r.workflow_trace?.failed_nodes.length ?? 0) > 0).length} of these tasks.`
        );

      case 'communication_failure':
        return (
          `Inter-agent communication failed in ${examples.length} task(s). Likely causes: ` +
          `messages were not delivered to the intended recipient, the recipient ` +
          `misunderstood the content, no response was returned for a request, or ` +
          `messages were routed to the wrong agent. Disagreements were observed in ` +
          `${examples.filter((r) => r.agent_interactions.some((i) => i.message_type === 'disagreement')).length} tasks.`
        );

      case 'memory_utilization_failure':
        return (
          `Memory utilization failed in ${examples.length} task(s). Likely causes: ` +
          `retrieved information was stale or outdated, retrieval returned irrelevant ` +
          `entries that were never used in a decision, required memory was missing ` +
          `entirely, or conflicting memory entries caused inconsistent decisions. ` +
          `Unused reads were observed in ` +
          `${examples.filter((r) => r.memory_trace.some((t) => t.operation === 'read' && !t.used_in_decision)).length} tasks.`
        );

      case 'tool_usage_failure':
        return (
          `Tool usage failed in ${examples.length} task(s). Likely causes: the wrong ` +
          `tool was selected for the task, a tool call failed and no fallback was ` +
          `available, unnecessary duplicate calls were made, or a required tool call ` +
          `was never issued. Total tool failures across these tasks: ` +
          `${examples.reduce((sum, r) => sum + r.tool_trace.filter((t) => !t.success).length, 0)}.`
        );

      case 'reasoning_failure':
        return (
          `Reasoning failed in ${examples.length} task(s). Likely causes: the agent ` +
          `applied incorrect logic, the analysis was incomplete, the model ` +
          `hallucinated information not supported by observations, or the final ` +
          `conclusion did not follow from the gathered evidence. Final answers ` +
          `mismatched expected answers in ` +
          `${examples.filter((r) => r.expected_answer && r.final_answer && r.final_answer !== r.expected_answer).length} tasks.`
        );

      case 'resource_inefficiency':
        return (
          `Resource inefficiency was observed in ${examples.length} task(s). Likely ` +
          `causes: excessive token consumption due to verbose or repeated reasoning, ` +
          `excessive execution time due to redundant tool calls, or excessive tool ` +
          `invocations that did not contribute to task completion. Average token ` +
          `cost for these tasks: ${Math.round(avg(examples.map((r) => r.total_token_cost)))}.`
        );

      default:
        return `Unknown failure category with ${examples.length} example(s).`;
    }
  }

  /**
   * Generate solution suggestions for a failure category.
   */
  private generateSolution(category: FailureCategory, examples: TaskResult[]): string {
    switch (category) {
      case 'agent_selection_failure':
        return (
          `Improve the agent selection layer: (1) maintain a capability registry ` +
          `mapping agent roles to supported task types and required permissions; ` +
          `(2) implement load balancing so no single agent is assigned beyond its ` +
          `concurrency limit; (3) add a fallback selection policy that escalates to ` +
          `the coordinator when no matching agent is found; (4) log selection ` +
          `rationale for post-hoc analysis. Affected tasks: ` +
          `${examples.slice(0, 3).map((r) => r.task_id).join(', ')}.`
        );

      case 'workflow_planning_failure':
        return (
          `Strengthen workflow planning: (1) validate the DAG for cycles and ` +
          `unreachable nodes before execution; (2) enforce explicit dependency ` +
          `declarations between steps and fail fast when a dependency is ` +
          `unsatisfied; (3) add a replanning hook that regenerates the remaining ` +
          `plan when a node fails, with a maximum retry budget; (4) persist ` +
          `execution_order so ordering bugs are reproducible. Failed nodes were ` +
          `observed in ${examples.filter((r) => (r.workflow_trace?.failed_nodes.length ?? 0) > 0).length} tasks.`
        );

      case 'communication_failure':
        return (
          `Harden inter-agent communication: (1) require message acknowledgments ` +
          `and flag requests that receive no response within a timeout; (2) ` +
          `validate recipient addresses against the active agent roster before ` +
          `dispatch; (3) add a shared context digest so receivers can detect ` +
          `misunderstandings; (4) introduce a mediator agent that resolves ` +
          `disagreements when they exceed a threshold.`
        );

      case 'memory_utilization_failure':
        return (
          `Improve memory utilization: (1) attach freshness timestamps to memory ` +
          `entries and reject reads whose TTL has expired; (2) add a relevance ` +
          `scorer that filters retrieved entries against the current task context ` +
          `before they reach the agent; (3) proactively write missing entities ` +
          `when a read returns empty; (4) detect conflicting entries and trigger ` +
          `a reconciliation step that picks the most recent or most trusted source.`
        );

      case 'tool_usage_failure':
        return (
          `Improve tool usage: (1) add a tool selection validator that checks the ` +
          `tool's declared capabilities against the stated purpose before ` +
          `invocation; (2) register fallback tools for common operations so a ` +
          `single failure does not block the task; (3) deduplicate near-identical ` +
          `tool calls within a short time window; (4) track per-tool failure rates ` +
          `and retire or replace chronically failing tools. Total failures ` +
          `observed: ${examples.reduce((sum, r) => sum + r.tool_trace.filter((t) => !t.success).length, 0)}.`
        );

      case 'reasoning_failure':
        return (
          `Reduce reasoning failures: (1) insert verification steps where the ` +
          `agent re-checks its conclusion against gathered evidence before ` +
          `committing; (2) add a peer-review step in which a second agent ` +
          `critiques the reasoning chain; (3) ground all factual claims in tool ` +
          `observations and flag unsupported statements as potential ` +
          `hallucinations; (4) require structured output schemas so incomplete ` +
          `analyses are detected at validation time. Mismatched answers were ` +
          `observed in ${examples.filter((r) => r.expected_answer && r.final_answer && r.final_answer !== r.expected_answer).length} tasks.`
        );

      case 'resource_inefficiency':
        return (
          `Reduce resource consumption: (1) enforce per-task token budgets with ` +
          `early termination when the budget is exceeded; (2) cache tool outputs ` +
          `so identical calls are not repeated; (3) compress context windows by ` +
          `summarizing prior steps instead of replaying full trajectories; (4) ` +
          `set execution-time limits per category and escalate long-running tasks ` +
          `for replanning. Average token cost for affected tasks: ` +
          `${Math.round(avg(examples.map((r) => r.total_token_cost)))}.`
        );

      default:
        return `No specific solution available for category ${category}.`;
    }
  }

  /**
   * Save the full taxonomy to a file as JSON.
   */
  saveToFile(filepath: string): void {
    const taxonomy = this.analyze();
    writeFileSync(filepath, JSON.stringify(taxonomy, null, 2), 'utf-8');
  }
}
