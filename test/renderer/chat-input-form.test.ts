import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

class FakeClassList {
  private readonly items = new Set<string>();

  add(...names: string[]) {
    for (const name of names) this.items.add(name);
  }

  remove(...names: string[]) {
    for (const name of names) this.items.delete(name);
  }

  contains(name: string) {
    return this.items.has(name);
  }
}

class FakeElement {
  readonly tagName: string;
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  className = '';
  classList = new FakeClassList();
  textContent = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  type = '';
  value = '';
  placeholder = '';
  disabled = false;
  rows = 0;
  min = '';
  max = '';
  checked = false;
  multiple = false;
  accept = '';

  private listeners = new Map<string, Array<(ev?: any) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  appendChild(child: FakeElement) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  set innerHTML(value: string) {
    this.children = [];
    if (value.includes('<button')) {
      const button = new FakeElement('button');
      button.textContent = value.match(/ui-button__label[^>]*>([^<]*)/)?.[1] || '';
      button.className = 'ui-button';
      this.appendChild(button);
    }
  }
  get firstElementChild() { return this.children[0] || null; }


  get innerHTML() {
    return this.children.map((c) => c.textContent).join('');
  }

  setAttribute(name: string, value: string) {
    (this as any)[name] = value;
  }

  removeAttribute(name: string) {
    delete (this as any)[name];
  }

  addEventListener(type: string, fn: (ev?: any) => void) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  dispatch(type: string, ev: any = {}) {
    if (this.disabled && type === 'click') return;
    for (const fn of this.listeners.get(type) || []) fn(ev);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const tags = new Set(selector.split(',').map((s) => s.trim().toUpperCase()));
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const child of el.children) {
        if (tags.has(child.tagName)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function loadFormModule() {
  const context: any = {
    console,
    Date,
    JSON,
    Array,
    String,
    Number,
    Object,
    Map,
    Set,
    Math,
    t: (key: string, vars?: Record<string, unknown>) => ({
      'common.continue': 'Continue',
      'chat.form.title': 'Form',
      'chat.form.readonly_title': 'Submitted form',
      'chat.form.submit': 'Submit',
      'chat.form.skip': 'Skip',
      'chat.form.skipped_note': '(skipped)',
      'chat.form.reset': 'Reset',
      'chat.form.required_text': 'Required',
      'chat.form.errors_prefix': `${vars?.label}: ${vars?.msg}`,
      'chat.form.file_uploading_wait': 'Uploading',
      'chat.form.empty_value': '(empty)',
      'chat.form.boolean_on': 'Yes',
      'chat.form.submitted_no_time': 'Submitted',
    }[key] || key),
    document: {
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    },
    // Minimal stand-in for the shared AiSelect widget used by `type: 'select'`.
    _aiSelectMount: () => {
      let value = '';
      return {
        setOptions: (_options: unknown, opts?: { value?: string }) => { value = (opts && opts.value) || ''; },
        onChange: () => {},
        getValue: () => value,
      };
    },
    window: {},
  };
  context.window.window = context.window;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/chat-input-form.js'), 'utf8');
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/ui-button.js'), 'utf8'), context);
  context.uiButton = context.window.uiButton;
  vm.runInContext(source, context);
  return context;
}

const baseMessage = {
  form: {
    form_id: 'abc12345',
    agent_id: 'agent-a',
    fields: [
      { id: 'topic', label: 'Topic', type: 'text', required: true },
    ],
  },
};

describe('chat input form widget', () => {
  it('F2 awaits async submit failure, unlocks for explicit retry and prevents double submission', async () => {
    const context = loadFormModule();
    const container = new FakeElement('div');
    let calls = 0;
    let fail!: (error: Error) => void;
    const pending = new Promise((_resolve, reject) => { fail = reject; });
    pending.catch(() => {});
    context.window.renderChatInputForm(container, baseMessage, { cid: 'c1', onSubmit: () => { calls++; return pending; } });
    container.querySelectorAll('input')[0].value = 'confirmed';
    const submit = container.querySelectorAll('button').find(btn => btn.textContent === 'Submit')!;
    submit.dispatch('click'); submit.dispatch('click');
    expect(calls).toBe(1);
    expect(submit.disabled).toBe(true);
    fail(new Error('synthetic send failure'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(submit.disabled).toBe(false);
    expect(container.querySelectorAll('input')[0].value).toBe('confirmed');
  });

  it('F2 freezes ordinary confirmed send failures and explicitly retries the exact payload while unconfirmed failures stay editable', async () => {
    const context = loadFormModule();
    const message: any = { form: { ...baseMessage.form, fields: [
      ...baseMessage.form.fields,
      { id: 'proofs', label: 'Proofs', type: 'file', multiple: true, default: ['same.txt', 'same.txt', 'other.txt'] },
    ] } };
    const container = new FakeElement('div');
    const calls: any[] = [];
    context.window.renderChatInputForm(container, message, { cid: 'ordinary', onSubmit: async (...args: any[]) => {
      calls.push(JSON.parse(JSON.stringify(args)));
      if (calls.length === 1) throw new Error('mark failed before confirmation');
      message.form = { ...message.form, submitted: true, values: args[1], continuation_pending: false };
      if (calls.length < 4) throw new Error('ordinary send failed after confirmation');
    } });
    const submit = () => container.querySelectorAll('button').find(btn => btn.textContent === 'Submit')!;
    submit().dispatch('click');
    expect(calls).toHaveLength(0); // Validation is still editable and never marks.
    let input = container.querySelectorAll('input')[0];
    expect(input.disabled).toBe(false);
    input.value = 'before mark failure';
    submit().dispatch('click');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(input.disabled).toBe(false);
    input.value = 'frozen <value> & exact';
    submit().dispatch('click');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toHaveLength(2);
    input = container.querySelectorAll('input')[0];
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('frozen <value> & exact');
    expect(container.querySelectorAll('button').some(btn => ['Skip', 'Reset'].includes(btn.textContent))).toBe(false);
    expect(submit()?.className).toContain('ui-button');
    const frozen = calls[1];
    expect(frozen[0]).toBe(context.window.encodeChatFormSubmission(message.form, frozen[1]));
    expect(frozen[1]).toEqual({ topic: 'frozen <value> & exact', proofs: ['same.txt', 'same.txt', 'other.txt'] });
    expect(frozen[2]).toEqual(['same.txt', 'other.txt']);
    // Even injected DOM edits must never be recollected/revalidated on retry.
    input.value = '';
    input.dispatch('input');
    submit().dispatch('click'); submit().dispatch('click');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(frozen);
    expect(input.disabled).toBe(true);
    expect(submit().disabled).toBe(false); // Another explicit retry remains possible.
    submit().dispatch('click');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual(frozen);
    expect(message.form.values).toEqual(frozen[1]);
    expect(container.querySelectorAll('input')[0].value).toBe('frozen <value> & exact');
    expect(container.querySelectorAll('input')[0].disabled).toBe(true);
    expect(submit()).toBeUndefined();
    const reopened = new FakeElement('div');
    context.window.renderChatInputForm(reopened, message, { cid: 'ordinary', onSubmit: () => { throw new Error('reopen dispatched'); } });
    expect(reopened.querySelectorAll('button').filter(btn => !btn.disabled && btn.style.display !== 'none')).toHaveLength(0);
    expect(calls).toHaveLength(4);
  });

  it('F2 exposes shared Continue only for confirmed pending values and retries without editing them', async () => {
    const context = loadFormModule();
    const message = { ...baseMessage, form: { ...baseMessage.form, submitted: true,
      values: { topic: 'confirmed' }, continuation_pending: true } };
    const container = new FakeElement('div');
    const calls: any[] = [];
    let fail!: (error: Error) => void;
    const pending = new Promise((_resolve, reject) => { fail = reject; });
    pending.catch(() => {});
    context.window.renderChatInputForm(container, message, { cid: 'c1', onSubmit: (...args: any[]) => { calls.push(args); return pending; } });
    expect(calls).toHaveLength(0);
    const input = container.querySelectorAll('input')[0];
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('confirmed');
    const button = container.querySelectorAll('button').find(btn => btn.textContent === 'Continue');
    expect(button?.className).toContain('ui-button');
    button!.dispatch('click'); button!.dispatch('click');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual({ topic: 'confirmed' });
    fail(new Error('ack lost'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button!.disabled).toBe(false);
    expect(input.disabled).toBe(true);
    const settled = new FakeElement('div');
    context.window.renderChatInputForm(settled, { ...message, form: { ...message.form, continuation_pending: false } }, {});
    expect(settled.querySelectorAll('button')).toHaveLength(0);
  });

  it('F2 never reenables Continue after an accepted receipt even when the callback reports a later failure', async () => {
    const context = loadFormModule();
    const message = { ...baseMessage, form: { ...baseMessage.form, submitted: true, values: { topic: 'confirmed' }, continuation_pending: true } };
    const container = new FakeElement('div');
    context.window.renderChatInputForm(container, message, { cid: 'c1', onSubmit: async () => {
      message.form = { ...message.form, continuation_pending: false };
      throw new Error('stream read failed after exact acceptance');
    } });
    container.querySelectorAll('button').find(btn => btn.textContent === 'Continue')!.dispatch('click');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelectorAll('input')[0].disabled).toBe(true);
    expect(container.querySelectorAll('input')[0].value).toBe('confirmed');
  });

  it('blocks required empty text fields before submit', () => {
    const context = loadFormModule();
    const container = new FakeElement('div');
    const submissions: any[] = [];

    context.window.renderChatInputForm(container, baseMessage, {
      cid: 'c1',
      onSubmit: (encoded: string, values: Record<string, unknown>) => submissions.push({ encoded, values }),
    });

    const submit = container.querySelectorAll('button').find((btn) => btn.textContent === 'Submit');
    submit?.dispatch('click');

    expect(submissions).toEqual([]);
    expect(container.innerHTML).toContain('Topic: Required');
  });

  it.each([true, false])('keeps a cleared numeric field empty without substituting zero (required=%s)', required => {
    const context = loadFormModule(), container = new FakeElement('div'), submissions: any[] = [];
    const message = { ...baseMessage, form: { ...baseMessage.form, form_id: 'numeric-empty-' + required,
      fields: [{ id: 'amount', label: 'Amount', type: 'number', default: 9, required, min: 0, max: 100 }] } };
    context.window.renderChatInputForm(container, message, { cid: 'numeric-' + required,
      onSubmit: (_encoded: string, values: Record<string, unknown>) => submissions.push(values) });
    const input = container.querySelectorAll('input')[0]; input.value = ''; input.dispatch('input');
    const submit = container.querySelectorAll('button').find(b => b.textContent === 'Submit')!;
    submit.dispatch('click');
    if (!required) { expect(submissions).toEqual([{ amount: '' }]); return; }
    expect(submissions).toEqual([]);
    expect(container.innerHTML).toContain('Amount: Required');
    expect(input.disabled).toBe(false);
    input.value = '0'; input.dispatch('input'); submit.dispatch('click');
    expect(submissions).toEqual([{ amount: 0 }]);
  });

  it('locks the form immediately so double-click submit sends once', () => {
    const context = loadFormModule();
    const container = new FakeElement('div');
    const submissions: any[] = [];

    context.window.renderChatInputForm(container, baseMessage, {
      cid: 'c1',
      onSubmit: (encoded: string, values: Record<string, unknown>) => submissions.push({ encoded, values }),
    });

    const input = container.querySelectorAll('input')[0];
    const submit = container.querySelectorAll('button').find((btn) => btn.textContent === 'Submit');
    input.value = 'growth review';
    input.dispatch('input');
    submit?.dispatch('click');
    submit?.dispatch('click');

    expect(submissions).toHaveLength(1);
    expect(submissions[0].values).toEqual({ topic: 'growth review' });
    expect(submissions[0].encoded).toContain('<agent-input-submission form_id="abc12345" agent_id="agent-a">');
  });

  it('leaves optional blank fields empty in the visible submission summary', () => {
    const context = loadFormModule();
    const encoded = context.window.encodeChatFormSubmission({
      form_id: 'abc12345',
      agent_id: 'agent-a',
      fields: [
        { id: 'answer', label: 'Answer', type: 'textarea', required: true },
        { id: 'note', label: 'Note', type: 'textarea', required: false, default: '' },
        { id: 'tags', label: 'Tags', type: 'multiselect', required: false, default: [], options: [{ value: 'x', label: 'X' }] },
      ],
    }, { answer: '42', note: '', tags: [] });

    expect(encoded).toContain('- Answer：42');
    expect(encoded).toContain('- Note：\n');
    expect(encoded).toContain('- Tags：\n');
    expect(encoded).not.toContain('unfilled');
    expect(encoded).not.toContain('undefined');
  });

  it('lets a required single-choice form be submitted via skip without answering', () => {
    const context = loadFormModule();
    const container = new FakeElement('div');
    const submissions: any[] = [];
    const message = {
      form: {
        form_id: 'abc12345',
        agent_id: 'agent-a',
        fields: [
          {
            id: 'decision',
            label: 'Decision',
            type: 'select',
            required: true,
            options: [
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
              { value: 'c', label: 'C' },
            ],
          },
        ],
      },
    };

    context.window.renderChatInputForm(container, message, {
      cid: 'c1',
      onSubmit: (encoded: string, values: Record<string, unknown>) => submissions.push({ encoded, values }),
    });

    // Sanity: confirming without a pick is still blocked by required validation.
    const confirm = container.querySelectorAll('button').find((btn) => btn.textContent === 'Submit');
    confirm?.dispatch('click');
    expect(submissions).toEqual([]);

    const skip = container.querySelectorAll('button').find((btn) => btn.textContent === 'Skip');
    expect(skip).toBeTruthy();
    skip?.dispatch('click');

    expect(submissions).toHaveLength(1);
    expect(submissions[0].values.decision).toBe('');
    expect(submissions[0].values.__skipped).toBe(true);
    expect(submissions[0].encoded).toContain('(skipped)');
    expect(submissions[0].encoded).toContain('<agent-input-submission form_id="abc12345" agent_id="agent-a">');
  });

  it('submits a skipped form once even when skip is double-clicked', () => {
    const context = loadFormModule();
    const container = new FakeElement('div');
    const submissions: any[] = [];

    context.window.renderChatInputForm(container, baseMessage, {
      cid: 'c1',
      onSubmit: (encoded: string, values: Record<string, unknown>) => submissions.push({ encoded, values }),
    });

    const skip = container.querySelectorAll('button').find((btn) => btn.textContent === 'Skip');
    skip?.dispatch('click');
    skip?.dispatch('click');

    expect(submissions).toHaveLength(1);
    expect(submissions[0].values.__skipped).toBe(true);
  });

  it('does not render a skip action when no field is required', () => {
    const context = loadFormModule();
    const container = new FakeElement('div');
    context.window.renderChatInputForm(container, {
      form: {
        form_id: 'abc12345',
        agent_id: 'agent-a',
        fields: [{ id: 'note', label: 'Note', type: 'text', required: false }],
      },
    }, { cid: 'c1', onSubmit: () => {} });

    expect(container.querySelectorAll('button').some((btn) => btn.textContent === 'Skip')).toBe(false);
  });
});
