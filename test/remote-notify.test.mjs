import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemoteNotify } from '../lib/remote-notify.js';
import { defaultSessionServices, emit, makeCtx, userMessageEvent, waitFor } from './helpers.mjs';

function setup({ includeBound = false } = {}) {
  const { session, services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const cards = [];
  const lark = {
    available: true,
    sendCard: async (target, card) => {
      cards.push({ target, card });
      return 'm1';
    },
  };
  const binding = {
    platform: 'feishu', chatId: 'oc_notify', sessionId: session.id, chatType: 'private', muted: false,
  };
  const im = {
    map: {
      get: (platform, chatId) => (platform === 'feishu' && chatId === 'oc_notify' && includeBound ? binding : null),
      bySessionId: (id) => (includeBound && id === session.id ? binding : null),
      notifyChatId: 'oc_notify',
      isOnline: () => false,
    },
    getChannel: () => ({}),
    push: async () => {},
    channelsStatus: () => [{ platform: 'feishu', status: { connected: true } }],
  };
  const notify = createRemoteNotify(ctx, {
    im,
    lark,
    config: { notify: { enabled: true, includeBound } },
    ovrRef: { current: null },
    log: () => {},
  });
  return { session, ctx, cards, notify };
}

test('非绑定会话的完成通知带会话标题和工作区', async () => {
  const { session, ctx, cards } = setup();
  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await emit(ctx, 'session/event', session, userMessageEvent());
  await emit(ctx, 'session/event', session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '已经处理完成' }] } },
  });
  await emit(ctx, 'session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await waitFor(() => cards.length > 0);

  const text = JSON.stringify(cards[0].card);
  assert.match(text, /会话：修复登录超时/);
  assert.match(text, /工作区：dsh-feishu-pilot/);
  assert.match(text, /切换到该会话/);
  assert.match(text, /"action":"switch"/);
  assert.match(text, /"id":"s1"/);
});

test('非绑定会话的出错通知也带工作区', async () => {
  const { session, ctx, cards } = setup();
  await emit(ctx, 'agent/error', { agent: { id: session.id }, error: new Error('boom') });
  await waitFor(() => cards.length > 0);

  const text = JSON.stringify(cards[0].card);
  assert.match(text, /会话：修复登录超时/);
  assert.match(text, /工作区：dsh-feishu-pilot/);
  assert.match(text, /boom/);
  assert.match(text, /切换到该会话/);
  assert.match(text, /"action":"switch"/);
  assert.match(text, /"id":"s1"/);
});

test('已绑定会话的出错通知即使 includeBound=true 也不带切换按钮', async () => {
  const { session, ctx, cards } = setup({ includeBound: true });
  await emit(ctx, 'agent/error', { agent: { id: session.id }, error: new Error('boom') });
  await waitFor(() => cards.length > 0);

  const text = JSON.stringify(cards[0].card);
  assert.match(text, /boom/);
  assert.doesNotMatch(text, /切换到该会话/);
  assert.doesNotMatch(text, /"action":"switch"/);
});
