/**
 * MAS Benchmark Platform — Main Entry Point
 * Orchestrates the complete benchmark pipeline from Phase 1 to Phase 11.
 *
 * Usage:
 *   npx tsx benchmark/index.ts [--category <category>] [--task <task_id>]
 *
 * This file ties together all modules:
 *   Phase 1:  config.ts          — experiment configuration
 *   Phase 2:  agentbench/         — AgentBench tasks + adapter + runner
 *   Phase 3:  trajectories/logger — trajectory logger
 *   Phase 4:  trajectories/       — interaction + workflow loggers
 *   Phase 5:  analysis/memory     — memory analysis
 *   Phase 6:  analysis/tools      — tool analysis
 *   Phase 7:  evaluations/metrics — unified metrics
 *   Phase 8:  evaluations/failure — failure taxonomy
 *   Phase 9:  analysis/comparison — MAS comparison
 *   Phase 10: reports/generator   — report generation
 *   Phase 11: results/exporter    — data export
 */

import { createExperimentConfig, BENCHMARK_DIRS } from './config';
import type { BenchmarkResults, TaskResult, AgentBenchScore, MASMetrics, FailureTaxonomy, MASComparison } from './types';
import { BENCHMARK_TASKS, getTasksByCategory } from './agentbench/tasks';
import { runBenchmark, runSingleTask, runCategory, generateScore } from './agentbench/runner';
import { MetricsCalculator } from './evaluations/metrics';
import { FailureAnalyzer } from './evaluations/failure';
import { createMASComparison } from './analysis/comparison';
import { ReportGenerator } from './reports/generator';
import { ResultsExporter } from './results/exporter';
import { join } from 'path';

async function main() {
  const args = process.argv.slice(2);
  const categoryIdx = args.indexOf('--category');
  const taskIdx = args.indexOf('--task');

  console.log('=== Mind Agency MAS Benchmark Platform ===\n');

  // Phase 1: Create experiment configuration
  const config = createExperimentConfig();
  console.log(`Experiment ID: ${config.experimentId}`);
  console.log(`Benchmark Version: ${config.benchmarkVersion}`);
  console.log(`System: ${config.systemConfig.systemName} v${config.systemConfig.systemVersion}`);
  console.log(`Model: ${config.modelVersion}`);
  console.log(`Output: ${config.outputDir}\n`);

  const outputDir = join(BENCHMARK_DIRS.results, config.experimentId);
  const exporter = new ResultsExporter(outputDir);

  let taskResults: TaskResult[];

  if (taskIdx !== -1 && args[taskIdx + 1]) {
    // Run single task
    const taskId = args[taskIdx + 1];
    const task = BENCHMARK_TASKS.find(t => t.task_id === taskId);
    if (!task) {
      console.error(`Task not found: ${taskId}`);
      console.error(`Available: ${BENCHMARK_TASKS.map(t => t.task_id).join(', ')}`);
      process.exit(1);
    }
    console.log(`Running single task: ${taskId}`);
    taskResults = [await runSingleTask(task, config)];
  } else if (categoryIdx !== -1 && args[categoryIdx + 1]) {
    // Run single category
    const category = args[categoryIdx + 1];
    console.log(`Running category: ${category}`);
    taskResults = await runCategory(category as any, config);
  } else {
    // Run full benchmark
    console.log(`Running full benchmark: ${BENCHMARK_TASKS.length} tasks`);
    taskResults = await runBenchmark(config);
  }

  console.log(`\n=== Benchmark Complete ===`);
  console.log(`Tasks completed: ${taskResults.length}`);
  console.log(`Successes: ${taskResults.filter(r => r.status === 'success').length}`);
  console.log(`Failures: ${taskResults.filter(r => r.status === 'failure').length}`);
  console.log(`Partials: ${taskResults.filter(r => r.status === 'partial').length}`);

  // Phase 7: Calculate unified metrics
  console.log('\n--- Phase 7: Calculating MAS Metrics ---');
  const metricsCalculator = new MetricsCalculator(taskResults);
  const metrics: MASMetrics = metricsCalculator.calculateAll();
  console.log(`Overall success rate: ${(metrics.task_performance.success_rate * 100).toFixed(1)}%`);
  console.log(`Avg token cost: ${metrics.resource_efficiency.avg_token_cost_per_task.toFixed(0)}`);

  // Phase 8: Failure taxonomy
  console.log('\n--- Phase 8: Analyzing Failures ---');
  const failureAnalyzer = new FailureAnalyzer(taskResults);
  const failureTaxonomy: FailureTaxonomy = failureAnalyzer.analyze();
  console.log(`Total failures: ${failureTaxonomy.total_failures}`);
  console.log(`Most common: ${failureTaxonomy.most_common_failure}`);

  // Generate AgentBench score
  const score: AgentBenchScore = metricsCalculator.calculateScore();
  console.log(`\nAgentBench Score: ${score.overall.toFixed(2)}/100`);

  // Phase 9: MAS comparison
  console.log('\n--- Phase 9: Building MAS Comparison ---');
  const masComparison: MASComparison = createMASComparison(score.overall);
  console.log(`Compared systems: ${masComparison.systems.map(s => s.name).join(', ')}`);

  // Assemble complete results
  const results: BenchmarkResults = {
    experiment_config: config,
    agentbench_score: score,
    task_results: taskResults,
    failure_analysis: failureTaxonomy,
    mas_comparison: masComparison,
    metrics,
    generated_at: new Date().toISOString(),
  };

  // Phase 10: Generate reports
  console.log('\n--- Phase 10: Generating Reports ---');
  const reportGenerator = new ReportGenerator(results);
  const reports = reportGenerator.generateAllReports();
  for (const [filename, content] of Object.entries(reports)) {
    exporter.exportReport(content, filename);
    console.log(`  Generated: ${filename}`);
  }

  // Phase 11: Export all data
  console.log('\n--- Phase 11: Exporting Results ---');
  exporter.exportAll(results);
  console.log(`All results saved to: ${outputDir}`);

  // Print final summary
  console.log('\n=== FINAL SUMMARY ===');
  console.log(`AgentBench Score: ${score.overall.toFixed(2)}/100`);
  console.log(`Success Rate: ${(metrics.task_performance.success_rate * 100).toFixed(1)}%`);
  console.log(`Total Failures: ${failureTaxonomy.total_failures}`);
  console.log(`Most Common Failure: ${failureTaxonomy.most_common_failure}`);
  console.log(`\nReports: ${Object.keys(reports).length} files`);
  console.log(`Data files: 11 files`);
  console.log(`Output directory: ${outputDir}`);
}

main().catch(err => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
