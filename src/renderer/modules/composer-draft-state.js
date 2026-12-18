/* Composer draft revisions and exact form/receipt ownership only.
 * Task learning and same-Run authorization remain host-owned. */
(function (root) {
  'use strict';
  const inherited = new Map();
  const revisions = new Map();
  let account = null;
  let accountEpoch = 0;
  let bindingGeneration = 0;
  function uid() { return typeof currentUserId === 'string' ? currentUserId : ''; }
  function ensureAccount() {
    const value = uid();
    if (account !== value) { inherited.clear(); revisions.clear(); account = value; ++accountEpoch; }
    return value;
  }
  function targetKey(target) {
    const owner = ensureAccount();
    if (target === 'new-chat' && typeof root.composerNewTaskKey === 'function') return root.composerNewTaskKey();
    if (target === 'new-chat') return JSON.stringify([owner, 'new-chat', root.getNewTaskAssistant?.()?.agent_id || '', root.getNewChatSpaceId?.() || '']);
    return JSON.stringify([owner, 'conversation', typeof currentCid === 'string' ? currentCid : '']);
  }
  function bindMessage(target, message, fence) {
    const key = targetKey(target);
    // A first mount may acquire a binding. A repaint is an update by the
    // original mount and cannot reacquire ownership from a newer form.
    if (arguments.length >= 3) {
      const prior = inherited.get(key);
      if (!fence || fence.accountEpoch !== accountEpoch || fence.key !== key
        || prior?.generation !== fence.generation || !messageMatches(prior, message)) return false;
    }
    if (!message) inherited.delete(key);
    else {
      const prior = inherited.get(key);
      const runId = message.run_id, messageId = message._msg_id || message.id;
      // Repainting the same mounted form preserves its receipt owner. A real
      // replacement, unbind or account lifecycle creates a new generation.
      const generation = prior && prior.runId === runId && prior.messageId === messageId
        ? prior.generation : ++bindingGeneration;
      inherited.set(key, {runId,messageId,generation});
    }
    return true;
  }
  /** Release only the exact host form/run that actually accepted or ended its
   *  continuation. A late receipt for an older form, run, account or cid must
   *  never clear the replacement binding now shown in this composer. */
  function messageMatches(binding, identity) {
    const runId = identity?.run_id, messageId = identity?._msg_id || identity?.id;
    return !!binding && !!(runId || messageId)
      && (!runId || binding.runId === runId) && (!messageId || binding.messageId === messageId);
  }
  function captureMessage(target, identity) {
    const key = targetKey(target), binding = inherited.get(key);
    if (!binding || (identity && !messageMatches(binding, identity))) return null;
    return Object.freeze({ key, accountEpoch, generation: binding.generation });
  }
  function releaseMessage(target, identity, fence) {
    ensureAccount();
    if (!fence || fence.accountEpoch !== accountEpoch) return false;
    // Settle the original conversation even while another CID is visible.
    const binding = inherited.get(fence.key);
    if (!binding || binding.generation !== fence.generation || !messageMatches(binding, identity)) return false;
    inherited.delete(fence.key);
    return true;
  }
  function changed(target) {
    if (target === 'new-chat' && root.composerDraftIsRestoring?.()) return;
    const key = targetKey(target);
    revisions.set(key, (revisions.get(key) || 0) + 1);
  }
  function capture(target, intentId) {
    const key = targetKey(target);
    return { key, intentId, accountEpoch, revision: revisions.get(key) || 0,
      snapshot: root.composerDraftSnapshot?.(target) };
  }
  function owns(target, fence) {
    const now = capture(target, fence?.intentId);
    return !!fence && now.accountEpoch === fence.accountEpoch && now.key === fence.key && now.revision === fence.revision && now.snapshot === fence.snapshot;
  }
  const api = {bindMessage,captureMessage,releaseMessage,capture,owns,changed,key:targetKey,
    dispose(){inherited.clear();revisions.clear();account=null;++accountEpoch;}};
  // Revision records actual editing even if a value later returns to its old
  // bytes. Snapshots additionally fence programmatic atom changes.
  for (const type of ['input','change']) document.addEventListener(type, event => {
    const id = event.target?.dataset?.richInputId || event.target?.id;
    if (id === 'chat-input' || id === 'new-chat-input') changed(id === 'chat-input' ? 'conversation' : 'new-chat');
  }, true);
  for (const type of ['composer-members-change','cogseed:recipient-changed']) root.addEventListener(type, event => {
    if (!event.detail?.restoreTaskDraft && event.detail?.recipientIdentityChanged !== false) changed(event.detail?.target || 'conversation');
  });
  root.composerDraftState = api;
})(window);
