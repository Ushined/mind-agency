/**
 * MAS Benchmark Platform — MAS Unified Evaluation Metrics
 * Computes comprehensive metrics across all benchmark task results.
 */

import type {
  TaskResult,
  MASMetrics,
  TaskCategory,
  TaskPerformanceMetrics,
  CategoryMetrics,
  CollaborationMetrics,
  PlanningMetrics,
  MemoryMetrics,
  AutonomyMetrics,
  ResourceMetrics,
  ResourceCategoryMetrics,
  AgentBenchScore,
  MessageType,
} from '../types';

const TASK_CATEGORIES: TaskCategory[] = [
  'tool_usage',
  'knowledge',
  'reasoning',
  'long_horizon',
];

// Weights for the overall AgentBench score.
const CATEGORY_WEIGHTS: Record<TaskCategory, number> = {
  tool_usage: 0.25,
  knowledge: 0.25,
  reasoning: 0.25,
  long_horizon: 0.25,
};

const HUMAN_INTERVENTION_KEYWORDS = [
  'human', 'user input', 'manual', 'override', 'intervention', 'escalat',
];
const AUTO_RESPOND_KEYWORDS = ['auto', 'automatic', 'self', 'trigger', 'autonomous'];

function safeDivide(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

function normalizeText(text: string): string {
  return (text || '').toLowerCase();
}

export class MetricsCalculator {
  private results: TaskResult[];

  constructor(results: TaskResult[]) {
    this.results = results;
  }

  /**
   * Calculate all metrics.
   */
  calculateAll(): MASMetrics {
    return {
      task_performance: this.calculateTaskPerformance(),
      collaboration_efficiency: this.calculateCollaborationEfficiency(),
      planning_ability: this.calculatePlanningAbility(),
      memory_ability: this.calculateMemoryAbility(),
      autonomy: this.calculateAutonomy(),
      resource_efficiency: this.calculateResourceEfficiency(),
    };
  }

  // ---------------------------------------------------------------
  // 1. Task Performance: success_rate, accuracy, completion_time, by_category
  // ---------------------------------------------------------------

  private calculateTaskPerformance(): TaskPerformanceMetrics {
    const total = this.results.length;
    const successCount = this.results.filter((r) => r.status === 'success').length;
    const successRate = safeDivide(successCount, total);
    const accuracy = safeDivide(
      this.results.reduce((sum, r) => sum + r.score, 0),
      total,
    );
    const avgCompletionTime = safeDivide(
      this.results.reduce((sum, r) => sum + r.execution_time_ms, 0),
      total,
    );

    return {
      success_rate: successRate,
      accuracy,
      avg_completion_time_ms: avgCompletionTime,
      by_category: this.buildCategoryMetrics(),
    };
  }

  private buildCategoryMetrics(): Record<TaskCategory, CategoryMetrics> {
    const byCategory = {} as Record<TaskCategory, CategoryMetrics>;
    for (const category of TASK_CATEGORIES) {
      const inCategory = this.results.filter((r) => r.category === category);
      const total = inCategory.length;
      byCategory[category] = {
        total,
        success: inCategory.filter((r) => r.status === 'success').length,
        failure: inCategory.filter(
          (r) => r.status === 'failure' || r.status === 'error' || r.status === 'timeout',
        ).length,
        partial: inCategory.filter((r) => r.status === 'partial').length,
        avg_score: safeDivide(
          inCategory.reduce((sum, r) => sum + r.score, 0),
          total,
        ),
        avg_time_ms: safeDivide(
          inCategory.reduce((sum, r) => sum + r.execution_time_ms, 0),
          total,
        ),
      };
    }
    return byCategory;
  }

  // ---------------------------------------------------------------
  // 2. Collaboration Efficiency: avg interactions, communication length, duplicate ratio
  // ---------------------------------------------------------------

  private calculateCollaborationEfficiency(): CollaborationMetrics {
    const totalTasks = this.results.length;
    const allInteractions = this.results.flatMap((r) => r.agent_interactions);
    const totalInteractions = allInteractions.length;

    const avgInteractionsPerTask = safeDivide(totalInteractions, totalTasks);
    const avgCommunicationLength = safeDivide(
      allInteractions.reduce((sum, i) => sum + (i.content_summary?.length ?? 0), 0),
      totalInteractions,
    );

    // Duplicate communication: same sender + receiver + content_summary.
    const seen = new Set<string>();
    let duplicateCount = 0;
    for (const interaction of allInteractions) {
      const signature = `${interaction.sender}->${interaction.receiver}:${normalizeText(
        interaction.content_summary,
      )}`;
      if (seen.has(signature)) {
        duplicateCount++;
      } else {
        seen.add(signature);
      }
    }
    const duplicateRatio = safeDivide(duplicateCount, totalInteractions);

    const messageTypeDistribution: Record<MessageType, number> = {
      request: 0,
      response: 0,
      critique: 0,
      approval: 0,
      disagreement: 0,
    };
    for (const interaction of allInteractions) {
      messageTypeDistribution[interaction.message_type]++;
    }

    return {
      avg_interactions_per_task: avgInteractionsPerTask,
      avg_communication_length: avgCommunicationLength,
      duplicate_communication_ratio: duplicateRatio,
      message_type_distribution: messageTypeDistribution,
    };
  }

  // ---------------------------------------------------------------
  // 3. Planning Ability: workflow modifications, failed planning ratio, replanning success
  // ---------------------------------------------------------------

  private calculatePlanningAbility(): PlanningMetrics {
    const tasksWithWorkflow = this.results.filter((r) => r.workflow_trace);
    const totalWithWorkflow = tasksWithWorkflow.length;

    // workflow_modification_count: total retries + failed nodes across all workflows.
    const workflowModificationCount = tasksWithWorkflow.reduce(
      (sum, r) =>
        sum +
        (r.workflow_trace?.retry_count ?? 0) +
        (r.workflow_trace?.failed_nodes.length ?? 0),
      0,
    );

    // failed_planning_ratio: tasks whose workflow had unrecovered failures / tasks with workflow.
    const failedPlanningTasks = tasksWithWorkflow.filter((r) => {
      const wf = r.workflow_trace!;
      return wf.failed_nodes.length > 0 && r.status !== 'success';
    }).length;
    const failedPlanningRatio = safeDivide(failedPlanningTasks, totalWithWorkflow);

    // replanning_success_rate: of tasks that had replanning (retry_count > 0), how many succeeded.
    const replannedTasks = tasksWithWorkflow.filter(
      (r) => (r.workflow_trace?.retry_count ?? 0) > 0,
    );
    const replannedSuccesses = replannedTasks.filter(
      (r) => r.status === 'success',
    ).length;
    const replanningSuccessRate = safeDivide(replannedSuccesses, replannedTasks.length);

    const avgWorkflowNodes = safeDivide(
      tasksWithWorkflow.reduce(
        (sum, r) => sum + (r.workflow_trace?.nodes.length ?? 0),
        0,
      ),
      totalWithWorkflow,
    );
    const avgFailedNodes = safeDivide(
      tasksWithWorkflow.reduce(
        (sum, r) => sum + (r.workflow_trace?.failed_nodes.length ?? 0),
        0,
      ),
      totalWithWorkflow,
    );

    return {
      workflow_modification_count: workflowModificationCount,
      failed_planning_ratio: failedPlanningRatio,
      replanning_success_rate: replanningSuccessRate,
      avg_workflow_nodes: avgWorkflowNodes,
      avg_failed_nodes: avgFailedNodes,
    };
  }

  // ---------------------------------------------------------------
  // 4. Memory Ability: retrieval rate, utilization, performance improvement
  // ---------------------------------------------------------------

  private calculateMemoryAbility(): MemoryMetrics {
    const totalTasks = this.results.length;
    const allMemoryTraces = this.results.flatMap((r) => r.memory_trace);
    const reads = allMemoryTraces.filter((t) => t.operation === 'read');

    // retrieval_rate: fraction of tasks that performed at least one memory read.
    const tasksWithReads = this.results.filter((r) =>
      r.memory_trace.some((t) => t.operation === 'read'),
    ).length;
    const retrievalRate = safeDivide(tasksWithReads, totalTasks);

    // utilization_rate: reads used in decision / total reads.
    const utilizedReads = reads.filter((t) => t.used_in_decision).length;
    const utilizationRate = safeDivide(utilizedReads, reads.length);

    // performance_improvement_after_memory: success rate with memory - success rate without memory.
    const tasksWithMemory = this.results.filter((r) => r.memory_trace.length > 0);
    const tasksWithoutMemory = this.results.filter((r) => r.memory_trace.length === 0);
    const successWithMemory = safeDivide(
      tasksWithMemory.filter((r) => r.status === 'success').length,
      tasksWithMemory.length,
    );
    const successWithoutMemory = safeDivide(
      tasksWithoutMemory.filter((r) => r.status === 'success').length,
      tasksWithoutMemory.length,
    );
    // When no memory-less tasks exist, no baseline is available.
    const performanceImprovement =
      tasksWithoutMemory.length > 0 ? successWithMemory - successWithoutMemory : 0;

    const avgRetrievalsPerTask = safeDivide(reads.length, totalTasks);

    return {
      retrieval_rate: retrievalRate,
      utilization_rate: utilizationRate,
      performance_improvement_after_memory: performanceImprovement,
      avg_retrievals_per_task: avgRetrievalsPerTask,
    };
  }

  // ---------------------------------------------------------------
  // 5. Autonomy: human intervention, self recovery, self correction
  // ---------------------------------------------------------------

  private calculateAutonomy(): AutonomyMetrics {
    // human_intervention_count: trajectory steps / interactions referencing human input.
    let humanInterventionCount = 0;
    for (const result of this.results) {
      for (const step of result.trajectory) {
        const haystack = `${step.action} ${step.reasoning_summary} ${step.observation} ${step.next_decision}`;
        if (HUMAN_INTERVENTION_KEYWORDS.some((kw) => normalizeText(haystack).includes(kw))) {
          humanInterventionCount++;
        }
      }
      for (const interaction of result.agent_interactions) {
        const haystack = `${interaction.content_summary} ${interaction.purpose}`;
        if (HUMAN_INTERVENTION_KEYWORDS.some((kw) => normalizeText(haystack).includes(kw))) {
          humanInterventionCount++;
        }
      }
    }

    // self_recovery_count: tasks where a failed trajectory step was followed by a successful one.
    // self_correction_rate: of tasks with mid-trajectory failures, the fraction that recovered.
    let selfRecoveryCount = 0;
    let tasksWithMidFailures = 0;
    for (const result of this.results) {
      const steps = [...result.trajectory].sort((a, b) => a.step_index - b.step_index);
      let hadMidFailure = false;
      let recovered = false;
      for (const step of steps) {
        if (!step.success) {
          hadMidFailure = true;
        } else if (hadMidFailure) {
          recovered = true;
        }
      }
      if (hadMidFailure) tasksWithMidFailures++;
      if (recovered) selfRecoveryCount++;
    }
    const selfCorrectionRate = safeDivide(selfRecoveryCount, tasksWithMidFailures);

    // auto_respond_trigger_rate: fraction of tasks with auto/autonomous indicators.
    let autoRespondTasks = 0;
    for (const result of this.results) {
      const hasAuto =
        result.trajectory.some((step) => {
          const haystack = `${step.action} ${step.reasoning_summary} ${step.next_decision}`;
          return AUTO_RESPOND_KEYWORDS.some((kw) => normalizeText(haystack).includes(kw));
        }) ||
        result.agent_interactions.some((interaction) => {
          const haystack = `${interaction.content_summary} ${interaction.purpose}`;
          return AUTO_RESPOND_KEYWORDS.some((kw) => normalizeText(haystack).includes(kw));
        });
      if (hasAuto) autoRespondTasks++;
    }
    const autoRespondTriggerRate = safeDivide(autoRespondTasks, this.results.length);

    return {
      human_intervention_count: humanInterventionCount,
      self_recovery_count: selfRecoveryCount,
      self_correction_rate: selfCorrectionRate,
      auto_respond_trigger_rate: autoRespondTriggerRate,
    };
  }

  // ---------------------------------------------------------------
  // 6. Resource Efficiency: token cost, tool cost, execution time
  // ---------------------------------------------------------------

  private calculateResourceEfficiency(): ResourceMetrics {
    const totalTasks = this.results.length;
    const totalTokenCost = this.results.reduce((sum, r) => sum + r.total_token_cost, 0);
    const avgTokenCostPerTask = safeDivide(totalTokenCost, totalTasks);
    const totalToolCalls = this.results.reduce((sum, r) => sum + r.tool_trace.length, 0);
    const avgExecutionTime = safeDivide(
      this.results.reduce((sum, r) => sum + r.execution_time_ms, 0),
      totalTasks,
    );

    const byCategory = {} as Record<TaskCategory, ResourceCategoryMetrics>;
    for (const category of TASK_CATEGORIES) {
      const inCategory = this.results.filter((r) => r.category === category);
      const count = inCategory.length;
      byCategory[category] = {
        avg_tokens: safeDivide(
          inCategory.reduce((sum, r) => sum + r.total_token_cost, 0),
          count,
        ),
        avg_time_ms: safeDivide(
          inCategory.reduce((sum, r) => sum + r.execution_time_ms, 0),
          count,
        ),
        avg_tool_calls: safeDivide(
          inCategory.reduce((sum, r) => sum + r.tool_trace.length, 0),
          count,
        ),
      };
    }

    return {
      total_token_cost: totalTokenCost,
      avg_token_cost_per_task: avgTokenCostPerTask,
      total_tool_cost: totalToolCalls,
      avg_execution_time_ms: avgExecutionTime,
      by_category: byCategory,
    };
  }

  // ---------------------------------------------------------------
  // AgentBench Score
  // ---------------------------------------------------------------

  /**
   * Generate AgentBench score.
   *
   * Overall = weighted average of category scores.
   * Weights: tool_usage 0.25, knowledge 0.25, reasoning 0.25, long_horizon 0.25.
   */
  calculateScore(): AgentBenchScore {
    const totalTasks = this.results.length;
    const successfulTasks = this.results.filter((r) => r.status === 'success').length;
    const avgTokenCost = safeDivide(
      this.results.reduce((sum, r) => sum + r.total_token_cost, 0),
      totalTasks,
    );
    const avgExecutionTime = safeDivide(
      this.results.reduce((sum, r) => sum + r.execution_time_ms, 0),
      totalTasks,
    );

    const byCategory = {} as Record<TaskCategory, number>;
    let overall = 0;
    for (const category of TASK_CATEGORIES) {
      const inCategory = this.results.filter((r) => r.category === category);
      const avgScore = safeDivide(
        inCategory.reduce((sum, r) => sum + r.score, 0),
        inCategory.length,
      );
      const categoryScore = avgScore * 100;
      byCategory[category] = categoryScore;
      overall += categoryScore * CATEGORY_WEIGHTS[category];
    }

    return {
      overall,
      by_category: byCategory,
      total_tasks: totalTasks,
      successful_tasks: successfulTasks,
      avg_token_cost: avgTokenCost,
      avg_execution_time_ms: avgExecutionTime,
    };
  }
}
