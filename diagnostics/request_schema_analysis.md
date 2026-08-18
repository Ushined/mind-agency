# Stage 2 Request Schema Analysis

## Current request path

`MCPRuntime.execute()` → `streamAPICall()` → `POST {baseUrl}/v1/messages`.

| Expected Anthropic-compatible field | Current Mind Agency field | Potential incompatibility | Confidence |
| --- | --- | --- | --- |
| `POST /v1/messages` | Appends `/v1/messages` to configured base URL | Matches Qwen Anthropic-compatible endpoint form | High |
| `x-api-key` | Sent | Matches official Qwen Anthropic examples | High |
| `anthropic-version` | `2023-06-01` | Supported Anthropic compatibility header; not disproven by the prior HTTP-success/no-event evidence | Medium |
| `model` | `qwen-flash` | Official Qwen Anthropic-compatible model list includes `qwen-flash` | High |
| `max_tokens` | `options.maxTokens` (after repair) | Correct; previously hardcoded to 8192 | High |
| `system` | String | Matches Messages API | High |
| `messages` | `[{ role: 'user', content: string }]` then assistant/tool-result blocks | Matches Anthropic content-block form | Medium |
| `stream` | `true` | Correct | High |
| `tools` | `{name, description, input_schema}` | Matches Anthropic-style schema expected by Qwen | High |
| `tool_choice` | Omitted | Model may answer directly instead of calling the supplied tool; diagnostic limitation | High |
| `temperature` | Omitted | Qwen defaults apply; does not explain a wholly empty captured stream | Medium |
| content type | `application/json` | Correct | High |

The Qwen Anthropic-compatible documentation specifies `x-api-key`, `/v1/messages`, `max_tokens`, `system`, messages and Anthropic tool schemas, and lists `qwen-flash` as supported. The Beijing base URL `https://dashscope.aliyuncs.com/apps/anthropic` is also documented for Anthropic-compatible clients. See [Qwen Anthropic-compatible Messages API](https://help.aliyun.com/en/model-studio/anthropic-api-messages) and [Qwen Claude Code configuration](https://help.aliyun.com/en/model-studio/claude-code).

## Static finding

The source did not expose response HTTP metadata or raw SSE event shapes. The prior live request therefore cannot distinguish a provider event-format mismatch from an end-of-stream parser flush defect. Add redacted raw-event diagnostics and parser fixture coverage before another provider request.
