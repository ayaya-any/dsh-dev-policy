# DSH 0.2.2-rc.5 — 原生审批 UI：扩展点、契约与第三方接管可行性

只读研究；不安装、不改 profile、不改源码。结论全部来自下列文件的直接阅读。
路径简写：`APP = BASE\dsh-client-ui-approval`、`CONV = BASE\dsh-client-ui-conversation`、
`REND = BASE\dsh-client-ui-renderer`、`SESS = BASE\dsh-client-ui-session`，其中
`BASE = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai`。
方法：`read` 直读 ASAR 内路径；`pwsh` + `$env:DSH_NODE_EXECUTABLE`（`ELECTRON_RUN_AS_NODE=1`）遍历/搜索（Electron 是 GUI
子系统，用 `Start-Process -Wait` + 写文件取结果）。**`@deepseek-ai/dsh-client-ui-slots` 在 ASAR 内没有独立目录**（遍历结果
`NOT_FOUND`），其代码被压进 `dsh-web-frontend\dist\assets\index-Ciz7DZxv.js` 的模块表（该文件 `"@deepseek-ai/dsh-client-ui-slots": RN`），
所以 `SlotCore` 的排序实现不可读 → 相关处用 renderer + docs + 生成目录交叉印证，无法印证处标 `UNVERIFIED`。

## 结论速览

1. 原生审批 = 一个 `conversation.approval.card` **Factory**（共享卡片）+ 一个 `conversation.composer` **chain** 条目（`priority: 1`）。
2. `conversation.composer` 的 owner 只有 3 个字段：`sessionId`、`session`、`pendingInteraction`；chain 由 renderer 逐条调 `select`，按 `priority` 升序、同档按注册序，首个非 null 当选并作为 `matched` 注入。
3. `PendingApproval` 是普通类实例（不是 projection）：由 `approval/request` waterfall 监听器创建，经 `ctx.uiSession.registerPendingInteraction(() => 0)` 发布；`answer()` 只接受 `'allowed-once' | 'rejected'`，重复调用得到 rejected promise。
4. `conversation.approval.card` 真实存在，是 Factory；owner props 是 11 个字段的 `ApprovalCardInput`。
5. 第三方抢 chain 只需 `priority < 1`，且**可以复用原生卡片**（任何 slot 条目都能拿到 `renderFactorySlot`，CUA 已是先例）；最大风险是**自己崩溃后原生 UI 不会自动回来**（chain 不 abdicate、fallback 被 `display:none`）。

## 1. 原生审批 UI 是怎么挂上去的

`APP\src\client\index.ts:79-110` 的 `apply()` 注册两样东西；依赖声明在 `:27`（`['sessions','remote','uiSession','slots','locale']`）。

```ts
// APP\src\client\index.ts:93-96  —— 共享卡片（Factory，不是 SlotMap 的 slot）
ctx.slots.registerFactory({
  name: 'conversation.approval.card', scope: 'session', locale: NS,
  children: { 'conversation.approval.detail': { kind: 'single', scope: 'session' } },
}, ApprovalCard)
```

```ts
// APP\src\client\index.ts:97-106  —— Composer 接管（chain 条目）
ctx.slots.inject('conversation.composer', () => ctx.slots.register({
  name: 'conversation.composer',
  priority: 1,
  select: ({ pendingInteraction }: ComposerChainProps): PendingApproval | null =>
    pendingInteraction instanceof PendingApproval ? pendingInteraction : null,
  locale: NS,
  inject: () => ({
    resolveReason: (reason: NonNullable<PendingApproval['displayReason']>) => ctx.locale.resolveText(reason),
  }),
}, ApprovalPanel))
```

| 问题 | 答案 | 出处 |
|---|---|---|
| slot key | `conversation.composer` | `:98` |
| `kind` | **chain**（由 ui-conversation 的 SlotMap 声明，注册处不写） | `CONV\src\client\contract\slots.ts:290` |
| `order` | **未传**；chain 选举只认 `priority` | 同段 |
| `priority` | `1` | `:99` |
| `select` | `pendingInteraction instanceof PendingApproval ? pendingInteraction : null` | `:100-101` |
| 其它 | `locale: 'approval'`（合成 `t` 座）；`inject` 提供 `resolveReason` | `:102-105` |

产物核对：`APP\lib\client.js` 末尾只有 `exports.apply=apply; exports.inject=inject;`，运行时入口不导出任何组件。

## 2. `conversation.composer` 这个 chain 座位

**契约（owner props 全字段）**：

```ts
// CONV\src\client\contract\slots.ts:290
'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerChainProps }

// CONV\src\client\contract\slots.ts:652-659
export interface ComposerChainProps {
  sessionId: SessionId | undefined        // 当前 Session 身份（临时业务条目的路由依据）
  session: SessionSnapshot | undefined    // 当前 Session 生命周期状态
  pendingInteraction: SessionPendingInteraction | undefined  // 本 Session 当前生效的待用户交互
}
```

此外还叠加标准 Session/global props（`useSessions`、`useSessionStatus`、`useSession`、`useInput`、`inputActions` 等，
`BASE\dsh\docs\subsystems\slots.md:105-119`）和注册自身的 `inject`/`locale` 座。

**语义**（`docs\subsystems\slots.md:63,69`）：

> `chain` — Each entry supplies a pure `select(owner)` function. The first non-null result in priority order renders and receives that result as `matched`; otherwise the owner fallback renders.
> `priority` … is an election order for `chain`. Lower values run or render first.

**谁来调 `select`、顺序**：renderer 的 outlet，每次渲染一趟，落选者不挂载：

```tsx
// REND\src\client\scoped-slots.tsx:1451-1479（节选）
if (spec.kind === 'chain') {
  // entries 已按 priority 排序（同档保留注册序）；selector 必须是 owner 的纯函数
  let elected: ReactNode = null
  for (const entry of entries) {
    matched = (entry.select as (owner: object) => unknown)(ownerProps)
    …
    if (matched !== null) { elected = guarded(entry, entryKeyOf(entry), { ...ownerProps, matched }); break }
  }
  return renderChainResult(slotKey, elected, opts, Anchor)
}
```

`renderSlotChain` 的调用点与 owner currency 一致：

```tsx
// CONV\src\client\skeleton\ConversationContent.tsx:174-178
const composer = renderSlotChain('conversation.composer',
  { sessionId, session, pendingInteraction },
  { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true })
```

`overlay: true` 时默认 composer 仍挂载，当选时被隐藏 —— 这是“接管”而非“替换”：

```tsx
// REND\src\client\scoped-slots.tsx:1519-1529
return (<>
  <Anchor data-chain-overlay-fallback={slotKey}
    style={{ display: elected === null ? 'contents' : 'none' }}>{opts?.fallback ?? null}</Anchor>
  {elected}</>)
```

官方文档同义（`CONV\README.md:193`）：“the first non-null selector wins. The shell keeps the default composer mounted beneath a takeover.”

**原生确实注册在这个座位上**：注册源码如上；生成目录 `BASE\dsh-cordis-client-runner\src\client\slot-catalog.ts:830-884`
也把 `conversation.composer` 记为 `kind: 'chain'`、`scope: 'session'`，occupants `:876-881` 含 `'client-ui-approval ApprovalPanel'`。
当前占用者与优先级：`SubagentReadOnlyComposer -10`（`dsh-client-ui-subagent\src\client\index.ts:108-116`）、
`ApplicationApproval(CUA) -1`（`dsh-cua\src\client\mount.ts:39-43`）、`QuestionComposer` 未传（`dsh-client-ui-user-questions\src\client\index.ts:382-393`）、
`ApprovalPanel 1`。→ **要抢在原生之前必须 `priority < 1`**；同档按注册序，内建插件先加载，后注册者会排在原生之后。

## 3. `PendingApproval` 与 `pendingInteraction` 的真实形状

**来源链（无 projection、无独立 hook）**：

```
Host approval/request waterfall
→ ctx.remote.$on('approval/request', …)                        APP\src\client\index.ts:107-109
→ answerApproval(): new PendingApproval(sessionId, {...})      APP\src\client\index.ts:44-55
→ ctx.uiSession.registerPendingInteraction<PendingApproval>(() => 0)   APP\src\client\index.ts:90-92
→ PendingInteractionDomain.publish(pending, delegate)          SESS\src\client\index.ts:129-142
→ SessionStatus.pendingInteraction（每 Session 一个）            SESS\src\client\index.ts:486-506
→ 根 hook useSessionStatus → 当前会话取值                         CONV…ConversationContent.tsx:32-33
→ chain select → 组件 props.matched                             REND…scoped-slots.tsx:1474-1476
```

```ts
// APP\src\client\index.ts:45-55（节选）
const sessionId = ctx.sessions.scopeOf(owner)
if (sessionId === undefined) return next()
const pending = new PendingApproval(sessionId, {
  toolName: request.toolName,
  ...(request.callId === undefined ? {} : { callId: request.callId }),
  ...(request.reason === undefined ? {} : { reason: request.reason }),
  ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
  ...(request.signal === undefined ? {} : { signal: request.signal }),
})
```

**字段全表**（`APP\src\client\contract\slots.ts:84-186`）：

| 成员 | 类型/取值 | 行 |
|---|---|---|
| `sessionId` | `SessionId`（构造参数，readonly） | `:111` |
| `kind` | 字面量 `'approval'` | `:86,112` |
| `key` | `` `approval:${n}` ``，模块级自增 | `:88,113-114` |
| `toolName` | `string` | `:90,115` |
| `callId` | `ToolCallId \| undefined` | `:92,116` |
| `reason` | `string \| undefined` | `:94,117` |
| `displayReason` | `{ en: string; [locale: string]: string } \| undefined` | `:96,118` |
| `result` | `Promise<ApprovalDecision>`（交回 waterfall 的值） | `:98,119-120` |
| `answerable`（getter） | `boolean` = `!#settled` | `:140-142` |
| `answer(outcome)` | `(o: ApprovalDecision) => Promise<void>` | `:148-152` |
| `delegate()` | `void`，交回 waterfall 下一应答者 | `:155-158` |
| `isDelegation(reason)` | `boolean` | `:165-167` |
| `abort(reason)` | `void`，transport/生命周期结束时终结 | `:173-176` |
| 私有 | `#resolve #reject #signal #onAbort #delegated #settled` | `:100-105` |

```ts
// APP\src\client\contract\slots.ts:76,81
export type ApprovalDecision = 'allowed-once' | 'rejected'
export type ApprovalInteractionKind = 'approval'
```

`kind` 取值域：本类恒为 `'approval'`；`SessionPendingInteractionBase.kind` 是 `string`（`SESS…:41-48`），联合来自各业务包的
declaration merge（approval 在 `APP…slots.ts:22-27`；例如 CUA 判 `kind === 'question'`，`dsh-cua…ApplicationApproval.tsx:13`）。

**`answer` 语义**：

```ts
// APP\src\client\contract\slots.ts:148-152
answer(outcome: ApprovalDecision): Promise<void> {
  return settlePendingComposer(() => { this.finish(() => { this.#resolve(outcome) }) },
    'pending approval settlement failed')
}
```

- 允许值只有 `'allowed-once' | 'rejected'`；Host 的 `ApprovalOutcome` 另有 `'cancelled' | 'unavailable'`
  （`dsh-user-approval\src\types.ts:32`），**不是**客户端入参。
- 返回 `Promise<void>`：成功 settle 即 resolve；`finish` 的错误被 `settlePendingComposer`（`APP…slots.ts:10-19`）转成 rejected promise。
- 重复调用：`finish` 的 `if (this.#settled) throw new Error('pending approval <key> is already settled')`（`:178-180`）
  → 第二次 `answer` 得到 **rejected promise**（非同步 throw）。`delegate()`/`abort()` 对已 settle 对象静默 no-op（`:155-157,173-175`）。
- 卡片层另用 `canAnswer: () => answerable`（`ApprovalPanel.tsx:16`）与 `waiting` ref 防重复（`ApprovalCard.tsx:30-39`）。

## 4. `conversation.approval.card` 是否存在

**存在，但是 Factory，不是 SlotMap 的 slot**：

```ts
// APP\src\client\contract\slots.ts:35-43
interface SlotFactoryMap {
  'conversation.approval.card': {
    scope: 'session'
    props: ApprovalCardInput
    locale: 'approval'
    children: { 'conversation.approval.detail': { kind: 'single'; scope: 'session' } }
  }
}
```

- `kind`：Factory 无 `kind` 字段；其唯一 child `conversation.approval.detail` 是 `single`。
- 注册者：ui-approval 自己（`APP\src\client\index.ts:93-96`；目录记为 `declaredBy: 'factory … (client-ui-approval)'`，`slot-catalog.ts:211`）。
- owner props = `ApprovalCardInput`（`APP…slots.ts:207-230`）：`requestKey: string`（必填）、`title: string`（必填）、
  `description?: string`、`warning?: {label;title;detail}`、`subject?: {name;icon?}`、`callId?: ToolCallId`、
  `allowLabel?: string`、`canAnswer: () => boolean`（必填）、`onAllow: () => Promise<void>`（必填）、
  `onReject: () => Promise<void>`（必填）、`onAlways?: () => Promise<void>`。
- `registerFactory` 选项无 `order/priority/select`（`REND\src\client\registry.ts:102-110`）。

与“审批卡片”相关的**全部** slot 契约 key：
1. `conversation.approval.card` — Factory（本节）；
2. `conversation.approval.detail` — `single`，owner `ApprovalDetailOwnerProps { callId }`（`APP…slots.ts:45-59`），占用者 ui-chat 的 `ApprovalCommand`（注册 `dsh-client-ui-chat\src\client\apply.ts:352-353`，组件 `chat\ApprovalCommand.tsx:33`）；
3. `conversation.composer` — `chain`（§2）。

不存在 `conversation.approval` 或 `conversation.approval.panel`；`slot-catalog.ts` 中 `approval` 相关 SlotMap key 仅 `conversation.approval.detail`。

## 5. 原生审批卡片的组件结构

| 文件 | 导出 | 角色 |
|---|---|---|
| `APP\src\client\ApprovalPanel.tsx` | `ApprovalPanel(props: ApprovalComposerProps)` | composer 接管适配器（20 行） |
| `APP\src\client\ApprovalCard.tsx` | `ApprovalCard(props: FactoryComponentPropsOf<'conversation.approval.card'>)` | 共享卡片本体 |
| `APP\src\client\ApprovalWarning.tsx` | `ApprovalWarning({warning})` | warning 标签 + 非模态浮卡 |

```tsx
// APP\src\client\ApprovalPanel.tsx:9-20（全文）
export function ApprovalPanel(props: ApprovalComposerProps) {
  const approval = props.matched
  const reason = approval.displayReason === undefined ? approval.reason : props.resolveReason(approval.displayReason)
  return props.renderFactorySlot('conversation.approval.card', {
    requestKey: approval.key,
    title: reason ?? props.t('escalation', { toolName: approval.toolName }),
    ...(approval.callId === undefined ? {} : { callId: approval.callId }),
    canAnswer: () => approval.answerable,
    onAllow: () => approval.answer('allowed-once'),
    onReject: () => approval.answer('rejected'),
  })
}
```

取数方式：**无 hook**；`matched` 来自 chain select，`resolveReason` 来自注册 inject，`t` 来自 locale。
`ApprovalComposerProps = PropsRuntime<'conversation.composer'> & PropsRenderFactories & { matched: PendingApproval } & PropsLocale<'approval'> & ApprovalInjected`
（`APP…slots.ts:199-204`）。

卡片本体（`ApprovalCard.tsx:14-16`：`<ApprovalFlow key={props.requestKey} {...props} />`）渲染区域：
`strip`（`StateDot` + “等待审批”，`:60`）→ `body`（可选 `subject` 图标/名称 `:68-71`、`headline` 标题 `:73`、
可选 `ApprovalWarning` `:74`、可选 `description` `:76`、可选 detail `:77`；
detail 来自 `props.callId === undefined ? null : props.renderSlot('conversation.approval.detail', { callId })`，`:20`）→
`actionRow`（Reject、Allow once/自定义 `allowLabel`、可选 Always allow，`:79-89`）。DOM 上带 `data-approval-key={requestKey}`、`aria-busy`（`:54-55`）。

`answer` 的确切调用：按钮与键盘都走 `answer` 闸门（`:30-39`，默认拒绝重复提交），最终
`onAllow → approval.answer('allowed-once')`、`onReject → approval.answer('rejected')`（`ApprovalPanel.tsx:17-18`）；
键盘 `Enter=onAllow / Esc=onReject`（`ApprovalCard.tsx:40-52`，跳过输入框/按钮/IME，且 `preventDefault+stopPropagation`）。
卡片本身不引用 `PendingApproval`，只调调用方回调（README:40 亦强调 caller 拥有回答通道）。

## 6. 并发与隔离

- `key` = `approval:<全局自增数>`（`APP…slots.ts:78,113-114`）；**不含** sessionId/callId/toolName。DOM 通过
  `data-approval-key` 暴露（`ApprovalCard.tsx:54`）。
- 会话隔离靠 `sessionId` 字段 + ui-session 的 per-session 表：`publishPendingInteractions()` 以 `SessionId` 为键，
  `precedence >= previous.precedence` 时覆盖 → **每个 Session 只投影一个**（`SESS\src\client\index.ts:486-506`）。
  同一 Session 内第二个审批（同 precedence 0）会覆盖可见项；前者仍在 domain 里，待可见项移除后重新 publish（`:129-142`）。
- 多 Session 同时待审批：chain 只取当前主会话的 `pendingInteraction`（`ConversationContent.tsx:32-33`），
  切到哪个会话显示哪个；另一个会话的实例只是它自己的 `SessionStatus` 字段。
- `callId`：存在但可选（`APP…slots.ts:92`；Host `ApprovalRequestEvent.callId?`，`dsh-user-approval\src\types.ts:69`），
  仅用于关联工具调用/detail，不是 UI key，客户端不保证唯一。
- `approvalId`：**客户端不存在**。Host 有 `ApprovalRequestId`（`types.ts:17-26`）但只用于审计 `approval/asked` /
  `approval/decided`（`:44-58`），不进入 `ApprovalRequestEvent`（`:62-76`：agent、toolName、callId?、reason?、
  displayReason?、signal?）。转发白名单把 `approval/request` 标为 `mode: 'waterfall'`（`dsh-api-remotes\src\remote-events.ts:29`）。
- 重复 key 直接抛错：`ui-session: duplicate pending interaction key …`（`SESS\src\client\index.ts:130-132`）。

## 7. 降级与卸载

**注册就是 `ctx.effect`**：`slots.register`/`registerFactory` 把内部注册包进 `this.ctx.effect(...)`
（`REND\src\client\registry.ts:740-754`），归调用方 fiber；审批的 chain 注册还套在
`ctx.slots.inject('conversation.composer', cb)` 的“声明生命周期”里（`registry.ts:209-271`：声明塌缩即销毁、重新声明再安装）。
远端监听同样注册在调用方 fiber（`dsh-api-gateway\src\client\remote-events.ts:81-98`，`privateEvents(callerCtx).on(...)`）。
卸载时未决审批会被交回 waterfall：ui-session 的 domain 清理先 `release()` 再逐个 `delegate`（`SESS…:423-433,144-149`），`answerApproval` 捕获 `isDelegation` 后 `return await next()`（`APP…index.ts:57-66`）。

**第三方渲染抛错时**：每条当选条目外包一层 `SlotErrorBoundary`，chain **不 abdicate**：

```tsx
// REND\src\client\scoped-slots.tsx:1386-1392
const onEntryError = (error: unknown) => {
  // Shadowing kinds abdicate on crash …; chain reports without abdicating
  host.reportEntryError(slotKey, entry, error, { abdicate: spec.kind !== 'chain' })
}
// REND\src\client\scoped-slots.tsx:462-466（SlotErrorBoundary.render）
if (this.state.failed) {
  return this.props.crashed === undefined ? <Anchor data-slot-error={this.props.slotKey} /> : this.props.crashed
}
```

结论（决定“自定义 UI 不可用时恢复原生 UI”）：

1. 不会炸整条链：崩溃面是空 `<div data-slot-error="conversation.composer">`，页面其它部分正常。
2. **原生不会自动回来**：election 已选中该条目，`elected` 非 null → fallback 被 `display:none`（`scoped-slots.tsx:1519-1529`）；
   且 chain 不 abdicate，链不会改选下一条。视觉结果是 composer 座位空白。
3. 崩溃态持续到 boundary 重挂（条目身份变化/换会话换内层 key，`:1087`）或页面刷新；若抛的是 `SlotAssemblyError`/`HocContentError` 还会被 boundary 重新抛出（`:455`），可能击穿上层区域。
4. **唯一自动降级路径**：`select` 抛错被当作弃权（`console.error` 后 `continue`，`:1463-1473`），原生条目仍能当选。
5. 若第三方在内部渲染共享卡片，卡片自身崩溃由 `FactoryErrorBoundary` 兜住，渲染
   `<div data-factory-error="conversation.approval.card" />` 且不注销定义（`:473-490,1049-1053`）。

**恢复原生 UI 的做法**：① 在 `select` 里维护“健康开关”，不可用时返回 `null`（需一次重渲染触发重选：可用
`ctx.slots.onEntryError`，`registry.ts:438-445`，监听到自己崩溃后 dispose 自己的注册，注册表 mutation 会驱动 outlet 重渲染；
从同步 `componentDidCatch` 里 dispose 是否安全 `UNVERIFIED`，建议放微任务）；② 组件内部再包一层 error boundary，失败时
**只用 `renderFactorySlot('conversation.approval.card', …)` 渲染裸卡片**（无需任何 import）；③ 兜底刷新页面。

## 8. 可复用性

- 源码：`ApprovalCard`、`ApprovalPanel` 都是 `export function`（`ApprovalCard.tsx:14`、`ApprovalPanel.tsx:9`）。
- 包入口：**不导出**。`APP\src\client\index.ts:16-24` 只有 `export type`；构建产物末尾仅 `exports.apply=apply; exports.inject=inject;`。
  `exports` 虽有 `"./src/*"`（`APP\package.json:25`），但官方规则明确禁止（`docs\subsystems\slots.md:225`）：
  “Import another feature package only for declarations with `import type`; never import or re-export its runtime values.”
  浏览器模块表只给 seed 词和已注册工厂（`docs/research/client-plugin.md:140-151`），深引 TSX 能否解析 `UNVERIFIED`，且不合约定。
- 但**卡片**有官方 Factory 出口，且所有 slot 条目都能拿到 `renderFactorySlot`：
  ```tsx
  // REND\src\client\scoped-slots.tsx:603（standardKit，SessionEntry 在 :719-725 调用）
  const kit: InjectedProps = { ...standard, renderFactorySlot: boundRenderFactorySlot(entry) }
  ```
  官方先例：CUA 的 `ApplicationApproval` 本身就是 chain 条目，却直接渲染共享卡片
  （`dsh-cua\src\client\ApplicationApproval.tsx:33-46`，`renderFactorySlot('conversation.approval.card', {...})`）。
  即：第三方**能**把原生卡片组件包进自己的 chrome（把 Factory 返回值再套一层），**不能**复用 20 行的 `ApprovalPanel` 适配层；
  `PendingApproval` 只能用结构化鸭子类型，不能用 `instanceof`/运行时 import。
- README 有没有写“第三方可替换审批 UI”：**没有**。`APP\README.md:11` 只描述本插件 “takes over the Conversation composer”；
  `:40` 说共享 Factory 可复用（“Application consent can reuse the card…”）但 “the caller owns identity verification and saved grants”。
  可依的官方说明只有 `CONV\README.md:147-193` 的 “Temporary composer entries”（示例正是 pending 期间注册 chain 条目并在 `finally` dispose）
  与 `slots.md:54-69` 的 chain 语义。

## 9. 结论：第三方接管审批 UI 的可行路径

### 路径 A（推荐，能抢 chain）：`priority < 1` 注册 `conversation.composer`

```ts
ctx.slots.inject('conversation.composer', () => ctx.slots.register({
  name: 'conversation.composer',
  priority: 0,                    // 必须 < 1；同档会排在原生之后而抢不到
  select: ({ pendingInteraction }) =>
    pendingInteraction !== undefined && (pendingInteraction as { kind?: string }).kind === 'approval'
      ? pendingInteraction : null, // 鸭子类型，不要 instanceof / 运行时 import
  locale: 'approval',             // 可复用原生词典
}, MyApprovalComposer))
```

组件内复用原生卡片（不重写卡片本体）：

```tsx
const p = props.matched as { key: string; toolName: string; callId?: string; reason?: string;
  answerable: boolean; answer: (o: 'allowed-once' | 'rejected') => Promise<void> }
return <MyChrome>{props.renderFactorySlot('conversation.approval.card', {
  requestKey: p.key, title: p.reason ?? p.toolName,
  ...(p.callId === undefined ? {} : { callId: p.callId }),
  canAnswer: () => p.answerable,
  onAllow: () => p.answer('allowed-once'),
  onReject: () => p.answer('rejected'),
})}</MyChrome>
```

| # | 风险 | 依据 | 等级 |
|---|---|---|---|
| A1 | 必须显式 `priority < 1`；同档/更大值输给原生 | `slots.md:69`、`slot-catalog.ts:841`、`scoped-slots.tsx:1452-1456` | 高 |
| A2 | 不能 import 原生组件/类值；`instanceof` 跨包不可靠 | `slots.md:225`、`index.ts:16-24`、`lib/client.js` | 高 |
| A3 | 自己抛错后原生**不自动**恢复：chain 不 abdicate + fallback 隐藏 → composer 空白 | `scoped-slots.tsx:1386-1392,1519-1529,465` | 高 |
| A4 | 你的 `select` 抛错会被弃权、原生接管（可作降级） | `scoped-slots.tsx:1463-1473` | 低 |
| A5 | 抛 `SlotAssemblyError` 会穿透 boundary | `scoped-slots.tsx:455` | 中 |
| A6 | 接管期间默认 composer 被隐藏；无审批时 `select` 必须返回 null | `scoped-slots.tsx:1519-1529`、`ConversationContent.tsx:174-178` | 高 |
| A7 | 传输仍在原生：禁用 ui-approval 后没有 `PendingApproval`，需自己监听 `approval/request` | `APP…index.ts:90-109`、`dsh-api-remotes…:29` | 中 |
| A8 | 同会话只投影一个 pending；并发审批排队显示 | `SESS…:486-506` | 中 |

### 路径 B（抢不到 chain / 不适合抢 composer 时的替代）

| # | 方式 | 能做 | 不能做 | 依据 / 风险 |
|---|---|---|---|---|
| B1 | 注册 `conversation.approval.detail`（single，owner `{callId}`） | 替换卡片里的“关联工具调用详情” | 改标题/按钮/回答；只有带 callId 的审批才渲染 | `APP…slots.ts:45-59`、`ApprovalCard.tsx:20`；single 按 priority 择一、`replaceRisk: 'shadows-shipped-ui'`（`slot-catalog.ts:215`） |
| B2 | 同名 `registerFactory('conversation.approval.card')` 覆盖 | 让原生与 CUA 都渲染你的卡片 | 无法复用原生实现；语义 `UNVERIFIED` | `APP…index.ts:93-96`；Factory 选项无 priority（`registry.ts:102-110`） |
| B3 | `conversation.composer.dock` / `shell.overlay` 追加常驻 UI | 附加提示/审计/按钮 | 隐藏原生卡片、接管回答 | `CONV…slots.ts:315`、`ui-chat\apply.ts:343-350` |
| B4 | Host 侧 answerer / SDK `approvalRequests` | 机器策略、自动批准 | 不是 UI；无人类审批卡 | `dsh-user-approval\README.md:32`、`dsh-sdk-protocol\README.md:30` |
| B5 | 自己 `ctx.remote.$on('approval/request')` 自建 pending+UI | 完全绕开 ui-approval 数据面 | 与原生 answerer 竞争；失去原生降级 | `APP…index.ts:107-109`、`remote-events.ts:81-98`；风险最高 |

**判断**：A 是唯一“接管原生审批卡片”的受支持路径，且成本低（一个 chain 条目 + 复用共享 Factory 卡片）；真正的坑不在抢座位，而在“抢到后崩溃不会自动回退”以及“不能 import 原生适配层/类”。

## 10. UNVERIFIED 清单

1. `SlotCore` 中未传 `priority` 的 chain 条目默认档位，以及 `order` 是否参与 chain 排序（ui-slots 未独立发布、源码在压缩的 frontend bundle；文档只说升序+注册序，`ErasedRegisterOptions` 却同时保留 `order`）。
2. 第二个同名 `registerFactory('conversation.approval.card')` 的行为（覆盖/丢弃/报错）。
3. 在 `SlotErrorBoundary.componentDidCatch` 同步栈里 dispose 自己注册是否安全（未实测）。
4. 第三方 bundle 通过 `dsh.client.external` 深引 `@deepseek-ai/dsh-client-ui-approval/src/client/ApprovalCard.tsx` 是否可解析（且违反 `slots.md:225`）。
5. 以上全部基于 0.2.2-rc.5；跨版本 `ApprovalCardInput`/chain 契约可能变化。
