import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rebind } from '../lib/rebind.js';

function makeIm(old = null) {
  const chats = new Map();
  const bySession = new Map();
  if (old) {
    chats.set('feishu:oc_chat', old);
    bySession.set(old.sessionId, 'feishu:oc_chat');
  }
  const map = {
    chats,
    bySession,
    file: join(tmpdir(), 'dsh-feishu-pilot-test-missing', 'mappings.json'),
    save: async () => {},
  };
  return { im: { map }, map };
}

const ctx = { logger: { warn() {} } };

test('rebind 首绑时保存传入的群聊类型', async () => {
  const { im, map } = makeIm();

  await rebind(ctx, im, 'feishu', 'oc_chat', 's1', 'group');

  const binding = map.chats.get('feishu:oc_chat');
  assert.equal(binding.sessionId, 's1');
  assert.equal(binding.chatType, 'group');
  assert.equal(map.bySession.get('s1'), 'feishu:oc_chat');
});

test('rebind 用传入的聊天类型修正旧记录的 private', async () => {
  const { im, map } = makeIm({
    platform: 'feishu', chatId: 'oc_chat', chatType: 'private', sessionId: 'old',
  });

  await rebind(ctx, im, 'feishu', 'oc_chat', 's1', 'group');

  const binding = map.chats.get('feishu:oc_chat');
  assert.equal(binding.sessionId, 's1');
  assert.equal(binding.chatType, 'group');
  assert.equal(map.bySession.has('old'), false);
  assert.equal(map.bySession.get('s1'), 'feishu:oc_chat');
});
