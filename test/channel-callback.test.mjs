import test from 'node:test';
import assert from 'node:assert/strict';

import { createFeishuChannel } from '../lib/feishu/channel.js';
import { waitFor } from './helpers.mjs';

test('群聊入站后的卡片回调携带已知 chatType 给核心', async () => {
  const handlers = {};
  class Client {
    constructor() {
      this.im = {
        message: {
          create: async () => ({ data: { message_id: 'om_1' } }),
          patch: async () => {},
        },
      };
    }
  }
  class WSClient {
    start() { return Promise.resolve(); }
    close() {}
    getConnectionStatus() { return { state: 'connected' }; }
  }
  class EventDispatcher {
    register(map) {
      Object.assign(handlers, map);
      return this;
    }
  }
  const sdk = { Client, WSClient, EventDispatcher, LoggerLevel: { warn: 'warn', info: 'info' } };
  let inbound = null;
  let callback = null;
  const core = {
    registerChannel() { return () => {}; },
    dispatchInbound: async (msg) => { inbound = msg; },
    handleCallback: async (payload) => { callback = payload; },
  };
  const ctx = { logger: () => ({ warn() {}, info() {}, error() {}, debug() {} }) };
  const config = { appId: 'cli_test_app', appSecret: 'secret', diag: () => {}, syncSlashCommands: false };
  const dispose = createFeishuChannel(ctx, config, core, { sdk });

  try {
    await handlers['im.message.receive_v1']({
      message: {
        message_id: 'om_in',
        chat_id: 'oc_group',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '/ws' }),
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    });
    await waitFor(() => inbound);
    assert.equal(inbound.chatType, 'group');

    await handlers['card.action.trigger']({
      action: { value: { action: 'switch', id: 's1', answer: '' } },
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_group', open_message_id: 'om_card' },
    });
    await waitFor(() => callback);

    assert.equal(callback.chatType, 'group');
    assert.equal(callback.data, 'switch:s1:');
  } finally {
    dispose();
  }
});
