import { describe, expect, it } from 'vitest';
import { formatExecutionElapsed, processActivity, thinkingLine, toolActivityLabel, toolOperation } from '../../src/renderer-next/src/components/runActivity';

const t = (_key: string, fallback?: string, vars?: Record<string, string | number>) =>
  (fallback ?? '').replace(/\{(\w+)\}/g, (_match, name: string) => vars?.[name] != null ? String(vars[name]) : '');

describe('live activity line', () => {
  it('formats elapsed execution time without noisy decimals', () => {
    expect(formatExecutionElapsed(0)).toBe('0s');
    expect(formatExecutionElapsed(59.9)).toBe('59s');
    expect(formatExecutionElapsed(64)).toBe('1m 04s');
  });

  it('keeps the newest thinking paragraph on one line and joins short trailing parts', () => {
    expect(thinkingLine('先查一下资料。\n\n**确定作文题目**：《那面旗》')).toBe('确定作文题目：《那面旗》');
    expect(thinkingLine('准备把正文分成三段来写\n好')).toBe('准备把正文分成三段来写 好');
    expect(thinkingLine('x'.repeat(140))).toBe('…' + 'x'.repeat(109));
  });

  it('decodes thinking progress, status progress and tool events into one-line updates', () => {
    expect(processActivity({ type: 'progress', origin: 'thinking', text: '先确认用户的要求\n再决定派给谁' }, t))
      .toEqual({ kind: 'thinking', chunk: '先确认用户的要求\n再决定派给谁' });
    expect(processActivity({ type: 'progress', text: 'retrying · network' }, t))
      .toEqual({ kind: 'status', label: 'retrying · network' });
    expect(processActivity({
      type: 'event',
      event: { stream: 'tool', data: { phase: 'start', name: 'read_file', arguments: { path: '/tmp/命题单.md' } } },
    }, t)).toEqual({ kind: 'tool', phase: 'start', toolName: 'read_file', label: '正在读取 命题单.md', operation: 'reading' });
    expect(processActivity({
      type: 'event',
      event: { stream: 'tool', data: { phase: 'end', name: 'read_file' } },
    }, t)).toEqual({ kind: 'tool', phase: 'end', toolName: 'read_file' });
  });

  it('keeps tool identity so overlapping tool calls can close independently', () => {
    expect(processActivity({
      type: 'event', event: { stream: 'tool', data: { phase: 'start', id: 'tool-7', name: 'read_file', arguments: {} } },
    }, t)).toMatchObject({ kind: 'tool', phase: 'start', id: 'tool-7' });
    expect(processActivity({
      type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'tool-7' } },
    }, t)).toMatchObject({ kind: 'tool', phase: 'end', id: 'tool-7' });
  });

  it('maps common CogSeed tools to concise labels', () => {
    expect(toolActivityLabel('bash', { command: 'git status --short' }, t)).toBe('正在运行 git status --short');
    expect(toolActivityLabel('dispatch_to', { target_name: '四四' }, t)).toBe('交给「四四」');
    expect(toolActivityLabel('web_search', { query: '爱国作文 素材' }, t)).toBe('正在搜索 爱国作文 素材');
  });

  it('classifies delegation tools as collaboration activity', () => {
    expect(toolOperation('cogseed_delegate')).toBe('collaborating');
    expect(toolOperation('dispatch_to')).toBe('collaborating');
    expect(toolOperation('kb_search')).toBe('searching');
  });
});
