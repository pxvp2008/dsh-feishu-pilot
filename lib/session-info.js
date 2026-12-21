// lib/session-info.js —— 会话展示元信息（标题 / 工作区）与用户问题提取的单一来源。
//
// 卡片里需要标明「这条信息来自哪个会话」时统一从这里取：
//   - 标题与 GUI 同源（sessionTitle 服务），为空时才回退到「工作区名 · 会话 id 后 8 位」；
//   - 工作区取 workspaceRegistry.resolveByPath(cwd).title，解析不到时回退目录名；
//   - 用户问题来自 session/event 的 user/message，只认 source.kind === 'user'（忽略
//     runtime-context / model-selection 等系统注入），每个 turn 取第一条。

import { basename } from 'node:path';
import { displayTitle } from './remote-title.js';

/** 问题行在卡片里的最大长度（字符，一行化后截断）。 */
export const PROMPT_PREVIEW_CHARS = 200;

/** 从 UserMessage / content 数组里提取文本块（忽略附件、工具调用等非文本块）。 */
export function promptTextOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks
    .filter((b) => b?.type === 'text')
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * session/event → 用户问题文本。
 * 只接受 user/message 且 source.kind === 'user' 的事件；系统运行时注入（runtime-context）
 * 等消息不是用户问题，必须忽略。
 */
export function promptFromEvent(event) {
  if (!event || event.type !== 'user/message') return '';
  const msg = event.data;
  if (!msg || msg.source?.kind !== 'user') return '';
  return promptTextOf(msg);
}

/** 问题预览：空白压成单行，超长截断加省略号。 */
export function clipPromptText(raw, maxChars = PROMPT_PREVIEW_CHARS) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const n = Number(maxChars);
  const limit = Number.isFinite(n) && n > 0 ? Math.round(n) : PROMPT_PREVIEW_CHARS;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * 解析会话标题与工作区名。
 * @param {any} ctx
 * @param {string} sessionId
 * @param {any} [session] 已有的 session 对象（可省，省则查 sessions 服务）
 * @returns {Promise<{sessionId:string, title:string, workspace:string, cwd:string}>}
 */
export async function resolveSessionInfo(ctx, sessionId, session = null) {
  const id = String(sessionId ?? session?.id ?? '');
  let sess = session && typeof session === 'object' ? session : null;
  if (!sess && id) {
    try {
      sess = ctx?.get?.('sessions')?.get?.(id) ?? null;
    } catch { /* 服务缺席/未初始化 ⇒ 用已有信息兜底 */ }
  }

  const cwd = typeof sess?.header?.cwd === 'string' ? sess.header.cwd : '';
  const cwdName = cwd ? basename(cwd) : '';

  let rawTitle = '';
  try {
    const svc = ctx?.get?.('sessionTitle');
    const t = svc?.get?.(sess ?? { id });
    rawTitle = typeof t === 'string' ? t : (typeof t?.title === 'string' ? t.title : '');
  } catch { /* 标题服务缺席 ⇒ displayTitle 走兜底 */ }
  const title = displayTitle(rawTitle, id, cwdName);

  let workspace = '';
  if (cwd) {
    try {
      const reg = ctx?.get?.('workspaceRegistry');
      const ws = await reg?.resolveByPath?.(String(cwd));
      if (typeof ws?.title === 'string' && ws.title) workspace = ws.title;
    } catch { /* 未注册工作区 ⇒ 回退目录名 */ }
    if (!workspace) workspace = cwdName;
  }
  return { sessionId: id, title, workspace, cwd };
}

/**
 * 只读解析会话的工作目录（供会话卡片「切换到该会话」定位目标工作区）。
 * 顺序：live sessions.get → sessionQuery 全量语料 → sessionController.list。
 * 会话可能已不在内存（重启后的旧卡片），所以不能只看 sessions.get。
 * 任何服务缺席/形态异常都回退到下一层；最终没有结果返回空字符串（不猜路径）。
 * @param {any} ctx
 * @param {string} sessionId
 * @returns {Promise<string>}
 */
export async function resolveSessionCwd(ctx, sessionId) {
  const id = String(sessionId ?? '');
  if (!id) return '';
  const service = (name) => {
    try { return ctx?.get?.(name); } catch { return undefined; }
  };

  try {
    const cwd = service('sessions')?.get?.(id)?.header?.cwd;
    if (typeof cwd === 'string' && cwd) return cwd;
  } catch { /* live 服务缺席/形态异常 ⇒ 下一数据源 */ }

  try {
    const records = await service('sessionQuery')?.listSessions?.();
    for (const record of records ?? []) {
      const recordId = String(record?.header?.id ?? record?.id ?? '');
      if (recordId !== id) continue;
      const cwd = record?.header?.cwd ?? record?.cwd;
      if (typeof cwd === 'string' && cwd) return cwd;
    }
  } catch { /* 语料读取失败 ⇒ 下一数据源 */ }

  try {
    const res = await service('sessionController')?.list?.({});
    const items = Array.isArray(res) ? res : (res?.items ?? []);
    const hit = items.find((item) => String(item?.sessionId ?? item?.id ?? '') === id);
    if (typeof hit?.cwd === 'string' && hit.cwd) return hit.cwd;
  } catch { /* 控制器缺席/失败 ⇒ 视为未找到 */ }

  return '';
}
