import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveSessionCwd } from '../lib/session-info.js';
import { makeCtx } from './helpers.mjs';

test('resolveSessionCwd 优先使用 live 会话的 cwd', async () => {
  const ctx = makeCtx({
    sessions: { get: (id) => (id === 's1' ? { header: { cwd: 'C:/from-live' } } : undefined) },
    sessionQuery: { listSessions: async () => [{ header: { id: 's1', cwd: 'C:/from-corpus' } }] },
  });

  assert.equal(await resolveSessionCwd(ctx, 's1'), 'C:/from-live');
});

test('resolveSessionCwd 在 live 缺失时依次回退会话语料和会话控制器', async () => {
  const corpusCtx = makeCtx({
    sessions: { get: () => undefined },
    sessionQuery: { listSessions: async () => [{ header: { id: 's1', cwd: 'C:/from-corpus' } }] },
  });
  assert.equal(await resolveSessionCwd(corpusCtx, 's1'), 'C:/from-corpus');

  const controllerCtx = makeCtx({
    sessionQuery: { listSessions: async () => [] },
    sessionController: {
      list: async () => ({ items: [{ sessionId: 's1', cwd: 'C:/from-controller' }] }),
    },
  });
  assert.equal(await resolveSessionCwd(controllerCtx, 's1'), 'C:/from-controller');
});

test('resolveSessionCwd 找不到会话 cwd 时返回空字符串', async () => {
  const ctx = makeCtx({
    sessions: { get: () => undefined },
    sessionQuery: { listSessions: async () => [] },
    sessionController: { list: async () => ({ items: [] }) },
  });

  assert.equal(await resolveSessionCwd(ctx, 'missing'), '');
});
