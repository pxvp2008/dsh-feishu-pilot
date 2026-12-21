# 交互卡片回执整合与切换按钮可见性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 审批、AI 提问和计划评审只保留一张会更新到最终结果的卡片，不再另发重复文字，也不再说「本卡片已失效」；已是当前绑定会话的卡片不再显示「切换到该会话」。

**Architecture:** 卡片更新成功后不再调用文字回执；把回答/处理人/下一步写进原卡。只有卡片无法更新时才发送同样的文字兜底。审批覆盖绑定 `ApprovalManager` 与非绑定 `remote-approval`，提问覆盖 `remote-question` 的单问、多问、多选、自定义和计划评审。切换按钮仅保留在非绑定会话的完成/出错通知上。

**Tech Stack:** Node.js ESM、`node:test`、飞书交互卡片 patch + callback。

**Spec:** `docs/superpowers/specs/2026-12-21-approval-feedback-and-switch-visibility-design.md`

## Global Constraints

- 正常成功的审批/提问不再另发一条重复文字；卡片更新失败时必须有一条文字兜底。
- 所有审批/提问的正常终态、超时、取消及「已处理」错误提示都不出现「本卡片已失效」「飞书卡片已失效」。
- `/approve` 命令仍保留命令回复；`/ws` 和切换回调的已绑定兜底不改。
- 绑定会话的进度卡、结果卡、出错通知不显示切换按钮；非绑定会话的完成/出错通知仍显示。
- 不修改已有旧飞书消息（已发出的按钮/文案无法回改）；只影响之后新发送或更新的卡片。

## Review Focus

- 成功路径只 patch 原卡，不能既 patch 又发送旧文字；patch 失败时不能静默丢结果。
- 多问逐题回答的卡片在最终结算时不能被泛化的「已结束」覆盖掉已选答案。
- 自定义文本回答、多选编号回答、计划评审按钮都必须把答案保留到卡片里。
- 绑定会话进度卡/通知不能再带切换按钮；非绑定完成/出错通知不能误删按钮。
- 超时/取消/`/approve` 命令与共享审批登记下，不能因删文字而漏掉必要回执或重复回执。

---

### Task 1: 绑定会话卡片移除切换按钮

**Files:**
- Modify: `lib/progress.js`
- Modify: `lib/core/notify.js`
- Modify: `lib/session-card.js`
- Test: `test/progress.test.mjs`, `test/notify.test.mjs`

**Interfaces:**
- Consumes: `sessionSwitchAction` 继续供 `lib/remote-notify.js` 的非绑定通知使用。
- Produces: 绑定会话进度卡只保留运行中「停止任务」；绑定结果/出错通知只保留 `retry` 按钮（若原本有）；`sessionSwitchRef` 不再需要。

- [ ] **Step 1: 写失败测试**
  - `test/progress.test.mjs`：运行中和终态卡都断言不出现「切换到该会话」/`"action":"switch"`，仍保留原有停止按钮断言。
  - `test/notify.test.mjs`：绑定结果卡、出错通知都断言 `buttons` 不含 `switch:`。把原有「重试+切换」测试改成只断言 `retry:s1`。
  - 两个通知卡片发送失败兜底测试改为让错误消息带 `retry`（设置 `bus.lastUserTextFor = () => '可重试'` 并走 `kind:'error'`），保证卡片仍走按钮路径。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --input-type=module -e "await import('./test/progress.test.mjs'); await import('./test/notify.test.mjs');"`

Expected: 绑定进度/通知测试因仍出现切换按钮而失败。

- [ ] **Step 3: 实现**
  - `progress.js` 去掉 `sessionSwitchButton` 导入；`renderCard` 只在运行中追加停止 action，终态不加 action。
  - `NotifyBus.onAgentError` 和 `handleTurnEnd` 去掉 `sessionSwitchRef`；只保留条件性的 `retry` 按钮。
  - 删除 `session-card.js` 中已无调用方的 `sessionSwitchRef`。
  - `remote-notify.js` 保持现状（继续用 `sessionSwitchAction`）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node test/run-all.mjs`

Expected: 全部通过；`test/remote-notify.test.mjs` 的切换按钮断言仍通过。

- [ ] **Step 5: 提交**

```powershell
git add lib/progress.js lib/core/notify.js lib/session-card.js test/progress.test.mjs test/notify.test.mjs
git commit -m "fix: 已绑定会话卡片不再显示切换按钮"
```

---

### Task 2: 审批反馈整合（绑定与非绑定）

**Files:**
- Modify: `lib/core/approvals.js`, `lib/core/runtime.js`, `lib/remote-approval.js`
- Test: `test/approvals.test.mjs`, `test/remote-approval.test.mjs`
- Create: `test/approval-callback.test.mjs`（如运行时回调测试不放在现有文件）

**Interfaces:**
- 审批 `resolve`/`finalMeta` 增加 `actor`（`userName || userId`）。
- 正常审批终态文案：标题 `✅ 审批已批准` / `❌ 审批已拒绝`；正文 `#<id> 已由 <actor> 在飞书端批准，任务继续执行。`；无处理人时用 `已在飞书端批准` / `已在 DSH 端批准`。
- 超时标题 `⏰ 审批已超时`；取消标题 `⚠️ 审批已取消`；都不含“失效”字样。

- [ ] **Step 1: 写失败测试**
  - 更新 `test/approvals.test.mjs`：飞书端处理卡片包含批准/处理人、更新失败兜底仍存在、超时卡不再出现「失效」。新增「飞书按钮 accepted/rejected 不再调用 send 文字回执」的 `FeishuImCore.handleCallback` 测试（可放入新 `test/approval-callback.test.mjs`）。
  - `test/remote-approval.test.mjs`：用可用的 lark patch 让飞书端点击成功，断言不再追加 `pushed` 文字；补断言卡片含处理人且无「本卡片已失效」。GUI/超时/更新失败路径同样改用新文案，并断言必须的兜底。
  - 补「超时后 lark patch 成功时不再额外 pushNote」断言。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --input-type=module -e "await import('./test/approvals.test.mjs'); await import('./test/remote-approval.test.mjs'); await import('./test/approval-callback.test.mjs');"`

Expected: 新增/更新的断言失败（当前仍发文字、仍含失效字样）。

- [ ] **Step 3: 实现绑定审批**
  - `respond` 把 `userName || userId` 写入 meta 的 actor；保留 `record.responder` 审计。
  - `finalizeCard`/`markCardHandled` 按来源和 actor 生成新标题正文；所有来源在 patch 失败时发同内容文字；去掉「本卡片已失效」。
  - `markCardExpired` 改为超时文案；`expireCard` 只有 patch 失败才发文字；pending 超时自动拒绝也尝试 patch 原卡，失败才发文字。
  - `runtime.handleCallback` 的 `accepted`/`rejected` 不再 `reply`；`expired` 提示改为「已超时，请到 GUI 处理（或 /approve…）」。`/approve` 命令路径不动。

- [ ] **Step 4: 实现非绑定审批**
  - `onCallback` 成功时只 `settle`，不再回执文字；把 `who` 放入 finalMeta.actor。
  - `markCardHandled`/`finalizeCard` 使用新文案、处理人；patch 失败补文字；超时/取消路径只有 patch 失败才 `pushNote`。
  - 未找到/已被处理/超时的错误提示去掉「本卡片已失效」或改写为「已超时」。

- [ ] **Step 5: 运行测试确认通过**

Run: `node test/run-all.mjs`

Expected: 全部通过。

- [ ] **Step 6: 提交**

```powershell
git add lib/core/approvals.js lib/core/runtime.js lib/remote-approval.js test/approvals.test.mjs test/remote-approval.test.mjs test/approval-callback.test.mjs
git commit -m "fix: 审批结果整合到原卡片"
```

---

### Task 3: AI 提问和计划评审反馈整合

**Files:**
- Modify: `lib/remote-question.js`
- Test: `test/remote-question.test.mjs`

**Interfaces:**
- 记录增加 `singleAnswer`（单问答案）与 `platform`/`target`（供兜底使用）；`rec.answers` 继续保存多问逐题答案。
- `markCardsTerminal` 对 `kind:'handled'` 根据 `rec.multi`/`rec.singleAnswer` 生成带答案的正文。

- [ ] **Step 1: 写失败测试**
  - 更新单问回答测试：原卡 patch 后含所选选项（如「方案A」），不再有单独文字回执，且无「本卡片已失效」。
  - 给自定义文本、多选编号文本回答各加一个用例：只 patch 原卡、卡片含答案、无额外文字。
  - 更新 GUI 回答、超时测试：卡片更新后无额外 `pushNote`，文案不含失效。
  - 更新多问测试：每题卡片最终展示对应所选答案（不被泛化的「已结束」覆盖）；`pushed` 不再多出逐题/最终文字回执。
  - 新增计划评审选项回答用例，确认 UI 选项（批准并执行/继续规划/拒绝）回答后卡片包含对应中文结果且无重复文字。
  - 新增 lark patch 失败用例：仍有一条带答案的文字兜底。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --input-type=module -e "await import('./test/remote-question.test.mjs');"`

Expected: 当前重复文字/失效字样/泛化卡片导致断言失败。

- [ ] **Step 3: 实现**
  - 单问与文本回答：在 `settle` 前把答案存入 `rec.singleAnswer`，把 `finalMeta.kind='handled'`；删除成功路径的 `pushNote`/`reply`。
  - 多问：`answerMultiPart` 变 async，部分回答 patch 只更新对应卡；全部回答只 `settle`，`finalizeCards` 按 `rec.answers` 给每张卡生成包含答案的终态。删除部分/最终文字回执，只在 patch 失败时兜底。
  - `markCardsTerminal` 的正文/标题去掉「本卡片已失效」等失效表述；`handled` 用答案构造正文，`gui`/`timeout`/`cancelled` 使用新文案。
  - `finalizeCards` 在 patch 失败时根据最终状态发送一条兜底文字（单问保留答案，多问给答案摘要，超时/取消给可读提示）。
  - 删除 `answer` 里 GUI-answer、timeout、cancel 路径在卡片更新成功时仍执行的 `pushNote`；保留无效输入、武装自定义/多选等提示以及必要错误回执，并去掉其中的失效表述。
  - 计划评审沿用同一回答路径，并把内部标签映射为卡片上显示的中文（批准并执行/继续规划/拒绝）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node test/run-all.mjs`

Expected: 全部通过。

- [ ] **Step 5: 提交**

```powershell
git add lib/remote-question.js test/remote-question.test.mjs
git commit -m "fix: 提问与计划评审结果整合到原卡片"
```

---

### Task 4: 文档与完整验证

**Files:**
- Modify: `README.md`
- Modify: `docs/superpowers/specs/2026-12-21-session-card-switch-design.md`（注明后续范围变化）
- Maybe modify old plan note only if useful.

- [ ] **Step 1: 更新文档**
  - README 的切换按钮说明改为仅非绑定会话的完成/出错通知；补一句审批/提问结果只更新原卡、不再重复文字。
  - 旧切换按钮设计顶部注明绑定会话不再显示按钮，指向新设计。

- [ ] **Step 2: 完整测试**

Run: `node test/run-all.mjs`

Expected: 全部通过，0 fail。

- [ ] **Step 3: 语法与插件重载**
  - `node --check` 修改文件、`node --input-type=module -e "await import('./index.js')"`、`git diff --check`。
  - 通过插件管理器重载 `include:feishu-pilot`（先禁后启），确认 `fiberPhase=active`、日志有新的 `superseded` 与 `long connection ready`、无加载错误。

- [ ] **Step 4: 复核与提交**

```powershell
git add README.md docs/superpowers/specs/2026-12-21-session-card-switch-design.md
git commit -m "docs: 更新卡片回执与切换按钮范围"
git status --short --branch
```

不推送，按用户要求保留本地分支。
