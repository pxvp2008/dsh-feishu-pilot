import test from 'node:test';
import assert from 'node:assert/strict';

import { FeishuImCore } from '../lib/core/runtime.js';

function setupRuntime(result) {
  const responses = [];
  const sent = [];
  const core = new FeishuImCore({
    ctx: { agents: { get() {} } },
    cfg: { security: { allowlist: [], admins: [] } },
    logger: { info() {}, warn() {}, error() {} },
  });
  core.map = { isAllowed: () => true };
  core.approvals = {
    respond: (...args) => {
      responses.push(args);
      return result;
    },
  };
  core.send = async (chat, out) => {
    sent.push({ chat, out });
  };
  return { core, responses, sent };
}

test('审批按钮 accepted/rejected 已由原卡片回执，不再发文字', async () => {
  for (const [data, result] of [['approve:abc:yes', 'accepted'], ['approve:abc:no', 'rejected']]) {
    const { core, responses, sent } = setupRuntime(result);
    await core.handleCallback({
      platform: 'feishu', chatId: 'oc_chat', userId: 'u1', userName: 'me', data, messageId: 'm1',
    });
    assert.equal(responses.length, 1);
    assert.equal(sent.length, 0);
  }
});

test('审批按钮已超时的错误回执不再说卡片已失效', async () => {
  const { core, sent } = setupRuntime('expired');
  await core.handleCallback({
    platform: 'feishu', chatId: 'oc_chat', userId: 'u1', userName: 'me',
    data: 'approve:abc:yes', messageId: 'm1',
  });

  assert.equal(sent.length, 1);
  assert.match(sent[0].out.text, /已超时/);
  assert.doesNotMatch(sent[0].out.text, /失效/);
});

test('/approve 命令仍保留文字回复', async () => {
  const { core, sent } = setupRuntime('accepted');
  await core.commandApprove(
    { platform: 'feishu', chatId: 'oc_chat', userId: 'u1', userName: 'me' },
    ['abc', 'yes'],
  );

  assert.equal(sent.length, 1);
  assert.match(sent[0].out.text, /已批准/);
});
