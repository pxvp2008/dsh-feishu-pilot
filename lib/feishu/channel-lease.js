// 进程级飞书长连接租约：同一 appId 只允许一个活跃长连接。
//
// 插件经 HMR / 本地链接重载时，旧实例的 WSClient 可能短暂或长期未退出；
// 两条长连接同时在线会让飞书把 card.action.trigger 投递给没有审批记录的
// 旧实例，表现为「刚弹出的审批，点击提示不存在或已结束」。新实例启动时
// 通过租约同步关闭旧连接，旧实例的 disposed 标记也会让事件处理器失效。

const KEY = Symbol.for('dsh-feishu-pilot.feishu-channel-leases');

function leaseMap() {
  const g = globalThis;
  if (!g[KEY]) {
    Object.defineProperty(g, KEY, {
      value: new Map(),
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return g[KEY];
}

/**
 * @param {string} appId
 * @param {symbol} token 连接实例的稳定令牌；同一连接重连/重建不应自我接管
 * @param {() => void} cancel 被新实例接管时关闭旧连接的同步回调
 * @returns {{superseded:boolean, release:() => void}}
 */
export function acquireChannelLease(appId, token, cancel) {
  const map = leaseMap();
  const key = String(appId);
  const prev = map.get(key);
  let superseded = false;
  if (prev && prev.token !== token) {
    superseded = true;
    try {
      prev.cancel?.();
    } catch {
      /* 旧实例关闭失败不阻断新连接；旧实例的 disposed 标记与租约替换仍生效 */
    }
  }
  map.set(key, { token, cancel });
  return {
    superseded,
    release() {
      const cur = map.get(key);
      if (cur && cur.token === token) map.delete(key);
    },
  };
}
