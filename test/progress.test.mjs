import test from 'node:test';
import assert from 'node:assert/strict';

import { createProgress } from '../lib/progress.js';
import { defaultSessionServices, emit, makeCtx, PROMPT, userMessageEvent } from './helpers.mjs';

test('进度卡显示会话标题、工作区，并把绑定会话的问题同步过来', async () => {
  const { session, services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false };
  const im = { map: { bySessionId: (id) => (id === session.id ? binding : null) } };
  const sent = [];
  const patched = [];
  const lark = {
    available: true,
    sendCard: async (chatId, card) => {
      sent.push({ chatId, card });
      return 'msg-1';
    },
    patchCard: async (messageId, card) => {
      patched.push({ messageId, card });
    },
  };

  const progress = createProgress(ctx, { im, lark, config: { progress: { enabled: true } } });

  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  assert.match(JSON.stringify(sent[0].card), /会话：修复登录超时/);
  assert.match(JSON.stringify(sent[0].card), /工作区：dsh-feishu-pilot/);
  assert.match(JSON.stringify(sent[0].card), /"update_multi":true/);

  // 运行时上下文不是用户问题，不应被当成「问题」写入卡片。
  await emit(ctx, 'session/event', session, userMessageEvent('系统注入', 'runtime-context'));
  assert.equal(patched.length, 0);

  await emit(ctx, 'session/event', session, userMessageEvent());
  assert.ok(patched.length >= 1);
  const card = patched.at(-1).card;
  assert.match(JSON.stringify(card), /会话：修复登录超时/);
  assert.match(JSON.stringify(card), /工作区：dsh-feishu-pilot/);
  assert.match(JSON.stringify(card), new RegExp(`问题：${PROMPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  progress.dispose();
});

test('运行中的进度卡带停止和切换按钮，任务结束后保留切换按钮', async () => {
  const { session, services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false };
  const im = { map: { bySessionId: (id) => (id === session.id ? binding : null) } };
  const sent = [];
  const patched = [];
  const lark = {
    available: true,
    sendCard: async (chatId, card) => {
      sent.push(card);
      return 'msg-1';
    },
    patchCard: async (messageId, card) => {
      patched.push(card);
    },
  };
  const progress = createProgress(ctx, { im, lark, config: { progress: { enabled: true } } });

  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  const running = JSON.stringify(sent[0]);
  assert.match(running, /停止任务/);
  assert.match(running, /"action":"stop"/);
  assert.match(running, /"id":"s1"/);
  assert.match(running, /切换到该会话/);
  assert.match(running, /"action":"switch"/);

  await emit(ctx, 'session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  const terminal = JSON.stringify(patched.at(-1));
  assert.doesNotMatch(terminal, /停止任务/);
  assert.doesNotMatch(terminal, /"action":"stop"/);
  assert.match(terminal, /切换到该会话/);
  assert.match(terminal, /"action":"switch"/);
  assert.match(terminal, /"id":"s1"/);

  progress.dispose();
});
