import { describe, expect, it } from 'vitest';
import { buildSkillInvokedSignal } from '../../../../src/main/features/expert_signals/extractors/event';

describe('skill signal task/version provenance', () => {
  it('carries task_run_id and the version observed at read time', () => {
    const signal = buildSkillInvokedSignal({
      cid: 'cid', aid: null, turn_id: 'msg-1', task_run_id: 'turn-1',
      system: 'A.custom', skill_id: 'ppt-visual-design', trigger: 'read_file', skill_version: '3',
    });
    expect(signal.task_run_id).toBe('turn-1');
    expect(signal.delta?.skill_version).toBe('3');
  });

  it('keeps old signals valid when the new fields are absent', () => {
    const signal = buildSkillInvokedSignal({
      cid: 'cid', aid: null, turn_id: 'msg-1',
      system: 'A.platform', skill_id: 'cognition-editor', trigger: 'read_file',
    });
    expect(signal.task_run_id).toBeUndefined();
    expect(signal.delta?.skill_version).toBeUndefined();
  });
});
