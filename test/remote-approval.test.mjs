import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { createRemoteApproval } from '../lib/remote-approval.js';
import { defaultSessionServices, makeCtx, waitFor } from './helpers.mjs';

function makeHarness({ registry, lark, pushImpl = null, timeoutSec = 5 } = {}) {
  const { services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const pushed = [];
  const im = {
    map: { bySessionId: () => null, isAllowed: () => true, notifyChatId: 'oc_notify' },
    getChannel: () => ({}),
    push: async (platform, chatId, out) => {
      const messageId = `m-${pushed.length + 1}`;
      pushed.push({ platform, chatId, out, messageId });
      if (pushImpl) return pushImpl({ platform, chatId, out, messageId });
      return { messageId };
    },
    channelsStatus: () => [{ platform: 'feishu', status: { connected: true } }],
  };
  const remoteApproval = createRemoteApproval(ctx, {
    im,
    lark: lark ?? { available: false },
    config: { remoteApproval: { enabled: true, mode: 'feishu', timeoutSec, targetChatId: '' } },
    ovrRef: { current: null },
    log: () => {},
    ...(registry ? { registry } : {}),
  });
  return { ctx, pushed, remoteApproval };
}

test('非绑定会话的审批卡显示会话标题和工作区', async () => {
  const { services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const pushed = [];
  const im = {
    map: { bySessionId: () => null, isAllowed: () => true, notifyChatId: 'oc_notify' },
    getChannel: () => ({}),
    push: async (platform, chatId, out) => {
      pushed.push({ platform, chatId, out });
      return { messageId: 'm-card' };
    },
    channelsStatus: () => [{ platform: 'feishu', status: { connected: true } }],
  };
  const remoteApproval = createRemoteApproval(ctx, {
    im,
    lark: { available: false },
    config: { remoteApproval: { enabled: true, mode: 'feishu', timeoutSec: 5, targetChatId: '' } },
    ovrRef: { current: null },
    log: () => {},
  });

  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  const handler = ctx.handlersOf('approval/request')[0];
  const pending = handler(req, async () => 'unavailable');
  await waitFor(() => pushed.length > 0);

  const card = pushed[0].out;
  assert.match(card.text, /会话 修复登录超时/);
  assert.match(card.text, /工作区：dsh-feishu-pilot/);

  const btn = card.buttons[0].id;
  await remoteApproval.onCallback({
    platform: 'feishu',
    chatId: 'oc_notify',
    userId: 'u1',
    data: btn,
    messageId: 'm-card',
  });
  assert.equal(await pending, 'allowed-once');
  remoteApproval.dispose();
});

test('飞书端批准成功后只更新原卡片，不再发文字回执', async () => {
  const patched = [];
  const { ctx, pushed, remoteApproval } = makeHarness({
    lark: {
      available: true,
      patchCard: async (messageId, card) => {
        patched.push({ messageId, card });
      },
    },
  });
  const handler = ctx.handlersOf('approval/request')[0];
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  const pending = handler(req, () => new Promise(() => {}));
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed[0].out;
    await remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      userName: '小明',
      data: card.buttons[0].id,
      messageId: pushed[0].messageId,
    });
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => patched.length > 0);

    assert.equal(pushed.length, 1);
    const text = JSON.stringify(patched[0].card);
    assert.match(text, /审批已批准/);
    assert.match(text, /小明/);
    assert.match(text, /任务继续执行/);
    assert.doesNotMatch(text, /本卡片已失效/);
  } finally {
    remoteApproval.dispose();
  }
});

test('飞书端处理后卡片更新失败会补发结果文字', async () => {
  const { ctx, pushed, remoteApproval } = makeHarness({
    lark: {
      available: true,
      patchCard: async () => {
        throw new Error('patch failed');
      },
    },
  });
  const handler = ctx.handlersOf('approval/request')[0];
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  const pending = handler(req, () => new Promise(() => {}));
  try {
    await waitFor(() => pushed.length > 0);
    const card = pushed[0].out;
    await remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      userName: '小明',
      data: card.buttons[0].id,
      messageId: pushed[0].messageId,
    });
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => pushed.length >= 2);

    const fallback = pushed[1].out.text;
    assert.match(fallback, /已由 小明 在飞书端批准/);
    assert.doesNotMatch(fallback, /本卡片已失效/);
  } finally {
    remoteApproval.dispose();
  }
});

test('卡片发送没有 messageId 时，GUI 处理仍补发结果文字', async () => {
  const { ctx, pushed, remoteApproval } = makeHarness({ pushImpl: async () => ({}) });
  const handler = ctx.handlersOf('approval/request')[0];
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  try {
    let guiResolve = null;
    const pending = handler(req, () => new Promise((resolve) => { guiResolve = resolve; }));
    await waitFor(() => pushed.length > 0);
    guiResolve('allowed-once');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => pushed.length >= 2);

    assert.match(pushed[1].out.text, /审批已批准/);
    assert.doesNotMatch(pushed[1].out.text, /本卡片已失效/);
  } finally {
    remoteApproval.dispose();
  }
});

test('共享审批登记：一个实例发出的审批可由另一个实例处理', async () => {
  const registry = { records: new Map(), recent: new Map() };
  const a = makeHarness({ registry });
  const bPatched = [];
  const b = makeHarness({
    registry,
    lark: {
      available: true,
      patchCard: async (messageId, card) => {
        bPatched.push({ messageId, card });
      },
    },
  });
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  const handler = a.ctx.handlersOf('approval/request')[0];
  let settled = false;
  const pending = handler(req, () => new Promise(() => {})).then((v) => {
    settled = true;
    return v;
  });
  try {
    await waitFor(() => a.pushed.length > 0 && !settled);
    const card = a.pushed[0].out;
    await b.remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      data: card.buttons[0].id,
      messageId: a.pushed[0].messageId,
    });
    await waitFor(() => settled, 1000);
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => bPatched.length > 0);
    assert.match(JSON.stringify(bPatched[0].card), /"update_multi":true/);
  } finally {
    a.remoteApproval.dispose();
    b.remoteApproval.dispose();
  }
});

test('多个非绑定审批同时挂起时，按各自卡片结算互不串审批', async () => {
  const { ctx, pushed, remoteApproval } = makeHarness();
  const handler = ctx.handlersOf('approval/request')[0];
  const pendings = ['c1', 'c2', 'c3'].map((callId) => handler(
    { agent: { id: 's1' }, toolName: 'pwsh', callId, reason: '测试', signal: undefined },
    () => new Promise(() => {}),
  ));
  try {
    await waitFor(() => pushed.filter((p) => p.out?.buttons?.length).length === 3);
    const cards = pushed.slice(0, 3);
    assert.equal(new Set(cards.map((p) => p.out.buttons[0].id.split(':')[1])).size, 3);

    // 反序、混合批准/拒绝：每张卡必须仍对应自己的审批
    await remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      data: cards[2].out.buttons[1].id,
      messageId: cards[2].messageId,
    });
    await remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      data: cards[0].out.buttons[0].id,
      messageId: cards[0].messageId,
    });
    await remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      data: cards[1].out.buttons[0].id,
      messageId: cards[1].messageId,
    });
    assert.deepEqual(await Promise.all(pendings), ['allowed-once', 'allowed-once', 'rejected']);
    assert.equal(remoteApproval.pending(), 0);
  } finally {
    remoteApproval.dispose();
  }
});

test('飞书端处理后，取消 DSH 端待审批请求', async () => {
  const { services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const pushed = [];
  const im = {
    map: { bySessionId: () => null, isAllowed: () => true, notifyChatId: 'oc_notify' },
    getChannel: () => ({}),
    push: async (platform, chatId, out) => {
      pushed.push({ platform, chatId, out });
      return { messageId: 'm-card' };
    },
    channelsStatus: () => [{ platform: 'feishu', status: { connected: true } }],
  };
  const remoteApproval = createRemoteApproval(ctx, {
    im,
    lark: { available: false },
    config: { remoteApproval: { enabled: true, mode: 'feishu', timeoutSec: 5, targetChatId: '' } },
    ovrRef: { current: null },
    log: () => {},
  });

  const original = new AbortController();
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: original.signal };
  let guiSignal = null;
  const handler = ctx.handlersOf('approval/request')[0];
  const pending = handler(req, () => {
    guiSignal = req.signal;
    return new Promise(() => {});
  });
  try {
    await waitFor(() => pushed.length > 0 && guiSignal !== null);
    assert.notEqual(guiSignal, original.signal);
    assert.equal(guiSignal.aborted, false);

    const card = pushed[0].out;
    await remoteApproval.onCallback({
      platform: 'feishu',
      chatId: 'oc_notify',
      userId: 'u1',
      data: card.buttons[0].id,
      messageId: 'm-card',
    });
    assert.equal(await pending, 'allowed-once');
    assert.equal(guiSignal.aborted, true);
    assert.equal(original.signal.aborted, false);
  } finally {
    remoteApproval.dispose();
  }
});

test('GUI 处理审批不等待飞书卡片推送完成', async () => {
  const { ctx, remoteApproval } = makeHarness({ pushImpl: () => new Promise(() => {}) });
  const handler = ctx.handlersOf('approval/request')[0];
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  try {
    const pending = handler(req, async () => 'allowed-once');
    const result = await Promise.race([pending, delay(200).then(() => 'TIMEOUT')]);
    assert.equal(result, 'allowed-once');
  } finally {
    remoteApproval.dispose();
  }
});

test('审批超时后飞书卡片更新为已超时并去掉按钮', async () => {
  const patched = [];
  const { ctx, pushed, remoteApproval } = makeHarness({
    timeoutSec: 0.1,
    lark: {
      available: true,
      patchCard: async (messageId, card) => {
        patched.push({ messageId, card });
      },
    },
  });
  const handler = ctx.handlersOf('approval/request')[0];
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  try {
    void handler(req, () => new Promise(() => {}));
    await waitFor(() => patched.length >= 1);
    const card = JSON.stringify(patched[0].card);
    assert.match(card, /审批已超时/);
    assert.doesNotMatch(card, /失效/);
    assert.doesNotMatch(card, /"tag":"button"/);
    assert.equal(pushed.length, 1);
  } finally {
    remoteApproval.dispose();
  }
});

test('GUI 已处理时，仍在推送中的审批卡随后到达也会被置为终态', async () => {
  let release = null;
  const patched = [];
  const { ctx, remoteApproval } = makeHarness({
    lark: {
      available: true,
      patchCard: async (messageId, card) => {
        patched.push({ messageId, card });
      },
    },
    pushImpl: () => new Promise((resolve) => { release = resolve; }),
  });
  const handler = ctx.handlersOf('approval/request')[0];
  const req = { agent: { id: 's1' }, toolName: 'pwsh', callId: 'c1', reason: '测试', signal: undefined };
  let guiResolve = null;
  try {
    const pending = handler(req, () => new Promise((resolve) => { guiResolve = resolve; }));
    await waitFor(() => typeof release === 'function' && typeof guiResolve === 'function');
    guiResolve('allowed-once');
    const result = await Promise.race([pending, delay(200).then(() => 'TIMEOUT')]);
    assert.equal(result, 'allowed-once');

    release({ messageId: 'm-late' });
    await waitFor(() => patched.length >= 1);
    assert.equal(patched[0].messageId, 'm-late');
    const card = JSON.stringify(patched[0].card);
    assert.match(card, /审批已批准/);
    assert.doesNotMatch(card, /"tag":"button"/);
    assert.doesNotMatch(card, /本卡片已失效/);
  } finally {
    remoteApproval.dispose();
  }
});
