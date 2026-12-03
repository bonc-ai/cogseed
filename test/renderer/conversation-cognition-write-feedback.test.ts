/**
 * 普通会话 create_cognition 写入反馈：工具 end 事件与持久化 process
 * 双轨条目解析出回执卡/失败行数据。覆盖 applied（asset/skill/ontology）、
 * blocked 失败、propose 跳过与双轨扫描聚合。
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');

function extractFunction(name: string): string {
  const marker = `function ${name}`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`missing ${name}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadHelpers(): any {
  const context: any = {
    t: (key: string) => key,
  };
  vm.createContext(context);
  vm.runInContext(
    [
      extractFunction('_cognitionWriteOutcomeFromToolEnd'),
      extractFunction('_cognitionWriteIssueDetail'),
      extractFunction('_receiptsFromCognitionApplied'),
      extractFunction('_scanCognitionWriteOutcomes'),
      extractFunction('_mergeCognitionWriteOutcomes'),
    ].join('\n') + '\nthis.helpers = { _cognitionWriteOutcomeFromToolEnd, _cognitionWriteIssueDetail, _receiptsFromCognitionApplied, _scanCognitionWriteOutcomes, _mergeCognitionWriteOutcomes };',
    context,
  );
  return context.helpers;
}

const helpers = loadHelpers();

describe('create_cognition 写入反馈解析', () => {
  it('applied 资产：outcome ok 并构造 asset 回执', () => {
    const outcome = helpers._cognitionWriteOutcomeFromToolEnd({
      name: 'create_cognition',
      isError: false,
      output: JSON.stringify({ status: 'applied', assetId: 'aa-1', candidateId: 'rc-1', recordIds: [] }),
    });
    expect(outcome.ok).toBe(true);
    const receipts = helpers._receiptsFromCognitionApplied(outcome.result);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ target: 'asset', id: 'aa-1', outcome: 'created' });
  });

  it('applied 技能：回执带 skill home，跳转不走资产详情', () => {
    const outcome = helpers._cognitionWriteOutcomeFromToolEnd({
      name: 'create_cognition',
      output: JSON.stringify({ status: 'applied', candidateId: 'rc-1', skillId: 'tpl-skill', recordIds: [] }),
    });
    const receipts = helpers._receiptsFromCognitionApplied(outcome.result);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ target: 'asset', id: 'tpl-skill', home: 'skill' });
  });

  it('applied 本体：moduleId 取主进程真值，记录版本不再误用本体修订号', () => {
    const outcome = helpers._cognitionWriteOutcomeFromToolEnd({
      name: 'create_cognition',
      output: JSON.stringify({ status: 'applied', candidateId: 'rc-1', moduleId: 'mod-real', recordIds: ['def-1', 'mod-real'], ontologyRevision: 5 }),
    });
    const receipts = helpers._receiptsFromCognitionApplied(outcome.result);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ target: 'ontology', id: 'def-1', moduleId: 'mod-real', outcome: 'ontology-saved' });
    expect(receipts[0].version).toBeUndefined();
  });

  it('blocked：失败行携带 reason 与首条字段路径', () => {
    const outcome = helpers._cognitionWriteOutcomeFromToolEnd({
      name: 'create_cognition',
      isError: true,
      output: JSON.stringify({ status: 'blocked', code: 'formation_blocked', reason: 'ontology record unavailable',
        issues: [{ path: 'ontologyChanges.mod-x.subjectTypes.0', message: 'subjectTypes references unusable "definition" record "member"' }] }),
    });
    expect(outcome).toMatchObject({ ok: false, reason: 'ontology record unavailable',
      detail: 'ontologyChanges.mod-x.subjectTypes.0: subjectTypes references unusable "definition" record "member"' });
  });

  it('propose 的 pending_confirmation 不出卡（审批面板已覆盖）；他工具不解析', () => {
    expect(helpers._cognitionWriteOutcomeFromToolEnd({
      name: 'create_cognition',
      output: JSON.stringify({ status: 'pending_confirmation' }),
    })).toBeNull();
    expect(helpers._cognitionWriteOutcomeFromToolEnd({ name: 'stat_file', isError: true })).toBeNull();
  });

  it('历史 process 双轨扫描：老格式事件与新格式 chatItem 条目都解析', () => {
    const legacy = {
      type: 'event',
      event: { stream: 'tool', data: { name: 'create_cognition', output: JSON.stringify({ status: 'applied', assetId: 'aa-legacy', recordIds: [] }) } },
    };
    const projected = {
      type: 'chatItem',
      item: {
        kind: 'toolExecution',
        status: 'failed',
        payload: { toolName: 'create_cognition', output: JSON.stringify({ status: 'blocked', reason: 'scope exceeded' }) },
      },
    };
    const noise = { type: 'event', event: { stream: 'tool', data: { name: 'read_file', output: 'ok' } } };
    const outcomes = helpers._scanCognitionWriteOutcomes([legacy, projected, noise]);
    expect(outcomes.receipts).toHaveLength(1);
    expect(outcomes.receipts[0]).toMatchObject({ target: 'asset', id: 'aa-legacy' });
    expect(outcomes.failures).toEqual([{ reason: 'scope exceeded' }]);
  });

  it('多次结果累积：回执与失败去重，后到的结果不会丢', () => {
    const first = helpers._mergeCognitionWriteOutcomes(undefined, { receipts: [], failures: [{ reason: 'blocked' }] });
    const second = helpers._mergeCognitionWriteOutcomes(first, {
      receipts: [{ target: 'asset', id: 'aa-1', outcome: 'created' }, { target: 'asset', id: 'aa-1', outcome: 'created' }],
      failures: [{ reason: 'blocked' }, { reason: 'blocked', detail: 'p: m' }],
    });
    expect(second.receipts).toEqual([{ target: 'asset', id: 'aa-1', outcome: 'created' }]);
    expect(second.failures).toEqual([{ reason: 'blocked' }, { reason: 'blocked', detail: 'p: m' }]);
  });
});
