import { describe, expect, it } from 'vitest';
import { AnthropicSSEParser, extractSSEData } from '../src/lib/mcp-runtime';

describe('AnthropicSSEParser', () => {
  it('emits text and usage from Anthropic-compatible events', () => {
    const parser = new AnthropicSSEParser();
    expect(parser.consumeData(JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 7 } } }))).toEqual([]);
    expect(parser.consumeData(JSON.stringify({ type: 'content_block_start', content_block: { type: 'text' } }))).toEqual([]);
    expect(parser.consumeData(JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } }))).toEqual([{ type: 'text', content: 'OK' }]);
    parser.consumeData(JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
    expect(parser.getStopReason()).toBe('end_turn');
    expect(parser.getUsage()).toEqual({ input_tokens: 7, output_tokens: 2 });
  });

  it('accumulates input_json_delta into a tool_use event', () => {
    const parser = new AnthropicSSEParser();
    parser.consumeData(JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_1', name: 'calculator' } }));
    parser.consumeData(JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"expression":"17 * ' } }));
    parser.consumeData(JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '23"}' } }));
    expect(parser.consumeData(JSON.stringify({ type: 'content_block_stop' }))).toEqual([
      { type: 'tool_use', tool_use: { type: 'tool_use', id: 'toolu_1', name: 'calculator', _inputJson: '{"expression":"17 * 23"}', input: { expression: '17 * 23' } } },
    ]);
  });

  it('surfaces provider errors and unknown events safely', () => {
    const parser = new AnthropicSSEParser();
    expect(parser.consumeData(JSON.stringify({ type: 'error', error: { message: 'bad request' } }))).toEqual([{ type: 'error', content: 'bad request' }]);
    expect(parser.consumeData(JSON.stringify({ type: 'message_stop' }))).toEqual([]);
    expect(parser.consumeData('{not-json')).toEqual([{ type: 'error', content: 'Provider SSE JSON parse error' }]);
  });

  it('accepts SSE data fields with or without the optional space after colon', () => {
    expect(extractSSEData('data: {"type":"ping"}')).toBe('{"type":"ping"}');
    expect(extractSSEData('data:{"type":"ping"}')).toBe('{"type":"ping"}');
    expect(extractSSEData('event: ping')).toBeNull();
  });
});
