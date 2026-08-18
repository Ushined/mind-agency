/**
 * AgentBench Runner — orchestrates a full Mind Agency benchmark experiment.
 *
 * Pipeline:
 *   for each task in BENCHMARK_TASKS (sequentially, to avoid interference):
 *     create env -> execute -> evaluate -> collect trajectory -> cleanup
 *   then:
 *     aggregate results -> compute score -> compute metrics -> analyze failures
 *     -> persist to disk -> return BenchmarkResults
 *
 * Tasks run strictly sequentially because they share the file-system state
 * (Agents/, Groups/, .mind/) that Mind Agency uses as its database; concurrent
 * runs would corrupt each other's environment.
 *
 * Metrics and failure analysis are loaded from `../evaluations/metrics` and
 * `../evaluations/failure` respectively. Both are optional at compile time:
 * the runner uses them automatically when present and otherwise falls back to
 * built-in implementations so the platform is runnable today.
 */

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import type {
  AgentBenchScore,
  AgentInteraction,
  AutonomyMetrics,
  BenchmarkResults,
  BenchmarkTask,
  CategoryMetrics,
  CollaborationMetrics,
  ExperimentConfig,
  FailureAnalysisEntry,
  FailureCategory,
  FailureTaxonomy,
  MASComparison,
  MASMetrics,
  MASSystemProfile,
  MemoryMetrics,
  MessageType,
  PlanningMetrics,
  ResourceCategoryMetrics,
  TaskCategory,
  TaskPerformanceMetrics,
  TaskResult,
} from '../types';
import { BENCHMARK_DIRS, createExperimentConfig } from '../config';
import { BENCHMARK_TASKS, TASK_CATEGORIES, getTasksByCategory } from './tasks';
import {
  cleanupEnvironment,
  createTrajectoryLogger,
  executeTask,
  type ExecuteTaskOptions,
} from './adapter';

// ============================================================
// Single task execution
// ============================================================

export interface RunTaskOptions extends ExecuteTaskOptions {
  /** Extra delay (ms) between tasks to let the file watcher/scheduler settle. */
  settleMs?: number;
}

/**
 * Run one task with full instrumentation: provision (inside executeTask),
 * execute, evaluate (inside executeTask), then clean up the environment.
 * The cleanup always runs, even if execution throws.
 */
export async function runSingleTask(
  task: BenchmarkTask,
  config: ExperimentConfig,
  options: RunTaskOptions = {},
): Promise<TaskResult> {
  try {
    const result = await executeTask(task, config, options);
    return result;
  } catch (err: any) {
    return errorResult(task, err);
  } finally {
    try {
      await cleanupEnvironment(task);
    } catch {
      /* cleanup must never propagate */
    }
    const settle = options.settleMs ?? 500;
    if (settle > 0) await sleep(settle);
  }
}

/** Build a TaskResult for a task that failed before producing output. */
function errorResult(task: BenchmarkTask, err: any): TaskResult {
  const message = err?.message || String(err);
  return {
    task_id: task.task_id,
    category: task.category,
    status: 'error',
    final_answer: `[runner] ${message}`,
    expected_answer: task.expected_output,
    score: 0,
    execution_time_ms: 0,
    total_token_cost: 0,
    trajectory: [],
    agent_interactions: [],
    memory_trace: [],
    tool_trace: [],
    failure_category: 'communication_failure',
    timestamp: new Date().toISOString(),
  };
}

// ============================================================
// Category execution
// ============================================================

/**
 * Run every task in a single category. Returns the results in task order.
 * The environment is cleaned up between tasks.
 */
export async function runCategory(
  category: TaskCategory,
  config: ExperimentConfig,
  options: RunTaskOptions = {},
): Promise<TaskResult[]> {
  const logger = options.logger ?? (await createTrajectoryLogger(config.outputDir, config.experimentId));
  const tasks = getTasksByCategory(category);
  const results: TaskResult[] = [];
  for (const task of tasks) {
    const result = await runSingleTask(task, config, { ...options, logger });
    results.push(result);
    logProgress(task.task_id, result);
  }
  logger.flush?.();
  return results;
}

// ============================================================
// Full benchmark
// ============================================================

/**
 * Main entry point. Runs the entire AgentBench task suite sequentially,
 * aggregates the results, computes the score / metrics / failure taxonomy,
 * persists everything to disk, and returns the BenchmarkResults.
 */
export async function runBenchmark(
  config: ExperimentConfig,
  options: RunTaskOptions = {},
): Promise<BenchmarkResults> {
  const logger = options.logger ?? (await createTrajectoryLogger(config.outputDir, config.experimentId));
  console.log(`[benchmark] starting experiment ${config.experimentId} (${BENCHMARK_TASKS.length} tasks)`);

  const results: TaskResult[] = [];
  for (const task of BENCHMARK_TASKS) {
    const result = await runSingleTask(task, config, { ...options, logger });
    results.push(result);
    logProgress(task.task_id, result);
  }
  logger.flush?.();

  const score = generateScore(results);
  const metrics = await computeMetrics(results);
  const failureAnalysis = await analyzeFailures(results);
  const masComparison = buildMASComparison(config);

  const benchmarkResults: BenchmarkResults = {
    experiment_config: config,
    agentbench_score: score,
    task_results: results,
    failure_analysis: failureAnalysis,
    mas_comparison: masComparison,
    metrics,
    generated_at: new Date().toISOString(),
  };

  await saveResults(benchmarkResults, config);
  console.log(
    `[benchmark] done. overall=${score.overall.toFixed(3)} ` +
      `(${score.successful_tasks}/${score.total_tasks} succeeded)`,
  );
  return benchmarkResults;
}

/** Print a one-line progress line per task. */
function logProgress(taskId: string, result: TaskResult): void {
  console.log(
    `  [${taskId}] ${result.status.padEnd(7)} score=${result.score.toFixed(2)} ` +
      `tokens=${result.total_token_cost} time=${result.execution_time_ms}ms ` +
      `tools=${result.tool_trace.length} interactions=${result.agent_interactions.length}`,
  );
}

// ============================================================
// Scoring
// ============================================================

/**
 * Compute the AgentBench score from task results.
 *
 * overall = mean score across all tasks.
 * by_category = mean score within each category.
 * successful_tasks counts only status === 'success'.
 */
export function generateScore(results: TaskResult[]): AgentBenchScore {
  const byCategory = {} as Record<TaskCategory, number>;
  for (const cat of TASK_CATEGORIES) {
    const catResults = results.filter((r) => r.category === cat);
    byCategory[cat] = catResults.length
      ? catResults.reduce((sum, r) => sum + r.score, 0) / catResults.length
      : 0;
  }

  const total = results.length;
  const overall = total ? results.reduce((s, r) => s + r.score, 0) / total : 0;
  const successful = results.filter((r) => r.status === 'success').length;
  const avgTokenCost = total ? results.reduce((s, r) => s + r.total_token_cost, 0) / total : 0;
  const avgExecutionTime = total
    ? results.reduce((s, r) => s + r.execution_time_ms, 0) / total
    : 0;

  return {
    overall,
    by_category: byCategory,
    total_tasks: total,
    successful_tasks: successful,
    avg_token_cost: avgTokenCost,
    avg_execution_time_ms: avgExecutionTime,
  };
}

// ============================================================
// Metrics (uses ../evaluations/metrics when present, else fallback)
// ============================================================

async function computeMetrics(results: TaskResult[]): Promise<MASMetrics> {
  // Dynamic import via a non-literal specifier so the sibling module is
  // optional at compile time. Used automatically once it exists.
  const metricsModule: string = '../evaluations/metrics';
  try {
    const mod: any = await import(metricsModule);
    if (mod && typeof mod.computeMASMetrics === 'function') {
      return mod.computeMASMetrics(results) as MASMetrics;
    }
  } catch {
    /* fall back to local implementation */
  }
  return computeMetricsFallback(results);
}

/** Built-in fallback metrics computation from raw task results. */
function computeMetricsFallback(results: TaskResult[]): MASMetrics {
  const total = results.length || 1;

  // --- Task performance ---
  const byCategory = {} as Record<TaskCategory, CategoryMetrics>;
  for (const cat of TASK_CATEGORIES) {
    byCategory[cat] = aggregateCategory(results.filter((r) => r.category === cat));
  }
  const taskPerformance: TaskPerformanceMetrics = {
    success_rate: results.filter((r) => r.status === 'success').length / total,
    accuracy: results.reduce((s, r) => s + r.score, 0) / total,
    avg_completion_time_ms: results.reduce((s, r) => s + r.execution_time_ms, 0) / total,
    by_category: byCategory,
  };

  // --- Collaboration ---
  const allInteractions: AgentInteraction[] = results.flatMap((r) => r.agent_interactions);
  const collaboration: CollaborationMetrics = {
    avg_interactions_per_task: allInteractions.length / total,
    avg_communication_length:
      avg(allInteractions.map((i) => i.content_summary.length)),
    duplicate_communication_ratio: duplicateRatio(allInteractions),
    message_type_distribution: messageTypeDistribution(allInteractions),
  };

  // --- Planning (derived from long_horizon tasks) ---
  const longHorizon = results.filter((r) => r.category === 'long_horizon');
  const planning: PlanningMetrics = {
    workflow_modification_count: 0,
    failed_planning_ratio: longHorizon.length
      ? longHorizon.filter((r) => r.status !== 'success').length / longHorizon.length
      : 0,
    replanning_success_rate: 0,
    avg_workflow_nodes: avg(
      longHorizon.map((r) => r.trajectory.filter((s) => s.action === 'tool_call').length),
    ),
    avg_failed_nodes: avg(
      longHorizon.map((r) => r.trajectory.filter((s) => !s.success).length),
    ),
  };

  // --- Memory ---
  const memoryReads = results.flatMap((r) =>
    r.memory_trace.filter((m) => m.operation === 'read'),
  );
  const tasksWithMemoryRead = results.filter((r) =>
    r.memory_trace.some((m) => m.operation === 'read'),
  ).length;
  const memory: MemoryMetrics = {
    retrieval_rate: tasksWithMemoryRead / total,
    utilization_rate: memoryReads.length ? 1 : 0,
    performance_improvement_after_memory: 0,
    avg_retrievals_per_task: memoryReads.length / total,
  };

  // --- Autonomy ---
  const autonomy: AutonomyMetrics = {
    human_intervention_count: 0,
    self_recovery_count: results.filter((r) =>
      r.trajectory.some((s) => !s.success && s.next_decision.toLowerCase().includes('recover')),
    ).length,
    self_correction_rate: 0,
    auto_respond_trigger_rate: 0,
  };

  // --- Resource efficiency ---
  const resourceByCategory = {} as Record<TaskCategory, ResourceCategoryMetrics>;
  for (const cat of TASK_CATEGORIES) {
    const catResults = results.filter((r) => r.category === cat);
    resourceByCategory[cat] = {
      avg_tokens: avg(catResults.map((r) => r.total_token_cost)),
      avg_time_ms: avg(catResults.map((r) => r.execution_time_ms)),
      avg_tool_calls: avg(catResults.map((r) => r.tool_trace.length)),
    };
  }
  const resource: ResourceMetrics = {
    total_token_cost: results.reduce((s, r) => s + r.total_token_cost, 0),
    avg_token_cost_per_task: results.reduce((s, r) => s + r.total_token_cost, 0) / total,
    total_tool_cost: results.reduce((s, r) => s + r.tool_trace.length, 0),
    avg_execution_time_ms: results.reduce((s, r) => s + r.execution_time_ms, 0) / total,
    by_category: resourceByCategory,
  };

  return {
    task_performance: taskPerformance,
    collaboration_efficiency: collaboration,
    planning_ability: planning,
    memory_ability: memory,
    autonomy,
    resource_efficiency: resource,
  };
}

function aggregateCategory(rows: TaskResult[]): CategoryMetrics {
  const total = rows.length;
  return {
    total,
    success: rows.filter((r) => r.status === 'success').length,
    failure: rows.filter((r) => r.status === 'failure').length,
    partial: rows.filter((r) => r.status === 'partial').length,
    avg_score: total ? rows.reduce((s, r) => s + r.score, 0) / total : 0,
    avg_time_ms: total ? rows.reduce((s, r) => s + r.execution_time_ms, 0) / total : 0,
  };
}

function messageTypeDistribution(interactions: AgentInteraction[]): Record<MessageType, number> {
  const dist: Record<MessageType, number> = {
    request: 0,
    response: 0,
    critique: 0,
    approval: 0,
    disagreement: 0,
  };
  for (const i of interactions) dist[i.message_type] = (dist[i.message_type] || 0) + 1;
  return dist;
}

function duplicateRatio(interactions: AgentInteraction[]): number {
  if (!interactions.length) return 0;
  const seen = new Set<string>();
  let dupes = 0;
  for (const i of interactions) {
    const key = `${i.sender}->${i.receiver}:${i.content_summary}`;
    if (seen.has(key)) dupes++;
    else seen.add(key);
  }
  return dupes / interactions.length;
}

function avg(nums: number[]): number {
  if (!nums.length) return 0;
  return nums.reduce((s, n) => s + n, 0) / nums.length;
}

// ============================================================
// Failure analysis (uses ../evaluations/failure when present, else fallback)
// ============================================================

async function analyzeFailures(results: TaskResult[]): Promise<FailureTaxonomy> {
  const failureModule: string = '../evaluations/failure';
  try {
    const mod: any = await import(failureModule);
    if (mod && typeof mod.analyzeFailures === 'function') {
      return mod.analyzeFailures(results) as FailureTaxonomy;
    }
  } catch {
    /* fall back to local implementation */
  }
  return analyzeFailuresFallback(results);
}

/** Built-in fallback failure taxonomy. */
function analyzeFailuresFallback(results: TaskResult[]): FailureTaxonomy {
  const failed = results.filter(
    (r) => r.status !== 'success' && r.status !== 'partial',
  );
  const byCategory = {} as Record<FailureCategory, FailureAnalysisEntry>;
  const allCategories: FailureCategory[] = [
    'agent_selection_failure',
    'workflow_planning_failure',
    'communication_failure',
    'memory_utilization_failure',
    'tool_usage_failure',
    'reasoning_failure',
    'resource_inefficiency',
  ];

  for (const cat of allCategories) {
    const matching = failed.filter((r) => r.failure_category === cat);
    byCategory[cat] = {
      failure_type: cat,
      frequency: matching.length,
      example_tasks: matching.map((r) => r.task_id),
      representative_trajectory: matching[0]?.trajectory ?? [],
      possible_reason: FAILURE_REASONS[cat],
      potential_solution: FAILURE_SOLUTIONS[cat],
    };
  }

  const totalFailures = failed.length;
  const failureRate = results.length ? totalFailures / results.length : 0;
  const mostCommon =
    allCategories
      .map((c) => ({ c, n: byCategory[c].frequency }))
      .sort((a, b) => b.n - a.n)[0]?.c || 'reasoning_failure';

  return {
    total_failures: totalFailures,
    by_category: byCategory,
    failure_rate: failureRate,
    most_common_failure: mostCommon,
  };
}

const FAILURE_REASONS: Record<FailureCategory, string> = {
  agent_selection_failure: 'The wrong agent was selected for a step, or no agent had the required skill.',
  workflow_planning_failure: 'The planned workflow did not respect dependencies or missed required steps.',
  communication_failure: 'A message/email was not delivered, or the chat API was unreachable.',
  memory_utilization_failure: 'Relevant memory was missing, stale, or not retrieved before deciding.',
  tool_usage_failure: 'A required tool was not called, called with bad arguments, or returned an error.',
  reasoning_failure: 'The agent reached an incorrect conclusion despite having the right inputs.',
  resource_inefficiency: 'The task exceeded its token/time budget without completing.',
};

const FAILURE_SOLUTIONS: Record<FailureCategory, string> = {
  agent_selection_failure: 'Enrich agent skill metadata and add a skill-match check before assignment.',
  workflow_planning_failure: 'Validate dependency graphs before triggering and add a pre-flight planner.',
  communication_failure: 'Add retries with backoff for chat/email delivery and surface delivery errors.',
  memory_utilization_failure: 'Index more context into memory and force a retrieval step before planning.',
  tool_usage_failure: 'Improve tool descriptions and add argument validation before dispatch.',
  reasoning_failure: 'Add a self-check / verifier step before committing the final answer.',
  resource_inefficiency: 'Add per-step token budgets and early-exit heuristics for long horizons.',
};

// ============================================================
// MAS comparison (self-profile for this run)
// ============================================================

function buildMASComparison(config: ExperimentConfig): MASComparison {
  const sc = config.systemConfig;
  const profile: MASSystemProfile = {
    name: sc.systemName,
    architecture: 'decentralized',
    agent_creation: 'dynamic',
    workflow: 'adaptive',
    memory: 'learning_based',
    communication: 'message_passing',
    evaluation: 'self_evaluation',
    learning: 'feedback_learning',
    notes: sc.architecture,
  };
  return {
    systems: [profile],
    dimension_comparison: {
      architecture: { [profile.name]: profile.architecture },
      agent_creation: { [profile.name]: profile.agent_creation },
      workflow: { [profile.name]: profile.workflow },
      memory: { [profile.name]: profile.memory },
      communication: { [profile.name]: profile.communication },
    },
    analysis: `${profile.name} self-benchmark against the AgentBench task suite.`,
  };
}

// ============================================================
// Persistence
// ============================================================

/** Write the full BenchmarkResults to <outputDir>/<experimentId>/benchmark-results.json. */
async function saveResults(results: BenchmarkResults, config: ExperimentConfig): Promise<void> {
  const dir = path.join(config.outputDir, config.experimentId);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'benchmark-results.json'),
      JSON.stringify(results, null, 2),
      'utf-8',
    );
    // Also write a compact per-task summary CSV for quick scanning.
    const csv = toCsv(results.task_results);
    fs.writeFileSync(path.join(dir, 'task-summary.csv'), csv, 'utf-8');
  } catch (err) {
    console.error('[benchmark] failed to save results:', err);
  }
}

function toCsv(results: TaskResult[]): string {
  const header = 'task_id,category,difficulty,status,score,tokens,time_ms,tools,interactions,failure_category';
  const rows = results.map((r) =>
    [
      r.task_id,
      r.category,
      difficultyOf(r.task_id),
      r.status,
      r.score.toFixed(3),
      r.total_token_cost,
      r.execution_time_ms,
      r.tool_trace.length,
      r.agent_interactions.length,
      r.failure_category ?? '',
    ].join(','),
  );
  return [header, ...rows].join('\n') + '\n';
}

function difficultyOf(taskId: string): string {
  const task = BENCHMARK_TASKS.find((t) => t.task_id === taskId);
  return task?.difficulty ?? 'unknown';
}

// ============================================================
// Helpers
// ============================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================
// CLI entry point — `npx tsx benchmark/agentbench/runner.ts`
// ============================================================

async function main(): Promise<void> {
  const config = createExperimentConfig(BENCHMARK_DIRS.results);
  await runBenchmark(config);
}

// Run only when invoked directly (not when imported). Cross-platform ESM check.
const isMain =
  !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    console.error('[benchmark] fatal:', err);
    process.exit(1);
  });
}

// Re-export the task catalogue for external callers.
export { BENCHMARK_TASKS, TASK_CATEGORIES, getTasksByCategory } from './tasks';
export { executeTask, evaluateResult, createBenchmarkEnvironment, cleanupEnvironment } from './adapter';
export type { TrajectoryLoggerLike } from './adapter';
