/**
 * MAS Benchmark Platform — Shared Types
 * Unified type definitions for all benchmark modules.
 */

// ============================================================
// Phase 1: Experiment Configuration
// ============================================================

export interface ExperimentConfig {
  experimentId: string;
  timestamp: string;
  benchmarkVersion: string;
  modelVersion: string;
  promptVersion: string;
  systemConfig: SystemConfiguration;
  outputDir: string;
  repeatable: boolean;
}

export interface SystemConfiguration {
  systemName: string;
  systemVersion: string;
  architecture: string;
  agents: AgentConfig[];
  workflowEngine: boolean;
  memorySystem: boolean;
  ragEnabled: boolean;
  tokenEconomy: boolean;
  consensusEngine: boolean;
  mcpTools: number;
  apiRoutes: number;
}

export interface AgentConfig {
  name: string;
  role: string;
  model: string;
  permissions: string[];
}

// ============================================================
// Phase 2: AgentBench Task Definitions
// ============================================================

export type TaskCategory = 'tool_usage' | 'knowledge' | 'reasoning' | 'long_horizon';

export interface BenchmarkTask {
  task_id: string;
  category: TaskCategory;
  task_description: string;
  initial_prompt: string;
  environment_state: Record<string, any>;
  expected_output?: string;
  evaluation_criteria?: EvaluationCriteria;
  max_steps?: number;
  timeout_ms?: number;
  difficulty: 'easy' | 'medium' | 'hard' | 'expert';
}

export interface EvaluationCriteria {
  metric: string;
  threshold?: number;
  exact_match?: boolean;
  contains?: string[];
  human_judge?: boolean;
}

export interface TaskResult {
  task_id: string;
  category: TaskCategory;
  status: 'success' | 'failure' | 'partial' | 'timeout' | 'error';
  final_answer: string;
  expected_answer?: string;
  score: number;
  execution_time_ms: number;
  total_token_cost: number;
  trajectory: TrajectoryStep[];
  agent_interactions: AgentInteraction[];
  workflow_trace?: WorkflowTrace;
  memory_trace: MemoryTraceEntry[];
  tool_trace: ToolTraceEntry[];
  failure_category?: FailureCategory;
  timestamp: string;
}

// ============================================================
// Phase 3: Trajectory Logger
// ============================================================

export interface TrajectoryStep {
  step_index: number;
  time: string;
  agent_id: string;
  agent_role: string;
  agent_goal: string;
  input_context: string;
  reasoning_summary: string;
  action: string;
  tool_called: string | null;
  tool_input: Record<string, any> | null;
  tool_output: string | null;
  observation: string;
  next_decision: string;
  token_cost: number;
  execution_time_ms: number;
  success: boolean;
}

// ============================================================
// Phase 4: Multi-Agent Collaboration Data
// ============================================================

export type MessageType = 'request' | 'response' | 'critique' | 'approval' | 'disagreement';

export interface AgentInteraction {
  time: string;
  sender: string;
  receiver: string;
  message_type: MessageType;
  content_summary: string;
  purpose: string;
  task_id?: string;
}

export interface AgentSelection {
  task: string;
  task_id: string;
  available_agents: string[];
  selected_agents: string[];
  selection_reason: string;
  timestamp: string;
}

export interface WorkflowTrace {
  workflow_id: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  execution_order: string[];
  failed_nodes: string[];
  retry_count: number;
  total_duration_ms: number;
}

export interface WorkflowNode {
  id: string;
  agent: string;
  action: string;
  status: 'pending' | 'in_progress' | 'waiting' | 'completed' | 'failed' | 'skipped';
  duration_ms: number;
  retries: number;
}

export interface WorkflowEdge {
  from: string;
  to: string;
  condition?: string;
}

// ============================================================
// Phase 5: Memory Analysis
// ============================================================

export interface MemoryTraceEntry {
  time: string;
  agent_id: string;
  memory_type: 'short_term' | 'long_term' | 'entity';
  operation: 'read' | 'write' | 'delete';
  key: string;
  retrieved_information: string;
  used_in_decision: boolean;
  future_effect: string;
  task_id?: string;
}

export interface MemoryAnalysis {
  retrieval_frequency: number;
  write_frequency: number;
  utilization_rate: number;
  performance_improvement: number;
  failure_cases: MemoryFailureCase[];
}

export interface MemoryFailureCase {
  task_id: string;
  agent_id: string;
  failure_type: 'stale_memory' | 'irrelevant_retrieval' | 'missing_memory' | 'conflicting_memory';
  description: string;
}

// ============================================================
// Phase 6: Tool/MCP Call Analysis
// ============================================================

export interface ToolTraceEntry {
  time: string;
  agent_id: string;
  tool: string;
  purpose: string;
  success: boolean;
  failure_reason: string | null;
  execution_time_ms: number;
  task_id?: string;
}

export interface ToolAnalysis {
  total_calls: number;
  success_rate: number;
  tool_selection_accuracy: number;
  unnecessary_calls: number;
  repeated_calls: number;
  failure_recovery_rate: number;
  by_tool: Record<string, ToolStats>;
}

export interface ToolStats {
  calls: number;
  successes: number;
  failures: number;
  avg_execution_time_ms: number;
  common_failures: string[];
}

// ============================================================
// Phase 7: MAS Unified Evaluation Metrics
// ============================================================

export interface MASMetrics {
  task_performance: TaskPerformanceMetrics;
  collaboration_efficiency: CollaborationMetrics;
  planning_ability: PlanningMetrics;
  memory_ability: MemoryMetrics;
  autonomy: AutonomyMetrics;
  resource_efficiency: ResourceMetrics;
}

export interface TaskPerformanceMetrics {
  success_rate: number;
  accuracy: number;
  avg_completion_time_ms: number;
  by_category: Record<TaskCategory, CategoryMetrics>;
}

export interface CategoryMetrics {
  total: number;
  success: number;
  failure: number;
  partial: number;
  avg_score: number;
  avg_time_ms: number;
}

export interface CollaborationMetrics {
  avg_interactions_per_task: number;
  avg_communication_length: number;
  duplicate_communication_ratio: number;
  message_type_distribution: Record<MessageType, number>;
}

export interface PlanningMetrics {
  workflow_modification_count: number;
  failed_planning_ratio: number;
  replanning_success_rate: number;
  avg_workflow_nodes: number;
  avg_failed_nodes: number;
}

export interface MemoryMetrics {
  retrieval_rate: number;
  utilization_rate: number;
  performance_improvement_after_memory: number;
  avg_retrievals_per_task: number;
}

export interface AutonomyMetrics {
  human_intervention_count: number;
  self_recovery_count: number;
  self_correction_rate: number;
  auto_respond_trigger_rate: number;
}

export interface ResourceMetrics {
  total_token_cost: number;
  avg_token_cost_per_task: number;
  total_tool_cost: number;
  avg_execution_time_ms: number;
  by_category: Record<TaskCategory, ResourceCategoryMetrics>;
}

export interface ResourceCategoryMetrics {
  avg_tokens: number;
  avg_time_ms: number;
  avg_tool_calls: number;
}

// ============================================================
// Phase 8: Failure Taxonomy
// ============================================================

export type FailureCategory =
  | 'agent_selection_failure'
  | 'workflow_planning_failure'
  | 'communication_failure'
  | 'memory_utilization_failure'
  | 'tool_usage_failure'
  | 'reasoning_failure'
  | 'resource_inefficiency';

export interface FailureAnalysisEntry {
  failure_type: FailureCategory;
  frequency: number;
  example_tasks: string[];
  representative_trajectory: TrajectoryStep[];
  possible_reason: string;
  potential_solution: string;
}

export interface FailureTaxonomy {
  total_failures: number;
  by_category: Record<FailureCategory, FailureAnalysisEntry>;
  failure_rate: number;
  most_common_failure: FailureCategory;
}

// ============================================================
// Phase 9: MAS Comparison Framework
// ============================================================

export type ArchitectureType = 'centralized' | 'decentralized' | 'hierarchical';
export type AgentCreationType = 'fixed' | 'dynamic' | 'evolutionary';
export type WorkflowType = 'predefined' | 'generated' | 'adaptive';
export type MemoryType = 'none' | 'retrieval' | 'learning_based';
export type CommunicationType = 'message_passing' | 'negotiation' | 'voting';
export type EvaluationType = 'external' | 'self_evaluation';
export type LearningType = 'no_learning' | 'feedback_learning' | 'self_improvement';

export interface MASSystemProfile {
  name: string;
  architecture: ArchitectureType;
  agent_creation: AgentCreationType;
  workflow: WorkflowType;
  memory: MemoryType;
  communication: CommunicationType;
  evaluation: EvaluationType;
  learning: LearningType;
  benchmark_score?: number;
  notes?: string;
}

export interface MASComparison {
  systems: MASSystemProfile[];
  dimension_comparison: Record<string, Record<string, string>>;
  analysis: string;
}

// ============================================================
// Phase 11: Final Results Export
// ============================================================

export interface BenchmarkResults {
  experiment_config: ExperimentConfig;
  agentbench_score: AgentBenchScore;
  task_results: TaskResult[];
  failure_analysis: FailureTaxonomy;
  mas_comparison: MASComparison;
  metrics: MASMetrics;
  generated_at: string;
}

export interface AgentBenchScore {
  overall: number;
  by_category: Record<TaskCategory, number>;
  total_tasks: number;
  successful_tasks: number;
  avg_token_cost: number;
  avg_execution_time_ms: number;
}
