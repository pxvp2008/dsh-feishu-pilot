import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { ApprovalManager } from '../lib/core/approvals.js';
import { defaultSessionServices, emit, makeCtx, PROMPT, userMessageEvent, waitFor } from './helpers.mjs';

const makeReq = (overrides = {}) => ({
  agent: { id: 's1' },
  toolName: 'pwsh',
  callId: 'c1',
  reason: '测试',
  signal: undefined,
  ...overrides,
});

function setup({ patchFails = false, registry = null, sendImpl = null } = {}) {
  const { session, services } = defaultSessionServices();
  const ctx = makeCtx(services);
  const binding = { platform: 'feishu', chatId: 'oc_chat', sessionId: 's1', muted: false };
  const map = {
    bySessionId: (id) => (id === session.id ? binding : null),
    isAllowed: () => true,
  };
  const sent = [];
  const patched = [];
  const manager = new ApprovalManager({
    ctx,
    map,
    send: async (chat, out) => {
      sent.push({ chat, out });
      if (sendImpl) return sendImpl(chat, out);
      return { messageId: `m${sent.length}` };
    },
    logLine: () => {},
    registry,
  });
  manager.patchCard = async (messageId, card) => {
    if (patchFails) throw new Error('patch failed');
    patched.push({ messageId, card });
  };
  manager.mount();
  return { session, ctx, binding, map, manager, sent, patched };
}

test('绑定会话审批卡用标题、工作区和问题替代裸 sessionId', async () => {
  const { session, ctx, binding, manager, sent } = setup();
  await emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await emit(ctx, 'session/event', session, userMessageEvent());

  const pending = manager.prompt(makeReq(), binding, async () => 'unavailable');
  await waitFor(() => sent.length > 0);

  const card = sent[0].out;
  const id = card.buttons.find((b) => b.id.startsWith('approve:')).id.split(':')[1];
  try {
    assert.match(card.text, /会话：修复登录超时/);
    assert.match(card.text, /工作区：dsh-feishu-pilot/);
    assert.match(card.text, new RegExp(`问题：${PROMPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.doesNotMatch(card.text, /s1/);

    assert.equal(manager.respond(id, 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.equal(await pending, 'allowed-once');
  } finally {
    // 断言失败时也要释放审批记录及其实时器，避免测试进程被挂住。
    manager.respond(id, 'no', { platform: 'feishu', userId: 'u1' });
    manager.dispose();
  }
});

test('DSH 端先处理审批后，飞书原卡片更新为已处理并去掉按钮', async () => {
  const { manager, binding, sent, patched } = setup();
  try {
    const pending = manager.prompt(makeReq(), binding, async () => 'allowed-once');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => patched.length === 1);

    assert.equal(sent.length, 1); // 只发了审批卡；卡片更新成功时不再补发文本
    assert.equal(patched.length, 1);
    assert.equal(patched[0].messageId, 'm1');
    const card = JSON.stringify(patched[0].card);
    assert.match(card, /"update_multi":true/);
    assert.match(card, /审批已批准/);
    assert.match(card, /已在 DSH 端批准/);
    assert.match(card, /任务继续执行/);
    assert.doesNotMatch(card, /本卡片已失效/);
    assert.doesNotMatch(card, /"tag":"button"/);
  } finally {
    manager.dispose();
  }
});

test('飞书端处理审批后，原卡片也更新为已处理', async () => {
  const { manager, binding, sent, patched } = setup();
  const pending = manager.prompt(makeReq(), binding, async () => 'unavailable');
  try {
    await waitFor(() => sent.length > 0);
    const id = sent[0].out.buttons[0].id.split(':')[1];
    assert.equal(manager.respond(id, 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => patched.length > 0);

    const card = JSON.stringify(patched[0].card);
    assert.match(card, /"update_multi":true/);
    assert.match(card, /审批已批准/);
    assert.match(card, /已由 u1 在飞书端批准/);
    assert.match(card, /任务继续执行/);
    assert.doesNotMatch(card, /本卡片已失效/);
    assert.doesNotMatch(card, /"tag":"button"/);
  } finally {
    manager.dispose();
  }
});

test('共享审批登记：另一个实例也能处理当前实例发出的审批', async () => {
  const registry = { records: new Map(), recent: new Map() };
  const { ctx, map, binding, manager: a, sent } = setup({ registry });
  const bPatched = [];
  const b = new ApprovalManager({
    ctx,
    map,
    send: async () => ({ messageId: 'm1' }),
    logLine: () => {},
    registry,
  });
  b.patchCard = async (messageId, card) => {
    bPatched.push({ messageId, card });
  };
  const pending = a.prompt(makeReq(), binding, async () => 'unavailable');
  try {
    await waitFor(() => sent.length > 0);
    const id = sent[0].out.buttons[0].id.split(':')[1];
    assert.equal(b.respond(id, 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => bPatched.length === 1);
    assert.equal(bPatched.length, 1);
    assert.match(JSON.stringify(bPatched[0].card), /"update_multi":true/);
    assert.equal(b.recentDecisions.has(id), true);
  } finally {
    a.dispose();
    b.dispose();
  }
});

test('共享登记下 dispose 只清理自己创建的审批记录', async () => {
  const registry = { records: new Map(), recent: new Map() };
  const { ctx, map, binding, manager: a, sent } = setup({ registry });
  const b = new ApprovalManager({
    ctx,
    map,
    send: async () => ({ messageId: 'm1' }),
    logLine: () => {},
    registry,
  });
  const pending = a.prompt(makeReq(), binding, async () => 'unavailable');
  try {
    await waitFor(() => sent.length > 0);
    const id = sent[0].out.buttons[0].id.split(':')[1];
    b.dispose();
    assert.equal(a.records.has(id), true);
    assert.equal(a.respond(id, 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.equal(await pending, 'allowed-once');
  } finally {
    a.dispose();
    b.dispose();
  }
});

test('多个审批同时挂起时，按审批 ID 响应不会串审批', async () => {
  const { binding, manager, sent, patched } = setup();
  const pendings = [];
  try {
    for (const callId of ['c1', 'c2', 'c3']) {
      pendings.push(manager.prompt(makeReq({ callId }), binding, async () => 'unavailable'));
    }
    await waitFor(() => sent.length === 3);
    const ids = sent.map(({ out }) => out.buttons.find((b) => b.id.startsWith('approve:')).id.split(':')[1]);
    assert.equal(new Set(ids).size, 3);

    // 反序、混合批准/拒绝：每张卡必须仍对应自己的审批
    assert.equal(manager.respond(ids[2], 'no', { platform: 'feishu', userId: 'u1' }), 'rejected');
    assert.equal(manager.respond(ids[0], 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.equal(manager.respond(ids[1], 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.deepEqual(await Promise.all(pendings), ['allowed-once', 'allowed-once', 'rejected']);
    await waitFor(() => patched.length === 3);
    assert.equal(new Set(patched.map((p) => p.messageId)).size, 3);
    for (const p of patched) {
      const card = JSON.stringify(p.card);
      assert.match(card, /审批已/);
      assert.doesNotMatch(card, /"tag":"button"/);
    }
  } finally {
    manager.dispose();
  }
});

test('飞书卡片更新失败时，DSH 端处理仍补发结果文字', async () => {
  const { manager, binding, sent } = setup({ patchFails: true });
  try {
    const pending = manager.prompt(makeReq(), binding, async () => 'allowed-once');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => sent.length === 2);

    assert.equal(sent.length, 2);
    assert.match(sent[1].out.text, /已在 DSH 端批准/);
    assert.match(sent[1].out.text, /任务继续执行/);
    assert.doesNotMatch(sent[1].out.text, /本卡片已失效/);
  } finally {
    manager.dispose();
  }
});

test('飞书端处理后卡片更新失败会补发结果文字', async () => {
  const { manager, binding, sent } = setup({ patchFails: true });
  try {
    const pending = manager.prompt(makeReq(), binding, () => new Promise(() => {}));
    await waitFor(() => sent.length > 0);
    const id = sent[0].out.buttons[0].id.split(':')[1];
    assert.equal(manager.respond(id, 'yes', {
      platform: 'feishu', userId: 'u1', userName: 'me',
    }), 'accepted');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => sent.length >= 2);

    assert.match(sent[1].out.text, /已由 me 在飞书端批准/);
    assert.doesNotMatch(sent[1].out.text, /本卡片已失效/);
  } finally {
    manager.dispose();
  }
});

test('卡片发送没有 messageId 时，GUI 处理仍补发结果文字', async () => {
  const { manager, binding, sent } = setup({ sendImpl: async () => ({}) });
  try {
    const pending = manager.prompt(makeReq(), binding, async () => 'allowed-once');
    assert.equal(await pending, 'allowed-once');
    await waitFor(() => sent.length >= 2);

    assert.match(sent[1].out.text, /已在 DSH 端批准/);
    assert.doesNotMatch(sent[1].out.text, /本卡片已失效/);
  } finally {
    manager.dispose();
  }
});

test('飞书端处理后，DSH 端待审批请求被取消以同步界面状态', async () => {
  const { manager, binding, sent } = setup();
  const original = new AbortController();
  const req = { ...makeReq(), signal: original.signal };
  let guiSignal = null;
  const pending = manager.prompt(req, binding, () => {
    guiSignal = req.signal;
    return new Promise(() => {});
  });
  try {
    await waitFor(() => sent.length > 0 && guiSignal !== null);
    assert.notEqual(guiSignal, original.signal);
    assert.equal(guiSignal.aborted, false);

    const id = sent[0].out.buttons[0].id.split(':')[1];
    assert.equal(manager.respond(id, 'yes', { platform: 'feishu', userId: 'u1' }), 'accepted');
    assert.equal(await pending, 'allowed-once');
    assert.equal(guiSignal.aborted, true);
    assert.equal(original.signal.aborted, false);
  } finally {
    manager.dispose();
  }
});

test('外部取消会透传给 DSH 端待审批请求', async () => {
  const { manager, binding, sent } = setup();
  const original = new AbortController();
  const req = { ...makeReq(), signal: original.signal };
  let guiSignal = null;
  const pending = manager.prompt(req, binding, () => {
    guiSignal = req.signal;
    return new Promise(() => {});
  });
  try {
    await waitFor(() => sent.length > 0 && guiSignal !== null);
    assert.notEqual(guiSignal, original.signal);
    original.abort(new Error('turn cancelled'));
    await waitFor(() => guiSignal.aborted === true);
    assert.equal(await pending, 'cancelled');
  } finally {
    manager.dispose();
  }
});

test('GUI 处理审批不等待飞书卡片推送完成', async () => {
  const { manager, binding } = setup({ sendImpl: () => new Promise(() => {}) });
  try {
    const pending = manager.prompt(makeReq(), binding, async () => 'allowed-once');
    const result = await Promise.race([pending, delay(200).then(() => 'TIMEOUT')]);
    assert.equal(result, 'allowed-once');
  } finally {
    manager.dispose();
  }
});

test('审批超时后飞书卡片更新为超时并去掉按钮', async () => {
  const { manager, binding, sent, patched } = setup();
  manager.timeoutSec = 0.05;
  manager.pendingMaxSec = 10;
  try {
    void manager.prompt(makeReq(), binding, () => new Promise(() => {}));
    await waitFor(() => sent.length >= 1);
    await waitFor(() => patched.length >= 1);
    const card = JSON.stringify(patched[0].card);
    assert.match(card, /审批已超时/);
    assert.doesNotMatch(card, /失效/);
    assert.doesNotMatch(card, /"tag":"button"/);
    assert.equal(sent.length, 1);
  } finally {
    manager.dispose();
  }
});

test('等待超时自动拒绝会更新原卡片而不是另发文字', async () => {
  const { manager, binding, sent, patched } = setup();
  manager.timeoutSec = 0.02;
  manager.pendingMaxSec = 0.04;
  try {
    const pending = manager.prompt(makeReq(), binding, () => new Promise(() => {}));
    await waitFor(() => patched.length >= 1);
    await waitFor(() => patched.length >= 2, 1000);

    const finalCard = JSON.stringify(patched.at(-1).card);
    assert.match(finalCard, /审批已拒绝/);
    assert.match(finalCard, /超时未响应/);
    assert.doesNotMatch(finalCard, /本卡片已失效/);
    assert.equal(sent.length, 1);
    assert.equal(await pending, 'rejected');
  } finally {
    manager.dispose();
  }
});

test('请求信号已取消时审批立即取消，不等待飞书卡片推送', async () => {
  const { manager, binding } = setup({ sendImpl: () => new Promise(() => {}) });
  const ac = new AbortController();
  ac.abort(new Error('turn cancelled'));
  const req = { ...makeReq(), signal: ac.signal };
  try {
    const result = await Promise.race([
      manager.prompt(req, binding, async () => 'unavailable'),
      delay(200).then(() => 'TIMEOUT'),
    ]);
    assert.equal(result, 'cancelled');
  } finally {
    manager.dispose();
  }
});

test('GUI 已处理时，仍在推送中的审批卡随后到达也会被置为终态', async () => {
  let release = null;
  const { manager, binding, patched } = setup({
    sendImpl: () => new Promise((resolve) => { release = resolve; }),
  });
  let guiResolve = null;
  try {
    const pending = manager.prompt(makeReq(), binding, () => new Promise((resolve) => {
      guiResolve = resolve;
    }));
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
  } finally {
    manager.dispose();
  }
});
