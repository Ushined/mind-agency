/**
 * AgentBench Adapter — bridges Mind Agency's real APIs to the benchmark runner.
 *
 * Responsibilities:
 *   1. createBenchmarkEnvironment(task) — provision the file-system state a task
 *      needs (agents, groups, memory, knowledge files, workflow definitions).
 *   2. executeTask(task, config, options) — drive a single task through Mind
 *      Agency by calling the chat API (SSE) at
 *      http://127.0.0.1:3000/api/agents/<name>/chat, with a graceful fallback
 *      to the direct relay (POST /api/relay). Collects trajectory, tool,
 *      interaction and memory traces via callback hooks, tracks token usage,
 *      and handles timeouts. Returns a fully-evaluated TaskResult.
 *   3. cleanupEnvironment(task) — remove only the artifacts this adapter
 *      created, so real agents/groups are never touched.
 *   4. evaluateResult(task, result) — score the agent's output against the
 *      task's evaluation_criteria.
 *
 * The adapter talks to Mind Agency purely over HTTP so it stays decoupled from
 * Next.js internals. File-system provisioning mirrors the on-disk layout used
 * by `src/lib/data-dir.ts` (Agents/, Groups/, .mind/agents/<agent>/memory/).
 *
 * Trajectory logging hooks into `../trajectories/logger` when that module
 * exists; otherwise a built-in LocalTrajectoryLogger (JSONL writer) is used so
 * the benchmark is runnable today and upgrades automatically later.
 */

import fs from 'fs';
import path from 'path';
import type {
  AgentInteraction,
  BenchmarkTask,
  EvaluationCriteria,
  ExperimentConfig,
  FailureCategory,
  MemoryTraceEntry,
  TaskResult,
  ToolTraceEntry,
  TrajectoryStep,
} from '../types';

// ============================================================
// Constants — mirror src/lib/data-dir.ts
// ============================================================

/** Base URL of the running Mind Agency HTTP API (Next.js dev server). */
const API_BASE = process.env.BENCH_API_BASE || process.env.MIND_API_BASE || 'http://127.0.0.1:3000';

/** Writable data root. In dev this is the project root; in packaged mode it is
 *  %APPDATA%/mind-agency/data/. Must match DATA_DIR in data-dir.ts. */
const DATA_DIR = process.env.MIND_DATA_DIR || process.cwd();
const AGENTS_DIR = path.join(DATA_DIR, 'Agents');
const GROUPS_DIR = path.join(DATA_DIR, 'Groups');
const MIND_DIR = path.join(DATA_DIR, '.mind');

/** Default roles used when provisioning a driving agent without explicit roles. */
const DEFAULT_ROLES: Record<string, string[]> = {
  coordinator: ['CEO'],
  researcher: ['researcher'],
  coder: ['developer'],
  reviewer: ['reviewer'],
};

/** Human-readable purpose for each known MCP tool (used in tool traces). */
const TOOL_PURPOSE: Record<string, string> = {
  group_send: 'send a message to a group chat',
  group_read: 'read recent group chat history',
  group_join: 'join a group',
  group_leave: 'leave a group',
  group_create: 'create a new group',
  group_invite: 'invite an agent to a group',
  email_send: 'send a structured email to an agent',
  agent_memory: 'read/write/search long-term agent memory',
  workflow_create: 'define a workflow.yaml for a group',
  workflow_trigger: 'trigger a group workflow',
  workflow_status: 'query workflow run status',
  workflow_approve: 'submit a workflow approval decision',
  web_search: 'search the web for current information',
};

// ============================================================
// Types — local shapes for chat events and trajectory logging
// ============================================================

/** Shape of an SSE event emitted by /api/agents/<name>/chat (see chat.ts). */
interface ChatEvent {
  type: 'thinking' | 'tool_use' | 'tool_result' | 'text' | 'done' | 'error';
  content?: string;
  toolName?: string;
  toolInput?: string;
  toolOutput?: string;
  timestamp?: string;
  session_id?: string;
}

/** Contract the adapter expects from a trajectory logger. */
export interface TrajectoryLoggerLike {
  logStep?(step: TrajectoryStep): void;
  logInteraction?(interaction: AgentInteraction): void;
  logToolTrace?(entry: ToolTraceEntry): void;
  logMemoryTrace?(entry: MemoryTraceEntry): void;
  flush?(): void;
}

/** Options accepted by executeTask. */
export interface ExecuteTaskOptions {
  logger?: TrajectoryLoggerLike;
  /** Override the task timeout (ms). Defaults to task.timeout_ms. */
  timeoutMs?: number;
  /** Override the driving agent name. */
  agentOverride?: string;
  /** Skip environment provisioning (use when the runner pre-provisioned). */
  skipEnvSetup?: boolean;
}

// ============================================================
// Artifact tracking — only paths we created are ever cleaned up
// ============================================================

const artifactMap = new Map<string, string[]>();
let currentTaskId: string | null = null;

function startTracking(taskId: string): void {
  currentTaskId = taskId;
  if (!artifactMap.has(taskId)) artifactMap.set(taskId, []);
}

function track(p: string): void {
  if (!currentTaskId) return;
  const arr = artifactMap.get(currentTaskId);
  if (arr && !arr.includes(p)) arr.push(p);
}

// ============================================================
// Environment provisioning
// ============================================================

/**
 * Provision the file-system state required by a task.
 *
 * Reads `task.environment_state` and idempotently creates:
 *   - the driving agent (Agents/<name>/ with CLAUDE.md, config.json, email/chat/knowledge dirs)
 *   - the group and its members (Groups/<group>/Agents/<member>/email/)
 *   - pre-seeded memory entries (.mind/agents/<agent>/memory/<key>.md)
 *   - pre-seeded knowledge files (Agents/<agent>/knowledge/<file>)
 *   - a workflow.yaml if env.workflow.yaml is provided
 *
 * Best-effort RAG indexing is triggered over HTTP so knowledge tasks can be
 * answered via retrieval; failure to index is non-fatal.
 */
export async function createBenchmarkEnvironment(task: BenchmarkTask): Promise<void> {
  const env = task.environment_state || {};
  startTracking(task.task_id);

  const agent = String(env.agent ?? determineAgent(task));
  const roles: string[] = env.agent_roles ?? DEFAULT_ROLES[agent] ?? ['member'];
  ensureAgent(agent, roles);

  // Group + members
  if (env.group) {
    const members: string[] = Array.isArray(env.members) && env.members.length
      ? env.members.map(String)
      : [agent];
    ensureGroup(String(env.group), members);
    for (const m of members) {
      if (m === agent) continue;
      ensureAgent(m, DEFAULT_ROLES[m] ?? ['member']);
    }
  }

  // Pre-seeded memory (for knowledge / reasoning tasks)
  if (Array.isArray(env.memory)) {
    for (const mem of env.memory) {
      if (mem && mem.key && mem.value) seedMemory(agent, String(mem.key), String(mem.value));
    }
  }

  // Pre-seeded knowledge files (for RAG tasks)
  if (env.knowledge && Array.isArray(env.knowledge.files)) {
    for (const f of env.knowledge.files) {
      if (f && f.name && f.content != null) seedKnowledge(agent, String(f.name), String(f.content));
    }
    // Best-effort RAG indexing over HTTP
    try {
      await indexRagKnowledge(agent);
    } catch {
      /* indexing is best-effort; the agent can still read files directly */
    }
  }

  // Pre-seeded workflow definition
  if (env.group && env.workflow && env.workflow.yaml) {
    seedWorkflow(String(env.group), String(env.workflow.yaml));
  }
}

/**
 * Remove every artifact created by createBenchmarkEnvironment for this task.
 * Paths are removed longest-first so a parent directory is deleted after its
 * children. Pre-existing agents/groups are never touched (they were never
 * tracked).
 */
export async function cleanupEnvironment(task: BenchmarkTask): Promise<void> {
  const taskId = task.task_id;
  const paths = artifactMap.get(taskId) || [];
  // Remove deepest paths first so parents survive until their children are gone.
  paths.sort((a, b) => b.length - a.length);
  for (const p of paths) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* ignore individual cleanup failures */
    }
  }
  artifactMap.delete(taskId);
}

// --- provisioning helpers -----------------------------------------------

function ensureAgent(name: string, roles: string[]): void {
  const dir = path.join(AGENTS_DIR, name);
  if (fs.existsSync(dir)) return; // never touch a pre-existing agent
  fs.mkdirSync(path.join(dir, 'email'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'chat'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'knowledge'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'CLAUDE.md'),
    `# Rules\n\nYour name is ${name}. You are a Mind Agency team member.\nRoles: ${roles.join(', ')}.\nYou cannot add/modify files under your own email/ directory directly.\n`,
    'utf-8',
  );
  fs.writeFileSync(
    path.join(dir, '.claude', 'CLAUDE.md'),
    `Your name is ${name}. Roles: ${roles.join(', ')}.`,
    'utf-8',
  );
  const canCreateGroup = roles.includes('CEO') || roles.includes('PM');
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify(
      {
        autoRespondToEmail: true,
        roles,
        permissions: {
          canCreateGroup,
          canDeleteGroup: canCreateGroup,
          canDeploy: roles.includes('CEO'),
        },
      },
      null,
      2,
    ),
    'utf-8',
  );
  track(dir);
}

function ensureGroup(group: string, members: string[]): void {
  const gDir = path.join(GROUPS_DIR, group);
  if (!fs.existsSync(gDir)) {
    fs.mkdirSync(path.join(gDir, 'chat'), { recursive: true });
    fs.writeFileSync(path.join(gDir, 'TASK_SPEC.md'), '# Task Spec\n', 'utf-8');
    track(gDir);
  }
  for (const m of members) {
    const memberDir = path.join(gDir, 'Agents', m);
    if (fs.existsSync(memberDir)) continue;
    fs.mkdirSync(path.join(memberDir, 'email'), { recursive: true });
    track(memberDir);
  }
}

function seedMemory(agent: string, key: string, value: string): void {
  const memDir = path.join(MIND_DIR, 'agents', agent, 'memory');
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const file = path.join(memDir, `${safe}.md`);
  if (fs.existsSync(file)) return; // never clobber real memory
  fs.mkdirSync(memDir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    file,
    `---\nkey: ${key}\ncreated: ${now}\nupdated: ${now}\n---\n\n${value}\n`,
    'utf-8',
  );
  track(file);
}

function seedKnowledge(agent: string, filename: string, content: string): void {
  const kDir = path.join(AGENTS_DIR, agent, 'knowledge');
  const file = path.join(kDir, filename);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(kDir, { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
  track(file);
}

function seedWorkflow(group: string, yaml: string): void {
  const gDir = path.join(GROUPS_DIR, group);
  fs.mkdirSync(gDir, { recursive: true });
  const file = path.join(gDir, 'workflow.yaml');
  fs.writeFileSync(file, yaml, 'utf-8');
  track(file);
}

async function indexRagKnowledge(agent: string): Promise<void> {
  // POST /api/rag { action: 'index_knowledge', agent }
  const res = await fetch(`${API_BASE}/api/rag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'index_knowledge', agent }),
  });
  if (!res.ok) throw new Error(`RAG index failed: HTTP ${res.status}`);
}

// ============================================================
// Agent / prompt construction
// ============================================================

/** Pick the driving agent for a task from env or a sensible category default. */
function determineAgent(task: BenchmarkTask): string {
  const env = task.environment_state || {};
  if (env.agent) return String(env.agent);
  switch (task.category) {
    case 'knowledge':
      return 'researcher';
    case 'tool_usage':
    case 'reasoning':
    case 'long_horizon':
    default:
      return 'coordinator';
  }
}

/** Read an agent's role from its config.json, falling back to a name-based map. */
function getAgentRole(agent: string): string {
  try {
    const cfgPath = path.join(AGENTS_DIR, agent, 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      if (Array.isArray(cfg.roles) && cfg.roles.length) return cfg.roles.join(', ');
    }
  } catch {
    /* ignore */
  }
  return (DEFAULT_ROLES[agent] ?? ['member']).join(', ');
}

/**
 * Build the prompt sent to the agent. Prepends a short benchmark context line
 * so the agent knows it is being evaluated and which task it is running.
 */
function buildPrompt(task: BenchmarkTask): string {
  const env = task.environment_state || {};
  const contextParts: string[] = [`[Benchmark task ${task.task_id} | ${task.difficulty}]`];
  if (env.group) contextParts.push(`Group: ${env.group}`);
  if (Array.isArray(env.members)) contextParts.push(`Members: ${env.members.join(', ')}`);
  contextParts.push(''); // blank line before the task body
  return contextParts.join('\n') + task.initial_prompt;
}

// ============================================================
// HTTP: chat API (SSE) with relay fallback
// ============================================================

/** Outcome of a single agent invocation. */
interface InvocationResult {
  events: ChatEvent[];
  reply: string;
  tokensIn: number;
  tokensOut: number;
  timedOut: boolean;
  error?: string;
  /** Whether the relay (non-tool) fallback was used instead of the chat API. */
  viaRelay: boolean;
}

/**
 * Call the Mind Agency chat API and stream the SSE response to completion.
 * Aborts after `timeoutMs`. Partial events collected before a timeout/error
 * are preserved so the trajectory still reflects what happened.
 */
async function callChatApi(
  agent: string,
  prompt: string,
  group: string | undefined,
  timeoutMs: number,
): Promise<InvocationResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events: ChatEvent[] = [];

  try {
    const url = `${API_BASE}/api/agents/${encodeURIComponent(agent)}/chat`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: prompt, group: group || undefined, fresh: true }),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => `HTTP ${res.status}`);
      return {
        events,
        reply: '',
        tokensIn: 0,
        tokensOut: 0,
        timedOut: false,
        error: `chat API returned ${res.status}: ${text.slice(0, 200)}`,
        viaRelay: false,
      };
    }

    // Read the SSE stream to completion (or until [DONE]). Partial events
    // collected before an abort are preserved by readSSEEvents.
    const { events: streamed, aborted } = await readSSEEvents(res);
    for (const ev of streamed) {
      events.push(ev);
      if (ev.type === 'done') break;
    }

    const reply = extractReply(events);
    // The chat SSE stream does not carry token counts directly; estimate from
    // text length (chars/4 is a stable approximation across tokenizers).
    return {
      events,
      reply,
      tokensIn: estimateTokens(prompt),
      tokensOut: estimateTokens(reply),
      timedOut: aborted,
      viaRelay: false,
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return {
        events,
        reply: extractReply(events),
        tokensIn: estimateTokens(prompt),
        tokensOut: estimateTokens(extractReply(events)),
        timedOut: true,
        viaRelay: false,
      };
    }
    return {
      events,
      reply: '',
      tokensIn: 0,
      tokensOut: 0,
      timedOut: false,
      error: err?.message || String(err),
      viaRelay: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fallback path: call the relay (POST /api/relay) for a plain LLM response.
 * The relay returns exact token usage but does NOT support tool calls, so
 * tool/knowledge/long-horizon tasks that need tools will likely score poorly
 * when this path is taken. It exists so the benchmark still produces a result
 * when the chat API is unavailable.
 */
async function callRelay(
  agent: string,
  prompt: string,
  model?: string,
): Promise<InvocationResult> {
  try {
    const res = await fetch(`${API_BASE}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent,
        messages: [{ role: 'user', content: prompt }],
        model,
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => `HTTP ${res.status}`);
      return emptyInvocation(`relay returned ${res.status}: ${text.slice(0, 200)}`, true);
    }
    const data: any = await res.json();
    const reply: string = data.content || '';
    const tokensIn: number = data.usage?.tokensIn ?? estimateTokens(prompt);
    const tokensOut: number = data.usage?.tokensOut ?? estimateTokens(reply);
    return {
      events: [{ type: 'text', content: reply, timestamp: new Date().toISOString() }],
      reply,
      tokensIn,
      tokensOut,
      timedOut: false,
      viaRelay: true,
    };
  } catch (err: any) {
    return emptyInvocation(err?.message || String(err), true);
  }
}

function emptyInvocation(error: string, viaRelay = false): InvocationResult {
  return { events: [], reply: '', tokensIn: 0, tokensOut: 0, timedOut: false, error, viaRelay };
}

/**
 * Read an SSE response body into an array of ChatEvent objects. Stops at the
 * `[DONE]` sentinel. If the stream is aborted mid-read (e.g. on timeout), the
 * events collected so far are returned with `aborted: true` so the caller can
 * still reconstruct a partial trajectory.
 */
async function readSSEEvents(
  response: Response,
): Promise<{ events: ChatEvent[]; aborted: boolean }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: ChatEvent[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') return { events, aborted: false };
        try {
          events.push(JSON.parse(payload) as ChatEvent);
        } catch {
          /* skip malformed event */
        }
      }
    }
    return { events, aborted: false };
  } catch {
    // Abort or stream error — keep partial events collected so far.
    return { events, aborted: true };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

function extractReply(events: ChatEvent[]): string {
  return events
    .filter((e) => e.type === 'text')
    .map((e) => e.content || '')
    .join('');
}

/** Rough token estimate (chars / 4). Used when exact usage is unavailable. */
function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

// ============================================================
// Trace construction (trajectory / tools / interactions / memory)
// ============================================================

interface Traces {
  trajectory: TrajectoryStep[];
  toolTrace: ToolTraceEntry[];
  interactions: AgentInteraction[];
  memoryTrace: MemoryTraceEntry[];
}

/**
 * Convert the raw chat event stream into structured benchmark traces.
 *
 * Tool-use events are paired with their following tool-result event. Group/email
 * tool calls become AgentInteractions; agent_memory calls become MemoryTraceEntries.
 */
function buildTraces(
  task: BenchmarkTask,
  agent: string,
  agentRole: string,
  events: ChatEvent[],
  reply: string,
  startedAt: number,
): Traces {
  const trajectory: TrajectoryStep[] = [];
  const toolTrace: ToolTraceEntry[] = [];
  const interactions: AgentInteraction[] = [];
  const memoryTrace: MemoryTraceEntry[] = [];
  let stepIndex = 0;
  const now = () => new Date().toISOString();

  // Step 0: task reception / planning
  trajectory.push({
    step_index: stepIndex++,
    time: new Date(startedAt).toISOString(),
    agent_id: agent,
    agent_role: agentRole,
    agent_goal: task.task_description,
    input_context: task.initial_prompt.slice(0, 500),
    reasoning_summary: 'Task received; planning approach.',
    action: 'think',
    tool_called: null,
    tool_input: null,
    tool_output: null,
    observation: 'environment ready',
    next_decision: 'select appropriate tool or produce answer',
    token_cost: estimateTokens(task.initial_prompt),
    execution_time_ms: 0,
    success: true,
  });

  // Pair tool_use with the next tool_result
  let pending: { name: string; input: any; time: string } | null = null;
  for (const ev of events) {
    if (ev.type === 'tool_use') {
      let parsedInput: any = null;
      try {
        parsedInput = ev.toolInput ? JSON.parse(ev.toolInput) : {};
      } catch {
        parsedInput = ev.toolInput;
      }
      pending = {
        name: ev.toolName || 'unknown',
        input: parsedInput,
        time: ev.timestamp || now(),
      };
    } else if (ev.type === 'tool_result' && pending) {
      const output = ev.toolOutput || ev.content || '';
      const success = !isLikelyError(output);
      trajectory.push({
        step_index: stepIndex++,
        time: pending.time,
        agent_id: agent,
        agent_role: agentRole,
        agent_goal: task.task_description,
        input_context: '',
        reasoning_summary: `calling ${pending.name}`,
        action: 'tool_call',
        tool_called: pending.name,
        tool_input: pending.input,
        tool_output: output.slice(0, 500),
        observation: output.slice(0, 300),
        next_decision: 'observe result and continue',
        token_cost: 0,
        execution_time_ms: 0,
        success,
      });
      toolTrace.push({
        time: pending.time,
        agent_id: agent,
        tool: pending.name,
        purpose: TOOL_PURPOSE[pending.name] || `${pending.name} operation`,
        success,
        failure_reason: success ? null : output.slice(0, 200),
        execution_time_ms: 0,
        task_id: task.task_id,
      });
      recordSideEffects(task, agent, pending, output, interactions, memoryTrace);
      pending = null;
    }
  }

  // A tool_use with no matching result still counts as a (failed) step
  if (pending) {
    trajectory.push({
      step_index: stepIndex++,
      time: pending.time,
      agent_id: agent,
      agent_role: agentRole,
      agent_goal: task.task_description,
      input_context: '',
      reasoning_summary: `calling ${pending.name}`,
      action: 'tool_call',
      tool_called: pending.name,
      tool_input: pending.input,
      tool_output: null,
      observation: 'no result observed',
      next_decision: 'recover or retry',
      token_cost: 0,
      execution_time_ms: 0,
      success: false,
    });
    toolTrace.push({
      time: pending.time,
      agent_id: agent,
      tool: pending.name,
      purpose: TOOL_PURPOSE[pending.name] || `${pending.name} operation`,
      success: false,
      failure_reason: 'no tool result returned',
      execution_time_ms: 0,
      task_id: task.task_id,
    });
  }

  // Final answer step
  trajectory.push({
    step_index: stepIndex++,
    time: now(),
    agent_id: agent,
    agent_role: agentRole,
    agent_goal: task.task_description,
    input_context: '',
    reasoning_summary: 'producing final answer',
    action: 'answer',
    tool_called: null,
    tool_input: null,
    tool_output: null,
    observation: reply.slice(0, 500),
    next_decision: 'done',
    token_cost: estimateTokens(reply),
    execution_time_ms: Date.now() - startedAt,
    success: true,
  });

  return { trajectory, toolTrace, interactions, memoryTrace };
}

/** Derive AgentInteraction and MemoryTraceEntry from a completed tool call. */
function recordSideEffects(
  task: BenchmarkTask,
  agent: string,
  tool: { name: string; input: any; time: string },
  output: string,
  interactions: AgentInteraction[],
  memoryTrace: MemoryTraceEntry[],
): void {
  const input = tool.input || {};
  if (tool.name === 'group_send') {
    interactions.push({
      time: tool.time,
      sender: agent,
      receiver: String(input.group || 'group'),
      message_type: 'request',
      content_summary: String(input.message || '').slice(0, 150),
      purpose: 'send group message',
      task_id: task.task_id,
    });
  } else if (tool.name === 'email_send') {
    interactions.push({
      time: tool.time,
      sender: agent,
      receiver: String(input.to || 'recipient'),
      message_type: 'request',
      content_summary: String(input.subject || '').slice(0, 150),
      purpose: 'send email',
      task_id: task.task_id,
    });
  } else if (tool.name === 'agent_memory') {
    const op = input.action === 'write' ? 'write' : input.action === 'delete' ? 'delete' : 'read';
    memoryTrace.push({
      time: tool.time,
      agent_id: agent,
      memory_type: 'long_term',
      operation: op,
      key: String(input.key || input.query || ''),
      retrieved_information: output.slice(0, 200),
      used_in_decision: true,
      future_effect:
        op === 'write' ? 'persisted for future tasks' : 'informed current decision',
      task_id: task.task_id,
    });
  }
}

/** Heuristic: did a tool result string look like an error? */
function isLikelyError(output: string): boolean {
  return /(\berror\b|not found|\brequired\b|\binvalid\b|denied|failed|permission)/i.test(output);
}

// ============================================================
// Evaluation
// ============================================================

export interface EvaluationOutcome {
  status: TaskResult['status'];
  score: number;
  failureCategory?: FailureCategory;
}

/**
 * Compare the agent's final answer against the task's expected output and
 * evaluation criteria. Returns a status (success | partial | failure) and a
 * 0..1 score.
 *
 * Scoring rules:
 *   - exact_match: 1.0 if the answer matches expected (case-insensitive, trimmed),
 *     else 0.
 *   - contains: fraction of required substrings present in the answer.
 *   - threshold (default 0.8): score >= threshold => success, > 0 => partial,
 *     otherwise failure.
 *   - human_judge: returns a neutral partial (0.5) pending human review.
 */
export function evaluateResult(
  task: BenchmarkTask,
  finalAnswer: string,
): EvaluationOutcome {
  const criteria: EvaluationCriteria = task.evaluation_criteria || { metric: 'default' };
  const answer = (finalAnswer || '').toLowerCase();
  let score = 0;

  if (criteria.human_judge) {
    return { status: 'partial', score: 0.5 };
  }

  if (criteria.exact_match && task.expected_output) {
    const expected = task.expected_output.toLowerCase().trim();
    score = answer.trim() === expected ? 1 : 0;
  } else if (criteria.contains && criteria.contains.length) {
    const hits = criteria.contains.filter((s) => answer.includes(String(s).toLowerCase()));
    score = hits.length / criteria.contains.length;
  } else if (task.expected_output) {
    // Fallback: token overlap with expected output
    score = tokenOverlap(answer, task.expected_output.toLowerCase());
  }

  const threshold = criteria.threshold ?? 0.8;
  let status: TaskResult['status'];
  if (score >= threshold) status = 'success';
  else if (score > 0) status = 'partial';
  else status = 'failure';

  return { status, score, failureCategory: inferFailureCategory(task, criteria, finalAnswer, score) };
}

/** Simple Jaccard overlap of whitespace tokens, for free-text comparison. */
function tokenOverlap(a: string, b: string): number {
  const ta = new Set(a.split(/\s+/).filter(Boolean));
  const tb = new Set(b.split(/\s+/).filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / new Set([...ta, ...tb]).size;
}

/** Best-effort failure taxonomy tagging for a failed/partial result. */
function inferFailureCategory(
  task: BenchmarkTask,
  criteria: EvaluationCriteria,
  finalAnswer: string,
  score: number,
): FailureCategory | undefined {
  if (score >= (criteria.threshold ?? 0.8)) return undefined;
  const expectedTools: string[] = task.environment_state?.expected_tools || [];
  switch (task.category) {
    case 'tool_usage':
      return 'tool_usage_failure';
    case 'knowledge':
      return expectedTools.length && !finalAnswer ? 'memory_utilization_failure' : 'reasoning_failure';
    case 'reasoning':
      return 'reasoning_failure';
    case 'long_horizon':
      return 'workflow_planning_failure';
    default:
      return undefined;
  }
}

// ============================================================
// executeTask — the main entry point
// ============================================================

/**
 * Run a single benchmark task through Mind Agency end-to-end.
 *
 * Flow: provision environment -> build prompt -> call chat API (SSE) with
 * timeout, falling back to the relay -> build traces -> evaluate -> return a
 * complete TaskResult. Trajectory/tool/interaction/memory traces are streamed
 * to the optional logger.
 */
export async function executeTask(
  task: BenchmarkTask,
  _config: ExperimentConfig,
  options: ExecuteTaskOptions = {},
): Promise<TaskResult> {
  const logger = options.logger;
  const timeoutMs = options.timeoutMs ?? task.timeout_ms ?? 120_000;
  const agent = options.agentOverride || determineAgent(task);
  const group = task.environment_state?.group
    ? String(task.environment_state.group)
    : undefined;
  const agentRole = getAgentRole(agent);

  if (!options.skipEnvSetup) {
    await createBenchmarkEnvironment(task);
  }

  const prompt = buildPrompt(task);
  const startedAt = Date.now();

  // Call the chat API (SSE). `skipEnvSetup` only affects provisioning above;
  // the invocation itself is identical either way.
  let invocation = await callChatApi(agent, prompt, group, timeoutMs);

  // If the chat API hard-failed (not a timeout), try the relay fallback once.
  if (invocation.error && !invocation.timedOut && !invocation.reply) {
    const relay = await callRelay(agent, prompt);
    if (relay.reply) invocation = relay;
  }

  const reply = invocation.reply;
  const traces = buildTraces(task, agent, agentRole, invocation.events, reply, startedAt);
  const executionTimeMs = Date.now() - startedAt;
  const totalTokenCost = invocation.tokensIn + invocation.tokensOut;

  // Determine status & score
  let status: TaskResult['status'];
  let score: number;
  let failureCategory: FailureCategory | undefined;

  if (invocation.timedOut) {
    status = 'timeout';
    score = 0;
    failureCategory = 'resource_inefficiency';
  } else if (invocation.error && !reply) {
    status = 'error';
    score = 0;
    failureCategory = 'communication_failure';
  } else {
    const outcome = evaluateResult(task, reply);
    status = outcome.status;
    score = outcome.score;
    failureCategory = outcome.failureCategory;
  }

  const result: TaskResult = {
    task_id: task.task_id,
    category: task.category,
    status,
    final_answer: reply,
    expected_answer: task.expected_output,
    score,
    execution_time_ms: executionTimeMs,
    total_token_cost: totalTokenCost,
    trajectory: traces.trajectory,
    agent_interactions: traces.interactions,
    memory_trace: traces.memoryTrace,
    tool_trace: traces.toolTrace,
    failure_category: failureCategory,
    timestamp: new Date().toISOString(),
  };

  // Stream traces to the logger if one was provided.
  if (logger) {
    for (const step of traces.trajectory) logger.logStep?.(step);
    for (const i of traces.interactions) logger.logInteraction?.(i);
    for (const t of traces.toolTrace) logger.logToolTrace?.(t);
    for (const m of traces.memoryTrace) logger.logMemoryTrace?.(m);
  }

  return result;
}

// ============================================================
// Trajectory logger factory (hooks into ../trajectories/logger)
// ============================================================

/**
 * Create a trajectory logger. Tries to load the canonical TrajectoryLogger from
 * `../trajectories/logger`; if that module is not present yet, falls back to a
 * local JSONL writer so the benchmark is runnable today.
 */
export async function createTrajectoryLogger(
  outputDir: string,
  experimentId: string,
): Promise<TrajectoryLoggerLike> {
  // Dynamic import via a non-literal specifier so TypeScript does not require
  // the sibling module to exist at compile time. When it is created, it is used
  // automatically. Forward slashes are required for cross-platform ESM import.
  const loggerModule: string = '../trajectories/logger';
  try {
    const mod: any = await import(loggerModule);
    if (mod && typeof mod.TrajectoryLogger === 'function') {
      return new mod.TrajectoryLogger(outputDir, experimentId) as TrajectoryLoggerLike;
    }
  } catch {
    /* fall through to local logger */
  }
  return new LocalTrajectoryLogger(outputDir, experimentId);
}

/**
 * Built-in fallback trajectory logger. Writes each trace kind as a separate
 * JSONL file under <outputDir>/trajectories/<experimentId>/.
 */
class LocalTrajectoryLogger implements TrajectoryLoggerLike {
  private readonly dir: string;
  private readonly steps: TrajectoryStep[] = [];
  private readonly interactions: AgentInteraction[] = [];
  private readonly toolTrace: ToolTraceEntry[] = [];
  private readonly memoryTrace: MemoryTraceEntry[] = [];

  constructor(outputDir: string, experimentId: string) {
    this.dir = path.join(outputDir, 'trajectories', experimentId);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      /* ignore */
    }
  }

  logStep(step: TrajectoryStep): void {
    this.steps.push(step);
  }
  logInteraction(i: AgentInteraction): void {
    this.interactions.push(i);
  }
  logToolTrace(t: ToolTraceEntry): void {
    this.toolTrace.push(t);
  }
  logMemoryTrace(m: MemoryTraceEntry): void {
    this.memoryTrace.push(m);
  }

  flush(): void {
    this.writeJsonl('steps.jsonl', this.steps);
    this.writeJsonl('interactions.jsonl', this.interactions);
    this.writeJsonl('tool_trace.jsonl', this.toolTrace);
    this.writeJsonl('memory_trace.jsonl', this.memoryTrace);
  }

  private writeJsonl(name: string, rows: unknown[]): void {
    if (!rows.length) return;
    try {
      fs.writeFileSync(
        path.join(this.dir, name),
        rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf-8',
      );
    } catch {
      /* ignore */
    }
  }
}
