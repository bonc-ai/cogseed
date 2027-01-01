async function openBotModule(run, module, assistantId) {
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  if (module === 'task') {
    const selector = assistantId ? `[data-assistant-shell-id="${assistantId}"]` : '[data-assistant-shell-id]';
    if (await run("Boolean(document.querySelector('[data-bot-settings-back]')?.getClientRects().length)")) {
      await click('[data-bot-settings-back]');
      if (await run(`Boolean(document.querySelector(${JSON.stringify(selector + '[aria-current="page"]')}))`)) return;
    }
    await run(`(() => {
      const matches = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      if (!matches.some(row => row.getClientRects().length)) {
        document.querySelector('.thread-view:not([hidden]) .thread-directory-back, .bot-mobile-directory-back button')?.click();
      }
    })()`);
    await run(`(() => {
      const rows = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(row => row.getClientRects().length);
      (rows.find(row => row.getAttribute('aria-current') === 'page') ?? rows[0])?.click();
    })()`);
    return;
  }
  const destination = module === 'settings' ? '[data-bot-settings-tab="general"]' : `[data-settings-destination="${module}"]`;
  if (await run(`Boolean(document.querySelector(${JSON.stringify(destination)})?.getClientRects().length)`)) {
    await click(destination);
    return;
  }
  await click('#bot-account-menu-trigger');
  await click(`.bot-account-panel:not([hidden]) [data-chip-action="${module}"]`);
}

async function openBotRoutines(run, assistantId) {
  await openBotModule(run, 'task', assistantId);
  await run(`(() => {
    const inspector = document.querySelector('[data-thread-panel-toggle="tasks"]');
    if (inspector?.getAttribute('aria-expanded') !== 'true') inspector?.click();
  })()`);
  await run(`document.querySelector('[data-bot-detail-tab="routines"]').click()`);
}

async function selectAutoTask(run, id) {
  await run(`document.querySelector('[data-auto-back]')?.click()`);
  await run(`document.querySelector(${JSON.stringify(`[data-auto-task-id="${id}"]`)}).click()`);
}

async function chooseBotSpace(run, waitFor, spaceId) {
  const select = 'document.querySelector("[data-composer-target-space]")';
  const value = JSON.stringify(spaceId);
  await waitFor('available workspace ' + spaceId, () => run(`Boolean(${select} && !${select}.disabled
    && Array.from(${select}.options).some(option => option.value === ${value}))`));
  await run(`(() => {
    const control = ${select};
    control.value = ${value};
    control.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor('selected workspace ' + spaceId, () => run(`${select}?.value === ${value} && Boolean(document.querySelector('[data-composer-input]'))`));
}

module.exports = { chooseBotSpace, openBotModule, openBotRoutines, selectAutoTask };
