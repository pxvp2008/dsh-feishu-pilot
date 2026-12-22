import test from 'node:test';
import assert from 'node:assert/strict';

import { FeishuImCore, commandCatalog, parseCommand } from '../lib/core/runtime.js';

function setupRuntime({ status = 'running', bindingSessionId = 's1', allowed = true } = {}) {
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: bindingSessionId, muted: false };
  const calls = [];
  const agent = {
    status,
    cancel(cause, options) {
      calls.push({ cause, options });
    },
  };
  const ctx = {
    agents: { get: (id) => (id === binding.sessionId ? agent : undefined) },
  };
  const core = new FeishuImCore({
    ctx,
    cfg: { security: { allowlist: [], admins: [] } },
    logger: { info() {}, warn() {}, error() {} },
  });
  core.map = { get: () => binding, isAllowed: () => allowed };
  const sent = [];
  core.send = async (chat, out) => {
    sent.push({ chat, out });
  };
  return { core, binding, calls, sent };
}

test('/stop 与中文别名 /停止 已注册', () => {
  assert.equal(parseCommand('/stop')?.name, 'stop');
  assert.equal(parseCommand('/停止')?.name, 'stop');
  assert.ok(commandCatalog().some((c) => c.name === 'stop'));
});

test('/stop 取消绑定会话当前运行中的任务', async () => {
  const { core, calls, sent } = setupRuntime();
  await core.commandStop({ platform: 'feishu', chatId: 'oc_chat', userId: 'u1', userName: 'me' });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].cause, { kind: 'user' });
  assert.deepEqual(calls[0].options, { keepInbox: true });
  assert.match(sent[0].out.text, /已请求停止当前运行中的任务/);
});

test('/stop 在空闲会话上只提示没有运行中的任务', async () => {
  const { core, calls, sent } = setupRuntime({ status: 'idle' });
  await core.commandStop({ platform: 'feishu', chatId: 'oc_chat', userId: 'u1', userName: 'me' });

  assert.equal(calls.length, 0);
  assert.match(sent[0].out.text, /当前没有正在运行的任务/);
});

test('进度卡停止按钮的回调可以停止当前绑定会话', async () => {
  const { core, calls, sent } = setupRuntime();
  await core.handleCallback({
    platform: 'feishu',
    chatId: 'oc_chat',
    userId: 'u1',
    userName: 'me',
    data: 'stop:s1:',
    messageId: 'm1',
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options, { keepInbox: true });
  assert.match(sent[0].out.text, /已请求停止当前运行中的任务/);
});

test('旧卡片的停止按钮不会停掉已切换后的新会话', async () => {
  const { core, calls, sent } = setupRuntime({ bindingSessionId: 's2' });
  await core.handleCallback({
    platform: 'feishu',
    chatId: 'oc_chat',
    userId: 'u1',
    userName: 'me',
    data: 'stop:s1:',
    messageId: 'm1',
  });

  assert.equal(calls.length, 0);
  assert.match(sent[0].out.text, /该卡片已过期/);
});

test('未授权用户不能通过停止按钮停止任务', async () => {
  const { core, calls, sent } = setupRuntime({ allowed: false });
  await core.handleCallback({
    platform: 'feishu',
    chatId: 'oc_chat',
    userId: 'u1',
    userName: 'me',
    data: 'stop:s1:',
    messageId: 'm1',
  });

  assert.equal(calls.length, 0);
  assert.match(sent[0].out.text, /无权限/);
});
