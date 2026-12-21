// lib/session-switch.js —— 会话卡片「切换到该会话」回调。
//
// 卡片只带 sessionId；这里从宿主会话数据找出它的 cwd，再复用 /ws 的
// adopt-id 接管流程（空闲检查 + 恢复 + 工作区归属 + 意图提交 + 换绑 + GUI 导航）。
// 已绑定时只重发导航，不重复换绑；不签发/不依赖 /ws 短时 token。
//
// 契约：createSessionSwitch(ctx, { state, im, switcher, cards, nav })
//       => { handleCallback({ platform, chatId, userId, data }): Promise<void> }

import { resolveSessionCwd } from './session-info.js';
import { SESSION_SWITCH_ACTION } from './session-card.js';

/**
 * @param {any} ctx
 * @param {{state:any, im:any, switcher:any, cards:any, nav:any}} deps
 */
export function createSessionSwitch(ctx, deps) {
  const { state, im, switcher, cards, nav } = deps;
  const log = (...a) => ctx?.logger?.warn?.(...a);

  /**
   * @param {{platform:string, chatId:string, userId:string, data:string}} payload
   */
  async function handleCallback(payload) {
    const { platform, chatId, userId } = payload ?? {};
    const reply = (text) => cards.sendText({ platform, chatId }, text);

    if (im?.map?.isAllowed?.(platform, userId) !== true) {
      return reply(`⛔ 无权限：切换会话需要已授权用户（当前 ${platform}:${userId} 未授权）。`);
    }

    const parts = String(payload?.data ?? '').split(':');
    if (parts[0] !== SESSION_SWITCH_ACTION) return;
    const sessionId = parts.slice(1, -1).join(':');
    if (!sessionId) {
      return reply('ℹ️ 无效的会话切换按钮。');
    }

    // 卡片回调本身不带 chatType；渠道会把入站学到的类型一并传回。
    // 未知类型按群聊处理（fail closed）：私聊授权用户不受管理员限制，群聊必须管理员。
    const chatType = payload?.chatType === 'private' ? 'private' : 'group';
    if (chatType === 'group' && im.map.isAdmin?.(platform, userId) !== true) {
      return reply('⛔ 群聊切换会话需要管理员权限。');
    }
    const msg = {
      platform,
      chatId,
      userId,
      chatType,
    };

    try {
      await state.withQueue(`${platform}:${chatId}`, async () => {
        // 排队期间可能已有别的切换完成：以拿到队列时的绑定为准。
        const binding = im.map.get?.(platform, chatId) ?? null;
        const cwd = await resolveSessionCwd(ctx, sessionId);
        if (!cwd) {
          await reply('❌ 找不到该会话所在的工作区（会话可能已删除）。未做任何切换。');
          return;
        }
        if (binding?.sessionId === sessionId) {
          nav?.enqueueNav?.({
            seq: state.nextSeq(),
            platform,
            chatId,
            workspacePath: cwd,
            sessionId,
            title: '',
          });
          await reply('🧭 当前聊天已绑定该会话，已通知桌面应用打开它。');
          return;
        }

        await reply('⏳ 正在切换到该会话…');
        const result = await switcher.switchToWorkspace(msg, cwd, { mode: 'adopt-id', sessionId });
        if (!result?.ok) {
          await cards.sendResultCard(msg, result ?? { ok: false, error: '切换失败（未知原因）' }, {});
        } else if (result.already) {
          await cards.sendResultCard(msg, result, {});
        }
        // 正常成功的结果卡由 switchToWorkspace 自己发送。
      });
    } catch (e) {
      log(`[feishu-pilot] switch session callback failed: ${e?.message}`);
      await cards.sendText(msg, `❌ 处理失败：${e?.message ?? e}`).catch(() => {});
    }
  }

  return { handleCallback };
}
