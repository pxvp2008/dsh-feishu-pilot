import test from 'node:test';
import assert from 'node:assert/strict';

import { attach } from '../lib/bridge.js';

test('switch 回调交给会话切换处理器，不落到核心', async () => {
  const coreCalls = [];
  const switchCalls = [];
  const im = {
    dispatchInbound: async () => {},
    handleCallback: async (payload) => {
      coreCalls.push(payload);
    },
    map: { isAllowed: () => true },
  };
  const dispose = attach({}, im, {
    state: {},
    commands: {},
    switcher: {},
    ensureBinding: async () => {},
    sessionSwitch: {
      handleCallback: async (payload) => {
        switchCalls.push(payload);
      },
    },
  });
  const payload = { platform: 'feishu', chatId: 'oc_chat', userId: 'ou_owner', data: 'switch:s1:' };

  await im.handleCallback(payload);
  assert.equal(switchCalls.length, 1);
  assert.equal(switchCalls[0].data, 'switch:s1:');
  assert.equal(coreCalls.length, 0);

  await im.handleCallback({ ...payload, data: 'retry:s1' });
  assert.equal(coreCalls.length, 1);

  dispose();
  await im.handleCallback(payload);
  assert.equal(coreCalls.length, 2);
  assert.equal(switchCalls.length, 1);
});
