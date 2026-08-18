# Stage 2 MCP diagnosis and repair

## Result

**MCP Runtime: VERIFIED.** A real Qwen Anthropic-compatible streaming request produced a `tool_use` block, Mind Agency dispatched the tool, generated an Observation, returned the tool result to Qwen, and received the correct final answer (`391`).

## Root cause and minimal repair

The request reached Qwen successfully: the diagnostic stream recorded `HTTP 200` and `content-type: text/event-stream`. Qwen emitted normal Anthropic-style event types, including `message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, and `message_stop`.

Mind Agency accepted only SSE lines beginning with `data: ` (colon plus space). SSE permits that space to be omitted, and the Qwen stream used the no-space form. Consequently the runtime discarded every data payload and emitted an empty `done` event.

The repair in `src/lib/mcp-runtime.ts` accepts both forms (`data:{...}` and `data: {...}`), flushes the final retained record, and adds an opt-in `MCP_DEBUG_RAW_EVENTS=true` diagnostic hook. The hook records only status, content type, event/field names, block type, parser branch, and text length; it never records credentials, prompts, or response text.

For deterministic acceptance, a restricted `calculator` builtin was added. It accepts only a single numeric binary operation and does not evaluate arbitrary code.

## Live evidence

The final tool run used one calculator schema with `name`, `description`, and `input_schema`, `maxTokens: 64`, and at most two runtime turns.

1. Qwen emitted `content_block_start` with `block_type: tool_use`.
2. `input_json_delta` events were accumulated into `{"expression":"17 * 23"}`.
3. MCP Runtime dispatched `calculator`; it returned `391` successfully.
4. An Observation was created: `action=tool_call:calculator`, `success=true`, `result=391`.
5. The tool result was appended to the next model request.
6. Qwen returned final text `391`.

The safe raw event log is [diagnostics/raw_provider_events.jsonl](diagnostics/raw_provider_events.jsonl); the process record is [diagnostics/repair_trajectory.jsonl](diagnostics/repair_trajectory.jsonl).

| Metric | Before | After |
|---|---:|---:|
| Model response captured | false | true |
| Text event parsed | false | true (`OK`, then `391`) |
| Tool use detected | false | true (`calculator`) |
| Tool calls | 0 | 1 |
| Tool success | false | true |
| Observation received | false | true |
| Final answer correct | false | true (`391`) |

## Tests and remaining blocker

The dedicated SSE parser suite passes: **4/4**, including the no-space SSE framing regression. The attempted combined focused suite reported **295/316 passed** and **21 failures**. Those failures were in `scheduler-control` and `communication-protocol`, with evidence of shared persisted test state and missing local `better-sqlite3` native bindings. They are not repaired here because the requested scope is the MCP provider/parser/runtime path.

Therefore the Stage 2 live harness is verified, but the prerequisite "Stage 1 focused regression all pass" is currently **BLOCKED**. Do not proceed to Scheduler Recovery, Memory Reuse, Reviewer E2E, or Tiny AgentBench until that test isolation/environment issue is resolved.

## Request accounting

The inherited Stage 2 baseline recorded two earlier live requests. This continuation performed diagnostic text probes, one final text verification, and the two provider turns required by the calculator run; the trajectory conservatively records **8 total provider calls**. No further model calls were made after the successful live tool closure.
