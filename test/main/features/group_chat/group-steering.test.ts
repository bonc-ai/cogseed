import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_STEERING_EXPIRY_MS,
  GroupSteering,
  type GroupSteeringSubmitInput,
} from '../../../../src/main/features/group_chat/group-steering';

const runId = 'run-w06';
const turnId = 'turn-w06';

function bound(): GroupSteering {
  return new GroupSteering({ runId, turnId });
}

function draft(overrides: Partial<GroupSteeringSubmitInput> = {}): GroupSteeringSubmitInput {
  return { runId, turnId, requestId: 'req-w06-1', content: '只改导出', ...overrides };
}

describe('group_chat › GroupSteering (W06)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each(['pending', 'taken', 'consumed', 'expired'] as const)(
    'reopens a %s receipt without reinjection or guessing the outcome', async stage => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-steer-'));
      vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
      vi.resetModules();
      try {
        const { steeringReceiptStore, confirmedSupplements } = await import('../../../../src/main/features/group_chat/steering-receipts');
        const open = () => new GroupSteering({ runId, turnId }, steeringReceiptStore('user-a', 'topic-a', 'dev'));
        const steering = open();
        const request = draft();
        const pending = steering.submit(request, () => true);
        if (stage === 'taken' || stage === 'consumed') {
          expect(steering.drain()).toEqual([request.content]);
          expect(steering.drain()).toEqual([]);
        }
        if (stage === 'consumed') steering.confirmApplied();
        if (stage === 'expired') await vi.advanceTimersByTimeAsync(GROUP_STEERING_EXPIRY_MS);
        const reopened = open();
        const uncertain = stage === 'pending' || stage === 'taken';
        await expect(reopened.submit(request, () => true)).resolves.toEqual(
          uncertain ? { consumed: false, uncertain: true } : { consumed: stage === 'consumed' },
        );
        expect(reopened.drain()).toEqual([]);
        expect(() => open().submit(draft({ content: '不同要求' }), () => true)).toThrow(/conflicting/);
        const evidence = confirmedSupplements('user-a', 'topic-a', runId, turnId, 'dev');
        if (stage === 'pending' || stage === 'taken') await expect(evidence).rejects.toThrow(/unconfirmed/);
        else await expect(evidence).resolves.toEqual(stage === 'consumed' ? [request.content] : []);
        await expect(confirmedSupplements('user-b', 'topic-a', runId, turnId, 'dev')).resolves.toEqual([]);
        await expect(confirmedSupplements('user-a', 'topic-b', runId, turnId, 'dev')).resolves.toEqual([]);
        await expect(confirmedSupplements('user-a', 'topic-a', runId, turnId, 'other')).rejects.toThrow(/unverified/);
        steering.close();
        await expect(pending).resolves.toEqual(stage === 'taken'
          ? { consumed: false, uncertain: true } : { consumed: stage === 'consumed' });
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('W06-01: a pending request shares its promise and a consumed request injects only once', async () => {
    const steering = bound();
    const request = draft();
    const first = steering.submit(request, () => true);
    const duplicate = steering.submit(request, () => true);

    expect(duplicate).toBe(first);
    expect(vi.getTimerCount()).toBe(1);
    expect(steering.drain()).toEqual(['只改导出']);
    expect(steering.drain()).toEqual([]);
    await expect(first).resolves.toEqual({ consumed: true });
    await expect(duplicate).resolves.toEqual({ consumed: true });
    expect(vi.getTimerCount()).toBe(0);

    await expect(steering.submit(request, () => true)).resolves.toEqual({ consumed: true });
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    await expect(steering.submit(draft({ content: '另一个正文' }), () => true))
      .resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual([]);
  });

  it('W06-01: a conflicting request keeps the original pending draft intact', async () => {
    const steering = bound();
    const first = steering.submit(draft(), () => true);

    await expect(steering.submit(draft({ content: '换一份正文' }), () => true))
      .resolves.toEqual({ consumed: false });
    await expect(steering.submit(draft({ requestId: 'req-w06-2', content: '抢槽位' }), () => true))
      .resolves.toEqual({ consumed: false });

    expect(steering.drain()).toEqual(['只改导出']);
    await expect(first).resolves.toEqual({ consumed: true });
    expect(steering.drain()).toEqual([]);
  });

  it('W06-02: a pending request expires after 15 s, settles false once, and leaves no late draft', async () => {
    const steering = bound();
    const settled = vi.fn();
    const pending = steering.submit(draft(), () => true);
    void pending.then(settled);

    await vi.advanceTimersByTimeAsync(GROUP_STEERING_EXPIRY_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toEqual({ consumed: false });
    expect(settled).toHaveBeenCalledTimes(1);
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(GROUP_STEERING_EXPIRY_MS * 2);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(steering.drain()).toEqual([]);
    await expect(steering.submit(draft(), () => true)).resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual([]);
  });

  it('W06-02: draining just before expiry wins and the cleared timer cannot inject late', async () => {
    const steering = bound();
    const pending = steering.submit(draft(), () => true);

    await vi.advanceTimersByTimeAsync(GROUP_STEERING_EXPIRY_MS - 1);
    expect(steering.drain()).toEqual(['只改导出']);
    await expect(pending).resolves.toEqual({ consumed: true });
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(GROUP_STEERING_EXPIRY_MS * 2);
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('W06-02: close settles pending once as unconsumed, clears its timer, and is repeatable', async () => {
    const steering = bound();
    const pending = steering.submit(draft(), () => true);
    expect(vi.getTimerCount()).toBe(1);

    steering.close();
    steering.close();
    await expect(pending).resolves.toEqual({ consumed: false });
    expect(vi.getTimerCount()).toBe(0);
    expect(steering.drain()).toEqual([]);

    await expect(steering.submit(draft(), () => true)).resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual([]);
    await vi.advanceTimersByTimeAsync(GROUP_STEERING_EXPIRY_MS * 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('W06-02: drain rechecks current authority and a revoked pending request is never injected', async () => {
    const steering = bound();
    let allowed = true;
    const current = vi.fn(() => allowed);
    const pending = steering.submit(draft(), current);

    expect(current).toHaveBeenCalledTimes(1);
    allowed = false;
    expect(steering.drain()).toEqual([]);
    expect(current).toHaveBeenCalledTimes(2);
    await expect(pending).resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    await expect(steering.submit(draft({ requestId: 'req-w06-2' }), () => false))
      .resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('W06-02: a throwing authority check counts as revoked at submit and at drain', async () => {
    const steering = bound();
    await expect(steering.submit(draft(), () => { throw new Error('account switched'); }))
      .resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    let firstCheck = true;
    const pending = steering.submit(draft({ requestId: 'req-w06-2' }), () => {
      if (firstCheck) {
        firstCheck = false;
        return true;
      }
      throw new Error('account switched');
    });
    expect(steering.drain()).toEqual([]);
    await expect(pending).resolves.toEqual({ consumed: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('W06-03: another run or turn is rejected and leaves this turn untouched', async () => {
    for (const other of [{ runId: 'run-other' }, { turnId: 'turn-other' }]) {
      const steering = bound();
      await expect(steering.submit(draft(other), () => true)).resolves.toEqual({ consumed: false });
      expect(steering.drain()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('W06-04: a closed old turn cannot inject into a restarted turn', async () => {
    const old = bound();
    const oldRequest = draft({ requestId: 'req-old', content: '旧回合的补充' });
    const oldPending = old.submit(oldRequest, () => true);
    old.close();
    await expect(oldPending).resolves.toEqual({ consumed: false });

    const restarted = new GroupSteering({ runId: 'run-restarted', turnId: 'turn-restarted' });
    await expect(restarted.submit(oldRequest, () => true)).resolves.toEqual({ consumed: false });
    expect(restarted.drain()).toEqual([]);
    expect(old.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('W06-04: a later distinct request may use the slot only after the first settled', async () => {
    const steering = bound();
    const first = steering.submit(draft({ requestId: 'req-a', content: 'A' }), () => true);
    await expect(steering.submit(draft({ requestId: 'req-b', content: 'B' }), () => true))
      .resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual(['A']);
    await expect(first).resolves.toEqual({ consumed: true });

    const second = steering.submit(draft({ requestId: 'req-b', content: 'B' }), () => true);
    expect(steering.drain()).toEqual(['B']);
    await expect(second).resolves.toEqual({ consumed: true });
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['drain-first', 'close-first'] as const)(
    'W06-04: stop racing consume injects at most once (%s)',
    async (order) => {
      const steering = bound();
      const pending = steering.submit(draft(), () => true);
      let injected: string[] = [];
      if (order === 'drain-first') {
        injected = steering.drain();
        steering.close();
      } else {
        steering.close();
        injected = steering.drain();
      }

      await expect(pending).resolves.toEqual({ consumed: order === 'drain-first' });
      expect(injected).toEqual(order === 'drain-first' ? ['只改导出'] : []);
      expect(steering.drain()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('accepts only non-empty plain text and request ids bound to this turn', async () => {
    const steering = bound();
    const invalid: unknown[] = [
      null,
      undefined,
      {},
      draft({ content: '' }),
      draft({ content: '   ' }),
      { ...draft(), content: { text: '只改导出' } },
      { ...draft(), content: ['只改导出'] },
      draft({ content: 'x'.repeat(4001) }),
      draft({ requestId: '   ' }),
      { ...draft(), requestId: 7 },
    ];
    for (const input of invalid) {
      await expect(steering.submit(input as GroupSteeringSubmitInput, () => true))
        .resolves.toEqual({ consumed: false });
    }
    expect(steering.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    const pending = steering.submit(draft(), () => true);
    await expect(steering.submit({ ...draft(), requestId: 'req-2', content: { text: 'x' } } as any, () => true))
      .resolves.toEqual({ consumed: false });
    expect(steering.drain()).toEqual(['只改导出']);
    await expect(pending).resolves.toEqual({ consumed: true });
  });

  // ── Durable receipt evidence (W06 / A05, A11 review) ────────────────────
  // The cases below exercise the on-disk owner in steering-receipts.ts:
  // content conflicts, a replay that lives in another turn, a failed
  // consumption acknowledgement, a stop/revocation after take, and
  // missing/tampered records. They intentionally touch only the formal
  // store facade (no production file is modified for the test).

  async function withReceiptStore(
    body: (
      receipts: typeof import('../../../../src/main/features/group_chat/steering-receipts'),
      steering: typeof import('../../../../src/main/features/group_chat/group-steering'),
      root: string,
    ) => Promise<void>,
  ): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-steer-store-'));
    vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
    vi.resetModules();
    try {
      const receipts = await import('../../../../src/main/features/group_chat/steering-receipts');
      const steering = await import('../../../../src/main/features/group_chat/group-steering');
      await body(receipts, steering, root);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  function receiptFile(root: string, requestId: string): string {
    return path.join(root, 'user-a', 'local', 'group-steering', 'topic-a', runId, turnId, `${requestId}.json`);
  }

  it('W06-01 durable: same-id different content conflicts and an old-turn receipt cannot inject the next turn', async () => {
    await withReceiptStore(async (receipts, steering) => {
      const store = receipts.steeringReceiptStore('user-a', 'topic-a', 'dev');
      const first = new steering.GroupSteering({ runId, turnId }, store);
      const request = draft();
      const pending = first.submit(request, () => true);
      expect(first.drain()).toEqual([request.content]);
      first.confirmApplied();
      await expect(pending).resolves.toEqual({ consumed: true });

      // Reopened after a window/process change: a conflicting body must not
      // replace the consumed record, and an exact replay must stay idempotent.
      const reopened = new steering.GroupSteering({ runId, turnId }, store);
      expect(() => reopened.submit({ ...request, content: '换一份正文' }, () => true))
        .toThrow(/conflicting/);
      await expect(reopened.submit(request, () => true)).resolves.toEqual({ consumed: true });
      expect(reopened.drain()).toEqual([]);

      const nextTurn = 'turn-w06-next';
      const next = new steering.GroupSteering({ runId, turnId: nextTurn }, store);
      const nextRequest = draft({ turnId: nextTurn, requestId: 'req-w06-next', content: '下一轮补充' });
      const nextPending = next.submit(nextRequest, () => true);
      expect(next.drain()).toEqual([nextRequest.content]);
      next.confirmApplied();
      await expect(nextPending).resolves.toEqual({ consumed: true });

      // A late replay carrying the old turn binding is refused by binding,
      // and the old receipt remains readable only for its own original turn.
      await expect(next.submit(request, () => true)).resolves.toEqual({ consumed: false });
      expect(next.drain()).toEqual([]);
      await expect(receipts.confirmedSupplements('user-a', 'topic-a', runId, turnId, 'dev'))
        .resolves.toEqual([request.content]);
      await expect(receipts.confirmedSupplements('user-a', 'topic-a', runId, nextTurn, 'dev'))
        .resolves.toEqual([nextRequest.content]);
    });
  });

  it('W06-02 durable: a failed consumption write is uncertain, never acknowledged, and keeps the original draft', async () => {
    await withReceiptStore(async (receipts, steering) => {
      const real = receipts.steeringReceiptStore('user-a', 'topic-a', 'dev');
      let failConsumed = false;
      const store: ReturnType<typeof receipts.steeringReceiptStore> = {
        read: real.read,
        transition(input, state) {
          if (failConsumed && state === 'consumed') throw new Error('simulated confirmation write failure');
          return real.transition(input, state);
        },
      };
      const live = new steering.GroupSteering({ runId, turnId }, store);
      const request = draft();
      const pending = live.submit(request, () => true);
      expect(live.drain()).toEqual([request.content]);
      failConsumed = true;
      live.confirmApplied();
      await expect(pending).resolves.toEqual({ consumed: false, uncertain: true });
      expect(live.drain()).toEqual([]);
      expect(real.read(request)?.state).toBe('taken');
      expect(receipts.steeringDraft('user-a', 'topic-a')).toMatchObject({
        state: 'taken',
        requestId: request.requestId,
        content: request.content,
      });
      // A new worker must not treat the unconfirmed take as consumed, and it
      // must not inject again.
      const reopened = new steering.GroupSteering({ runId, turnId }, real);
      await expect(reopened.submit(request, () => true)).resolves.toEqual({ consumed: false, uncertain: true });
      expect(reopened.drain()).toEqual([]);
      await expect(receipts.confirmedSupplements('user-a', 'topic-a', runId, turnId, 'dev'))
        .rejects.toThrow(/unconfirmed/);
    });
  });

  it.each(['after-take', 'before-take'] as const)(
    'W06-04 durable: stop or revocation %s withholds success and leaves no late injection',
    async (when) => {
      await withReceiptStore(async (receipts, steering) => {
        const store = receipts.steeringReceiptStore('user-a', 'topic-a', 'dev');
        let allowed = true;
        const live = new steering.GroupSteering({ runId, turnId }, store);
        const request = draft();
        const pending = live.submit(request, () => allowed);
        if (when === 'after-take') {
          expect(live.drain()).toEqual([request.content]);
          allowed = false;
          live.close();
          await expect(pending).resolves.toEqual({ consumed: false, uncertain: true });
          expect(store.read(request)?.state).toBe('taken');
          expect(receipts.steeringDraft('user-a', 'topic-a')).toMatchObject({
            state: 'taken', content: request.content,
          });
        } else {
          allowed = false;
          expect(live.drain()).toEqual([]);
          await expect(pending).resolves.toEqual({ consumed: false });
          expect(store.read(request)?.state).toBe('missed');
          expect(receipts.steeringDraft('user-a', 'topic-a')).toMatchObject({
            state: 'missed', content: request.content,
          });
        }
        expect(live.drain()).toEqual([]);
        const reopened = new steering.GroupSteering({ runId, turnId }, store);
        await expect(reopened.submit(request, () => true)).resolves.toEqual(
          when === 'after-take' ? { consumed: false, uncertain: true } : { consumed: false },
        );
        expect(reopened.drain()).toEqual([]);
      });
    },
  );

  it('keeps the original draft if registration stops between pointer and receipt writes', async () => {
    await withReceiptStore(async (receipts, steering) => {
      const storage = await import('../../../../src/main/storage');
      const write = storage.writeJsonSync;
      const fault = vi.spyOn(storage, 'writeJsonSync').mockImplementation((file, data) => {
        if (path.basename(file) === 'req-w06-1.json') throw new Error('interrupted registration');
        write(file, data);
      });
      const store = receipts.steeringReceiptStore('user-a', 'topic-a', 'dev');
      const request = draft();
      try {
        expect(() => new steering.GroupSteering({ runId, turnId }, store).submit(request, () => true))
          .toThrow('interrupted registration');
      } finally {
        fault.mockRestore();
      }
      expect(receipts.steeringDraft('user-a', 'topic-a')).toMatchObject(request);
      const reopened = new steering.GroupSteering({ runId, turnId }, store);
      await expect(reopened.submit(request, () => true)).resolves.toEqual({ consumed: false, uncertain: true });
      expect(reopened.drain()).toEqual([]);
      await expect(receipts.confirmedSupplements('user-a', 'topic-a', runId, turnId, 'dev'))
        .rejects.toThrow(/unconfirmed/);
    });
  });

  it('W06-02 durable: missing and tampered receipts fail closed and never resurrect the requirement', async () => {
    await withReceiptStore(async (receipts, steering, root) => {
      const store = receipts.steeringReceiptStore('user-a', 'topic-a', 'dev');
      const live = new steering.GroupSteering({ runId, turnId }, store);
      const request = draft();
      const pending = live.submit(request, () => true);
      expect(live.drain()).toEqual([request.content]);
      live.confirmApplied();
      await expect(pending).resolves.toEqual({ consumed: true });

      const file = receiptFile(root, request.requestId);
      const row = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...row, content: '被改写的正文' }));
      expect(receipts.steeringDraft('user-a', 'topic-a')).toBeUndefined();
      await expect(receipts.confirmedSupplements('user-a', 'topic-a', runId, turnId, 'dev'))
        .rejects.toThrow(/unverified/);
      expect(() => new steering.GroupSteering({ runId, turnId }, store).submit(request, () => true))
        .toThrow(/conflicting/);

      fs.rmSync(file);
      expect(receipts.steeringDraft('user-a', 'topic-a')).toBeUndefined();
      expect(() => store.read(request)).toThrow(/missing steering receipt/);
      await expect(receipts.confirmedSupplements('user-a', 'topic-a', runId, turnId, 'dev'))
        .rejects.toThrow(/unconfirmed/);
    });
  });

  it('keeps independent drafts for separate turns and dismisses only the named request', async () => {
    await withReceiptStore(async (receipts, steering) => {
      const store = receipts.steeringReceiptStore('user-a', 'topic-a', 'dev');
      const one = new steering.GroupSteering({ runId, turnId }, store);
      const first = one.submit(draft(), () => true);
      const secondTurn = 'turn-w06-ledger';
      const two = new steering.GroupSteering({ runId, turnId: secondTurn }, store);
      const second = two.submit(draft({ turnId: secondTurn, requestId: 'req-w06-ledger', content: '另一窗口的草稿' }), () => true);
      expect(receipts.steeringDrafts('user-a', 'topic-a').map(row => row.requestId).sort())
        .toEqual(['req-w06-1', 'req-w06-ledger']);
      expect(receipts.steeringDraft('user-a', 'topic-a', 'req-w06-ledger')?.content).toBe('另一窗口的草稿');

      receipts.dismissSteeringDraft('user-a', 'topic-a', 'req-w06-1');
      expect(receipts.steeringDraft('user-a', 'topic-a', 'req-w06-1')).toBeUndefined();
      expect(receipts.steeringDraft('user-a', 'topic-a')?.requestId).toBe('req-w06-ledger');

      one.close();
      two.close();
      await expect(first).resolves.toEqual({ consumed: false });
      await expect(second).resolves.toEqual({ consumed: false });
      expect(receipts.steeringDraft('user-a', 'topic-a')?.state).toBe('missed');
    });
  });
});
