import test from 'node:test';
import assert from 'node:assert/strict';

import { NotifyBus } from '../lib/core/notify.js';
import { defaultSessionServices, emit, makeCtx, PROMPT, userMessageEvent, waitFor } from './helpers.mjs';

function setup() {
  const { session, services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false };
  const sent = [];
  const map = {
    bySessionId: (id) => (id === session.id ? binding : null),
    isOnline: () => false,
  };
  const bus = new NotifyBus({
    ctx,
    map,
    send: async (chat, out) => {
      sent.push({ chat, out });
    },
    sendFile: async () => false,
    log: () => {},
    lastUserTextFor: () => '',
  });
  bus.mount();
  return { session, ctx, binding, sent, bus };
}

test('绑定会话的结果卡显示标题、工作区和对应问题', async () => {
  const { session, ctx, binding, sent, bus } = setup();
  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await emit(ctx, 'session/event', session, userMessageEvent());

  await bus.handleTurnEnd(binding, { reason: { kind: 'completed' } });

  assert.equal(sent.length, 1);
  const text = sent[0].out.text;
  assert.match(text, /会话：修复登录超时/);
  assert.match(text, /工作区：dsh-feishu-pilot/);
  assert.match(text, new RegExp(`问题：${PROMPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(sent[0].out.title, '📋 任务结果');
  assert.equal(sent[0].out.template, 'green');
  const buttons = sent[0].out.buttons ?? [];
  assert.ok(buttons.some((b) => b.id === 'switch:s1:' && b.label.includes('切换到该会话')));
  bus.dispose();
});

test('绑定会话的失败结果卡使用红色结果卡模板', async () => {
  const { session, ctx, sent, bus } = setup();
  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await emit(ctx, 'session/event', session, userMessageEvent());

  await bus.handleTurnEnd({ platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false },
    { reason: { kind: 'error' } });

  assert.equal(sent[0].out.title, '📋 任务结果');
  assert.equal(sent[0].out.template, 'red');
  bus.dispose();
});

test('绑定会话结果卡的交互卡发送失败时回退纯文本', async () => {
  const { session, ctx, binding, bus } = setup();
  const attempts = [];
  const originalSend = bus.send;
  bus.send = async (chat, out) => {
    attempts.push(out);
    if (out.buttons) throw new Error('interactive card rejected');
    await originalSend(chat, out);
  };
  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await emit(ctx, 'session/event', session, userMessageEvent());

  await bus.handleTurnEnd(binding, { reason: { kind: 'completed' } });

  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].buttons?.length);
  assert.equal(attempts[1].buttons, undefined);
  assert.equal(attempts[1].title, undefined);
  assert.equal(attempts[1].template, undefined);
  assert.match(attempts[1].text, /任务完成/);
  bus.dispose();
});

test('绑定会话的出错通知也显示标题、工作区和对应问题', async () => {
  const { session, ctx, sent, bus } = setup();
  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await emit(ctx, 'session/event', session, userMessageEvent());

  bus.onAgentError({ id: session.id }, new Error('boom'));
  await waitFor(() => sent.length > 0);

  const text = sent[0].out.text;
  assert.match(text, /会话：修复登录超时/);
  assert.match(text, /工作区：dsh-feishu-pilot/);
  assert.match(text, new RegExp(`问题：${PROMPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(text, /Agent 出错：boom/);
  const buttons = sent[0].out.buttons ?? [];
  assert.ok(buttons.some((b) => b.id === 'switch:s1:' && b.label.includes('切换到该会话')));
  bus.dispose();
});

test('绑定会话出错通知的交互卡发送失败时回退纯文本', async () => {
  const { session, bus } = setup();
  const attempts = [];
  const originalSend = bus.send;
  bus.send = async (chat, out) => {
    attempts.push(out);
    if (out.buttons) throw new Error('interactive card rejected');
    await originalSend(chat, out);
  };

  bus.onAgentError({ id: session.id }, new Error('boom'));
  await waitFor(() => attempts.length > 0);
  await waitFor(() => attempts.length > 1, 300);

  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].buttons?.length);
  assert.equal(attempts[1].buttons, undefined);
  assert.equal(attempts[1].title, undefined);
  assert.equal(attempts[1].template, undefined);
  assert.match(attempts[1].text, /Agent 出错：boom/);
  bus.dispose();
});

test('绑定会话出错通知在可重试时同时提供重试和切换按钮', async () => {
  const { session, sent, bus } = setup();
  bus.lastUserTextFor = () => '继续处理';

  bus.onAgentError({ id: session.id }, new Error('boom'));
  await waitFor(() => sent.length > 0);

  const ids = (sent[0].out.buttons ?? []).map((b) => b.id);
  assert.ok(ids.includes('retry:s1'));
  assert.ok(ids.includes('switch:s1:'));
  bus.dispose();
});
