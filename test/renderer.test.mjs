import test from 'node:test';
import assert from 'node:assert/strict';

import { resultCard } from '../lib/core/renderer.js';

test('resultCard 写入会话标题、工作区和问题', () => {
  const card = resultCard({
    status: 'completed',
    summary: '已修复',
    durationMs: 1200,
    sessionTitle: '修复登录超时',
    workspace: 'dsh-feishu-pilot',
    prompt: '帮我看下 index.js 的启动顺序',
  });

  assert.match(card, /会话：修复登录超时/);
  assert.match(card, /工作区：dsh-feishu-pilot/);
  assert.match(card, /问题：帮我看下 index\.js 的启动顺序/);
  assert.match(card, /已修复/);
});
