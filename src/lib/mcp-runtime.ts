/**
 * mcp-runtime.ts — MCP-Native Agent Runtime
 *
 * Implements the full agentic loop:
 *   Agent Brain → Tool Selector → MCP Runtime → Tool Executor → Environment → Observation → Agent
 *
 * Replaces the relay-only path for tool-enabled requests.
 * Preserves relay's features: RAG injection, token billing, rate limiting.
 *
 * Architecture:
 *   1. Build messages + tools → send to Anthropic API (streaming)
 *   2. Receive response: text + tool_use blocks
 *   3. Execute each tool via direct handler imports (no subprocess)
 *   4. Build structured Observation for each tool call
 *   5. Append tool_result to messages
 *   6. Repeat until no more tool_use or maxTurns reached
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { AGENTS_DIR, MIND_DIR } from './data-dir';
import { searchMemory } from './memory';
import { ragQuery } from './rag';
import { getAgentAccount, saveAgentAccount } from './token-economy';
import { decryptApiKey } from './crypto';
import { writeAudit } from './audit';
import { checkToolPermission } from './permission-engine';
import type { ChatEvent } from './chat';
import {
  ObservationTracker,
  createTracker,
  createObservation,
  removeTracker,
  type Observation,
} from './observation';
import type { AnthropicTool } from './tool-registry-enhanced';
import type { TrajectoryRecorder } from './trajectory-recorder';

// ── Types ────────────────────────────────────────────────

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: string | AnthropicContentBlock[];
  tool_use_id?: string;
}

export interface MCPRuntimeOptions {
  agentName: string;
  userMessage: string;
  groupName?: string;
  systemPrompt: string;
  tools: AnthropicTool[];
  model?: string;
  maxTurns?: number;
  maxTokens?: number;
  abortController?: AbortController;
  onObservation?: (observation: Observation) => void;
  onComplete?: (success: boolean, reply: string) => void;
  trajectoryRecorder?: TrajectoryRecorder;
}

export interface MCPRuntimeResult {
  stream: ReadableStream<ChatEvent>;
  tracker: ObservationTracker;
}

// ── Settings (shared with relay.ts) ──────────────────────

function loadSettings(): { apiKey?: string; baseUrl?: string; model?: string } {
  try {
    const p = path.join(MIND_DIR, 'settings.json');
    if (fs.existsSync(p)) {
      const settings = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (settings.apiKey) {
        settings.apiKey = decryptApiKey(settings.apiKey);
      }
      if (settings.apiKey) return settings;
    }
  } catch (e) {
    console.error('[mcp-runtime] loadSettings:', e);
  }

  if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY) {
    return {
      apiKey: process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '',
      baseUrl: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
    };
  }
  return {};
}

// ── RAG injection (same as relay.ts) ─────────────────────

async function ragSearch(agent: string, query: string): Promise<string> {
  const parts: string[] = [];
  try {
    const ragContext = await ragQuery(agent, query, { topK: 5 });
    if (ragContext) parts.push(ragContext);
  } catch (e) {
    console.error('[mcp-runtime] ragQuery:', e);
  }
  try {
    const results = await searchMemory(agent, query);
    if (results.length > 0) {
      parts.push(
        results.slice(0, 3).map(r => `[记忆: ${r.key}] ${r.content.slice(0, 150)}`).join('\n')
      );
    }
  } catch (e) {
    console.error('[mcp-runtime] searchMemory:', e);
  }
  if (parts.length === 0) return '';
  return `\n\n--- RAG Context ---\n${parts.join('\n---\n')}\n--- End ---`;
}

// ── Token billing ────────────────────────────────────────

function getModelPricing(model: string): { input: number; output: number } {
  const lower = model.toLowerCase();
  if (lower.includes('deepseek')) {
    if (lower.includes('flash') || lower.includes('chat')) return { input: 1.0, output: 2.0 };
    return { input: 3.0, output: 6.0 };
  }
  if (lower.includes('opus')) return { input: 108, output: 540 };
  if (lower.includes('sonnet')) return { input: 21.6, output: 108 };
  if (lower.includes('haiku')) return { input: 3.6, output: 18 };
  if (lower.includes('gpt-4o-mini')) return { input: 1.08, output: 4.32 };
  if (lower.includes('gpt-4o')) return { input: 18, output: 72 };
  return { input: 3.0, output: 6.0 };
}

function chargeTokens(agent: string, tokensIn: number, tokensOut: number, model: string): void {
  try {
    const account = getAgentAccount(agent);
    const pricing = getModelPricing(model);
    const cost = (tokensIn * pricing.input + tokensOut * pricing.output) / 1_000_000;
    account.balance -= cost;
    account.spent += cost;
    account.transactions.push({
      type: 'api_call',
      amount: -cost,
      model,
      tokensIn,
      tokensOut,
      timestamp: Date.now(),
    });
    saveAgentAccount(account);
  } catch (e) {
    console.error('[mcp-runtime] chargeTokens:', e);
  }
}

// ── Tool Executor (direct handler imports, no subprocess) ─

type ToolHandler = (
  name: string,
  args: any,
  agentName: string,
  respond: (id: string, msg: any) => void,
  id: string
) => Promise<boolean>;

async function executeTool(
  toolName: string,
  input: Record<string, unknown>,
  agentName: string,
  workingDir: string
): Promise<{ content: string; isError: boolean }> {
  const startTime = Date.now();

  // Built-in file system tools
  if (toolName === 'Read' || toolName === 'Write' || toolName === 'Edit' ||
      toolName === 'Bash' || toolName === 'Glob' || toolName === 'Grep' ||
      toolName === 'calculator') {
    return executeBuiltinTool(toolName, input, workingDir);
  }

  // MCP tools: import handlers directly
  try {
    const handlers = await loadToolHandlers();
    let result = '';
    let isError = false;
    const respond = (_id: string, msg: any) => {
      if (msg?.isError) isError = true;
      result = msg?.content?.[0]?.text || JSON.stringify(msg);
    };

    // Permission check
    try {
      const perm = checkToolPermission(agentName, toolName, input);
      if (!perm.allowed) {
        return { content: `Permission denied: ${perm.message}`, isError: true };
      }
    } catch {
      // If permission engine fails, allow (fail-open for development)
    }

    for (const handler of handlers) {
      try {
        if (await handler(toolName, input, agentName, respond, 'mcp-runtime')) {
          return { content: result, isError };
        }
      } catch (handlerErr: any) {
        // Try next handler
        continue;
      }
    }

    return { content: `Unknown tool: ${toolName}`, isError: true };
  } catch (e: any) {
    return { content: `MCP tool error: ${e.message}`, isError: true };
  }
}

async function loadToolHandlers(): Promise<ToolHandler[]> {
  const handlers: ToolHandler[] = [];
  try {
    const { handleGroupTool } = await import('../../mcp/tools/group');
    handlers.push(handleGroupTool);
  } catch {}
  try {
    const { handleCommunicationTool } = await import('../../mcp/tools/communication');
    handlers.push(handleCommunicationTool);
  } catch {}
  try {
    const { handleWorkflowTool } = await import('../../mcp/tools/workflow');
    handlers.push(handleWorkflowTool);
  } catch {}
  try {
    const { handleAgentTool } = await import('../../mcp/tools/agent');
    handlers.push(handleAgentTool);
  } catch {}
  try {
    const { handleConsensusTool } = await import('../../mcp/tools/consensus');
    handlers.push(handleConsensusTool);
  } catch {}
  try {
    const { handleMemoryTool } = await import('../../mcp/tools/memory');
    handlers.push(handleMemoryTool);
  } catch {}
  try {
    const { handleTaskTool } = await import('../../mcp/tools/task');
    handlers.push(handleTaskTool);
  } catch {}
  try {
    const { handleEconomyTool } = await import('../../mcp/tools/economy');
    handlers.push(handleEconomyTool);
  } catch {}
  try {
    const { handleSearchTool } = await import('../../mcp/tools/search');
    handlers.push(handleSearchTool);
  } catch {}
  try {
    const { handleHierarchyTool } = await import('../../mcp/tools/hierarchy');
    handlers.push(handleHierarchyTool);
  } catch {}
  try {
    const { handleManagedTool } = await import('../../mcp/tools/managed');
    handlers.push(handleManagedTool);
  } catch {}
  return handlers;
}

function executeBuiltinTool(
  name: string,
  input: Record<string, unknown>,
  workingDir: string
): { content: string; isError: boolean } {
  try {
    switch (name) {
      case 'Read': {
        const filePath = input.file_path as string;
        const offset = (input.offset as number) || 0;
        const limit = (input.limit as number) || 2000;
        const content = fs.readFileSync(filePath, 'utf-8');
        const lines = content.split('\n');
        return { content: lines.slice(offset, offset + limit).join('\n'), isError: false };
      }
      case 'Write': {
        const filePath = input.file_path as string;
        const content = input.content as string;
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf-8');
        return { content: `File written: ${filePath}`, isError: false };
      }
      case 'Edit': {
        const filePath = input.file_path as string;
        const oldStr = input.old_string as string;
        const newStr = input.new_string as string;
        let content = fs.readFileSync(filePath, 'utf-8');
        if (!content.includes(oldStr)) {
          return { content: `old_string not found in ${filePath}`, isError: true };
        }
        content = content.replace(oldStr, newStr);
        fs.writeFileSync(filePath, content, 'utf-8');
        return { content: `File edited: ${filePath}`, isError: false };
      }
      case 'Bash': {
        const command = input.command as string;
        const output = execSync(command, {
          cwd: workingDir,
          timeout: 30000,
          encoding: 'utf-8',
          maxBuffer: 1024 * 1024,
        });
        return { content: output || '(no output)', isError: false };
      }
      case 'Glob': {
        const pattern = input.pattern as string;
        const output = execSync(`find . -name "${pattern}" -type f 2>/dev/null | head -50`, {
          cwd: workingDir,
          encoding: 'utf-8',
        });
        return { content: output || '(no matches)', isError: false };
      }
      case 'Grep': {
        const pattern = input.pattern as string;
        const searchPath = (input.path as string) || '.';
        const output = execSync(`grep -rn "${pattern}" "${searchPath}" 2>/dev/null | head -50`, {
          cwd: workingDir,
          encoding: 'utf-8',
        });
        return { content: output || '(no matches)', isError: false };
      }
      case 'calculator': {
        // Deliberately restrict the acceptance-test calculator to one binary
        // arithmetic operation; never evaluate arbitrary tool input.
        const expression = String(input.expression || '');
        const match = expression.match(/^\s*(-?\d+(?:\.\d+)?)\s*([+\-*/])\s*(-?\d+(?:\.\d+)?)\s*$/);
        if (!match) return { content: 'Invalid calculator expression', isError: true };
        const left = Number(match[1]);
        const right = Number(match[3]);
        const operator = match[2];
        if (operator === '/' && right === 0) return { content: 'Division by zero', isError: true };
        const value = operator === '+' ? left + right
          : operator === '-' ? left - right
          : operator === '*' ? left * right
          : left / right;
        return { content: String(value), isError: false };
      }
      default:
        return { content: `Unknown builtin tool: ${name}`, isError: true };
    }
  } catch (e: any) {
    return { content: `Error: ${e.message}`, isError: true };
  }
}

// ── API Streaming ────────────────────────────────────────

export interface ParsedProviderEvent {
  type: string;
  content?: string;
  thinking?: string;
  tool_use?: any;
}

function writeRawProviderDiagnostic(event: Record<string, unknown>, parserBranch: string): void {
  if (process.env.MCP_DEBUG_RAW_EVENTS !== 'true') return;
  try {
    const dir = path.join(process.cwd(), 'diagnostics');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const block = event.content_block as Record<string, unknown> | undefined;
    const delta = event.delta as Record<string, unknown> | undefined;
    const safe = {
      timestamp: new Date().toISOString(),
      event_type: event.type || null,
      keys: Object.keys(event),
      block_type: block?.type || null,
      delta_keys: delta ? Object.keys(delta) : [],
      text_length: typeof delta?.text === 'string' ? delta.text.length : 0,
      parser_branch: parserBranch,
    };
    fs.appendFileSync(path.join(dir, 'raw_provider_events.jsonl'), JSON.stringify(safe) + '\n', 'utf8');
  } catch {
    // Debugging must never interrupt the provider stream.
  }
}

function writeRawProviderTransportDiagnostic(details: Record<string, unknown>): void {
  if (process.env.MCP_DEBUG_RAW_EVENTS !== 'true') return;
  try {
    const dir = path.join(process.cwd(), 'diagnostics');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'raw_provider_events.jsonl'), JSON.stringify({
      timestamp: new Date().toISOString(),
      transport: true,
      ...details,
    }) + '\n', 'utf8');
  } catch {}
}

/** Stateful, testable parser for Anthropic-compatible SSE data payloads. */
export class AnthropicSSEParser {
  private currentBlock: any = null;
  private stopReason = '';
  private inputTokens = 0;
  private outputTokens = 0;

  consumeData(data: string): ParsedProviderEvent[] {
    if (!data || data === '[DONE]') return [];
    let event: Record<string, any>;
    try {
      event = JSON.parse(data);
    } catch {
      writeRawProviderDiagnostic({ type: 'invalid_json' }, 'json_parse_error');
      return [{ type: 'error', content: 'Provider SSE JSON parse error' }];
    }

    const emitted: ParsedProviderEvent[] = [];
    let branch = 'ignored';
    if (event.type === 'content_block_start') {
      branch = 'content_block_start';
      this.currentBlock = { ...event.content_block };
    } else if (event.type === 'content_block_delta') {
      if (this.currentBlock?.type === 'text') {
        branch = 'text_delta';
        this.currentBlock.text = (this.currentBlock.text || '') + (event.delta?.text || '');
        if (event.delta?.text) emitted.push({ type: 'text', content: event.delta.text });
      } else if (this.currentBlock?.type === 'thinking') {
        branch = 'thinking_delta';
        this.currentBlock.thinking = (this.currentBlock.thinking || '') + (event.delta?.thinking || '');
        if (event.delta?.thinking) emitted.push({ type: 'thinking', thinking: event.delta.thinking });
      } else if (this.currentBlock?.type === 'tool_use') {
        branch = 'tool_input_delta';
        this.currentBlock._inputJson = (this.currentBlock._inputJson || '') + (event.delta?.partial_json || '');
      }
    } else if (event.type === 'content_block_stop') {
      branch = 'content_block_stop';
      if (this.currentBlock?.type === 'tool_use') {
        try { this.currentBlock.input = JSON.parse(this.currentBlock._inputJson || '{}'); }
        catch { this.currentBlock.input = {}; }
        emitted.push({ type: 'tool_use', tool_use: this.currentBlock });
      }
      this.currentBlock = null;
    } else if (event.type === 'message_delta') {
      branch = 'message_delta';
      this.stopReason = event.delta?.stop_reason || this.stopReason;
      this.outputTokens += event.usage?.output_tokens || 0;
    } else if (event.type === 'message_start') {
      branch = 'message_start';
      this.inputTokens += event.message?.usage?.input_tokens || 0;
    } else if (event.type === 'error') {
      branch = 'provider_error';
      emitted.push({ type: 'error', content: event.error?.message || event.message || 'Provider stream error' });
    }
    writeRawProviderDiagnostic(event, branch);
    return emitted;
  }

  getStopReason(): string { return this.stopReason; }
  getUsage(): { input_tokens: number; output_tokens: number } {
    return { input_tokens: this.inputTokens, output_tokens: this.outputTokens };
  }
}

/** Extract an SSE data payload; the optional post-colon space is allowed. */
export function extractSSEData(line: string): string | null {
  if (!line.startsWith('data:')) return null;
  return line.slice(5).trimStart();
}

async function* streamAPICall(params: {
  apiKey: string;
  baseUrl: string;
  model: string;
  system: string;
  messages: AnthropicMessage[];
  tools: AnthropicTool[];
  maxTokens: number;
  signal?: AbortSignal;
}): AsyncGenerator<{
  type: string;
  content?: string;
  thinking?: string;
  tool_use?: any;
  stop_reason?: string;
  usage?: any;
}> {
  const { apiKey, baseUrl, model, system, messages, tools, maxTokens, signal } = params;
  const url = `${baseUrl.replace(/\/$/, '')}/v1/messages`;
  const body = JSON.stringify({
    model,
    max_tokens: maxTokens,
    system,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    stream: true,
  });

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body,
    signal,
  });

  writeRawProviderTransportDiagnostic({
    http_status: res.status,
    content_type: res.headers.get('content-type') || null,
  });
  if (!res.ok) {
    const errText = await res.text();
    writeRawProviderTransportDiagnostic({ response_error_body_length: errText.length });
    throw new Error(`API ${res.status}: ${errText.slice(0, 300)}`);
  }

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const parser = new AnthropicSSEParser();
  const consumeLine = async function* (line: string): AsyncGenerator<ParsedProviderEvent> {
    // SSE permits the single space after the colon to be omitted. Qwen's
    // Anthropic-compatible endpoint may emit `data:{...}`.
    const data = extractSSEData(line);
    if (data === null) return;
    for (const parsed of parser.consumeData(data)) yield parsed;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const decodedChunk = decoder.decode(value, { stream: true });
    writeRawProviderTransportDiagnostic({
      response_chunk_bytes: value.byteLength,
      line_kinds: decodedChunk.split('\n').slice(0, 3).map(line => {
        if (!line) return 'blank';
        if (line.startsWith('event:')) return 'event';
        if (line.startsWith('data:')) return 'data';
        if (line.startsWith(':')) return 'comment';
        return 'other';
      }),
    });
    buffer += decodedChunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      for await (const parsed of consumeLine(line)) yield parsed;
    }
  }

  // Some compatible providers end the body without a final newline. Flush the
  // retained SSE record so a valid final event is never silently discarded.
  buffer += decoder.decode();
  if (buffer.trim()) {
    for await (const parsed of consumeLine(buffer.trim())) yield parsed;
  }

  yield { type: 'done', stop_reason: parser.getStopReason(), usage: parser.getUsage() };
}

// ── MCP Runtime ──────────────────────────────────────────

export class MCPRuntime {
  /**
   * Execute a full agentic loop with tool support.
   * Returns a ReadableStream<ChatEvent> for integration with createChatStream().
   */
  execute(options: MCPRuntimeOptions): MCPRuntimeResult {
    const tracker = createTracker(options.agentName, options.userMessage);
    const maxTurns = options.maxTurns || 15;
    const ts = () => new Date().toISOString();
    const recorder = options.trajectoryRecorder;

    const stream = new ReadableStream<ChatEvent>({
      async start(controller) {
        const settings = loadSettings();
        const apiKey = settings.apiKey;
        const baseUrl = settings.baseUrl || 'https://api.anthropic.com';
        const model = options.model || settings.model || 'claude-sonnet-4-20250514';

        if (!apiKey) {
          controller.enqueue({
            type: 'error',
            content: 'No API key configured. Set API key in Settings.',
            timestamp: ts(),
          });
          controller.enqueue({ type: 'done', content: '', timestamp: ts() });
          controller.close();
          return;
        }

        // Inject RAG context into system prompt
        let systemPrompt = options.systemPrompt;
        try {
          const ragContext = await ragSearch(options.agentName, options.userMessage);
          if (ragContext) {
            systemPrompt += ragContext;
          }
        } catch (e) {
          console.error('[mcp-runtime] RAG injection:', e);
        }

        // Build initial messages
        const messages: AnthropicMessage[] = [
          { role: 'user', content: options.userMessage },
        ];

        let totalInputTokens = 0;
        let totalOutputTokens = 0;
        let replyText = '';
        const abortController = options.abortController || new AbortController();
        const timeout = setTimeout(() => abortController.abort(), 300_000);

        try {
          // ── Agentic Loop ──
          for (let turn = 0; turn < maxTurns; turn++) {
            let stopReason = '';
            const assistantContent: AnthropicContentBlock[] = [];
            const toolUseBlocks: AnthropicContentBlock[] = [];

            // Call API with streaming
            for await (const event of streamAPICall({
              apiKey,
              baseUrl,
              model,
              system: systemPrompt,
              messages,
              tools: options.tools,
              maxTokens: options.maxTokens || 8192,
              signal: abortController.signal,
            })) {
              if (event.type === 'text') {
                const textContent = event.content || '';
                assistantContent.push({ type: 'text', text: textContent });
                controller.enqueue({
                  type: 'text',
                  content: textContent,
                  timestamp: ts(),
                });
                replyText += textContent;
              } else if (event.type === 'thinking') {
                assistantContent.push({
                  type: 'thinking',
                  thinking: event.thinking || '',
                });
                controller.enqueue({
                  type: 'thinking',
                  content: event.thinking || '',
                  timestamp: ts(),
                });
                if (recorder) {
                  try { recorder.recordThinking(event.thinking || '', options.agentName); } catch {}
                }
              } else if (event.type === 'tool_use') {
                const toolUse = event.tool_use;
                assistantContent.push(toolUse);
                toolUseBlocks.push(toolUse);
                controller.enqueue({
                  type: 'tool_use',
                  content: toolUse.name,
                  toolName: toolUse.name,
                  toolInput: JSON.stringify(toolUse.input || {}, null, 2),
                  timestamp: ts(),
                });
                if (recorder) {
                  try {
                    recorder.recordToolCall(
                      toolUse.name || 'unknown',
                      (toolUse.input || {}) as Record<string, unknown>,
                      options.agentName,
                    );
                  } catch {}
                }
              } else if (event.type === 'done') {
                stopReason = event.stop_reason || '';
                if (event.usage) {
                  totalInputTokens += event.usage.input_tokens || 0;
                  totalOutputTokens += event.usage.output_tokens || 0;
                }
              }
            }

            // No tool calls → agent is done
            if (stopReason !== 'tool_use' || toolUseBlocks.length === 0) {
              break;
            }

            // ── Execute tools and build Observations ──
            const toolResults: AnthropicContentBlock[] = [];
            const workingDir = path.join(AGENTS_DIR, options.agentName);

            for (const toolUse of toolUseBlocks) {
              const toolName = toolUse.name || 'unknown';
              const toolInput = (toolUse.input || {}) as Record<string, unknown>;
              const execStart = Date.now();

              const result = await executeTool(
                toolName,
                toolInput,
                options.agentName,
                workingDir
              );

              const durationMs = Date.now() - execStart;

              // Build structured Observation
              const observation: Observation = createObservation({
                action: `tool_call:${toolName}`,
                tool: toolName,
                input: toolInput,
                success: !result.isError,
                result: result.content,
                error: result.isError ? result.content : undefined,
                agent: options.agentName,
                durationMs,
              });

              tracker.record(observation);

              // Record tool result in trajectory
              if (recorder) {
                try {
                  recorder.recordToolResult(
                    toolName,
                    result.content,
                    !result.isError,
                    durationMs,
                    options.agentName,
                    result.isError ? result.content : undefined,
                  );
                } catch {}
              }

              // Report to Scheduler via callback
              if (options.onObservation) {
                try { options.onObservation(observation); } catch {}
              }

              // Emit tool_result event
              controller.enqueue({
                type: 'tool_result',
                content: result.content.slice(0, 3000),
                toolName,
                toolOutput: result.content.slice(0, 500),
                timestamp: ts(),
              });

              // Audit log for file operations
              const filePath = (toolInput.file_path || toolInput.path || '') as string;
              if (['Write', 'Edit', 'Delete', 'Rename'].includes(toolName)) {
                try {
                  writeAudit({
                    agent: options.agentName,
                    action: `file.${toolName.toLowerCase()}`,
                    resource: filePath || 'unknown',
                    details: toolName === 'Write'
                      ? ((toolInput.content as string) || '').slice(0, 100)
                      : '',
                  });
                } catch {}
              } else if (toolName === 'Bash') {
                try {
                  writeAudit({
                    agent: options.agentName,
                    action: 'file.bash',
                    resource: '',
                    details: ((toolInput.command as string) || '').slice(0, 120),
                  });
                } catch {}
              }

              toolResults.push({
                type: 'tool_result',
                tool_use_id: toolUse.id || '',
                content: result.content,
              });
            }

            // Append assistant + tool results to conversation
            messages.push({ role: 'assistant', content: assistantContent });
            messages.push({ role: 'user', content: toolResults });
          }

          // Charge tokens
          chargeTokens(options.agentName, totalInputTokens, totalOutputTokens, model);

          // Record completion in trajectory
          if (recorder) {
            try {
              const tokenCost = totalInputTokens + totalOutputTokens;
              recorder.recordCompletion(replyText, tokenCost);
            } catch {}
          }

          controller.enqueue({ type: 'done', content: '', timestamp: ts() });
          if (options.onComplete) {
            try { options.onComplete(true, replyText); } catch {}
          }
        } catch (err: any) {
          console.error(`[mcp-runtime] ${options.agentName}:`, err.message);
          chargeTokens(options.agentName, totalInputTokens, totalOutputTokens, model);
          // Record failure in trajectory
          if (recorder) {
            try { recorder.recordFailure(err.message || String(err)); } catch {}
          }
          controller.enqueue({
            type: 'error',
            content: err.message || String(err),
            timestamp: ts(),
          });
          controller.enqueue({ type: 'done', content: '', timestamp: ts() });
          if (options.onComplete) {
            try { options.onComplete(false, err.message || String(err)); } catch {}
          }
        } finally {
          clearTimeout(timeout);
          tracker.persistTrajectory();
          removeTracker(options.agentName);
          controller.close();
        }
      },
    });

    return { stream, tracker };
  }
}

// ── Singleton ────────────────────────────────────────────

let runtimeInstance: MCPRuntime | null = null;

export function getMCPRuntime(): MCPRuntime {
  if (!runtimeInstance) {
    runtimeInstance = new MCPRuntime();
  }
  return runtimeInstance;
}
