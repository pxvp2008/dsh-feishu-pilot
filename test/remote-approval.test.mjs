import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemoteApproval } from '../lib/remote-approval.js';
import { defaultSessionServices, makeCtx, waitFor } from './helpers.mjs';

function makeHarness({ registry, lark } = {}) {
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
    lark: lark ?? { available: false },
    config: { remoteApproval: { enabled: true, mode: 'feishu', timeoutSec: 5, targetChatId: '' } },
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
      messageId: 'm-card',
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
