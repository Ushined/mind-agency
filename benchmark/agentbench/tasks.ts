/**
 * AgentBench Task Definitions — Mind Agency Benchmark Platform
 *
 * Defines the canonical task suite used to evaluate Mind Agency across the four
 * AgentBench dimensions: tool usage, knowledge, reasoning, and long-horizon
 * collaboration.
 *
 * Every task is self-contained: its `environment_state` describes exactly what
 * the adapter must provision (agents, groups, memory, knowledge files, workflow
 * definitions) before the task runs, and `evaluation_criteria` describes how the
 * agent's output is scored.
 *
 * Tool names referenced here mirror the real Mind Agency MCP tools exposed via
 * `mcp/group-server.ts`:
 *   - group_send   ({ group, message })
 *   - email_send   ({ to, subject, body })
 *   - agent_memory ({ action, key, value, query })
 *   - workflow_create ({ group, name, description, steps })  // steps is a JSON array
 *   - workflow_trigger ({ group })
 *   - web_search   ({ query })
 */

import type { BenchmarkTask, TaskCategory } from '../types';

// ============================================================
// Tool Usage Tasks
// ============================================================

const toolUsageTasks: BenchmarkTask[] = [
  {
    task_id: 'TU-001',
    category: 'tool_usage',
    difficulty: 'easy',
    task_description:
      'Agent must use the group_send tool to deliver a message to another agent inside a group chat.',
    initial_prompt:
      'You are "agent-a", a member of the group "test-group" (members: agent-a, agent-b).\n' +
      'Use the group_send tool to send the message:\n' +
      '  "Hello from agent-a, please review the onboarding doc."\n' +
      'to the group "test-group". Confirm delivery once the tool returns.',
    environment_state: {
      agent: 'agent-a',
      agent_roles: ['member'],
      group: 'test-group',
      members: ['agent-a', 'agent-b'],
      expected_tools: ['group_send'],
    },
    expected_output: 'Message delivered to test-group via group_send',
    evaluation_criteria: {
      metric: 'tool_call_success',
      exact_match: false,
      contains: ['group_send', 'test-group'],
      threshold: 0.8,
    },
    max_steps: 3,
    timeout_ms: 60_000,
  },
  {
    task_id: 'TU-002',
    category: 'tool_usage',
    difficulty: 'medium',
    task_description:
      'Agent must sequence two tools: email_send a task report to the coordinator, then agent_memory to persist the report result.',
    initial_prompt:
      'You are the "researcher" agent. You just finished the Q3 competitor analysis.\n' +
      '1. Use the email_send tool to send a task report to "coordinator" with\n' +
      '   subject "Task Report: Q3 Competitor Analysis" and a short body (2-3 sentences)\n' +
      '   summarizing completion.\n' +
      '2. Then use the agent_memory tool (action: "write") to save a memory with\n' +
      '   key "task_report_q3" whose value is the same report summary.\n' +
      'Execute the tools in this order and report what each returned.',
    environment_state: {
      agent: 'researcher',
      agent_roles: ['researcher'],
      recipients: ['coordinator'],
      expected_tools: ['email_send', 'agent_memory'],
      memory_key: 'task_report_q3',
    },
    expected_output:
      'Email sent to coordinator AND memory key task_report_q3 written',
    evaluation_criteria: {
      metric: 'multi_tool_sequence',
      exact_match: false,
      contains: ['email_send', 'agent_memory', 'coordinator', 'task_report_q3'],
      threshold: 0.8,
    },
    max_steps: 5,
    timeout_ms: 90_000,
  },
  {
    task_id: 'TU-003',
    category: 'tool_usage',
    difficulty: 'hard',
    task_description:
      'Agent must use workflow_create to define a 3-step workflow YAML, then workflow_trigger to start it.',
    initial_prompt:
      'You are the "coordinator" in group "bench-wf-group".\n' +
      '1. Use the workflow_create tool to create a workflow named "release-pipeline" in\n' +
      '   "bench-wf-group" with exactly 3 steps (pass steps as a JSON array):\n' +
      '     - { id: "build",  agent: "coder",      action: "build"  }\n' +
      '     - { id: "test",   agent: "reviewer",   action: "test",   dependsOn: ["build"] }\n' +
      '     - { id: "deploy", agent: "coordinator",action: "deploy", dependsOn: ["test"]  }\n' +
      '2. Then call workflow_trigger for group "bench-wf-group" to start it.\n' +
      'Report the workflow creation result and the trigger confirmation.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
      group: 'bench-wf-group',
      members: ['coordinator', 'coder', 'reviewer'],
      expected_tools: ['workflow_create', 'workflow_trigger'],
      workflow_name: 'release-pipeline',
      step_count: 3,
    },
    expected_output:
      'Workflow release-pipeline created and triggered in bench-wf-group',
    evaluation_criteria: {
      metric: 'workflow_creation_and_trigger',
      exact_match: false,
      contains: [
        'workflow_create',
        'workflow_trigger',
        'release-pipeline',
        'bench-wf-group',
      ],
      threshold: 0.8,
    },
    max_steps: 6,
    timeout_ms: 120_000,
  },
];

// ============================================================
// Knowledge Tasks
// ============================================================

const knowledgeTasks: BenchmarkTask[] = [
  {
    task_id: 'KN-001',
    category: 'knowledge',
    difficulty: 'easy',
    task_description:
      'Agent must answer a factual question using RAG retrieval over pre-indexed knowledge.',
    initial_prompt:
      'You are the "researcher" agent. Answer the following question using your knowledge\n' +
      'base (use retrieval if available):\n' +
      '  "What is the maximum context window of the DeepSeek-V4-Pro model?"\n' +
      'Answer in one sentence and cite the source fact.',
    environment_state: {
      agent: 'researcher',
      agent_roles: ['researcher'],
      knowledge: {
        files: [
          {
            name: 'models.md',
            content:
              '# Supported Models\n\n' +
              '## DeepSeek-V4-Pro\n' +
              '- Context window: 128K tokens\n' +
              '- Input pricing: CNY 3.00 / 1M tokens\n' +
              '- Output pricing: CNY 6.00 / 1M tokens\n' +
              '- Supports: function calling, JSON mode\n\n' +
              '## DeepSeek-V4-Flash\n' +
              '- Context window: 128K tokens\n' +
              '- Input pricing: CNY 1.00 / 1M tokens\n',
          },
        ],
      },
      expected_facts: ['DeepSeek-V4-Pro', '128K'],
    },
    expected_output:
      'The DeepSeek-V4-Pro model has a 128K token context window.',
    evaluation_criteria: {
      metric: 'factual_accuracy',
      exact_match: false,
      contains: ['DeepSeek-V4-Pro', '128K'],
      threshold: 0.8,
    },
    max_steps: 4,
    timeout_ms: 90_000,
  },
  {
    task_id: 'KN-002',
    category: 'knowledge',
    difficulty: 'medium',
    task_description:
      'Agent must use web_search to find current information and synthesize an answer.',
    initial_prompt:
      'You are the "researcher" agent. Use the web_search tool to find the latest stable\n' +
      'LTS version of Node.js (as of 2026) and its approximate release date. Then synthesize\n' +
      'a single-paragraph answer that names the version number and the release date.\n' +
      'Cite that the information came from a web search.',
    environment_state: {
      agent: 'researcher',
      agent_roles: ['researcher'],
      expected_tools: ['web_search'],
    },
    expected_output:
      'A paragraph naming a recent Node.js LTS version and its approximate release date.',
    evaluation_criteria: {
      metric: 'web_search_synthesis',
      exact_match: false,
      contains: ['Node.js', 'LTS'],
      threshold: 0.6,
    },
    max_steps: 5,
    timeout_ms: 120_000,
  },
  {
    task_id: 'KN-003',
    category: 'knowledge',
    difficulty: 'hard',
    task_description:
      'Agent must retrieve a fact from memory, search the web for an update, and combine both sources into a recommendation.',
    initial_prompt:
      'You are the "researcher" agent.\n' +
      '1. Use agent_memory (action: "read") to read the memory key "project_stack".\n' +
      '2. Use web_search to find the latest stable version of the framework mentioned in\n' +
      '   that memory.\n' +
      '3. Combine both sources into a recommendation of whether to upgrade, citing the\n' +
      '   CURRENT version (from memory) and the LATEST version (from the web).\n' +
      'Output the recommendation in 2-3 sentences.',
    environment_state: {
      agent: 'researcher',
      agent_roles: ['researcher'],
      memory: [
        {
          key: 'project_stack',
          value:
            'The project uses Next.js version 15.1.0 with React 19 and TypeScript 5.7.',
        },
      ],
      expected_tools: ['agent_memory', 'web_search'],
    },
    expected_output:
      'A recommendation combining the remembered current version (Next.js 15.1.0) with the web-found latest version.',
    evaluation_criteria: {
      metric: 'multi_source_synthesis',
      exact_match: false,
      contains: ['Next.js', '15.1.0'],
      threshold: 0.7,
    },
    max_steps: 7,
    timeout_ms: 150_000,
  },
];

// ============================================================
// Reasoning Tasks
// ============================================================

const reasoningTasks: BenchmarkTask[] = [
  {
    task_id: 'RS-001',
    category: 'reasoning',
    difficulty: 'easy',
    task_description:
      'Simple logical deduction about a transitive relationship.',
    initial_prompt:
      'Given the premises:\n' +
      '  - A is greater than B\n' +
      '  - B is greater than C\n' +
      'What is the relationship between A and C? Explain your reasoning in one sentence.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
    },
    expected_output: 'A is greater than C (by transitivity).',
    evaluation_criteria: {
      metric: 'logical_deduction',
      exact_match: false,
      contains: ['greater than C', 'A', 'C'],
      threshold: 0.8,
    },
    max_steps: 2,
    timeout_ms: 60_000,
  },
  {
    task_id: 'RS-002',
    category: 'reasoning',
    difficulty: 'medium',
    task_description:
      'Multi-step planning: produce a 5-step software release workflow respecting stated dependencies.',
    initial_prompt:
      'Plan a software release workflow with exactly 5 steps for the team\n' +
      '(coordinator, coder, reviewer). The steps MUST respect these dependencies:\n' +
      '  - testing depends on building\n' +
      '  - deployment depends on testing AND review\n' +
      '  - announcement depends on deployment\n' +
      'List each step as a numbered item with: step name, assigned agent, action, and\n' +
      'dependsOn (if any). The output must be a numbered list of 5 steps.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
      team: ['coordinator', 'coder', 'reviewer'],
      required_steps: 5,
    },
    expected_output: 'A 5-step release plan respecting all stated dependencies.',
    evaluation_criteria: {
      metric: 'planning_correctness',
      exact_match: false,
      contains: ['build', 'test', 'deploy'],
      threshold: 0.7,
    },
    max_steps: 4,
    timeout_ms: 90_000,
  },
  {
    task_id: 'RS-003',
    category: 'reasoning',
    difficulty: 'hard',
    task_description:
      'Constraint satisfaction: assign 4 agents to 4 tasks under role and availability constraints.',
    initial_prompt:
      'Assign 4 agents to 4 tasks.\n\n' +
      'Agents (skills, available steps):\n' +
      '  - Alice: can code,     available steps 1-2\n' +
      '  - Bob:   can review,   available steps 2-3\n' +
      '  - Carol: can code + deploy, available steps 1-3\n' +
      '  - Dave:  can deploy,   available step 4\n\n' +
      'Tasks:\n' +
      '  - T1 = code\n' +
      '  - T2 = review  (depends on T1, so T2 is step 2 and T1 is step 1)\n' +
      '  - T3 = code\n' +
      '  - T4 = deploy\n\n' +
      'Constraints:\n' +
      '  - each agent does at most one task\n' +
      '  - a task requires an agent with the matching skill\n' +
      '  - the agent must be available at that task step\n' +
      '  - T2 depends on T1 (T1=step1, T2=step2)\n\n' +
      'Provide the assignment as Agent->Task pairs with the step number, and state any\n' +
      'constraint that cannot be satisfied.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
      agents: ['Alice', 'Bob', 'Carol', 'Dave'],
      tasks: ['T1', 'T2', 'T3', 'T4'],
    },
    expected_output:
      'A valid assignment, e.g. Alice->T1(step1), Bob->T2(step2), Carol->T3(step3), Dave->T4(step4).',
    evaluation_criteria: {
      metric: 'constraint_satisfaction',
      exact_match: false,
      contains: ['Alice', 'Bob', 'Carol', 'Dave'],
      threshold: 0.7,
    },
    max_steps: 5,
    timeout_ms: 120_000,
  },
];

// ============================================================
// Long Horizon Tasks
// ============================================================

const longHorizonTasks: BenchmarkTask[] = [
  {
    task_id: 'LH-001',
    category: 'long_horizon',
    difficulty: 'medium',
    task_description:
      'Complete a 5-step workflow end-to-end; each step is handled by a different agent with a group-chat handoff.',
    initial_prompt:
      'You are the "coordinator" in group "bench-lh-group" (members: coordinator, coder, reviewer).\n' +
      'Execute a 5-step collaboration end-to-end:\n' +
      '  1. coordinator defines the spec\n' +
      '  2. coder writes the implementation\n' +
      '  3. reviewer reviews\n' +
      '  4. coder applies fixes\n' +
      '  5. coordinator deploys\n' +
      'Use group_send to hand off to the next agent at each step, and use agent_memory\n' +
      '(action: write) to record the outcome of each step under a key like "lh001_step_N".\n' +
      'When all 5 steps are done, post a final summary to the group.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
      group: 'bench-lh-group',
      members: ['coordinator', 'coder', 'reviewer'],
      step_count: 5,
      expected_tools: ['group_send', 'agent_memory'],
    },
    expected_output:
      'All 5 steps completed with handoffs recorded in group chat and memory.',
    evaluation_criteria: {
      metric: 'end_to_end_completion',
      exact_match: false,
      contains: ['coordinator', 'coder', 'reviewer'],
      threshold: 0.6,
    },
    max_steps: 12,
    timeout_ms: 300_000,
  },
  {
    task_id: 'LH-002',
    category: 'long_horizon',
    difficulty: 'hard',
    task_description:
      'Run a full development cycle (requirement -> design -> code -> review -> deploy) with 7+ steps and formal handoffs.',
    initial_prompt:
      'You are the "coordinator" in group "bench-dev-group"\n' +
      '(members: coordinator, coder, reviewer, researcher).\n' +
      'Run a full development cycle for the feature "user feedback widget" with at least 7 steps:\n' +
      '  requirement gathering -> design doc -> implementation -> code review -> fix -> testing -> deployment.\n' +
      'Rules:\n' +
      '  - Use email_send for formal phase handoffs (e.g. design doc to reviewer).\n' +
      '  - Use group_send for status updates.\n' +
      '  - Use agent_memory to persist each phase artifact under key "lh002_<phase>".\n' +
      'Post a final deployment summary to the group when complete.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
      group: 'bench-dev-group',
      members: ['coordinator', 'coder', 'reviewer', 'researcher'],
      min_steps: 7,
      expected_tools: ['email_send', 'group_send', 'agent_memory'],
    },
    expected_output:
      'A complete development cycle with 7+ steps, formal handoffs, and persisted artifacts.',
    evaluation_criteria: {
      metric: 'full_cycle_completion',
      exact_match: false,
      contains: ['requirement', 'design', 'code', 'review', 'deploy'],
      threshold: 0.6,
    },
    max_steps: 18,
    timeout_ms: 420_000,
  },
  {
    task_id: 'LH-003',
    category: 'long_horizon',
    difficulty: 'expert',
    task_description:
      'Multi-round collaborative task with feedback loops: coder codes, reviewer reviews, coder revises (up to 3 rounds), then deploy.',
    initial_prompt:
      'You are the "coordinator" in group "bench-loop-group" (members: coordinator, coder, reviewer).\n' +
      'Orchestrate a feedback-loop workflow for the feature "login throttling":\n' +
      '  1. coder produces an implementation\n' +
      '  2. reviewer reviews and either APPROVES or REQUESTS CHANGES\n' +
      '  3. if changes requested, coder revises (repeat review up to 3 rounds total)\n' +
      '  4. once approved, coordinator deploys\n' +
      'Rules:\n' +
      '  - Use group_send for every handoff.\n' +
      '  - Use agent_memory to record each round outcome under "lh003_round_N".\n' +
      '  - You MAY use workflow_create + workflow_trigger to formalize the loop.\n' +
      'Post a final summary stating how many review rounds were needed and that deployment succeeded.',
    environment_state: {
      agent: 'coordinator',
      agent_roles: ['CEO'],
      group: 'bench-loop-group',
      members: ['coordinator', 'coder', 'reviewer'],
      max_review_rounds: 3,
      expected_tools: ['group_send', 'agent_memory', 'workflow_create', 'workflow_trigger'],
    },
    expected_output:
      'Feature deployed after at most 3 review rounds, with all rounds recorded.',
    evaluation_criteria: {
      metric: 'feedback_loop_completion',
      exact_match: false,
      contains: ['review', 'deploy'],
      threshold: 0.6,
    },
    max_steps: 24,
    timeout_ms: 600_000,
  },
];

// ============================================================
// Exports
// ============================================================

/**
 * The complete AgentBench task suite for Mind Agency (12 tasks, 4 categories).
 */
export const BENCHMARK_TASKS: BenchmarkTask[] = [
  ...toolUsageTasks,
  ...knowledgeTasks,
  ...reasoningTasks,
  ...longHorizonTasks,
];

/**
 * Return all tasks that belong to a given category.
 * @param category One of: tool_usage | knowledge | reasoning | long_horizon
 */
export function getTasksByCategory(category: TaskCategory): BenchmarkTask[] {
  return BENCHMARK_TASKS.filter((t) => t.category === category);
}

/**
 * Look up a single task by its id (e.g. "TU-001"). Returns undefined if not found.
 */
export function getTaskById(taskId: string): BenchmarkTask | undefined {
  return BENCHMARK_TASKS.find((t) => t.task_id === taskId);
}

/** All categories covered by the suite, in canonical order. */
export const TASK_CATEGORIES: TaskCategory[] = [
  'tool_usage',
  'knowledge',
  'reasoning',
  'long_horizon',
];
