// 进程内共享的审批登记表。
//
// 插件经 HMR / 本地链接重载后，旧的长连接或旧实例可能仍收到卡片回调。
// 如果审批记录只存在创建卡片的那一个实例里，回调落到别的实例就会返回
// “审批不存在或已结束”（刚弹出的卡也点不动）。这里把 records/recent
// 登记在 process 级，所有实例共享；每条记录带 owner，dispose 只清理
// 自己创建的记录，避免旧实例卸载时误取消新实例的审批。

const KEY = Symbol.for('dsh-feishu-pilot.approval-registry');

function buckets() {
  return { records: new Map(), recent: new Map() };
}

/**
 * @returns {{ core: { records: Map<string, object>, recent: Map<string, object> },
 *             remote: { records: Map<string, object>, recent: Map<string, object> } }}
 */
export function getApprovalRegistry() {
  const g = globalThis;
  let registry = g[KEY];
  if (!registry) {
    registry = { core: buckets(), remote: buckets() };
    Object.defineProperty(g, KEY, {
      value: registry,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return registry;
}
