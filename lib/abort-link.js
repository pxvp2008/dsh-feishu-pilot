// lib/abort-link.js —— 给下游 answerer（DSH Web 端待审批面板）的可取消请求信号。
//
// DSH 的 approval 服务把同一个请求对象传给 waterfall 下游；Web 端审批面板只监听
// request.signal，signal 不 abort 时面板会一直停在待审批状态。
// 飞书端先处理时，插件需要主动取消下游请求：这里把 req.signal 换成一个可主动
// abort 的子信号，同时让原 signal 的取消（turn abort 等）继续透传。
//
// 注意：approval 服务在 dispatch 前已经捕获了原 signal 的引用，因此替换只影响
// 下游（如 GUI 面板）和 gateway 的远端事件取消，不影响服务自身对原信号的竞速。

/** 从 parent 派生一个可主动取消、并透传原取消的子信号。 */
export function linkAbortSignal(parent) {
  const controller = new AbortController();
  let onAbort = null;
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      onAbort = () => controller.abort(parent.reason);
      parent.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    /** 主动取消下游（如飞书端已处理），传 reason 便于客户端错误信息。 */
    abort(reason = new Error('request handled elsewhere')) {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    dispose() {
      if (parent && onAbort) parent.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * 把请求对象上的 signal 替换为联动子信号。
 * @returns {ReturnType<typeof linkAbortSignal>|null} 替换失败（对象不可写）时 null
 */
export function replaceRequestSignal(req) {
  if (!req || typeof req !== 'object') return null;
  const link = linkAbortSignal(req.signal);
  try {
    req.signal = link.signal;
    return link;
  } catch {
    link.dispose();
    return null;
  }
}
