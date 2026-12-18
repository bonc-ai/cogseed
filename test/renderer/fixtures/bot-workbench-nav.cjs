async function openBotModule(run, module, assistantId) {
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  if (module === 'task') {
    const selector = assistantId ? `[data-assistant-shell-id="${assistantId}"]` : '[data-assistant-shell-id]';
    await run(`(() => {
      const matches = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      if (matches.some(row => row.getClientRects().length === 0)) {
        document.querySelector('.bot-mobile-directory-back')?.click();
      }
      (matches.find(row => row.getAttribute('aria-current') === 'page') ?? matches[0])?.click();
    })()`);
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

module.exports = { openBotModule, openBotRoutines, selectAutoTask };
