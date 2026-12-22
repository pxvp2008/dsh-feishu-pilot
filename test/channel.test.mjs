import test from 'node:test';
import assert from 'node:assert/strict';

import { createFeishuChannel } from '../lib/feishu/channel.js';

test('出站按钮卡片带 update_multi，保证后续 PATCH 能同步到客户端', async () => {
  const calls = [];
  class Client {
    constructor() {
      this.im = {
        message: {
          create: async (args) => {
            calls.push(args);
            return { data: { message_id: 'om_1' } };
          },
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
    register() { return this; }
  }
  const sdk = { Client, WSClient, EventDispatcher, LoggerLevel: { warn: 'warn', info: 'info' } };
  let channel = null;
  const core = {
    registerChannel(ch) {
      channel = ch;
      return () => {};
    },
    dispatchInbound: async () => {},
    handleCallback: async () => {},
  };
  const ctx = { logger: () => ({ warn() {}, info() {}, error() {}, debug() {} }) };
  const config = { appId: 'cli_test_app', appSecret: 'secret', diag: () => {}, syncSlashCommands: false };
  const dispose = createFeishuChannel(ctx, config, core, { sdk });
  try {
    await channel.send({
      chatId: 'oc_chat',
      title: '测试',
      text: 'hello',
      buttons: [{ id: 'gapp:abc:yes', label: '批准', style: 'primary' }],
    });
    assert.equal(calls.length, 1);
    const card = JSON.parse(calls[0].data.content);
    assert.equal(card.config.update_multi, true);
    assert.equal(card.config.wide_screen_mode, true);
  } finally {
    dispose();
  }
});
