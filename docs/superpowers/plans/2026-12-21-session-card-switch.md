# 会话卡片一键切换 Implementation Plan

> 后续变更（2026-12-21）：绑定会话的进度/结果/出错卡已移除切换按钮，只保留非绑定通知卡；相关待办见 `docs/superpowers/plans/2026-12-21-interaction-card-feedback-cleanup.md`。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在指向某个会话的飞书进度/通知卡片上增加「🖥 切换到该会话」，点击后直接换绑当前飞书聊天到该会话并让 GUI 跟随，不再经过 `/ws` 两级选择。

**Architecture:** 卡片只带 `switch:<sessionId>:` 回调和按钮文案，不签发短时 token。回调模块校验授权，从宿主会话数据查出目标 cwd，再复用现有 `switchToWorkspace(..., { mode: 'adopt-id', sessionId })` 完成空闲检查、恢复、工作区归属、意图提交、换绑和 GUI 导航。已是当前绑定则只发导航。卡片按钮共用一个小型构造模块。

**Tech Stack:** Node.js ESM、`node:test`、现有飞书交互卡片 JSON 与 core `im.handleCallback` 回调链。

**Spec:** `docs/superpowers/specs/2026-12-21-session-card-switch-design.md`

## Global Constraints

- 按钮只加到进度卡（运行中/终态）、绑定会话完成/出错通知、非绑定会话完成/出错通知；审批、权限/信任、AI 提问/计划评审、`/ws` 选择器/结果卡不加。
- 复用现有 `adopt-id` 切换流程；不改会话存储格式、不新增依赖、不签发 `/ws` 令牌、不创建新会话。
- 点击人必须通过 `im.map.isAllowed`；群聊管理员、空闲状态、cwd 和会话恢复等守卫沿用现有切换流程。
- 目标 cwd 只从宿主会话数据读；读不到就报错，不猜路径。
- 不改变既有 `/ws`、审批、提问、停止任务与通知发送语义。

## Review Focus

- 重启后卡片会话已不在内存：cwd 需要从 `sessionQuery` 语料/`sessionController` 回退解析，不能只因 `sessions.get` 缺失就失败。
- 绑定在排队期间被另一个切换改掉：拿到队列后要重读绑定，避免把已绑定目标误判为可接管。
- 已是当前绑定：只推 GUI 导航并告知已绑定，不再次换绑、不报「不可接管」。
- 未授权点击或缺失 cwd：必须零切换、零导航，给出可读提示。
- `switch:` 回调必须由 bridge 截获，不能落到 core 的未知回调路径。

---

### Task 1: 所有会话活动卡片加切换按钮

**Files:**
- Create: `lib/session-card.js`
- Modify: `lib/progress.js:120-130`
- Modify: `lib/core/notify.js:127-132,288-294`
- Test: `test/progress.test.mjs`, `test/notify.test.mjs`, `test/remote-notify.test.mjs`

**Interfaces:**
- Produces:
  - `SESSION_SWITCH_ACTION = 'switch'`
  - `SESSION_SWITCH_LABEL = '🖥 切换到该会话'`
  - `sessionSwitchValue(sessionId) -> { action:'switch', id, answer:'' }`
  - `sessionSwitchButton(sessionId) -> Feishu raw button object`
  - `sessionSwitchAction(sessionId) -> { tag:'action', actions:[button] }`
  - `sessionSwitchRef(sessionId) -> { id:'switch:<id>:', label, style:'default' }`（供 core 事件的 `buttons` 数组）
- Consumes: 无。

- [ ] **Step 1: 写失败测试**
  - `test/progress.test.mjs`：在现有运行中/终态测试里追加断言：两张卡 JSON 都匹配 `/切换到该会话/`、`/"action":"switch"/`、`/"id":"s1"/`；终态仍不出现停止按钮。
  - `test/notify.test.mjs`：结果卡与出错通知的 `out.buttons` 都含 `id === 'switch:s1:'`。再新增一个测试令 `bus.lastUserTextFor = () => '重试我'`，触发 `onAgentError` 后断言按钮 id 同时含 `retry:s1` 和 `switch:s1:`。
  - `test/remote-notify.test.mjs`：完成/出错通知卡 JSON 都匹配 `/"action":"switch"/`、`/"id":"s1"/`、`/切换到该会话/`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/progress.test.mjs test/notify.test.mjs test/remote-notify.test.mjs`

Expected: FAIL（缺少切换按钮/模块）。

- [ ] **Step 3: 实现按钮并接入三处卡片**
  - `lib/session-card.js` 实现上面 5 个导出；按钮 `type` 为 `default`，`value` 用 `sessionSwitchValue`。
  - `progress.js` 的 `elements` 末尾：运行时先放停止按钮再放切换按钮；终态仍放切换按钮。没有 sessionId 时两者都不放。
  - `NotifyBus.onAgentError` 和 `handleTurnEnd`：保留原 `retry` 按钮在前，追加 `sessionSwitchRef(sessionId)`；结果卡原本没有按钮时也要有切换按钮。
  - `remote-notify.js` 的 `send` 接收 `sessionId`，在卡片 elements 末尾追加 `sessionSwitchAction(sessionId)`；`onTurnEnd` 和 `onAgentError` 传入目标 id。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/progress.test.mjs test/notify.test.mjs test/remote-notify.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```powershell
git add lib/session-card.js lib/progress.js lib/core/notify.js lib/remote-notify.js test/progress.test.mjs test/notify.test.mjs test/remote-notify.test.mjs
git commit -m "feat: 会话卡片增加一键切换按钮"
```

---

### Task 2: 从宿主会话数据解析目标 cwd

**Files:**
- Modify: `lib/session-info.js`
- Create: `test/session-info.test.mjs`

**Interfaces:**
- Produces: `resolveSessionCwd(ctx, sessionId): Promise<string>`；无结果返回 `''`。
- Consumes: `ctx.get('sessions')`、`ctx.get('sessionQuery').listSessions()`、`ctx.get('sessionController').list({})` 的现有宿主服务形态。

- [ ] **Step 1: 写失败测试**
  - 用例 A：`sessions.get('s1').header.cwd` 有值时应返回该值。
  - 用例 B：live 缺失时，`sessionQuery.listSessions()` 返回 `{ header: { id:'s1', cwd:'C:/from-query' } }`，应返回该 cwd。
  - 用例 C：前两者缺失时，`sessionController.list()` 返回 `{ items:[{ sessionId:'s1', cwd:'C:/from-controller' }] }`，应返回该 cwd。
  - 用例 D：都没有时返回空字符串。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/session-info.test.mjs`

Expected: FAIL（导出不存在）。

- [ ] **Step 3: 实现解析器**
  - 在 `session-info.js` 增加 `resolveSessionCwd`，按 live → `sessionQuery.listSessions()` → `sessionController.list()` 顺序查找，异步/服务异常吞掉并继续；空值时返回 `''`。
  - 查语料同时兼容 `header.id` 和 `id`，cwd 取 `header.cwd` 或 `cwd`；控制器项同时兼容 `sessionId` 和 `id`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/session-info.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```powershell
git add lib/session-info.js test/session-info.test.mjs
git commit -m "feat: 解析会话卡片对应的 cwd"
```

---

### Task 3: `switch:` 回调处理器

**Files:**
- Create: `lib/session-switch.js`
- Create: `test/session-switch.test.mjs`

**Interfaces:**
- Produces: `createSessionSwitch(ctx, { state, im, switcher, cards, nav }) -> { handleCallback(payload): Promise<void> }`
- Payload: `{ platform, chatId, userId, data }`，data 形如 `switch:<sessionId>:`。
- Consumes: Task 2 的 `resolveSessionCwd`、Task 1 的 `SESSION_SWITCH_ACTION`、现有 `state.withQueue/nextSeq/getIntent`、`im.map.isAllowed/get`、`switcher.switchToWorkspace`、`cards.sendText/sendResultCard`、`nav.enqueueNav`。

- [ ] **Step 1: 写失败测试（fake state/im/switcher/cards/nav）**
  - 未授权：提示含「无权限」，`switchToWorkspace`、`enqueueNav` 均未调用，未发结果卡。
  - 已绑定目标：`enqueueNav` 收到 `sessionId` 为目标、`platform/chatId` 正确；`switchToWorkspace` 未调用；提示含「已绑定」。
  - 排队竞态：进入 `withQueue` 前绑定是旧会话，队列回调内变成目标会话；结果只 `enqueueNav`，不调用 `switchToWorkspace`。
  - 未绑定：`switchToWorkspace` 仅调用一次，参数为目标 cwd（来自 `sessions.get`）、`{ mode:'adopt-id', sessionId:'s1' }`，msg.chatType 继承绑定的 `chatType`；提示含「正在切换」；成功时不额外发结果卡。
  - cwd 缺失：提示含「找不到」，不调用切换/导航。
  - 切换失败：`sendResultCard` 被调用一次并带 `error`；不抛异常。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/session-switch.test.mjs`

Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `createSessionSwitch`**
  - 解析 data 的 sessionId 用 `parts.slice(1, -1).join(':')`；空 id 回复无效按钮。
  - 先校验 `im.map.isAllowed(platform, userId)`。
  - 用 `state.withQueue(`${platform}:${chatId}`, async () => { ... })` 包住绑定复查与切换；队列外取一次绑定只为 `chatType`，队列内重读绑定。
  - 队列内：若当前绑定就是目标，解析 cwd（可缺省，回退 intent.workspacePath），enqueue nav 并提示；否则要求 cwd 非空 → 发「⏳ 正在切换到该会话…」→ 调 `switcher.switchToWorkspace(msg, cwd, { mode:'adopt-id', sessionId })`。
  - 失败或意外 `already` 时调用 `cards.sendResultCard(msg, result, {})`；正常成功由 switcher 自己发结果卡。
  - 整个队列用 try/catch；异常记日志并回复「❌ 处理失败：…」。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/session-switch.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```powershell
git add lib/session-switch.js test/session-switch.test.mjs
git commit -m "feat: 增加切换会话卡片回调"
```

---

### Task 4: 接入 bridge 与插件装配

**Files:**
- Modify: `lib/bridge.js`
- Modify: `index.js`
- Create: `test/bridge.test.mjs`
- Modify: `README.md`

**Interfaces:**
- `attach(ctx, im, deps)` 新增可选依赖 `sessionSwitch = { handleCallback(p) }`；`switch:` 数据先交给它，未命中才继续到原有 `ws:→gapp:→guq:→core` 链。
- `index.js` 创建 `sessionSwitch` 并传入 `attach`。

- [ ] **Step 1: 写失败测试**
  - 构造 `im.handleCallback`（记录 core 调用）和假的 `sessionSwitch.handleCallback`；`attach` 后调用 `im.handleCallback({ data:'switch:s1:', ... })`，断言只调用 sessionSwitch、未调用 core；再调一个普通数据确认仍走 core。`dispose()` 后 `im.handleCallback` 恢复原函数。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/bridge.test.mjs`

Expected: FAIL（switch 数据落到 core）。

- [ ] **Step 3: 接入**
  - `bridge.js` 解构 `sessionSwitch`；`handleCallback` 在 `ws:` 判断前加 `if (p?.data?.startsWith('switch:') && sessionSwitch) return sessionSwitch.handleCallback(p);`。
  - `index.js` 导入并在 `commands` 之后构造 `sessionSwitch = createSessionSwitch(ctx, { state, im, switcher, cards, nav })`，在 `attach` 调用里传入。
  - README 功能列表补一句：也可点会话卡片上的「🖥 切换到该会话」直接换绑并让 GUI 跟随，无需 `/ws` 两级选择。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/bridge.test.mjs test/session-switch.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```powershell
git add lib/bridge.js index.js test/bridge.test.mjs README.md
git commit -m "feat: 接通会话卡片切换回调"
```

---

### Task 5: 全量验证与真机检查

**Files:** 无新增产品文件。

- [ ] **Step 1: 运行完整测试套件**

Run: `node test/run-all.mjs`

Expected: 所有测试通过，0 fail；新增用例均被加载。

- [ ] **Step 2: 重载当前插件并检查启动无错误**
  - 用当前 profile 的插件管理器重载插件，确认日志没有加载/语法错误、飞书长连接仍由新实例接管。

- [ ] **Step 3: 真机验证（可安全复现时）**
  - 在真实飞书里从「非当前绑定会话」的新通知/进度卡点击「🖥 切换到该会话」，确认卡片回调生效、聊天绑定变为该会话、GUI 打开该会话。
  - 如果无法在不打扰用户当前聊天的情况下构造新卡片，记录自动测试与重载结果，并说明真机点击尚未执行。

- [ ] **Step 4: 复核 diff 并推送分支**

Run: `git status --short; git diff --stat origin/feat/session-info-stop-approval...HEAD; git push origin feat/session-info-stop-approval`

Expected: 工作树干净，分支已推送；两个开放 PR 自动包含新提交。
