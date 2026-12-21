import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemoteQuestion } from '../lib/remote-question.js';
import { defaultSessionServices, makeCtx, waitFor } from './helpers.mjs';

function makeQuestionHarness({
  timeoutSec = 5,
  lark = { available: false },
  omitMessageId = false,
  failPushOn = 0,
} = {}) {
  const { services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const pushed = [];
  let pushCount = 0;
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false };
  const im = {
    map: {
      bySessionId: (id) => (id === 's1' ? binding : null),
      isAllowed: () => true,
      notifyChatId: 'oc_notify',
    },
    getChannel: () => ({}),
    push: async (platform, chatId, out) => {
      pushCount += 1;
      if (failPushOn && pushCount === failPushOn) throw new Error('push failed');
      const messageId = `m-${pushed.length + 1}`;
      pushed.push({ platform, chatId, out, messageId });
      return omitMessageId ? {} : { messageId };
    },
    channelsStatus: () => [{ platform: 'feishu', status: { connected: true } }],
  };
  const remoteQuestion = createRemoteQuestion(ctx, {
    im,
    lark,
    config: { remoteQuestion: { enabled: true, mode: 'feishu', timeoutSec, targetChatId: '' } },
    ovrRef: { current: null },
    log: () => {},
  });
  return { ctx, pushed, remoteQuestion };
}

function makePatchLark() {
  const patches = [];
  return {
    patches,
    lark: {
      available: true,
      patchCard: async (messageId, card) => {
        patches.push({ messageId, card });
      },
    },
  };
}

test('提问卡显示会话标题和工作区（绑定/非绑定共用同一渲染）', async () => {
  const { services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const pushed = [];
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false };
  const im = {
    map: {
      bySessionId: (id) => (id === 's1' ? binding : null),
      isAllowed: () => true,
      notifyChatId: 'oc_notify',
    },
    getChannel: () => ({}),
    push: async (platform, chatId, out) => {
      pushed.push({ platform, chatId, out });
      return { messageId: 'm-q' };
    },
    channelsStatus: () => [{ platform: 'feishu', status: { connected: true } }],
  };
  const remoteQuestion = createRemoteQuestion(ctx, {
    im,
    config: { remoteQuestion: { enabled: true, mode: 'feishu', timeoutSec: 5, targetChatId: '' } },
    ovrRef: { current: null },
    log: () => {},
  });

  const req = {
    agent: { id: 's1' },
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, async () => {
    throw new Error('NO_PROVIDER');
  });
  await waitFor(() => pushed.length > 0);

  const card = pushed[0].out;
  assert.match(card.text, /会话 修复登录超时/);
  assert.match(card.text, /工作区：dsh-feishu-pilot/);
  assert.match(card.text, /用哪个方案？/);

  await remoteQuestion.onCallback({
    platform: 'feishu',
    chatId: 'oc_chat',
    userId: 'u1',
    data: card.buttons[0].id,
    messageId: 'm-q',
  });
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案A'] }] });
  remoteQuestion.dispose();
});

test('提问卡选项按钮显示序号', async () => {
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness();
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    const buttons = pushed[0].out.buttons;
    assert.equal(buttons[0].label, '1. 方案A');
    assert.equal(buttons[1].label, '2. 方案B');
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: buttons[0].id,
      messageId: pushed[0].messageId,
    });
    await pending;
  } finally {
    remoteQuestion.dispose();
  }
});

test('飞书回答后原提问卡变为终态，并取消 GUI 端等待', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const original = new AbortController();
  const req = {
    agent: { id: 's1' },
    signal: original.signal,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  let guiSignal = null;
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => {
    guiSignal = req.signal;
    return new Promise(() => {});
  });
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0 && guiSignal);
    const card = pushed.find((p) => p.out?.buttons?.length);
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: card.out.buttons[0].id,
      messageId: card.messageId,
    });
    await waitFor(() => patches.some((p) => p.messageId === card.messageId));
    assert.notEqual(guiSignal, original.signal);
    assert.equal(guiSignal.aborted, true);
    assert.equal(original.signal.aborted, false);
    assert.equal(pushed.length, 1);
    const patched = patches.find((p) => p.messageId === card.messageId);
    assert.equal(patched.card.config.update_multi, true);
    assert.doesNotMatch(JSON.stringify(patched.card), /"tag":"button"/);
    assert.match(JSON.stringify(patched.card), /AI 提问已结束/);
    assert.match(JSON.stringify(patched.card), /方案A/);
    assert.doesNotMatch(JSON.stringify(patched.card), /本卡片已失效/);
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案A'] }] });
  } finally {
    remoteQuestion.dispose();
  }
});

test('GUI 回答后原提问卡也变为终态', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, async () => ({ answers: [{ id: 'q1', selected: ['方案B'] }] }));
  void pending.catch(() => {});
  try {
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案B'] }] });
    await waitFor(() => patches.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    const patched = patches.find((p) => p.messageId === card.messageId);
    assert.ok(patched);
    assert.equal(pushed.length, 1);
    assert.equal(patched.card.config.update_multi, true);
    assert.doesNotMatch(JSON.stringify(patched.card), /"tag":"button"/);
    assert.match(JSON.stringify(patched.card), /已在 GUI 端回答/);
    assert.doesNotMatch(JSON.stringify(patched.card), /本卡片已失效/);
  } finally {
    remoteQuestion.dispose();
  }
});

test('飞书提问超时后原提问卡标记为超时', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ timeoutSec: 0.1, lark });
  let resolveGui;
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise((resolve) => { resolveGui = resolve; }));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    await waitFor(() => patches.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    const patched = patches.find((p) => p.messageId === card.messageId);
    assert.equal(patched.card.config.update_multi, true);
    assert.doesNotMatch(JSON.stringify(patched.card), /"tag":"button"/);
    assert.match(JSON.stringify(patched.card), /提问已超时/);
    assert.doesNotMatch(JSON.stringify(patched.card), /失效/);
    assert.equal(pushed.length, 1);
    resolveGui({ answers: [{ id: 'q1', selected: ['方案B'] }] });
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案B'] }] });
  } finally {
    remoteQuestion.dispose();
  }
});

test('多问每答完一问即关闭对应卡片，全部答完后保留各题答案', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [
      { id: 'q1', question: '问题一', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '问题二', options: [{ label: 'C' }, { label: 'D' }] },
    ],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.filter((p) => p.out?.buttons?.length).length === 2);
    const cards = pushed.filter((p) => p.out?.buttons?.length).slice(0, 2);
    assert.equal(cards[0].out.buttons[0].label, '1. A');
    assert.equal(cards[0].out.buttons[1].label, '2. B');
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: cards[0].out.buttons[0].id,
      messageId: cards[0].messageId,
    });
    await waitFor(() => patches.some((p) => p.messageId === cards[0].messageId && /问题已作答/.test(JSON.stringify(p.card))));
    const partialPatch = patches.find((p) => p.messageId === cards[0].messageId);
    assert.doesNotMatch(JSON.stringify(partialPatch.card), /"tag":"button"/);
    assert.match(JSON.stringify(partialPatch.card), /问题 1\/2 已回答/);
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: cards[1].out.buttons[0].id,
      messageId: cards[1].messageId,
    });
    await pending;
    await waitFor(() => cards.every((c) => patches.some((p) => p.messageId === c.messageId && /AI 提问已结束/.test(JSON.stringify(p.card)))));
    assert.deepEqual(new Set(patches.map((p) => p.messageId)), new Set(cards.map((c) => c.messageId)));
    const finalPatch = (card) => patches.filter((p) => p.messageId === card.messageId).at(-1);
    assert.match(JSON.stringify(finalPatch(cards[0]).card), /问题 1\/2/);
    assert.match(JSON.stringify(finalPatch(cards[0]).card), /已选择「A」/);
    assert.match(JSON.stringify(finalPatch(cards[1]).card), /问题 2\/2/);
    assert.match(JSON.stringify(finalPatch(cards[1]).card), /已选择「C」/);
    assert.equal(pushed.length, 2);
    for (const patch of patches) {
      assert.equal(patch.card.config.update_multi, true);
      assert.doesNotMatch(JSON.stringify(patch.card), /"tag":"button"/);
    }
  } finally {
    remoteQuestion.dispose();
  }
});

test('自定义文本回答只更新原卡并保留回答', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    const custom = card.out.buttons.find((b) => b.id.endsWith(':custom'));
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: custom.id,
      messageId: card.messageId,
    });
    assert.equal(pushed.length, 2); // 原卡 + 等待自定义文本的提示

    const handled = await remoteQuestion.onInbound({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      userName: 'me',
      text: '按备份方案执行',
    });
    assert.equal(handled.handled, true);
    assert.deepEqual(await pending, {
      answers: [{ id: 'q1', selected: [], custom: '按备份方案执行' }],
    });
    await waitFor(() => patches.some((p) => /按备份方案执行/.test(JSON.stringify(p.card))));

    const finalCard = JSON.stringify(patches.at(-1).card);
    assert.match(finalCard, /按备份方案执行/);
    assert.equal(pushed.length, 2);
    assert.doesNotMatch(finalCard, /本卡片已失效/);
  } finally {
    remoteQuestion.dispose();
  }
});

test('多选编号回答只更新原卡并保留所选选项', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{
      id: 'q1',
      question: '选哪些？',
      multiSelect: true,
      options: [{ label: '方案A' }, { label: '方案B' }],
    }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    const multi = card.out.buttons.find((b) => b.id.endsWith(':multi'));
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: multi.id,
      messageId: card.messageId,
    });
    const handled = await remoteQuestion.onInbound({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      userName: 'me',
      text: '1,2',
    });
    assert.equal(handled.handled, true);
    assert.deepEqual(await pending, {
      answers: [{ id: 'q1', selected: ['方案A', '方案B'] }],
    });
    await waitFor(() => patches.some((p) => /方案A、方案B/.test(JSON.stringify(p.card))));

    const finalCard = JSON.stringify(patches.at(-1).card);
    assert.match(finalCard, /方案A、方案B/);
    assert.equal(pushed.length, 2);
    assert.doesNotMatch(finalCard, /本卡片已失效/);
  } finally {
    remoteQuestion.dispose();
  }
});

test('计划评审选项回答后卡片保留中文结果', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{
      id: 'plan',
      question: '是否批准计划？',
      detail: '计划步骤',
      intent: { kind: 'plan-review', approve: 'Approve' },
      options: [{ label: 'Approve' }, { label: 'Keep planning' }, { label: 'Reject' }],
    }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    assert.equal(card.out.buttons[0].label, '1. ✅ 批准并执行');
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: card.out.buttons[0].id,
      messageId: card.messageId,
    });
    await waitFor(() => patches.some((p) => /批准并执行/.test(JSON.stringify(p.card))));

    const finalCard = JSON.stringify(patches.at(-1).card);
    assert.match(finalCard, /批准并执行/);
    assert.doesNotMatch(finalCard, /"Approve"/);
    assert.equal(pushed.length, 1);
    assert.doesNotMatch(finalCard, /本卡片已失效/);
    assert.deepEqual(await pending, { answers: [{ id: 'plan', selected: ['Approve'] }] });
  } finally {
    remoteQuestion.dispose();
  }
});

test('提问卡更新失败时补发带答案的文字兜底', async () => {
  const lark = {
    available: true,
    patchCard: async () => {
      throw new Error('patch failed');
    },
  };
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: card.out.buttons[0].id,
      messageId: card.messageId,
    });
    await waitFor(() => pushed.length >= 2);

    const fallback = pushed.at(-1).out.text;
    assert.match(fallback, /已选择「方案A」/);
    assert.doesNotMatch(fallback, /本卡片已失效/);
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案A'] }] });
  } finally {
    remoteQuestion.dispose();
  }
});

test('多问部分作答后由 GUI 补完，已答题卡仍保留所选答案', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [
      { id: 'q1', question: '问题一', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '问题二', options: [{ label: 'C' }, { label: 'D' }] },
    ],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  let guiResolve = null;
  const pending = handler(req, () => new Promise((resolve) => { guiResolve = resolve; }));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.filter((p) => p.out?.buttons?.length).length === 2);
    const cards = pushed.filter((p) => p.out?.buttons?.length).slice(0, 2);
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: cards[0].out.buttons[0].id,
      messageId: cards[0].messageId,
    });
    await waitFor(() => patches.some((p) => p.messageId === cards[0].messageId && /问题已作答/.test(JSON.stringify(p.card))));

    guiResolve({ answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['C'] }] });
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['C'] }] });
    await waitFor(() => patches.some((p) => p.messageId === cards[1].messageId));

    const final1 = patches.filter((p) => p.messageId === cards[0].messageId).at(-1);
    const final2 = patches.filter((p) => p.messageId === cards[1].messageId).at(-1);
    assert.match(JSON.stringify(final1.card), /已选择「A」/);
    assert.match(JSON.stringify(final1.card), /其余问题已在 GUI 端回答/);
    assert.match(JSON.stringify(final2.card), /已在 GUI 端回答/);
    assert.doesNotMatch(JSON.stringify(final1.card), /本卡片已失效/);
    assert.equal(pushed.length, 2);
  } finally {
    remoteQuestion.dispose();
  }
});

test('多问部分作答后超时，已答题卡仍保留所选答案', async () => {
  const { patches, lark } = makePatchLark();
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ lark, timeoutSec: 0.2 });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [
      { id: 'q1', question: '问题一', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '问题二', options: [{ label: 'C' }, { label: 'D' }] },
    ],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  let guiResolve = null;
  const pending = handler(req, () => new Promise((resolve) => { guiResolve = resolve; }));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.filter((p) => p.out?.buttons?.length).length === 2);
    const cards = pushed.filter((p) => p.out?.buttons?.length).slice(0, 2);
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: cards[0].out.buttons[0].id,
      messageId: cards[0].messageId,
    });
    await waitFor(() => patches.some((p) => p.messageId === cards[0].messageId && /问题已作答/.test(JSON.stringify(p.card))));
    await waitFor(() => patches.some((p) => p.messageId === cards[1].messageId && /提问已超时/.test(JSON.stringify(p.card))));

    const final1 = patches.filter((p) => p.messageId === cards[0].messageId).at(-1);
    const final2 = patches.filter((p) => p.messageId === cards[1].messageId).at(-1);
    assert.match(JSON.stringify(final1.card), /已选择「A」/);
    assert.match(JSON.stringify(final1.card), /剩余问题请在 GUI 端继续/);
    assert.match(JSON.stringify(final2.card), /提问已超时/);
    assert.doesNotMatch(JSON.stringify(final1.card), /本卡片已失效/);
    assert.equal(pushed.length, 2);

    guiResolve({ answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['C'] }] });
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['C'] }] });
  } finally {
    remoteQuestion.dispose();
  }
});

test('提问卡发送没有 messageId 时仍发送答案文字兜底', async () => {
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ omitMessageId: true });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '方案A' }, { label: '方案B' }] }],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed.find((p) => p.out?.buttons?.length);
    await remoteQuestion.onCallback({
      platform: 'feishu',
      chatId: 'oc_chat',
      userId: 'u1',
      data: card.out.buttons[0].id,
      messageId: card.messageId,
    });
    await waitFor(() => pushed.length >= 2);

    assert.match(pushed.at(-1).out.text, /已选择「方案A」/);
    assert.doesNotMatch(pushed.at(-1).out.text, /本卡片已失效/);
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['方案A'] }] });
  } finally {
    remoteQuestion.dispose();
  }
});

test('部分提问卡发送失败且 lark 不可用时只补一条未完整发送提示', async () => {
  const { ctx, pushed, remoteQuestion } = makeQuestionHarness({ failPushOn: 2 });
  const req = {
    agent: { id: 's1' },
    signal: undefined,
    questions: [
      { id: 'q1', question: '问题一', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '问题二', options: [{ label: 'C' }, { label: 'D' }] },
    ],
  };
  const handler = ctx.handlersOf('user-questions/request')[0];
  const pending = handler(req, () => new Promise(() => {}));
  void pending.catch(() => {});
  try {
    await waitFor(() => pushed.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(pushed.length, 2);
    assert.match(pushed[1].out.text, /未完整发送/);
  } finally {
    remoteQuestion.dispose();
  }
});
