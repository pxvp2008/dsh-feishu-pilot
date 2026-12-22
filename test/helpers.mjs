import { setTimeout as delay } from 'node:timers/promises';

/** 最小 Cordis ctx 替身：记录事件处理器、按名提供宿主服务。 */
export function makeCtx(services = {}) {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      return () => {
        const list = handlers.get(name);
        const i = list?.indexOf(fn) ?? -1;
        if (i >= 0) list.splice(i, 1);
      };
    },
    get(name) {
      return services[name];
    },
    logger: { warn() {}, info() {}, error() {} },
    effect(fn) {
      fn();
      return () => {};
    },
    handlersOf(name) {
      return handlers.get(name) ?? [];
    },
  };
}

/** 触发事件并等待所有处理器落定（仅适合返回 Promise 的处理器）。 */
export async function emit(ctx, name, ...args) {
  const results = [];
  for (const fn of [...ctx.handlersOf(name)]) results.push(fn(...args));
  await Promise.all(results);
}

export async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('waitFor timeout');
}

/** 一份可被各卡片模块解析的会话/标题/工作区服务。 */
export function defaultSessionServices({
  title = '修复登录超时',
  workspace = 'dsh-feishu-pilot',
  cwd = 'C:/workspace/dsh-feishu-pilot',
  sessionId = 's1',
} = {}) {
  const session = { id: sessionId, header: { cwd } };
  return {
    session,
    services: {
      sessionTitle: { get: () => ({ title }) },
      workspaceRegistry: { resolveByPath: async () => ({ title: workspace, path: cwd }) },
      sessions: { get: (id) => (id === sessionId ? session : undefined) },
    },
  };
}

export const PROMPT = '帮我看下 index.js 的启动顺序';

export function userMessageEvent(text = PROMPT, sourceKind = 'user') {
  return {
    type: 'user/message',
    data: {
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: sourceKind },
    },
  };
}
