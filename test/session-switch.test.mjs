import test from 'node:test';
import assert from 'node:assert/strict';

import { createSessionSwitch } from '../lib/session-switch.js';
import { makeCtx } from './helpers.mjs';

function makeHarness({
  allowed = true,
  isAdmin = true,
  binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 'old', chatType: 'private' },
  sessionsGet = (id) => (id === 's1' ? { header: { cwd: 'C:/workspace/target' } } : undefined),
  result = { ok: true, sessionId: 's1', toWorkspace: 'C:/workspace/target', elapsedMs: 5 },
} = {}) {
  const calls = { texts: [], results: [], switches: [], navs: [] };
  let currentBinding = binding;
  const state = {
    nextSeq: () => 17,
    getIntent: () => ({ workspacePath: 'C:/workspace/old' }),
    withQueue: async (_key, fn) => fn(),
  };
  const im = {
    map: {
      isAllowed: () => allowed,
      isAdmin: () => isAdmin,
      get: () => currentBinding,
    },
  };
  const switcher = {
    switchToWorkspace: async (msg, cwd, opt) => {
      calls.switches.push({ msg, cwd, opt });
      return result;
    },
  };
  const cards = {
    sendText: async (msg, text) => {
      calls.texts.push({ msg, text });
    },
    sendResultCard: async (msg, switchResult, extra) => {
      calls.results.push({ msg, result: switchResult, extra });
    },
  };
  const nav = {
    enqueueNav: (command) => {
      calls.navs.push(command);
    },
  };
  const ctx = makeCtx({ sessions: { get: sessionsGet } });
  const handler = createSessionSwitch(ctx, { state, im, switcher, cards, nav });
  return {
    handler,
    calls,
    state,
    setBinding(next) {
      currentBinding = next;
    },
  };
}

const callback = (data = 'switch:s1:', userId = 'ou_owner', chatType = 'private') => ({
  platform: 'feishu',
  chatId: 'oc_chat',
  userId,
  data,
  chatType,
});

test('未授权用户点击切换会话按钮不做任何切换', async () => {
  const h = makeHarness({ allowed: false });

  await h.handler.handleCallback(callback());

  assert.match(h.calls.texts[0].text, /无权限/);
  assert.equal(h.calls.switches.length, 0);
  assert.equal(h.calls.results.length, 0);
  assert.equal(h.calls.navs.length, 0);
});

test('目标已是当前绑定时只推送 GUI 导航', async () => {
  const h = makeHarness({
    binding: { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', chatType: 'private' },
  });

  await h.handler.handleCallback(callback());

  assert.equal(h.calls.switches.length, 0);
  assert.equal(h.calls.navs.length, 1);
  assert.equal(h.calls.navs[0].sessionId, 's1');
  assert.equal(h.calls.navs[0].workspacePath, 'C:/workspace/target');
  assert.equal(h.calls.navs[0].seq, 17);
  assert.match(h.calls.texts[0].text, /已绑定/);
});

test('目标已绑定但找不到会话 cwd 时不推送导航', async () => {
  const h = makeHarness({
    binding: { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', chatType: 'private' },
    sessionsGet: () => undefined,
  });

  await h.handler.handleCallback(callback());

  assert.match(h.calls.texts[0].text, /找不到/);
  assert.equal(h.calls.navs.length, 0);
  assert.equal(h.calls.switches.length, 0);
});

test('排队期间绑定已变成目标时只推送 GUI 导航', async () => {
  const h = makeHarness();
  h.state.withQueue = async (_key, fn) => {
    h.setBinding({ platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', chatType: 'private' });
    return fn();
  };

  await h.handler.handleCallback(callback());

  assert.equal(h.calls.switches.length, 0);
  assert.equal(h.calls.navs.length, 1);
  assert.equal(h.calls.navs[0].sessionId, 's1');
  assert.match(h.calls.texts[0].text, /已绑定/);
});

test('未绑定时按卡片会话的 cwd 执行 adopt-id 接管', async () => {
  const h = makeHarness({
    binding: { platform: 'feishu', chatId: 'oc_chat', sessionId: 'old', chatType: 'group' },
  });

  await h.handler.handleCallback(callback('switch:s1:', 'ou_owner', 'group'));

  assert.equal(h.calls.switches.length, 1);
  const { msg, cwd, opt } = h.calls.switches[0];
  assert.equal(cwd, 'C:/workspace/target');
  assert.deepEqual(opt, { mode: 'adopt-id', sessionId: 's1' });
  assert.equal(msg.chatType, 'group');
  assert.equal(msg.chatId, 'oc_chat');
  assert.match(h.calls.texts[0].text, /正在切换/);
  assert.equal(h.calls.results.length, 0);
});

test('群聊非管理员不能切换会话', async () => {
  const h = makeHarness({
    isAdmin: false,
    binding: { platform: 'feishu', chatId: 'oc_chat', sessionId: 'old', chatType: 'private' },
  });

  await h.handler.handleCallback(callback('switch:s1:', 'ou_member', 'group'));

  assert.match(h.calls.texts[0].text, /管理员/);
  assert.equal(h.calls.switches.length, 0);
  assert.equal(h.calls.navs.length, 0);
});

test('无法确认聊天类型时按群聊要求管理员', async () => {
  const h = makeHarness({ isAdmin: false });

  await h.handler.handleCallback(callback('switch:s1:', 'ou_member', ''));

  assert.match(h.calls.texts[0].text, /管理员/);
  assert.equal(h.calls.switches.length, 0);
  assert.equal(h.calls.navs.length, 0);
});

test('已识别为私聊的授权用户无需管理员即可切换', async () => {
  const h = makeHarness({ isAdmin: false });

  await h.handler.handleCallback(callback());

  assert.equal(h.calls.switches.length, 1);
});

test('找不到目标会话的工作区时不猜 cwd、不切换', async () => {
  const h = makeHarness({ sessionsGet: () => undefined });

  await h.handler.handleCallback(callback());

  assert.match(h.calls.texts[0].text, /找不到/);
  assert.equal(h.calls.switches.length, 0);
  assert.equal(h.calls.results.length, 0);
  assert.equal(h.calls.navs.length, 0);
});

test('接管失败时发送可读的失败结果卡', async () => {
  const h = makeHarness({
    result: { ok: false, sessionId: null, error: '该会话正在运行，无法接管（未做任何改动）。' },
  });

  await h.handler.handleCallback(callback());

  assert.equal(h.calls.switches.length, 1);
  assert.equal(h.calls.results.length, 1);
  assert.match(h.calls.results[0].result.error, /正在运行/);
});
