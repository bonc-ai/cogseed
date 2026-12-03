import { describe, expect, it } from 'vitest';
import { createTranscriptGate } from '../../../../../src/main/features/cogseed_runtime/kernel/transcript-gate';

function formalContext() {
  return [{
    type: 'text' as const,
    label: 'Formal Agent execution context',
    content: 'Complete transcript_glossary_scan and transcript_glossary_apply before minutes.',
  }];
}

describe('createTranscriptGate', () => {
  it('allows Step 1 clarification turns when no transcript source was engaged, while still blocking writes', () => {
    const gate = createTranscriptGate({
      task: 'nhq',
      attachments: [],
      context: formalContext(),
    } as never);

    // Discovery tools do not engage a transcript source.
    expect(gate.before('search_files', { query: '转写' })).toBeUndefined();
    gate.after('search_files', { query: '转写' }, { content: '[]' });
    expect(gate.before('call_connector_tool', { tool_name: 'list_ended_meetings' })).toBeUndefined();
    gate.after('call_connector_tool', { tool_name: 'list_ended_meetings' }, { content: '{}' });
    expect(gate.before('call_connector_tool', { tool_name: 'search_meeting_minutes' })).toBeUndefined();
    gate.after('call_connector_tool', { tool_name: 'search_meeting_minutes' }, { content: '{}' });

    // Mutating tools remain blocked until correction is applied.
    expect(gate.closed()).toBe(true);
    expect(gate.before('write_file', { path: '/tmp/minutes.md' })?.isError).toBe(true);

    // Plain-text clarification reply is allowed because no source was engaged.
    expect(gate.requiresCorrectionBeforeFinish()).toBe(false);
  });

  it('requires correction before finish once a local file or connector transcript is fetched', () => {
    const gate = createTranscriptGate({
      task: '帮我整理今天的会',
      attachments: [],
      context: formalContext(),
    } as never);
    expect(gate.requiresCorrectionBeforeFinish()).toBe(false);

    gate.after('call_connector_tool', { tool_name: 'get_meeting_transcript' }, { content: 'transcript body' });
    expect(gate.requiresCorrectionBeforeFinish()).toBe(true);

    const fileGate = createTranscriptGate({
      task: '整理这个会议记录',
      attachments: [],
      context: formalContext(),
    } as never);
    fileGate.after('read_file', { path: '/tmp/meeting.md' }, { content: 'meeting body' });
    expect(fileGate.requiresCorrectionBeforeFinish()).toBe(true);
  });

  it('requires correction before finish when attachments or inline transcript text are supplied, and opens after scan+apply', () => {
    const gate = createTranscriptGate({
      task: '整理纪要',
      attachments: [{ path: '/tmp/transcript.txt' }],
      context: formalContext(),
    } as never);
    expect(gate.requiresCorrectionBeforeFinish()).toBe(true);

    const scanInput = { path: '/tmp/transcript.txt' };
    expect(gate.before('transcript_glossary_scan', scanInput)).toBeUndefined();
    gate.after('transcript_glossary_scan', scanInput, {
      content: 'ok',
      correction: { state: 'scanned', source: '/tmp/transcript.txt' },
    });
    expect(gate.requiresCorrectionBeforeFinish()).toBe(true);

    expect(gate.before('transcript_glossary_apply', scanInput)).toBeUndefined();
    gate.after('transcript_glossary_apply', scanInput, {
      content: 'ok',
      correction: { state: 'applied', source: '/tmp/transcript.txt' },
    });
    expect(gate.closed()).toBe(false);
    expect(gate.requiresCorrectionBeforeFinish()).toBe(false);
  });

  it('requires correction before finish when a long inline transcript is pasted directly in task text', () => {
    const gate = createTranscriptGate({
      task: '张三：今天同步一下进度。'.repeat(40),
      attachments: [],
      context: formalContext(),
    } as never);
    expect(gate.requiresCorrectionBeforeFinish()).toBe(true);
  });
});
