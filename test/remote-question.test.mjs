import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemoteQuestion } from '../lib/remote-question.js';
import { defaultSessionServices, makeCtx, waitFor } from './helpers.mjs';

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
