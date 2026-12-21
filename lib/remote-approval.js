// lib/remote-approval.js —— 非绑定（GUI/桌面）会话的飞书审批 answerer（approval/request 瀑布）。
// 绑定会话恒 next() 交核心 ApprovalManager；非绑定会话本模块认领：GUI 与飞书同时发起、竞速，先处理者生效，后处理端一律失效。
// 无人响应 → unavailable（fail-closed）；留痕：状态目录 approvals-global.log（JSONL）。

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';

import { resolveSessionInfo } from './session-info.js';
import { argsSummary } from './core/renderer.js';
import { replaceRequestSignal } from './abort-link.js';

const DEFAULT_APPROVAL = Object.freeze({
  enabled: true,
  mode: 'feishu', // 'feishu'（双端同时，默认）| 'gui-first'（仅 GUI，不发飞书卡）| 'off'（同 gui-first）
  timeoutSec: 300, // 飞书卡有效窗口 → 仅飞书侧失效，结果以 GUI 最终结算为准
  targetChatId: '',
});

const RECENT_WINDOW_MS = 30 * 60_000; // 失效/已被响应提示窗口
const DELEGATE = Symbol('delegate'); // 飞书超时 ⇒ 以 chain（GUI）最终结果为准
const CHAIN_WON = Symbol('chain-won'); // GUI 先处理 ⇒ 飞书卡失效
const ABORT = Symbol('abort'); // signal abort / 插件卸载

/**
 * @param {any} ctx
 * @param {{im:any, lark?:any, config?:object, ovrRef?:{current?:object|null}, log?:(...a:any[])=>void,
 *          stateDir?:string, registry?:{records:Map, recent:Map}}} deps
 *        registry = 进程内共享审批登记（热重载/多实例时，任一副本都能处理另一副本发出的卡片）。
 */
export function createRemoteApproval(ctx, deps) {
  const { im, lark, ovrRef, log = () => {} } = deps;
  const cfgBase = { ...DEFAULT_APPROVAL, ...(deps.config?.remoteApproval ?? {}) };
  const liveCfg = () => ({ ...cfgBase, ...(ovrRef?.current?.remoteApproval ?? {}) });

  const registry = deps.registry;
  const sharedRegistry = !!registry;
  /** 本实例创建的记录归属；共享登记下 dispose 只清理自己的记录。 */
  const owner = Symbol('dsh-feishu-pilot.remote-approval-owner');
  /** id → {id, settle, done, timer, abortHandler, toolName, sessionId, createdAt, invalidated} */
  const records = registry?.records ?? new Map();
  /** id → {ts, invalidatedBy}（失效/已被响应提示用，有界清理） */
  const recent = registry?.recent ?? new Map();

  const logLine = (line) => {
    if (!deps.stateDir) return;
    const p = join(deps.stateDir, 'approvals-global.log');
    void mkdir(dirname(p), { recursive: true })
      .then(() => appendFile(p, JSON.stringify(line) + '\n', 'utf8'))
      .catch(() => {}); // 留痕失败不影响审批主流程
  };

  /** 运行时探针：注册/调用/委派/认领/推送/结算全阶段留痕，独立于留痕主流程。 */
  const dbgLine = (line) => {
    if (!deps.stateDir) return;
    const p = join(deps.stateDir, 'approvals-debug.log');
    void mkdir(dirname(p), { recursive: true })
      .then(() => appendFile(p, `[${new Date().toISOString()}] ` + JSON.stringify(line) + '\n', 'utf8'))
      .catch(() => {});
  };

  /** 诊断辅助：渠道状态快照（渠道缺失时定位用）。 */
  const safeChannels = () => {
    try {
      const st = im?.channelsStatus?.();
      return Array.isArray(st)
        ? st.map((c) => ({ platform: c?.platform, connected: c?.status?.connected }))
        : (st ?? null);
    } catch {
      return 'unavailable';
    }
  };

  /** 目标聊天：显式配置 → 当前 bot 记住的私聊 → null（无目标 ⇒ 委派，不发飞书）。 */
  const resolveTarget = (cfg) => {
    if (cfg.targetChatId) return String(cfg.targetChatId);
    const remembered = im?.map?.notifyChatId;
    return typeof remembered === 'string' && remembered ? remembered : null;
  };

  const platformOf = () => {
    try {
      if (im?.getChannel?.('feishu')) return 'feishu';
      const st = im?.channelsStatus?.();
      return st?.[0]?.platform ?? 'feishu';
    } catch {
      return 'feishu';
    }
  };

  /** 向目标聊天推一条提示文本（失效/回执），失败静默。 */
  const pushNote = (platform, target, text) => {
    try {
      return im.push(platform, target, { text }).catch(() => {});
    } catch {
      return undefined;
    }
  };

  /** 把原审批卡改为终态（去掉按钮），避免失效后仍可点击。
   *  所有分支都写 approvals-debug.log（patch-skipped / patch-ok / patch-failed），
   *  否则「卡片没变」只能靠猜：2.1.0 真机曾出现 patch 静默失败、卡片保持可点。 */
  const markCardTerminal = async (rec, title, body, source = 'GUI') => {
    const skip = !rec?.messageId ? 'no-messageId'
      : !lark?.available ? 'lark-unavailable'
        : typeof lark.patchCard !== 'function' ? 'no-patchCard' : null;
    if (skip) {
      dbgLine({ ev: 'patch-skipped', id: rec?.id, why: skip, source });
      return false;
    }
    try {
      await lark.patchCard(rec.messageId, {
        config: { wide_screen_mode: true, update_multi: true },
        header: { title: { tag: 'plain_text', content: title }, template: 'grey' },
        elements: [{
          tag: 'div',
          text: { tag: 'lark_md', content: body },
        }],
      });
      dbgLine({ ev: 'patch-ok', id: rec.id, source, messageId: rec.messageId });
      return true;
    } catch (e) {
      dbgLine({
        ev: 'patch-failed', id: rec.id, source, messageId: rec.messageId,
        err: String(e?.message ?? e), code: e?.code ?? null, status: e?.response?.status ?? null,
      });
      log(`[feishu-pilot] approval card patch failed (#${rec.id}): ${e?.message ?? e}`);
      return false;
    }
  };

  const handledCopy = (rec, label, source = 'gui', actor = '') => {
    const icon = label === '批准' ? '✅' : label === '拒绝' ? '❌' : '⚠️';
    const at = source === 'feishu' ? '飞书端' : ' DSH 端';
    const who = source === 'feishu' && actor ? `已由 ${actor} 在${at}` : `已在${at}`;
    const tail = label === '批准' ? '，任务继续执行。' : '。';
    return {
      title: `${icon} 审批已${label}`,
      body: `#${rec.id} ${who}${label}${tail}`,
    };
  };

  const markCardHandled = async (rec, label, source = 'gui', actor = '') => {
    const copy = handledCopy(rec, label, source, actor);
    return markCardTerminal(rec, copy.title, copy.body, source);
  };

  const markCardExpired = async (rec) => markCardTerminal(
    rec,
    '⏰ 审批已超时',
    `#${rec.id} 超时未响应，请在 GUI 处理；任务仍在等待。`,
    'timeout',
  );

  /** 终态卡片更新：等待仍在进行的发卡落定；没发出卡则不动。不阻塞审批结果返回。 */
  const finalizeCard = async (r) => {
    await r.pushSettled;
    if (r.cardFinalized) return;
    r.cardFinalized = true;
    if (!r.messageId) return;
    const meta = r.finalMeta ?? { kind: 'handled', label: '处理', source: 'gui' };
    if (meta.kind === 'expired') {
      const patched = await markCardExpired(r);
      if (!patched) {
        await pushNote(r.platform, r.target, `⏰ 审批 #${r.id} 已超时，请在 GUI 处理。`);
      }
      return;
    }
    if (meta.kind === 'cancelled') {
      // 取消结果优先写进原卡；patch 失败才补一条文字。
      const label = meta.label ?? '取消';
      const title = `⚠️ 审批已${label}`;
      const body = `#${r.id} 已${label}（会话中断或请求结束）。`;
      const patched = await markCardTerminal(
        r,
        title,
        body,
        'abort',
      );
      if (!patched) await pushNote(r.platform, r.target, `${title} · ${body}`);
      return;
    }
    const label = meta.label ?? '处理';
    const source = meta.source ?? 'gui';
    const copy = handledCopy(r, label, source, meta.actor);
    const patched = await markCardHandled(r, label, source, meta.actor);
    if (!patched) {
      await pushNote(r.platform, r.target, `${copy.title} · ${copy.body}`);
    }
  };

  /**
   * 认领一个非绑定会话的审批请求：GUI 与飞书同时发起，先处理者生效。
   * 返回 waterfall outcome。
   */
  async function answer(req, next) {
    const cfg = liveCfg();
    const sessionId = req?.agent?.id;
    const requestSignal = req?.signal;
    dbgLine({ ev: 'called', session: sessionId, tool: req?.toolName ?? '', cfg: { enabled: cfg.enabled, mode: cfg.mode } });
    if (!cfg.enabled || cfg.mode === 'off' || cfg.mode === 'gui-first') {
      dbgLine({ ev: 'delegated', why: 'gui-only-mode', session: sessionId, mode: cfg.mode });
      return next(); // 仅 GUI
    }
    let bound = false;
    try {
      bound = !!(im?.map?.bySessionId?.(sessionId));
    } catch { /* 无 im 面 */ }
    if (bound) {
      dbgLine({ ev: 'delegated', why: 'bound', session: sessionId });
      return next(); // 核心 ApprovalManager 负责
    }
    const platform = platformOf();
    if (!im?.push || !im?.getChannel?.(platform)) {
      dbgLine({ ev: 'delegated', why: 'channel-missing', session: sessionId, platform, hasPush: !!im?.push, hasGetChannel: typeof im?.getChannel, channels: safeChannels() });
      return next(); // 渠道不可用 ⇒ 仅 GUI
    }
    const target = resolveTarget(cfg);
    if (!target) {
      dbgLine({ ev: 'delegated', why: 'no-target', session: sessionId });
      return next();
    }

    const id = randomUUID().replace(/-/g, '').slice(0, 12);
    const rec = {
      id,
      owner,
      done: false,
      timer: null,
      abortHandler: null,
      toolName: req?.toolName ?? '',
      sessionId: sessionId ?? '',
      createdAt: Date.now(),
      messageId: '', // 推送成功后记录：回调校验「点的是不是这张卡」（防转发卡越权）
      platform,
      target,
      invalidated: null, // null | 'gui' | 'timeout' | 'cancelled'
      settle: null,
      /** 发卡 Promise：终态卡片更新等它落定，避免卡片/回调竞态 */
      pushSettled: Promise.resolve(),
      finalMeta: null,
      cardFinalized: false,
      /** 终态卡片更新器：跨实例处理时由实际响应方（持有可用 lark 客户端）覆写 */
      finalize: finalizeCard,
    };
    records.set(id, rec);
    dbgLine({ ev: 'claiming', id, session: sessionId, platform, target, tool: rec.toolName });

    const settle = (v) => {
      if (rec.done) return;
      rec.done = true;
      if (rec.timer) clearTimeout(rec.timer);
      if (rec.abortHandler) req?.signal?.removeEventListener?.('abort', rec.abortHandler);
      rec.abortHandler = null;
      records.delete(id);
      recent.set(id, { ts: Date.now(), invalidatedBy: rec.invalidated, outcome: typeof v === 'string' ? v : null });
      pruneRecent();
      dbgLine({ ev: 'settled', id, outcome: String(v), ageMs: Date.now() - rec.createdAt });
      rec._resolve?.(v);
      // 终态卡片异步更新：不阻塞审批结果返回
      if (rec.finalMeta) void rec.finalize?.(rec);
    };
    rec.settle = settle;
    rec._resolve = null;

    const waitPromise = new Promise((resolve) => {
      rec._resolve = resolve;
    });

    const timeoutSec = Math.max(0.1, Number(cfg.timeoutSec) || 300);

    // 超时从请求到达时开始计时，不依赖飞书卡片推送是否完成
    rec.timer = setTimeout(() => {
      if (rec.done) return;
      rec.invalidated = 'timeout';
      rec.finalMeta = { kind: 'expired' };
      settle(DELEGATE);
    }, timeoutSec * 1000);
    if (typeof rec.timer.unref === 'function') rec.timer.unref();

    if (requestSignal) {
      if (requestSignal.aborted) {
        rec.invalidated = 'cancelled';
        rec.finalMeta = { kind: 'cancelled', label: '取消' };
        settle(ABORT);
      } else {
        rec.abortHandler = () => {
          rec.invalidated = 'cancelled';
          rec.finalMeta = { kind: 'cancelled', label: '取消' };
          settle(ABORT);
        };
        requestSignal.addEventListener('abort', rec.abortHandler, { once: true });
      }
    }

    // 双端同时发起：立即 next()（GUI answerer 展示并等待），发卡与其并行竞速。
    // 注意：waterfall 的 next() 可能返回非 Promise 同步值 ⇒ 一律 Promise.resolve 包裹。
    const downstream = replaceRequestSignal(req);
    let chainP;
    try {
      chainP = Promise.resolve(next());
    } catch (e) {
      chainP = Promise.reject(e);
    }
    let chainVal = undefined;
    let chainErr = null;
    const chainSettledP = new Promise((res) => {
      chainP.then((v) => { chainVal = v; res(); }, (e) => { chainErr = e; res(); });
    });
    void (async () => {
      await chainSettledP;
      if (chainErr || chainVal === 'unavailable') return; // 无下游应答者 ⇒ 飞书继续有效
      if (rec.done) return; // 飞书已先胜
      rec.invalidated = 'gui';
      dbgLine({ ev: 'invalidated-by-gui', id, guiOutcome: chainVal });
      rec.finalMeta = {
        kind: 'handled',
        label: chainVal === 'allowed-once' ? '批准' : '拒绝',
        source: 'gui',
      };
      settle(CHAIN_WON);
    })();

    // 发卡：与 GUI/超时并行；推送失败 ⇒ 飞书侧不可用，以 GUI 结果为准
    rec.pushSettled = (async () => {
      try {
        const reason = req?.displayReason?.zh ?? req?.displayReason?.en ?? req?.reason ?? '';
        const info = await resolveSessionInfo(ctx, sessionId);
        if (rec.done) return; // GUI/取消/超时已先决定：不再发一张过期卡
        const title = info.title;
        const snap = req?.callId ? callSnapshots.get(req.callId) : null;
        const text = [
          `#${id} · 会话 ${title}`,
          ...(info.workspace ? [`工作区：${info.workspace}`] : []),
          `工具：${req?.toolName ?? 'unknown'}`,
          ...(snap?.args ? [`参数：${snap.args}`] : []),
          ...(reason ? [String(reason).slice(0, 300)] : []),
          `（GUI 与飞书同时受理，任一端先处理即生效；${timeoutSec}s 内飞书未响应则仅 GUI 有效）`,
        ].join('\n');
        rec.text = text;
        dbgLine({ ev: 'pushing', id, platform: rec.platform, target: rec.target });
        const pushed = await im.push(platformOf(), target, {
          text,
          title: '🔐 审批请求',
          buttons: [
            { id: `gapp:${id}:yes`, label: '✅ 批准', style: 'primary' },
            { id: `gapp:${id}:no`, label: '❌ 拒绝', style: 'danger' },
          ],
        });
        if (pushed && typeof pushed === 'object') rec.messageId = String(pushed.messageId ?? '');
        dbgLine({ ev: 'pushed', id, platform: rec.platform, target: rec.target, messageId: rec.messageId });
      } catch (e) {
        dbgLine({ ev: 'push-failed', id, err: String(e?.message ?? e), channels: safeChannels() });
        if (!rec.done) {
          log(`[feishu-pilot] remote approval card push failed — delegating: ${e?.message}`);
          settle(DELEGATE); // 发卡失败 ⇒ 仅 GUI
        }
      }
    })();

    const outcome = await waitPromise;
    if (outcome === ABORT) {
      downstream?.abort(new Error('审批已取消'));
      downstream?.dispose();
      return 'cancelled';
    }
    if (outcome === CHAIN_WON) {
      downstream?.abort(new Error('审批已在 DSH 端处理'));
      downstream?.dispose();
      return chainVal; // GUI 先处理 ⇒ 回传 GUI 结果
    }
    if (outcome === DELEGATE) {
      dbgLine({ ev: 'feishu-timeout', id });
      await chainSettledP; // 飞书侧失效；结果以 GUI 最终结算为准
      downstream?.abort(new Error('审批已处理'));
      downstream?.dispose();
      if (chainErr) throw chainErr;
      return chainVal; // 'unavailable'（GUI 也未答）或 GUI 迟到的结果
    }
    // 飞书胜出：按钮回调侧已写审计 + 发回执 ⇒ 此处直接回传结果
    downstream?.abort(new Error('已在飞书端处理'));
    downstream?.dispose();
    return outcome;
  }

  function pruneRecent() {
    const now = Date.now();
    for (const [k, v] of recent) if (now - v.ts > RECENT_WINDOW_MS) recent.delete(k);
  }

  /**
   * 飞书按钮回调（bridge.js 路由 gapp:* 到此处）。
   * data = 'gapp:<id>:yes|no'；身份校验：点击者必须 ∈ allowlist。
   * @param {{platform:string, chatId:string, userId:string, userName?:string, data:string}} p
   */
  async function onCallback(p) {
    const parts = String(p?.data ?? '').split(':');
    if (parts[0] !== 'gapp' || parts.length < 3) return;
    const [, id, answer] = parts;
    const reply = (t) => pushNote(p.platform, p.chatId, t);
    const rec = records.get(id);
    if (!rec) {
      const meta = recent.get(id);
      if (meta?.invalidatedBy === 'gui') {
        const label = meta.outcome === 'allowed-once' ? '批准' : meta.outcome === 'rejected' ? '拒绝' : '处理';
        return reply(`ℹ️ 审批 #${id} 已在 GUI 端处理（已${label}）。`);
      }
      if (meta?.invalidatedBy === 'timeout') {
        return reply(`⏰ 审批 #${id} 已超时，请在 GUI 处理。`);
      }
      if (meta?.invalidatedBy === 'cancelled') {
        return reply(`ℹ️ 审批 #${id} 已取消。`);
      }
      const r = meta ? 'ignored' : 'not-found';
      return reply(r === 'ignored' ? `ℹ️ 审批 #${id} 已被响应或已结束。` : `ℹ️ 审批 #${id} 不存在或已结束。`);
    }
    let allowed = false;
    try {
      allowed = im.map.isAllowed(p.platform, p.userId);
    } catch { /* 无 */ }
    if (!allowed) {
      return reply(`⛔ 无权限：审批需要飞书可信用户身份（当前 ${p.platform}:${p.userId} 未授权）。`);
    }
    // 卡片消息 id 校验：点击的必须是当初推出去的那张卡（转发/旧卡一律拒绝）
    if (rec.messageId && p.messageId && rec.messageId !== p.messageId) {
      return reply(`⛔ 请在原聊天中操作该审批（这张卡片已被转发或不是审批目标）。`);
    }
    if (answer !== 'yes' && answer !== 'no') {
      return reply(`ℹ️ 无法识别的响应：${answer}`);
    }
    const who = p.userName || p.userId;
    const label = answer === 'yes' ? '批准' : '拒绝';
    // 共享登记下由响应方实例更新卡片（其 lark 客户端可能是唯一可用的）
    rec.finalize = finalizeCard;
    rec.finalMeta = { kind: 'handled', label, source: 'feishu', actor: who };
    rec.settle(answer === 'yes' ? 'allowed-once' : 'rejected');
    // 原卡片终态更新由 settle → finalizeCard 异步完成，patch 失败也会补发说明。
    logLine({
      id,
      responder: `${p.platform}:${p.userId}${p.userName ? ` (${p.userName})` : ''}`,
      answer,
      at: new Date().toISOString(),
    });
  }

  // waterfall answerer（与核心 ApprovalManager 并存）。
  // approval/request 是单决策瀑布：先注册的 answerer 认领后链即停止（base 层的 GUI
  // 转发 answerer 把请求送进界面并等待点击，不再向下）。本插件在 profile 层加载、
  // push 注册必然排在 base 之后 ⇒ 从未轮到。prepend: true 置链首取得首认领权；
  // global: true 保证对 agent 作用域派发可见（scope 谓词本身放行无标签 ctx，双保险）。
  // 未认领（绑定会话/仅 GUI 模式/渠道缺/无目标）一律 next() 交回原链 ⇒ GUI 兜底不变。
  const dAnswer = ctx.on('approval/request', (req, next) => answer(req, next), { global: true, prepend: true });

  // 工具调用参数快照：审批卡要能显示「到底批准什么」（仅内存，200 条上限）。
  // 只记录不拦截，原样 next() 交回链。
  const callSnapshots = new Map();
  const dCapture = ctx.on('tools/pre-execute', (exec, next) => {
    try {
      if (exec?.callId) {
        callSnapshots.set(exec.callId, {
          tool: exec.name,
          args: argsSummary(JSON.stringify(exec.arguments ?? {})),
          at: Date.now(),
        });
        if (callSnapshots.size > 200) callSnapshots.delete(callSnapshots.keys().next().value);
      }
    } catch { /* 快照失败不影响审批 */ }
    return next();
  }, { global: true, prepend: true });

  // 运行时探针：观察每次派发并快照共享链状态（internal/dispatch 不带 carrier
  // ⇒ 无 scope 过滤 ⇒ 所有监听者可见）。
  const dObserve = ctx.on('internal/dispatch', (mode, name, _args, thisArg) => {
    if (name !== 'approval/request') return;
    let verdict = 'no-carrier';
    try {
      const f = thisArg && thisArg[Symbol.for('cordis.filter')];
      if (typeof f === 'function') verdict = f.call(thisArg, ctx) ? 'my-ctx-ADMITTED' : 'my-ctx-FILTERED-OUT';
      else verdict = 'carrier-without-filter-fn';
    } catch (e) {
      verdict = 'filter-threw:' + String(e?.message ?? e);
    }
    let hooksLen = 'err';
    try {
      const h = ctx.events?._hooks?.['approval/request'];
      hooksLen = Array.isArray(h) ? h.length : 'no-array';
    } catch { /* 忽略 */ }
    dbgLine({ ev: 'dispatch-seen', mode, verdict, myHooksLen: hooksLen });
  });

  let answererHooks = 'err';
  try {
    const h = ctx.events?._hooks?.['approval/request'];
    answererHooks = Array.isArray(h) ? h.map((x) => ({ global: !!x.global, hasCallback: typeof x.callback === 'function' })) : 'no-array';
  } catch { /* 忽略 */ }
  dbgLine({
    ev: 'registered',
    platform: platformOf(),
    channelFeishu: !!im?.getChannel?.('feishu'),
    hasPush: !!im?.push,
    channels: safeChannels(),
    cfg: liveCfg(),
    typeofDAnswer: typeof dAnswer,
    answererHooks,
  });

  return {
    onCallback,
    pending: () => records.size,
    liveCfg,
    dispose() {
      dAnswer?.();
      dObserve?.();
      dCapture?.();
      callSnapshots.clear();
      for (const rec of [...records.values()]) {
        if (rec.owner !== owner) continue;
        try {
          rec.invalidated = 'cancelled';
          rec.finalMeta = { kind: 'cancelled', label: '取消' };
          rec.settle?.(ABORT);
        } catch { /* 已定 */ }
      }
      if (!sharedRegistry) {
        records.clear();
        recent.clear();
      }
    },
  };
}

export { DEFAULT_APPROVAL };
