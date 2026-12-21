// lib/core/approvals.js —— 绑定会话的审批管理（插件内部）。
//
// 两段式接线：
//  1. tools/pre-execute 门：按风险规则对「IM 绑定会话」的工具调用返回 {kind:'ask'}
//     （风险 < medium 一律放行——防审批疲劳）。同时捕获 callId→参数摘要供卡片展示。
//  2. approval/request answerer：把宿主审批 seam 路由到 IM——推送审批卡片
//     （按钮 approve:<id>:yes|no，/approve 文本降级），首个响应者生效。
//  非绑定会话 ⇒ next() 委派（GUI 兜底 / 插件 remote-approval 卡片）。
//
// 超时语义（可恢复拒绝）：timeoutSec 内无人响应 → 「任务被阻塞」提醒 + pending；
// 可稍后点按钮或 /approve 恢复；pendingMaxSec 仍无人响应 → 失败关闭（rejected）。
//
// 钩子必须 {global:true, prepend:true}：接管（/ws）的 GUI 会话，其审批/工具派发
// 发生在会话自己的 fiber 上，非全局 hook 不可见；prepend 保证排在宿主 GUI 兜底
// answerer 之前（与 remote-approval/remote-question 同一 fiber 规则）。
//
// 审批记录：storeDir/approvals.log（追加式 JSON 行）。

import { randomUUID } from 'node:crypto';
import { argsSummary } from './renderer.js';
import { clipPromptText, promptFromEvent, resolveSessionInfo } from '../session-info.js';
import { replaceRequestSignal } from '../abort-link.js';

// ── 风险规则（顺序敏感：先匹配先生效） ──────────────────────────────────────
// 默认规则贴合真实工作流：npm install / rm -rf node_modules 等常规操作 = low，
// 不触发审批——避免「审批疲劳 → 用户关掉审批 → 反而更不安全」。
//
// 注意：规则的 tool 字段用 'tool-bash' 表达「命令类工具」，实际工具名随运行时变化
// （Windows 是 `pwsh`、类 Unix 可能是 `bash`/`shell`）。匹配时按别名组归一，
// 否则 Windows 上所有命令规则都会失效（0.11.1 真机发现）。

/** 命令类工具别名（规则里统一写 tool-bash）。 */
const COMMAND_TOOLS = new Set(['tool-bash', 'bash', 'pwsh', 'powershell', 'shell', 'exec', 'terminal']);

export function defaultRiskRules() {
  return [
    // ── 低风险（常规开发操作，永不审批；必须先于同名高危规则匹配）──
    { tool: 'tool-bash', args: 'rm\\s+-rf\\s+[^|;&]*node_modules', risk: 'low' },
    { tool: 'tool-bash', args: '(Remove-Item|rm)\\s+[^\\n]*node_modules', risk: 'low' },
    { tool: 'tool-bash', args: '(npm|pnpm|yarn|bun)\\s+(install|ci|add|remove|update)', risk: 'low' },
    { tool: 'tool-bash', args: 'pip\\s+(install|uninstall)', risk: 'low' },
    { tool: 'tool-bash', args: 'git\\s+(pull|clone|fetch|checkout|merge)|git\\s+push\\s+(?!-f\\b|--force\\b)', risk: 'low' },

    // ── 高风险 ──
    { tool: 'tool-bash', args: 'rm\\s+-rf\\s+[~/]|rm\\s+-rf\\s+\\*', risk: 'high' },
    { tool: 'tool-bash', args: 'rm\\s+-rf\\s+/(etc|usr|var|boot|home)', risk: 'high' },
    { tool: 'tool-bash', args: '(mkfs|fdisk|dd\\s+if=)', risk: 'high' },
    { tool: 'tool-bash', args: 'curl.*\\|\\s*(ba)?sh|wget.*\\|\\s*(ba)?sh', risk: 'high' },
    { tool: 'tool-bash', args: 'chmod\\s+-R\\s+777', risk: 'high' },
    { tool: 'tool-bash', args: '\\bsudo\\s+(rm\\s+-rf|shutdown|reboot|poweroff)', risk: 'high' },
    { tool: 'tool-bash', args: '(Format-Volume|Clear-Disk|Initialize-Disk)', risk: 'high' },
    { tool: 'tool-bash', args: '(Clear-RecycleBin)', risk: 'medium' },

    // ── 中风险（需要人确认）──
    { tool: 'tool-bash', args: '\\brm\\s+-rf\\b', risk: 'medium' },
    { tool: 'tool-bash', args: 'Remove-Item\\s+[^\\n]*(?:-Recurse[^\\n]*-Force|-Force[^\\n]*-Recurse)', risk: 'medium' },
    { tool: 'tool-bash', args: '\\b(del|erase)\\s+[^\\n]*(?:/s|/q)', risk: 'medium' },
    { tool: 'tool-bash', args: 'git\\s+push\\s+.*(--force|-f\\b)', risk: 'medium' },
    { tool: 'tool-bash', args: '\\bsudo\\b', risk: 'medium' },
    { tool: 'tool-bash', args: 'kill\\s+-9', risk: 'medium' },
    { tool: 'tool-bash', args: 'Stop-Process\\s+[^\\n]*-Force', risk: 'medium' },
    { tool: 'tool-bash', args: '(Stop-Computer|Restart-Computer|shutdown|reboot|poweroff)', risk: 'medium' },
    // 历史规则：这些工具名在现运行时不存在，保留但不生效（避免误伤正常编辑）
    { tool: 'tool-fs', args: 'remove', risk: 'medium' },
    { tool: 'tool-str-replace-editor', args: '', risk: 'medium' },
  ];
}

function riskAtLeast(a, b) {
  const rank = { none: 0, low: 1, medium: 2, high: 3 };
  return rank[a] >= rank[b];
}

/** 规则 tool 与实际工具名是否匹配（命令类工具按别名归一）。 */
function toolMatches(ruleTool, tool) {
  if (ruleTool === tool) return true;
  return ruleTool === 'tool-bash' && COMMAND_TOOLS.has(String(tool));
}

function evaluateRisk(tool, argsJson, rules) {
  const haystack = argsJson ?? '';
  for (const rule of rules) {
    if (!toolMatches(rule.tool, tool)) continue;
    if (rule.args) {
      let re;
      try {
        re = new RegExp(rule.args, 'i');
      } catch {
        continue;
      }
      if (!re.test(haystack)) continue;
    }
    return rule.risk;
  }
  return 'low';
}

// ── 审批管理器 ───────────────────────────────────────────────────────────────

export class ApprovalManager {
  /**
   * @param {Object} deps
   * @param {import('@deepseek-ai/cordis').Context} deps.ctx
   * @param {import('./session-map.js').SessionMap} deps.map
   * @param {(chat: {platform:string, chatId:string}, out: object) => Promise<any>} deps.send
   * @param {(line: object) => void} deps.logLine
   * @param {{records: Map, recent: Map}} [deps.registry] 进程内共享登记（热重载多实例时复用）
   */
  constructor({ ctx, map, send, logLine, registry = null }) {
    this.ctx = ctx;
    this.map = map;
    this.send = send;
    this.logLine = logLine;
    /** 本实例创建的记录归属；共享登记下 dispose 只清理自己的记录。 */
    this.owner = Symbol('dsh-feishu-pilot.approval-owner');
    this._sharedRegistry = !!registry;
    /** approvalId → record */
    this.records = registry?.records ?? new Map();
    /** callId → {tool, risk, args, at}（pre-execute 捕获，卡片渲染用） */
    this.callArgs = new Map();
    /** 最近已决记录（供「已被响应」提示） */
    this.recentDecisions = registry?.recent ?? new Map();
    /** sessionId → 本轮用户问题（卡片展示用；每轮 turn/start 重置） */
    this.prompts = new Map();
    this.timeoutSec = 300;
    this.pendingMaxSec = 3600;
    /** true = 仅 GUI（设置页「仅 GUI」）：不推飞书卡，直接交回 GUI answerer。 */
    this.guiOnly = false;
    this.riskRules = defaultRiskRules();
    this._dispose = [];
    /** 插件入口注入的卡片更新函数（lark 客户端就绪后）：(messageId, card) => Promise<void> */
    this.patchCard = null;
  }

  /** 挂接 tools/pre-execute 门 + approval/request answerer（global+prepend，见头注）。 */
  mount() {
    this._dispose.push(this.ctx.on('tools/pre-execute', (exec, next) => this.gate(exec, next), { global: true, prepend: true }));
    this._dispose.push(this.ctx.on('approval/request', (req, next) => this.answer(req, next), { global: true, prepend: true }));
    this._dispose.push(this.ctx.on('session/event', (session, event) => {
      const sid = session?.id;
      if (!sid) return;
      const remember = (prompt) => {
        if (!this.prompts.has(sid) && this.prompts.size >= 200) {
          this.prompts.delete(this.prompts.keys().next().value);
        }
        this.prompts.set(sid, prompt);
      };
      if (event?.type === 'turn/start') remember('');
      else if (event?.type === 'user/message' && !this.prompts.get(sid)) {
        const prompt = clipPromptText(promptFromEvent(event));
        if (prompt) remember(prompt);
      }
    }));
  }

  dispose() {
    for (const d of this._dispose) d();
    this._dispose = [];
    for (const rec of [...this.records.values()]) {
      if (rec.owner !== this.owner) continue;
      clearTimeout(rec.timeoutTimer);
      clearTimeout(rec.pendingTimer);
      rec.resolve('cancelled');
    }
    if (!this._sharedRegistry) this.records.clear();
  }

  /** 风险门只对 IM 绑定会话生效；其余会话交给其他策略（Web UI 等），不双弹窗。 */
  gate(exec, next) {
    const agent = exec.agent;
    const binding = agent ? this.map.bySessionId(agent.id) : null;
    if (!binding) return next();
    const argsJson = JSON.stringify(exec.arguments ?? {});
    const risk = evaluateRisk(exec.name, argsJson, this.riskRules);
    // 阈值以下直接放行；常规操作（low）永不触发审批
    if (!riskAtLeast(risk, 'medium')) return next();
    const callId = exec.callId;
    if (callId) {
      this.callArgs.set(callId, { tool: exec.name, risk, args: argsSummary(argsJson), at: Date.now() });
      if (this.callArgs.size > 200) {
        const oldest = this.callArgs.keys().next().value;
        this.callArgs.delete(oldest);
      }
    }
    const reason = `工具 "${exec.name}" 被判定为 ${risk} 风险（IM 远程审批，默认拒绝）`;
    return { kind: 'ask', reason };
  }

  /** approval/request answerer：只应答 IM 绑定会话的请求，否则 next() 委托。 */
  answer(req, next) {
    const binding = this.map.bySessionId(req.agent.id);
    if (!binding) return next();
    return this.prompt(req, binding, next);
  }

  /** 推送审批卡片并等待响应（GUI 与飞书双端竞速，先处理者生效）。 */
  async prompt(req, binding, next = () => 'unavailable') {
    const requestSignal = req?.signal;
    // 仅 GUI：不推飞书卡，直接交回 GUI answerer（否则绑定会话会在飞书弹卡）
    if (this.guiOnly) {
      try {
        return await next();
      } catch {
        return 'unavailable';
      }
    }
    const approvalId = randomUUID().slice(0, 8);
    const callInfo = req.callId ? this.callArgs.get(req.callId) : null;
    const risk = callInfo?.risk ?? 'medium';
    const record = {
      id: approvalId,
      owner: this.owner,
      req,
      binding,
      toolName: req.toolName,
      args: callInfo?.args ?? '',
      risk,
      reason: req.reason ?? '',
      createdAt: Date.now(),
      messageId: '', // 推送成功后记录：回调校验「点的是不是这张卡」（防转发卡越权）
      state: 'waiting', // waiting → pending（超时后飞书侧失效）→ decided
      feishuExpired: false, // true = 飞书卡已失效，仅 GUI / /approve 可继续
      responder: null,
      resolve: null,
      timeoutTimer: null,
      pendingTimer: null,
      /** 发卡 Promise：终态卡片更新等它落定，避免卡片/回调竞态 */
      pushSettled: Promise.resolve(),
      abortHandler: null,
      cardFinalized: false,
      /** 单条审批的卡片更新串行队列：超时失效与最终处理不会因网络完成顺序互相覆盖 */
      cardOps: Promise.resolve(),
      /** 终态卡片更新器：跨实例处理时由实际响应方（持有可用 lark 客户端）覆写 */
      finalize: (meta) => this.finalizeCard(record, meta),
    };
    let finalMeta = null;
    const outcome = new Promise((resolve) => {
      record.resolve = (value, meta = null) => {
        if (record.state === 'decided') return;
        record.state = 'decided';
        if (meta) finalMeta = meta;
        clearTimeout(record.timeoutTimer);
        clearTimeout(record.pendingTimer);
        record.timeoutTimer = null;
        record.pendingTimer = null;
        if (record.abortHandler) {
          try { requestSignal?.removeEventListener?.('abort', record.abortHandler); } catch { /* 无 */ }
          record.abortHandler = null;
        }
        this.logLine({
          ts: new Date().toISOString(),
          approvalId,
          agent: binding.sessionId,
          tool: req.toolName,
          args: record.args,
          requester: `${binding.platform}:${binding.chatId}`,
          responder: record.responder,
          outcome: value,
          durationMs: Date.now() - record.createdAt,
        });
        this.records.delete(approvalId);
        this.recentDecisions.set(approvalId, { outcome: value, at: Date.now(), responder: record.responder });
        if (this.recentDecisions.size > 100) {
          const oldest = this.recentDecisions.keys().next().value;
          this.recentDecisions.delete(oldest);
        }
        resolve(value);
        // 终态卡片异步更新：不阻塞审批结果返回，兼容卡片仍在推送中的竞态
        if (finalMeta) void record.finalize?.(finalMeta);
      };
    });
    this.records.set(approvalId, record);

    // 请求在进入本 answerer 前已取消：立即结束，不再发卡/等待
    if (requestSignal?.aborted) {
      record.resolve('cancelled');
      return 'cancelled';
    }

    // 超时从请求到达时开始计时，不依赖飞书卡片推送是否完成
    record.timeoutTimer = setTimeout(() => {
      if (record.state !== 'waiting') return;
      record.state = 'pending';
      record.feishuExpired = true;
      void this.expireCard(record);
      // 再超 → 失败关闭（deny-by-default 兜底）
      record.pendingTimer = setTimeout(() => {
        if (record.state !== 'pending') return;
        record.resolve('rejected');
        void this.finalizeTimeoutRejected(record);
      }, this.pendingMaxSec * 1000);
      if (typeof record.pendingTimer.unref === 'function') record.pendingTimer.unref();
    }, this.timeoutSec * 1000);
    if (typeof record.timeoutTimer.unref === 'function') record.timeoutTimer.unref();

    // 会话取消 → cancelled
    if (requestSignal) {
      record.abortHandler = () => record.resolve('cancelled', { source: 'system', label: '取消' });
      requestSignal.addEventListener('abort', record.abortHandler, { once: true });
    }

    // 双端竞速：立即把请求交回 GUI answerer（next()），发卡与其并行，任一端先处理生效。
    // 把下游请求信号换成可主动取消的联动信号：飞书端先处理时 abort 它，
    // DSH Web 端的待审批面板会随 gateway 取消远端瀑布而关闭，不再停在旧状态。
    const downstream = replaceRequestSignal(req);
    let chain;
    try {
      chain = Promise.resolve(next());
    } catch {
      chain = Promise.resolve('unavailable');
    }
    const guiFirst = chain.then(
      (value) => ({ from: 'gui', value }),
      () => ({ from: 'gui', value: 'unavailable' }),
    );
    const feishuFirst = outcome.then((value) => ({ from: 'feishu', value }));

    // 发卡：与 GUI/超时并行；推送失败 ⇒ 飞书侧不可用，交给 GUI 结算
    record.pushSettled = (async () => {
      try {
        const meta = await resolveSessionInfo(this.ctx, binding.sessionId, req?.agent?.session);
        if (record.state === 'decided') return; // GUI/取消已先决定：不再发一张过期卡
        const prompt = this.prompts.get(binding.sessionId) ?? '';
        const sent = await this.send(
          { platform: binding.platform, chatId: binding.chatId },
          this.renderCard(record, { ...meta, prompt }),
        );
        if (sent && typeof sent === 'object') record.messageId = String(sent.messageId ?? '');
      } catch {
        // 推送失败：飞书端不可用，交回后续 answerer（GUI）兜底；都不可用则 fail closed
        record.resolve('unavailable');
      }
    })();

    const first = await Promise.race([feishuFirst, guiFirst]);
    if (first.from === 'feishu') {
      if (first.value === 'unavailable') {
        // 飞书侧不可用（发卡失败等）：以 GUI 结果为准
        const gui = await guiFirst;
        downstream?.dispose();
        return gui.value ?? 'unavailable';
      }
      downstream?.abort(new Error(first.value === 'cancelled' ? '审批已取消' : '已在飞书端处理'));
      downstream?.dispose();
      return first.value;
    }
    if (first.value === 'unavailable' || first.value === undefined || first.value === null) {
      downstream?.dispose();
      return outcome; // GUI 无客户端 / 未接手 ⇒ 继续等飞书
    }
    // GUI 先处理：作废飞书卡并回执；避免另一端再点按钮重复生效
    if (record.state !== 'decided') {
      record.responder = `gui:${first.value}`;
      const label = first.value === 'allowed-once' ? '批准'
        : first.value === 'rejected' ? '拒绝'
          : first.value === 'cancelled' ? '取消' : '处理';
      record.resolve(first.value, { source: 'gui', label });
    }
    downstream?.abort(new Error('已在 DSH 端处理'));
    downstream?.dispose();
    return first.value;
  }

  /**
   * 终态卡片异步更新：等待仍在进行的发卡落定，再按最终结果把卡片改成不可点状态。
   * 不阻塞审批结果返回。
   * @param {object} record
   * @param {{source:'gui'|'feishu'|'system', label:string}} meta
   */
  finalizeCard(record, meta) {
    return this.enqueueCardOp(record, async () => {
      await record.pushSettled;
      if (record.cardFinalized) return;
      record.cardFinalized = true;
      if (!record.messageId) return; // 卡片从未发出（推送失败/在发卡前已决定）
      if (meta.source === 'system') {
        const title = `⚠️ 审批已${meta.label}`;
        const body = `#${record.id} 已${meta.label}（会话中断或请求结束）。`;
        const patched = await this.markCardTerminal(
          record,
          title,
          body,
        );
        if (!patched) {
          await this.send({ platform: record.binding.platform, chatId: record.binding.chatId }, {
            text: `${title} · ${body}`,
          }).catch(() => {});
        }
        return;
      }
      // 卡片能更新就原地改为「已处理」（去掉按钮）；DSH 端处理且更新失败再补一条文本兜底。
      const copy = this.handledCopy(record, meta.label, meta.source, meta.actor);
      const patched = await this.markCardTerminal(record, copy.title, copy.body);
      if (!patched) {
        await this.send({ platform: record.binding.platform, chatId: record.binding.chatId }, {
          text: `${copy.title} · ${copy.body}`,
        }).catch(() => {});
      }
    });
  }

  /**
   * 超时：把原审批卡改为「已超时」（去掉按钮）；patch 失败才发文本，GUI / /approve 仍可继续。
   * @param {object} record
   */
  expireCard(record) {
    return this.enqueueCardOp(record, async () => {
      await record.pushSettled;
      if (record.state !== 'pending') return; // 等待期间已处理/取消
      const patched = await this.markCardExpired(record);
      if (!patched) {
        await this.send({ platform: record.binding.platform, chatId: record.binding.chatId }, {
          text: `⏰ 审批 #${record.id} 已超时，请在 GUI 处理；任务仍在等待（可回复 /approve ${record.id} yes｜no）。`,
        }).catch(() => {});
      }
    });
  }

  /** pending 超时后默认拒绝：尽量更新原卡为最终结果，更新失败才发文字。 */
  finalizeTimeoutRejected(record) {
    return this.enqueueCardOp(record, async () => {
      const title = '❌ 审批已拒绝';
      const body = `#${record.id} 超时未响应，已自动拒绝（可重试）。`;
      const patched = await this.markCardTerminal(record, title, body);
      if (!patched) {
        await this.send({ platform: record.binding.platform, chatId: record.binding.chatId }, {
          text: `${title} · ${body}`,
        }).catch(() => {});
      }
    });
  }

  /** 单条审批的卡片操作串行执行（前一个失败不阻塞后一个）。 */
  enqueueCardOp(record, fn) {
    const run = () => Promise.resolve().then(fn);
    const next = (record.cardOps ?? Promise.resolve()).then(run, run);
    record.cardOps = next.catch(() => {});
    return next;
  }

  /**
   * 把原审批卡改为终态（去掉按钮），避免失效卡仍可点击。
   * @param {{id:string, messageId:string}} record
   * @param {string} title
   * @param {string} body
   * @returns {Promise<boolean>} true = 已成功更新卡片
   */
  async markCardTerminal(record, title, body) {
    if (!record?.messageId || typeof this.patchCard !== 'function') return false;
    try {
      await this.patchCard(record.messageId, {
        config: { wide_screen_mode: true, update_multi: true },
        header: { title: { tag: 'plain_text', content: title }, template: 'grey' },
        elements: [{
          tag: 'div',
          text: { tag: 'lark_md', content: body },
        }],
      });
      return true;
    } catch {
      return false;
    }
  }

  /** 审批已处理的卡片文案（飞书端带处理人；GUI 端不带）。 */
  handledCopy(record, label, source = 'gui', actor = '') {
    const icon = label === '批准' ? '✅' : label === '拒绝' ? '❌' : '⚠️';
    const at = source === 'feishu' ? '飞书端' : ' DSH 端';
    const who = source === 'feishu' && actor ? `已由 ${actor} 在${at}` : `已在${at}`;
    const tail = label === '批准' ? '，任务继续执行。' : '。';
    return {
      title: `${icon} 审批已${label}`,
      body: `#${record.id} ${who}${label}${tail}`,
    };
  }

  /** 超时失效终态卡（去掉按钮）。 */
  async markCardExpired(record) {
    return this.markCardTerminal(
      record,
      '⏰ 审批已超时',
      `#${record.id} 超时未响应，请在 GUI 处理（或回复 /approve ${record.id} yes｜no）；任务仍在等待。`,
    );
  }

  renderCard(record, meta = {}) {
    const lines = [`#${record.id}`];
    if (meta.title) lines.push(`会话：${meta.title}`);
    if (meta.workspace) lines.push(`工作区：${meta.workspace}`);
    if (meta.prompt) lines.push(`问题：${meta.prompt}`);
    lines.push(`工具: ${record.toolName}`);
    if (record.args) lines.push(`参数: ${record.args}`);
    lines.push(`风险: ${record.risk}`);
    if (record.reason) lines.push(`原因: ${record.reason}`);
    lines.push(`有效期: ${this.timeoutSec}s（超时后飞书卡片失效，请在 GUI 处理）`);
    return {
      text: lines.join('\n'),
      title: '🔐 审批请求',
      template: 'blue',
      buttons: [
        { id: `approve:${record.id}:yes`, label: '✅ 批准', style: 'primary' },
        { id: `approve:${record.id}:no`, label: '❌ 拒绝', style: 'danger' },
      ],
    };
  }

  /**
   * 用户响应（按钮回调 / /approve 命令）。首个响应者生效。
   * @param {{platform:string,userId:string,userName?:string,messageId?:string}} actor
   *        messageId 仅按钮回调携带：与推送时记录的卡片 id 不一致 ⇒ 拒绝（转发卡/旧卡越权）
   * @returns {'accepted'|'rejected'|'ignored'|'not-found'|'forbidden'|'wrong-card'}
   */
  respond(approvalId, answer, { platform, userId, userName, messageId = '' }) {
    const record = this.records.get(approvalId);
    if (!record) {
      return this.recentDecisions.has(approvalId) ? 'ignored' : 'not-found';
    }
    if (!this.map.isAllowed(platform, userId)) return 'forbidden';
    // 飞书卡超时后按钮回调拒绝；/approve 命令（无 messageId）仍可兜底
    if (record.feishuExpired && messageId) return 'expired';
    if (record.messageId && messageId && record.messageId !== messageId) return 'wrong-card';
    if (!record.messageId && messageId) record.messageId = String(messageId);
    if (record.state === 'decided') return 'ignored';
    if (answer !== 'yes' && answer !== 'no') return 'ignored';
    record.responder = `${platform}:${userId}${userName ? ` (${userName})` : ''}`;
    // 共享登记下由响应方实例更新卡片（其 lark 客户端可能是唯一可用的）
    record.finalize = (meta) => this.finalizeCard(record, meta);
    record.resolve(
      answer === 'yes' ? 'allowed-once' : 'rejected',
      {
        source: 'feishu',
        label: answer === 'yes' ? '批准' : '拒绝',
        actor: userName || userId,
      },
    );
    return answer === 'yes' ? 'accepted' : 'rejected';
  }

  /** 当前等待中的审批（/status 用）。 */
  pendingList() {
    return [...this.records.values()].map((r) => ({
      id: r.id,
      tool: r.toolName,
      state: r.state,
      ageSec: Math.round((Date.now() - r.createdAt) / 1000),
    }));
  }
}
