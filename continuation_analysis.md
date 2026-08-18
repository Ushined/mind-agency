# Mind Agency Continuation Analysis

Generated: 2026-08-18

## 1. Original architecture

Mind Agency v1.0 is a Next.js/Electron multi-agent product. Its original active execution path was `AgentProxy → chat.ts → relay → provider`, alongside a file-backed Agent/Group store, workflow DAG engine, Event Bus, RAG/memory, token economy and MCP tool definitions. The MCP tools existed, but the relay path did not send a tool schema to the provider, so the tool loop was not reachable from normal chat execution.

## 2. Inherited modifications

The prior repair added an incremental Harness layer without replacing the legacy workflow engine:

- `observation.ts`, enhanced registry/selector, and `mcp-runtime.ts`: Thought → Action → Tool → Observation loop.
- `scheduler-control.ts`: task lifecycle, agent pool, failure-driven decisions and workflow authority.
- `failure-analyzer.ts`, `experience-memory.ts`, `reviewer.ts`: root-cause analysis, advisory experience retrieval and quality gates.
- `communication-protocol.ts`: typed REQUEST/PROPOSAL/CRITIQUE/VERIFY/DECISION-style messaging (plus response, approval, rejection and delegation).
- `trajectory-recorder.ts`: task-linked execution trace.
- `benchmark/`: AgentBench-style simulated benchmark and reports.

## 3. Problem-to-change mapping

| Problem | Inherited solution |
| --- | --- |
| MCP tools were unreachable through relay | Conditional routing to `MCPRuntime` and unified tool registry |
| Tool results were unstructured | `ObservationTracker` and runtime callbacks |
| Workflow failure only retried locally | Scheduler control plane with retry/replace/modify/subtask/abort |
| Failure type lost before recovery | Failure Analyzer feeds Scheduler and Experience Memory |
| Memory only stored information | Experience records contain task/context/action/observation/failure/solution/confidence-like evidence and are retrieved before dispatch |
| No complete task story | Trajectory recorder links execution, review, memory and scheduling |

## 4. Current runtime status

The key Harness modules are present and their focused failure-analysis suite passes (71/71). Continuation testing exposed a real integration defect: `scheduler-control.ts` used CommonJS `require()` inside an ESM project, so Failure Analyzer, Memory and Reviewer silently fell back during Scheduler execution. This continuation replaces those runtime imports with ESM imports, scopes failure escalation to a Scheduler session, makes task-local/global decisions consistent, fixes atomic-write collisions, and makes the benchmark entry ESM-compatible.

The benchmark now starts. Its tool-use run currently reports `agent_selection_failure` before any tool call because no runnable benchmark agent/provider configuration is available in this workspace (`Model: unknown`); this is an environment/configuration block, not evidence of successful or failed live tool execution.

## 5. Remaining work

- Configure benchmark agents/providers and rerun the full four-category baseline.
- Update legacy Scheduler tests that expect an unreviewed `"result"` to complete immediately; the new Reviewer correctly returns it for rework.
- Isolate test data per Vitest worker; several suites share `tests/.test-data/.mind`, causing cross-suite persistence interference under parallel execution.
- Replace any remaining direct legacy workflow recovery path with explicit Scheduler decision application where safe.
- Validate live provider tool calls and MCP handlers using configured credentials.

## 6. Conflict risks

- Legacy workflow retry and Scheduler recovery may both react to `TASK_BLOCKED`; preserve Scheduler final-decision ownership when connecting actual workflow mutation.
- File-backed indexes require per-run isolation or serialization in tests.
- Reviewer gating changes completion semantics intentionally; callers assuming every text response is a successful task must consume review/rework state.
- The project has pre-existing uncommitted repair work; no existing source or trajectory was removed.
