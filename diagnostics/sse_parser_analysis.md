# Stage 2 SSE Parser Analysis

| Expected event | Current parser branch | Runtime event | Observation effect |
| --- | --- | --- | --- |
| `message_start` | reads `message.usage` | none | input token count only |
| `content_block_start` / text | stores `currentBlock` | none | prepares text handling |
| `content_block_delta` / text | appends `delta.text` | `text` | final-response accumulation |
| `content_block_start` / `tool_use` | stores tool block | none | prepares tool input |
| `content_block_delta` / `input_json_delta` | appends `delta.partial_json` | none | builds tool input |
| `content_block_stop` / tool | parses accumulated input | `tool_use` | enables dispatch and later Observation |
| `message_delta` | reads stop reason and output usage | none | loop-control and token accounting |
| `message_stop` | no explicit branch | none | harmless only if previous events were parsed |
| `error` | no explicit branch | none | provider 200-body errors can be silently ignored |
| unknown event | no branch | none | silently ignored |

## Primary defect hypothesis

The parser retains the last undecoded line in `buffer` and exits when `reader.read()` returns `done` without flushing it. A provider SSE stream whose final `data:` record has no trailing newline can therefore yield no parsed event at all. This exactly fits the observed HTTP-success-like behavior with no `text`, `tool_use`, or parser error event.

## Secondary observability defects

- HTTP status/content type are not surfaced under a debug flag.
- Unknown/provider `error` events are ignored.
- JSON parse failures only go to console and lack safe event metadata.
- `tool_choice` is not configurable, so a tool-schema diagnosis cannot force a call after base text streaming is proven.
