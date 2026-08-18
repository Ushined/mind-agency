# Reviewer Contract Analysis

## Scope

Only `src/lib/reviewer.ts` and `tests/reviewer.test.ts` are in scope. No model or MCP call was made.

## Current behavior

### A. APPROVED

The implementation approves when no placeholder/forbidden-content criterion fails and normalized score is at least `minScore` (default 60). Scheduler then calls `markTaskCompleted`.

### B. NEEDS_REVISION

The implementation returns `needs_revision` when the score is below `minScore` but at least `minScore - 15`. Scheduler does not complete the task; it sends the output into the rework path while review rounds remain.

### C. REJECTED

The implementation rejects any placeholder/forbidden output, and score below `minScore - 15`. Scheduler does not complete the task; it also uses the rework path while review rounds remain, then marks the task failed when rounds are exhausted.

### D. Mutual exclusivity

Yes. `ReviewVerdict` is a closed union and the `if / else if / else` decision assigns exactly one verdict.

### E. Hard rejection threshold

Partially. Placeholder and forbidden content are hard rejection criteria. There is no explicit general gate for a near-empty, non-responsive candidate; therefore `"hmm"` can reach the score band for `needs_revision` despite being unusable for a substantive task.

### F. Lifecycle interpretation

`approved → completed`. Both `needs_revision` and `rejected` block completion. Today Scheduler maps either non-approved result to rework when rounds remain, and then failure after exhaustion. This meets the "not completed" contract, though it does not distinguish re-assignment/replanning for rejection; that is recorded only and is outside this narrow fix.

## Determination

The contract is incomplete in production for near-empty output. The custom-criterion failure is a test fixture defect: the criterion explicitly tests for fenced code blocks, while `GOOD_OUTPUT` contains only inline code. Production behavior is correct for that criterion.

## Planned minimal contract

- **APPROVED:** Meets configured score and has no hard rejection condition.
- **NEEDS_REVISION:** Contains substantive, task-directed material but falls short of configured quality requirements; completion is blocked.
- **REJECTED:** Placeholder/forbidden, blank, near-empty/non-responsive for a substantive task, or otherwise not a viable candidate for local revision; completion is blocked.
- A short response is not automatically rejected: a numeric answer is accepted for a simple arithmetic prompt.

## Custom criteria fixture decision

Issue: `custom_code_check` requires ` ```...``` ` while `GOOD_OUTPUT` has only inline backticks.

Root cause: Test fixture contradicts its own explicit criterion.

Contract: A fenced-code criterion passes only for a fenced code block; inline code remains non-compliant.

Changed: The shared `GOOD_OUTPUT` fixture will include a genuine fenced TypeScript block; boundary tests will separately verify inline code is not approved for a `code` format requirement.

Reason: This verifies the intended criterion without weakening production behavior.

## Implemented deterministic gates

- A `usability_check` rejects a near-empty response unless it is a correct answer to a simple arithmetic task parsed from the task requirement.
- Failed required-keyword, format, or custom criteria are recoverable contract failures: they prevent approval and result in `needs_revision` when the candidate is otherwise usable.
- Long English output with no overlap against at least two non-stop-word English task terms is not approved; it enters `needs_revision`. This guard is intentionally limited to avoid changing Chinese tokenization behavior.

## Validation result

Reviewer suite changed from **64/66** to **71/71** after five boundary tests were added. The Stage 1 focused set changed from **212/214** to **219/219**. No model or tool call was made.
