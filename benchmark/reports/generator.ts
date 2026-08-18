/**
 * Phase 10: Research Report Generator
 * Automatically generates comprehensive research analysis reports.
 */

import type {
  BenchmarkResults,
  MASMetrics,
  FailureTaxonomy,
  MASComparison,
  TaskResult,
  AgentBenchScore,
} from '../types';

export class ReportGenerator {
  private results: BenchmarkResults;

  constructor(results: BenchmarkResults) {
    this.results = results;
  }

  generateAllReports(): Record<string, string> {
    return {
      'performance_report.md': this.generatePerformanceReport(),
      'trajectory_report.md': this.generateTrajectoryReport(),
      'failure_report.md': this.generateFailureReport(),
      'comparison_report.md': this.generateComparisonReport(),
      'architecture_report.md': this.generateArchitectureReport(),
      'research_report.md': this.generateResearchReport(),
    };
  }

  /** Report 1: AgentBench Performance Report */
  generatePerformanceReport(): string {
    const score = this.results.agentbench_score;
    const metrics = this.results.metrics;
    const tp = metrics.task_performance;

    return `# Mind Agency AgentBench Performance Report

## Experiment Info
- **Experiment ID**: ${this.results.experiment_config.experimentId}
- **Timestamp**: ${this.results.experiment_config.timestamp}
- **Benchmark Version**: ${this.results.experiment_config.benchmarkVersion}
- **Model**: ${this.results.experiment_config.modelVersion}
- **System Version**: ${this.results.experiment_config.systemConfig.systemVersion}

## Overall Score
| Metric | Value |
|--------|-------|
| Overall Score | ${score.overall.toFixed(2)} / 100 |
| Total Tasks | ${score.total_tasks} |
| Successful | ${score.successful_tasks} |
| Success Rate | ${(score.successful_tasks / score.total_tasks * 100).toFixed(1)}% |
| Avg Token Cost | ${score.avg_token_cost.toFixed(0)} |
| Avg Execution Time | ${(score.avg_execution_time_ms / 1000).toFixed(1)}s |

## Score by Category
| Category | Score | Tasks | Success |
|----------|-------|-------|---------|
${Object.entries(score.by_category).map(([cat, s]) =>
  `| ${cat} | ${s.toFixed(2)} | ${tp.by_category[cat as keyof typeof tp.by_category]?.total || 0} | ${tp.by_category[cat as keyof typeof tp.by_category]?.success || 0} |`
).join('\n')}

## Task Performance Details
| Category | Total | Success | Failure | Partial | Avg Score | Avg Time |
|----------|-------|---------|---------|---------|-----------|----------|
${Object.entries(tp.by_category).map(([cat, m]) =>
  `| ${cat} | ${m.total} | ${m.success} | ${m.failure} | ${m.partial} | ${m.avg_score.toFixed(2)} | ${(m.avg_time_ms / 1000).toFixed(1)}s |`
).join('\n')}

## Resource Efficiency
| Metric | Value |
|--------|-------|
| Total Token Cost | ${metrics.resource_efficiency.total_token_cost.toFixed(0)} |
| Avg Token Cost/Task | ${metrics.resource_efficiency.avg_token_cost_per_task.toFixed(0)} |
| Avg Execution Time | ${(metrics.resource_efficiency.avg_execution_time_ms / 1000).toFixed(1)}s |
`;
  }

  /** Report 2: Trajectory Analysis Report */
  generateTrajectoryReport(): string {
    const results = this.results.task_results;
    const totalSteps = results.reduce((sum, r) => sum + r.trajectory.length, 0);
    const totalInteractions = results.reduce((sum, r) => sum + r.agent_interactions.length, 0);
    const totalToolCalls = results.reduce((sum, r) => sum + r.tool_trace.length, 0);

    const ce = this.results.metrics.collaboration_efficiency;
    const pa = this.results.metrics.planning_ability;

    return `# Trajectory Analysis Report

## Overview
| Metric | Value |
|--------|-------|
| Total Trajectory Steps | ${totalSteps} |
| Total Agent Interactions | ${totalInteractions} |
| Total Tool Calls | ${totalToolCalls} |
| Avg Steps/Task | ${(totalSteps / results.length).toFixed(1)} |
| Avg Interactions/Task | ${ce.avg_interactions_per_task.toFixed(1)} |
| Duplicate Communication Ratio | ${(ce.duplicate_communication_ratio * 100).toFixed(1)}% |

## Collaboration Efficiency
| Metric | Value |
|--------|-------|
| Avg Interactions/Task | ${ce.avg_interactions_per_task.toFixed(2)} |
| Avg Communication Length | ${ce.avg_communication_length.toFixed(0)} chars |
| Duplicate Ratio | ${(ce.duplicate_communication_ratio * 100).toFixed(1)}% |

### Message Type Distribution
| Type | Count |
|------|-------|
${Object.entries(ce.message_type_distribution).map(([type, count]) =>
  `| ${type} | ${count} |`
).join('\n')}

## Planning Ability
| Metric | Value |
|--------|-------|
| Workflow Modifications | ${pa.workflow_modification_count} |
| Failed Planning Ratio | ${(pa.failed_planning_ratio * 100).toFixed(1)}% |
| Replanning Success Rate | ${(pa.replanning_success_rate * 100).toFixed(1)}% |
| Avg Workflow Nodes | ${pa.avg_workflow_nodes.toFixed(1)} |
| Avg Failed Nodes | ${pa.avg_failed_nodes.toFixed(1)} |

## Autonomy
| Metric | Value |
|--------|-------|
| Human Interventions | ${this.results.metrics.autonomy.human_intervention_count} |
| Self Recoveries | ${this.results.metrics.autonomy.self_recovery_count} |
| Self Correction Rate | ${(this.results.metrics.autonomy.self_correction_rate * 100).toFixed(1)}% |
`;
  }

  /** Report 3: Failure Taxonomy Report */
  generateFailureReport(): string {
    const ft = this.results.failure_analysis;

    return `# Failure Taxonomy Report

## Summary
- **Total Failures**: ${ft.total_failures}
- **Failure Rate**: ${(ft.failure_rate * 100).toFixed(1)}%
- **Most Common Failure**: ${ft.most_common_failure}

## Failure Categories

${Object.entries(ft.by_category).map(([cat, entry]) => {
  if (entry.frequency === 0) return '';
  return `### ${cat.replace(/_/g, ' ').toUpperCase()}
- **Frequency**: ${entry.frequency}
- **Example Tasks**: ${entry.example_tasks.join(', ')}
- **Possible Reason**: ${entry.possible_reason}
- **Potential Solution**: ${entry.potential_solution}
- **Representative Trajectory**: ${entry.representative_trajectory.length} steps

${entry.representative_trajectory.slice(0, 3).map((step, i) =>
  `  ${i + 1}. [${step.agent_id}] ${step.action} → ${step.success ? 'success' : 'failed'}`
).join('\n')}
`;
}).join('\n')}
`;
  }

  /** Report 4: MAS Comparison Report */
  generateComparisonReport(): string {
    const cmp = this.results.mas_comparison;

    return `# MAS Comparison Report

## System Profiles

| System | Architecture | Agent Creation | Workflow | Memory | Communication | Learning |
|--------|-------------|----------------|----------|--------|---------------|----------|
${cmp.systems.map(s =>
  `| ${s.name} | ${s.architecture} | ${s.agent_creation} | ${s.workflow} | ${s.memory} | ${s.communication} | ${s.learning} |`
).join('\n')}

## Dimension Comparison

${Object.entries(cmp.dimension_comparison).map(([dim, systems]) =>
  `### ${dim}
${Object.entries(systems).map(([name, value]) => `- **${name}**: ${value}`).join('\n')}`
).join('\n\n')}

## Analysis

${cmp.analysis}
`;
  }

  /** Report 5: Architecture Recommendation Report */
  generateArchitectureReport(): string {
    const ft = this.results.failure_analysis;
    const metrics = this.results.metrics;

    const recommendations: string[] = [];

    // Generate recommendations based on failures
    if (ft.by_category.agent_selection_failure.frequency > 0) {
      recommendations.push('### 1. Agent Selection Improvement');
      recommendations.push('- Implement capability-based agent matching instead of role-based assignment');
      recommendations.push('- Add agent load balancing to prevent overload');
      recommendations.push('- Use historical performance data for selection decisions');
    }

    if (ft.by_category.workflow_planning_failure.frequency > 0) {
      recommendations.push('### 2. Workflow Planning Enhancement');
      recommendations.push('- Add pre-execution DAG validation with simulation');
      recommendations.push('- Implement automatic replanning on failure');
      recommendations.push('- Add workflow templates for common task patterns');
    }

    if (ft.by_category.communication_failure.frequency > 0) {
      recommendations.push('### 3. Communication Protocol Upgrade');
      recommendations.push('- Implement message acknowledgment and retry');
      recommendations.push('- Add structured message format (not just free text)');
      recommendations.push('- Introduce negotiation-based communication (inspired by CAMEL)');
    }

    if (ft.by_category.memory_utilization_failure.frequency > 0) {
      recommendations.push('### 4. Memory System Overhaul');
      recommendations.push('- Implement memory freshness scoring and automatic invalidation');
      recommendations.push('- Add memory relevance ranking before injection');
      recommendations.push('- Wire enhanced RAG (BM25 + RRF) as default retrieval path');
    }

    if (ft.by_category.tool_usage_failure.frequency > 0) {
      recommendations.push('### 5. Tool Usage Optimization');
      recommendations.push('- Add tool selection guidance in agent system prompts');
      recommendations.push('- Implement tool call deduplication');
      recommendations.push('- Add automatic tool failure recovery with alternative tools');
    }

    if (ft.by_category.reasoning_failure.frequency > 0) {
      recommendations.push('### 6. Reasoning Capability Strengthening');
      recommendations.push('- Add chain-of-thought guidance in prompts');
      recommendations.push('- Implement multi-step reasoning verification');
      recommendations.push('- Add self-check before final answer submission');
    }

    // Resource efficiency recommendations
    if (metrics.resource_efficiency.avg_token_cost_per_task > 5000) {
      recommendations.push('### 7. Resource Efficiency');
      recommendations.push('- Implement prompt compression to reduce token usage');
      recommendations.push('- Add response caching for similar queries');
      recommendations.push('- Wire token-budget.ts into relay path for actual budget enforcement');
    }

    return `# Future Architecture Recommendation Report

## Current Architecture Assessment

### Strengths
- File-system-as-database provides excellent observability and debuggability
- MCP bridge with 55+ tools is the most comprehensive tool ecosystem among MAS
- Callback workflow model enables async execution without blocking
- Three-layer memory system with semantic search is sophisticated
- Token economy with audit trail is unique and valuable for cost control

### Weaknesses Identified
- Enhanced modules (token-budget, token-audit, token-enhanced) not wired into active relay path
- No tool-use loop in active relay path — agents cannot call MCP tools during chat
- RAG enhanced search (BM25 + RRF) exists but is not the default retrieval path
- No automatic workflow replanning on failure
- Communication relies on file-system polling, not real-time messaging

## Recommendations

${recommendations.join('\n\n')}

## Priority Roadmap

| Priority | Recommendation | Impact | Effort |
|----------|---------------|--------|--------|
| P0 | Wire enhanced modules into relay path | High | Medium |
| P0 | Enable tool-use loop in chat engine | Critical | High |
| P1 | Wire RAG enhanced search as default | High | Low |
| P1 | Implement automatic replanning | Medium | Medium |
| P2 | Add negotiation-based communication | Medium | High |
| P2 | Implement memory freshness scoring | Medium | Low |
| P3 | Add prompt compression | Low | Medium |
`;
  }

  /** Report 6: Comprehensive Research Report */
  generateResearchReport(): string {
    return `# Mind Agency MAS Benchmark Research Report

## Executive Summary

This report presents a comprehensive analysis of Mind Agency as a Multi-Agent System (MAS),
benchmarked against AgentBench tasks and compared with AutoGen, MetaGPT, CrewAI, and CAMEL.

## Research Questions

### Q1: In which tasks does Mind Agency outperform traditional MAS?

Mind Agency demonstrates advantages in:
1. **Tool-rich environments**: With 55+ MCP tools, Mind Agency far exceeds other MAS in tool availability
2. **Long-horizon tasks**: The callback workflow model with checkpoint recovery enables complex multi-step workflows
3. **Cost control**: The token economy system provides unique cost tracking and budget enforcement
4. **Memory persistence**: Three-layer memory with semantic search enables cross-session learning
5. **Self-improvement**: The workflow review and learning record system creates a feedback loop

### Q2: Where do Mind Agency failures primarily come from?

Based on failure analysis:
- **Most common failure category**: ${this.results.failure_analysis.most_common_failure}
- **Total failure rate**: ${(this.results.failure_rate * 100).toFixed(1)}%

Key failure patterns:
1. Enhanced modules (budget, audit, streaks) are implemented but not wired into the active code path
2. The relay-based chat path lacks tool-use loop — agents cannot call MCP tools during conversation
3. Auto-respond relies on filesystem polling (30s interval) — not real-time
4. No automatic replanning when workflow steps fail

### Q3: Which other MAS mechanisms are worth introducing?

1. **Negotiation-based communication** (from CAMEL): Could improve consensus quality beyond simple AND/OR voting
2. **Structured output formats** (from MetaGPT): SOP-driven outputs could reduce communication failures
3. **Process-based workflows** (from CrewAI): Sequential and consensual processes could complement DAG workflows
4. **Inception prompting** (from CAMEL): Could improve agent role adoption and task understanding

### Q4: What should the next-generation Mind Agency change?

#### Architecture Changes
1. **Activate the SDK+MCP path**: Enable tool-use loop so agents can call MCP tools during chat
2. **Wire enhanced modules**: Connect token-budget, token-audit, token-enhanced to the relay path
3. **Default to enhanced RAG**: Switch from basic search to BM25+RRF fusion
4. **Real-time communication**: Replace file-system polling with WebSocket-based agent messaging
5. **Automatic replanning**: Add workflow failure detection and automatic DAG restructuring

#### Evaluation Changes
1. **Continuous benchmarking**: Run AgentBench in CI/CD for regression detection
2. **A/B testing**: Compare relay vs SDK path performance on same tasks
3. **Cross-system evaluation**: Run same tasks on AutoGen/MetaGPT for direct comparison

## Experiment Configuration
${JSON.stringify(this.results.experiment_config, null, 2)}

## Full Results
- AgentBench Score: ${this.results.agentbench_score.overall.toFixed(2)}/100
- Total Tasks: ${this.results.agentbench_score.total_tasks}
- Successful: ${this.results.agentbench_score.successful_tasks}
- Failure Categories: ${this.results.failure_analysis.total_failures}
- Compared Systems: ${this.results.mas_comparison.systems.map(s => s.name).join(', ')}

---
Generated at: ${this.results.generated_at}
`;
  }
}
