# Continuation Comparison

The inherited baseline reports 25% task success, 13 tool calls, 0% replanning success, 25% memory utilization and 0% self-correction. The continuation run must **not** be interpreted as a score regression: it reached the benchmark runner but stopped all three tool-use tasks at `agent_selection_failure` before allocation or any tool call because the workspace has no benchmark provider/agent configuration.

What changed demonstrably is behavior at the runtime boundary: Scheduler no longer loses Failure Analyzer/Memory/Reviewer through ESM-incompatible `require()`, so failure observations can now drive root-cause-based decisions and experience recording. The remaining live measurements require configured agents, provider credentials and isolated benchmark data.
