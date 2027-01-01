// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { ThreadExecution } from '../../src/renderer-next/src/components/ThreadExecution';
import type { TurnActivity } from '../../src/renderer-next/src/components/useThreadExecution';

function render(phases: TurnActivity['phase'][], persisted: string[]) {
  const turns = phases.map((phase, index) => ({ id: String(index), actorId: 'assistant', text: '', phase }));
  return renderToStaticMarkup(createElement(ThreadExecution, {
    cid: 'chat', runId: 'run', phase: 'running', live: { cid: 'chat', runId: 'run', phase: 'running', turns },
    participantIds: ['assistant'], externalIds: [], actors: new Map(), catalogLoaded: false,
    settledTurns: new Set(persisted), hasReply: persisted.length > 0, t: (key: string) => key,
    readOnly: true, accountGeneration: { current: 1 }, onRefresh() {}, onReadTask() {},
  }));
}

describe('thread execution handoff', () => {
  it('does not show finishing just because a previous turn already reached the timeline', () => {
    expect(render(['completed'], ['0'])).not.toContain('rendererNext.execution.finishing');
    expect(render(['completed', 'running'], ['0'])).toContain('rendererNext.execution.preparing');
    expect(render(['completed', 'waiting'], ['0'])).not.toContain('rendererNext.execution.finishing');
    expect(render(['completed', 'running'], [])).not.toContain('rendererNext.execution.finishing');
  });

  it('shows finishing while the final completed turn awaits its durable reply', () => {
    expect(render(['completed'], [])).toContain('rendererNext.execution.finishing');
    expect(render(['completed', 'completed'], ['0'])).toContain('rendererNext.execution.finishing');
  });
});
