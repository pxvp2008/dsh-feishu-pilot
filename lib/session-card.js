// lib/session-card.js —— 会话活动卡片上的「切换到该会话」按钮统一构造。
//
// 卡片只带 sessionId：点击后由 lib/session-switch.js 从宿主会话数据解析 cwd，
// 再复用 /ws 的 adopt-id 接管流程完成换绑；不签发会过期的 /ws token。

export const SESSION_SWITCH_ACTION = 'switch';
export const SESSION_SWITCH_LABEL = '🖥 切换到该会话';

/** 飞书原始卡片按钮的 value 三段（与渠道重建的 data 格式一致）。 */
export function sessionSwitchValue(sessionId) {
  return { action: SESSION_SWITCH_ACTION, id: String(sessionId ?? ''), answer: '' };
}

/** 飞书原始卡片按钮对象（进度卡、非绑定通知卡直接写入 elements）。 */
export function sessionSwitchButton(sessionId) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: SESSION_SWITCH_LABEL },
    type: 'default',
    value: sessionSwitchValue(sessionId),
  };
}

/** 飞书原始卡片 action 行。 */
export function sessionSwitchAction(sessionId) {
  return { tag: 'action', actions: [sessionSwitchButton(sessionId)] };
}

/** core 通知总线的按钮引用（渠道再把它转换成原始卡片按钮）。 */
export function sessionSwitchRef(sessionId) {
  return {
    id: `${SESSION_SWITCH_ACTION}:${sessionId ?? ''}:`,
    label: SESSION_SWITCH_LABEL,
    style: 'default',
  };
}
