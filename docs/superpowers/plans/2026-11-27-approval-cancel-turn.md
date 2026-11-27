# 审批卡片取消当前回合实施计划

**目标**　在正式 `dsh-dev-policy` 审批卡片添加「取消当前回合」，通过 DSH 原生流程停止当前回合，并在 Desktop 验证卡片撤回、命令未派发和宿主审批审计。

**实现分工**　Claude Code 修改源码和回归测试。GPT 调度、审查改动、独立运行测试并在 DSH Desktop 验收。使用当前的远程模型配置调度 Claude Code 前，先确认服务地址和获授权的源码范围。

**设计依据**　现有 `conversation.composer` chain、宿主 `PendingApproval` 和已经实机验证的 `SessionFace.cancel()`。基线为仓库当前 `0.5.0`、Windows DSH Desktop `0.2.2-rc.5` 和 Node `>=24.9.0`。基线 `npm test` 为 177 项通过。 [设计与第一次取消验收](../../auto-approval-design.md) · [DSH 审批 UI 契约](../../research/approval-ui.md) · [测试命令](../../../package.json)

## 操作契约

通过当前 composer 作用域的 `sessionId` 查找 `ctx.get('sessions').binding(sessionId)?.session`，以该会话为接收者调用原生 `cancel()`。调用返回成功表示宿主已接收停止请求。卡片根据原生 `PendingApproval` 的结算或撤回更新，宿主负责记录审批结论和工具结果。

| 操作 | 客户端调用 | Desktop 验收结果 |
| --- | --- | --- |
| 允许一次 | `pending.answer('allowed-once')` | `allowed-once`，命令通过现有约束执行。 |
| 拒绝 | `pending.answer('rejected')`，Esc 沿用拒绝 | `rejected`，工具结果为 `APPROVAL_REJECTED`。 |
| 取消当前回合 | `session.cancel()` | `cancelled`，卡片撤回，工具结果为 `ABORTED_BEFORE_DISPATCH`。 |

常规卡片和错误降级卡片使用同一套操作语义。取消按钮中文为「取消当前回合」，英文为 `Cancel current turn`，三项操作使用各自的标签和处理器。取消是会话级动作。审批、Guard、沙箱和现有 `PendingApproval` 的授权边界由宿主保留。

## 任务 1　编写能复现缺口的回归测试

修改 [tests/unit/client-approval.test.ts](../../../tests/unit/client-approval.test.ts)。复用 classic script VM、注册的 composer 和替身宿主。断言从按钮事件到原生方法的可观察效果。

- [x] **当前会话与不同操作。** 创建两个可绑定会话和一条可答审批。在会话 A 的卡片上点击取消，仅 A 的 `session.cancel()` 调用一次，`pending.answer()` 调用次数为零。另用独立 pending 点击拒绝，断言 `pending.answer('rejected')` 调用一次，两个会话的取消调用次数均为零。
- [x] **提交互斥。** 让 `session.cancel()` 返回一个待结算 Promise。连续点击取消，再触发允许或拒绝，断言取消调用一次，审批应答没有提交。另让审批应答处于提交中，断言取消入口不可触发。
- [x] **回合和请求失效。** 测试绑定丢失、pending 已撤回、会话切换，以及旧回调在新 pending 出现后被调用。确认旧回调无法取消当前新回合。缺少取消能力时，「允许一次」与「拒绝」仍可使用。
- [x] **取消失败与宿主撤回。** 分别模拟宿主返回错误和 Promise 拒绝。仍可答时提示失败并允许重试。成功接收后保持按钮禁用，直到原生 pending 撤回。模拟迟到结果，确认它无法修改下一张卡片。
- [x] **降级卡片与键盘。** 从现有错误边界进入降级卡片，验证取消调用当前会话，且仍与允许、拒绝互斥。常规卡片上的 Esc 继续提交 `rejected`。键盘激活取消按钮沿用按钮本身的操作。
- [x] **记录预期失败。** 在 Node 24 下运行 `npm test`。现有代码应因取消按钮或其行为缺失而触发新断言，编译错误、测试替身初始化失败或旧测试失败需要先排查。

## 任务 2　实现正式客户端交互

修改 [src/client/index.ts](../../../src/client/index.ts)。沿用该文件的 locale、React 和主题 token，保持 classic script 构建形态。

- [x] **绑定当前请求。** 从 `ApprovalComposer` 的会话作用域串接取消能力，参考 `permissionValueViaSessions()` 已用的 sessions 服务。点击时核对当前会话绑定和 pending 仍有效。缺少服务、绑定或可调用 `cancel()` 时，保留已有应答路径。
- [x] **接入常规与降级卡片。** 在 `ApprovalActions` 和 `ApprovalFallbackCard` 加入独立按钮。用同一提交状态约束允许、拒绝与取消，覆盖 `ApprovalSession` 和 `ApprovalBoundary` 的降级转换。点击路径需要同步防重入，以处理 React 重渲染前的连续事件。
- [x] **等待宿主结算。** 提交取消后禁用操作并显示进行状态。宿主返回成功后等待原生交互撤回。遇到 `ok: false`、同步异常或 Promise 拒绝时显示错误，只有原请求仍可答时才恢复操作。以当前会话和 pending 身份约束异步结果。
- [x] **分别验证两套入口。** 拒绝继续使用 `pending.answer('rejected')`。取消只通过 `SessionFace.cancel()`，保持宿主对会话取消的鉴权和审计。确认按钮可通过键盘焦点激活，也能与原有 Enter、Esc 和输入法处理共存。
- [x] **复跑与审查。** Claude Code 报告改动和测试结果。GPT 在同一工作区独立执行 `npm test`，要求 Host 与 Client 构建成功、所有用例通过，并审查会话绑定、提交互斥及错误降级路径。

## 任务 3　在正式 Desktop 构建上验收

> 自动化路径：见 [审批卡片实机验收运行手册](../../acceptance/approval-card-runbook.md) 与
> [scripts/acceptance/approval-card.mjs](../../../scripts/acceptance/approval-card.mjs)。脚本通过 CDP
> 连接 Desktop 自身渲染进程，完成三个动作并从多帧 zstd 会话日志与插件审计里核对原生结论；
> 也可以按下面步骤人工执行。

- [ ] **加载构建。** 在测试通过后启动或重启已链接当前工作区的 DSH Desktop `0.2.2-rc.5`。使用独立标准模式测试会话，选中「开发策略审查」，确认已加载正式卡片。
- [ ] **触发取消。** 让 Agent 仅调用一次原始 `pwsh`，命令为 `git --version`。等待卡片出现并核对命令预览，点击正式的「取消当前回合」。观察待答卡片撤回及回合停止。
- [ ] **核对原生审计。** 从 `approval/asked` 取该调用的审批 ID 和 `callId`。确认同一审批 ID 恰有一条 `approval/decided`，且 `outcome` 为 `cancelled`。以同一 `callId` 核对 `tool/result` 或插件审计的 `ABORTED_BEFORE_DISPATCH`，确认没有 Git 版本输出。
- [ ] **复查拒绝语义。** 用新请求点击「拒绝」，核对 `rejected` 和 `APPROVAL_REJECTED`。验证「允许一次」仍能为新请求返回 Git 版本。
- [ ] **登记证据。** 记录实际 Desktop 版本、Profile、测试会话、测试总数，以及上述三个动作对应的原生结论与执行结果。将正式按钮的验证结果补入 [自动审批设计文档的验收记录](../../auto-approval-design.md)。

## 实施记录（2026-11-27）

任务 1 与任务 2 已完成：

- 客户端在 `createCancelResolver()` 里按 composer 的 `sessionId` 解析 `sessions.binding(id).session`，只调用原生 `SessionFace.cancel()`；服务、绑定或 `cancel()` 缺失时取消按钮禁用，「允许一次 / 拒绝」不受影响。
- 常规卡片与降级卡片共用同一把动作闸门（`actionGates`）：同步占用、成功后保持禁用、失败仅在请求仍可答时释放；异步结果用 `pending` 身份、`sessionId` 与请求令牌三重校验，迟到结果无法影响下一张卡片。
- [客户端测试](../../../tests/unit/client-approval.test.ts) 共 22 项通过，其中 12 项覆盖取消：多会话隔离、提交互斥、绑定替换、取消失败重试、宿主撤回、迟到结果、降级卡片与键盘。
- 全仓 `npm test` 196 项通过；Host 与 Client 的 TypeScript strict 构建无错。

任务 3 仍待执行：需要在重启后的 DSH Desktop `0.2.2-rc.5` 里用正式卡片验收，并按「登记证据」把原生结论与执行结果补入 [自动审批设计文档的验收记录](../../auto-approval-design.md)。自动化测试只覆盖「按钮 → 原生方法」的调用关系，不能替代宿主侧 `approval/asked` / `approval/decided` / `tool/result` 的实机观察。
