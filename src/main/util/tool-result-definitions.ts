/** Shared SDK/Runtime declarations; no model or feature imports. */
export const RESULT_TOOL_DEFINITIONS = [
  { name: 'tool_result_search' as const, description: 'Search a persisted oversized tool result by ref. Use before reading exact chunks; returns bounded relevant excerpts, never the whole result.', inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Opaque ref from <persisted-output ref="...">.' },
        query: { type: 'string', description: 'Specific text, symbol, error, field, or topic to find.' },
      },
      required: ['ref', 'query'],
    } },
  { name: 'tool_result_read_chunk' as const, description: 'Read one exact bounded chunk from a persisted tool result. Requires a cursor; max 2K tokens. The per-step read budget is 4K tokens: issue at most two chunk reads per step, never batch several in one message, and use next_cursor as cursor in the next step, including on a budget pause or duplicate. Stop at done (end of stored bytes only).', inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Opaque ref from <persisted-output ref="...">.' },
        cursor: { type: 'number', description: '0-based character cursor. Start with 0.' },
        maxTokens: { type: 'number', description: 'Requested chunk size; clamped to 256-2000 tokens.' },
      },
      required: ['ref', 'cursor'],
    } },
];
