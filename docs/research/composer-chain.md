# DSH 0.2.2-rc.5 — 接管 `conversation.composer` chain 与用 `useChat` 按 `callId` 关联工具调用

只读研究。目标：已安装的 DeepSeek Harness **0.2.2-rc.5**（ASAR 内），profile `desktop`。
`BASE = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai`；
`SHELL = BASE\dsh-web-frontend\dist\assets\index-Ciz7DZxv.js`（1,065,938 B，压缩成 1 行）。

方法：`read` 直读 ASAR 内确切路径的 `src/*.ts(x)`；目录遍历/全文搜索用 `pwsh` + `$env:DSH_NODE_EXECUTABLE`（`ELECTRON_RUN_AS_NODE=1`）跑 `fs.readdirSync`/`readFileSync`。`dsh-client-ui-slots` **不是独立包**（只在 `devDependencies`，`dsh-client-ui-renderer\package.json:43`），其 `SlotCore` 实现被打进 `SHELL`，故排序/默认值证据用**字节偏移**（`@NNNNNN`）标注；类型面在生成目录 `BASE\dsh-cordis-client-runner\src\client\api-catalog.ts`（带 `declaration:` 字面量），逐座位契约在同目录 `slot-catalog.ts`。

结论速览：

1. `chain` 不是排序列表而是**选举**：按 `priority` **升序**逐个调 `select(owner)`，**第一个返回值 `!== null` 的条目**独占渲染，返回值作为 `matched` prop 传入。
2. `priority` **缺省 0**、升序、同值按注册先后；`order` 对 chain **完全无效**。
3. `select` **必须显式 `return null`** 才算弃权；返回 `undefined` 会**当选**（判据是 `matched !== null`）。
4. `conversation.composer` 的 owner props 只有 `sessionId` / `session` / `pendingInteraction`，**没有 `callId`**。
5. `useChat` 不是可 import 的函数，而是 session 作用域下发的**框架 prop**。
6. 审批与工具调用**共用 `callId`**（同名字段、同为 string）；交互身份 `key`（`approval:N`）是另一回事。

## 1. `chain` 类型座位的语义

### 1.1 注册期：chain 只校验 `select` 存在

`SHELL@591459` 起 `SlotCore.register` 的 kind 分支，chain 分支仅一句：`case "chain": if(e.select===void 0) throw new Error(\`chain slot "${e.name}" requires options.select\`); break;`。`single`/`keyed`/`list`/`hoc` 都做**同 priority 重复检查**并抛 `already has a registration … register at a different priority to shadow it (lowest renders)`，**chain 不做**，允许同 priority 共存。`select` 被原样存入条目（`...e.select!==void 0?{select:e.select}:{}`），不包装。类型侧 `dsh-client-ui-renderer\src\client\registry.ts:93-96` 的两个字段注释即语义：`select?: (owner: never) => unknown`（*Chain-slot routing selector (pure; the core validates presence for chain targets)*）、`priority?: number`（*Chain-slot explicit ordering override (ascending; registration order otherwise)*）。

### 1.2 排序：`priority` 升序，缺省 0

`SHELL@593476` 同一次 register 的收尾（`c = [...r.entries, l]` 排序后赋回 `r.entries`）：`list`/`hoc` 用 `(d,f) => (d.options.priority??0)-(f.options.priority??0) || (d.options.order??0)-(f.options.order??0)`；**其余 kind（含 chain）只用 `(d,f) => (d.options.priority??0)-(f.options.priority??0)`**。

**默认 `priority = 0`**；**升序** → 数字越小越先被尝试，因此**越小越优先**。`order` 只在 `list`/`hoc` 作次级键，对 chain 不参与排序。**同值**：比较器返回 0，`Array.sort` 自 ES2019 起保证稳定，且条目「先追加再排序」，故同 priority 时**先注册者在前**（渲染器注释同此：`scoped-slots.tsx:1452-1453` 的 `ties keep registration sequence`）。

### 1.3 选举：第一个 `!== null` 的值当选

`dsh-client-ui-renderer\src\client\scoped-slots.tsx:1451-1480`（节选；注释原文 *the first non-null election renders, decliners never mount*）：

```tsx
if (spec.kind === 'chain') {
  let elected: ReactNode = null
  for (const entry of entries) {
    let matched: unknown
    try { matched = (entry.select as (owner: object) => unknown)(ownerProps) }
    catch (error) { console.error(`chain selector crashed in '${slotKey}' …treating as declined:`, error); continue }
    if (matched !== null) { elected = guarded(entry, entryKeyOf(entry), { ...ownerProps, matched }); break }
  }
  return renderChainResult(slotKey, elected, opts, Anchor)
}
```

- **胜出者**：`priority` 最小且 `select` 返回非 `null` 的那一条；**只有它挂载**。
- **返回值含义**：胜出组件的 `matched` prop。类型由 `MatchedShare` 生成 —— `api-catalog.ts:756`：`export type MatchedShare<E extends SlotEntryDef, M> = E['kind'] extends 'chain' ? { matched: M } : object;`，`M` 由 `register` 从 `select` 返回类型推断（`api-catalog.ts:531` 的 `ComposedProps` 含 `MatchedShare<SlotMap[K], M>`）。
- **`select` 抛错**：`catch` → `console.error` → `continue`；整链与 fallback 完好，该条目退化为弃权。注释称「reported like a crashed entry」，但代码**没有**调用 `host.reportEntryError`，`onEntryError` 通道收不到。
- **返回 `undefined`**：`undefined !== null` 为真 → **当选**，且 `matched === undefined`。最大坑。
- 每次渲染重跑 `select`（纯函数、无挂载副作用）；注册变更前条目数组引用稳定。

### 1.4 非胜出者与 fallback

`scoped-slots.tsx:1512-1531` 的 `renderChainResult`：`!overlay` 时 `return elected ?? opts.fallback`；`overlay` 时把 `opts.fallback` 包进 `data-chain-overlay-fallback` 锚点，`style.display = elected === null ? 'contents' : 'none'`，再并排渲染 `elected`。

**非胜出条目永不挂载**。兜底只有 owner 的 `opts.fallback`；`overlay: true` 时它**始终挂载**，仅被 `display:none` 隐藏。`opts.fallbackOnly === true` 时**连选举都不跑**（`scoped-slots.tsx:1364-1366`）。

### 1.5 `conversation.composer` 的实际调用点

`dsh-client-ui-conversation\src\client\skeleton\ConversationContent.tsx:174-178`：`renderSlotChain('conversation.composer', { sessionId, session, pendingInteraction }, { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true })`。

owner props 就是 `{ sessionId, session, pendingInteraction }`。**fallback = 原生 composer**（`composerBar`，`:165-172`，内含 `conversation.composer.bar` 的 `InputBar`）——它**不是** chain 条目，第三方「shadow」不掉它，它只是 fallback。无 Session 时走 `fallbackOnly`，**不选举**；`overlay: true` + 外层 `composerSeat` 的 sticky 注释（`:180-188`）确认 elected 与 fallback 是兄弟节点。

### 1.6 胜出者拿到的 props

`scoped-slots.tsx:672`：`<Comp {...kit} {...injected} {...slotInjected.props} {...contextual} {...ownerProps}>`。

| 层 | 内容 | 本座位 |
|---|---|---|
| `kit` | standard（框架 props 全套，§6）+ `renderFactorySlot` + `t`（有 `locale`）+ `useStore`/`actions`（有 `store`）+ `renderSlot`/`renderSlotChain`/`SessionProvider`（有 `children`） | 非空 |
| `injected` | 条目自己 `inject()` 的返回值 | 由注册者决定 |
| `slotInjected.props` | **座位级** inject（`SlotMap` 的 `inject`） | 空（本座位未声明） |
| `contextual` | 座位级 `hooks` → `use<Name>`（需 `hookContext`） | 空 |
| `ownerProps` | `{ sessionId, session, pendingInteraction, matched }` | 非空 |

`children` 只对 `hoc` 有意义；chain 拿到 `undefined`。

## 2. `conversation.composer` 的 `ComposerChainProps`

声明 `dsh-client-ui-conversation\src\client\contract\slots.ts:286-290`（注释原文：*Selector-routed replacements for the current Session's resident composer; fixed overlays must portal to the document body because the docked composer contains them.*）：`'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerChainProps }`。

完整接口（`contract/slots.ts:651-659`）——**三个字段，全部必填**，类型里都显式含 `undefined`：

```ts
export interface ComposerChainProps {
  sessionId: SessionId | undefined                          // 当前 Session 身份
  session: SessionSnapshot | undefined                       // 生命周期快照，无选中 Session 时缺席
  pendingInteraction: SessionPendingInteraction | undefined   // 本 Session 待答交互
}
```

| 字段 | 类型 | 含义 | 可选 |
|---|---|---|---|
| `sessionId` | `SessionId \| undefined` | 当前 Session 身份 | 必填字段，值可为 `undefined` |
| `session` | `SessionSnapshot \| undefined` | `running`/`openState`/`blank`…（`dsh-api-session-controller\src\client\contract\snapshot.ts:69-94`） | 同上 |
| `pendingInteraction` | `SessionPendingInteraction \| undefined` | 最高优先级待答交互，**用 `kind` 判别** | 同上 |

**有 `pendingInteraction`、有 `session`、没有 `callId`**；本座位无 `inject`、无 `hookContext`、无 `store`。`SessionPendingInteraction` 是声明合并联合（`dsh-client-ui-session\src\client\index.ts:41-57`），全仓仅两个成员：

| `kind` | 值类型 | 声明处 |
|---|---|---|
| `'approval'` | `PendingApproval` | `dsh-client-ui-approval\src\client\contract\slots.ts:22-27` |
| `'question'` | `PendingQuestion`（问题/plan-review） | `dsh-client-ui-user-questions\src\client\contract\slots.ts:11-16` |

`PendingApproval`（`ui-approval…slots.ts:84-98`）：`kind:'approval'`、`key`（`approval:<n>`）、`toolName`、**`callId: ToolCallId | undefined`**、`reason`、`displayReason`、`result: Promise<ApprovalDecision>`。已占用该座位（`slot-catalog.ts:876-881`，优先级见 §8.1）：`client-ui-approval ApprovalPanel`、`client-ui-subagent SubagentReadOnlyComposer`、`client-ui-user-questions QuestionComposer`、`cua ApplicationApproval`。

## 3. `conversation.approval.card` 是否在 conversation 契约里？

**没有。** `dsh-client-ui-conversation\src` 全文搜 `approval` 仅 1 条命中且是 CSS 选择器（`client/stop-shortcut.ts:41` 的 `[data-approval-key]`）；搜 `kind: 'chain'` 仅 3 条，全是 `conversation.composer`（`apply.ts:350`、`contract/slots.ts:290`、`contract/slots.ts:372`）。

它声明在 **`dsh-client-ui-approval`**，且**不是 `SlotMap` 的 Slot，而是 `SlotFactoryMap` 的 Factory**（`ui-approval\src\client\contract\slots.ts:35-43`）：`scope: 'session'`、`props: ApprovalCardInput`、`locale: 'approval'`、`children: { 'conversation.approval.detail': { kind: 'single', scope: 'session' } }`。

- **「kind」**：不属于 `single/list/keyed/chain/hoc`——它是 **Factory**，用 `ctx.slots.registerFactory` 注册（`ui-approval\src\client\index.ts:93-96`），用 `props.renderFactorySlot('conversation.approval.card', props)` 实例化。
- **owner props = `ApprovalCardInput`**（`:206-230`）：`requestKey`、`title`、`description?`、`warning?`、`subject?`、**`callId?: ToolCallId`**、`allowLabel?`、`canAnswer()`、`onAllow()`、`onReject()`、`onAlways?()`。
- 其**子座位** `conversation.approval.detail` 才是 Slot（`kind:'single'`、`scope:'session'`），owner props `ApprovalDetailOwnerProps { callId: ToolCallId }`（`:45-59`），并下发 `useChat` 等（`slot-catalog.ts:187-207`）；已占用者 `client-ui-chat ApprovalCommand`。

## 4. `useChat` 的确切导出与签名

### 4.1 它是 prop，不是可 import 的函数

**类型**导出：`@deepseek-ai/dsh-client-ui-chat/client` → `index.ts:44` 的 `export type { … UseChat … }`，定义在 `chat\src\client\contract\slots.ts:37-38`：`/** Selector hook over the current Conversation binding's Chat target. */ export type UseChat = SnapshotSelectorHook<ChatSnapshot>`。**值**：以框架 prop 下发（声明合并，`chat…slots.ts:402-406` 的 `interface SessionStandardProps { useChat: UseChat }`）。绑定实现 `dsh-client-ui-renderer\src\client\bind.ts:20-26`：`useSyncExternalStoreWithSelector(subscribe, getSnapshot, undefined, sel, eq)`，**默认相等性 `Object.is`**（`:16`）。可用范围：只有 session / session-maybe 座位；`conversation.composer` 是 `scope:'session'`，**有** `useChat`（`slot-catalog.ts:862`）。

### 4.2 签名

`type UseChat = <S>(sel: (s: ChatSnapshot) => S, eq?: (a: S, b: S) => boolean) => S`（`SnapshotSelectorHook`：`api-catalog.ts:1032` — `export type SnapshotSelectorHook<T> = <S>(sel: (s: T) => S, eq?: (a: S, b: S) => boolean) => S;`）。

### 4.3 按 `callId` 取 `name` / `arguments` / `result`

`ChatSnapshot`（`chat\src\client\contract\snapshot.ts:110-118`）= `order`、`nodes`、`locations`、`navigation`、`timeline`、`legacy`。`ChatNodeStore`（`:33-55`）**没有 `callId` 索引**，只有 `get(key)` / `source(key)` / `values()` / `turnDataSource()`，因此**只能扫描**。产品自身的权威范式 `chat\src\client\chat\ApprovalCommand.tsx:33-41`：

```tsx
const command = useChat((snapshot) => {
  for (const node of snapshot.nodes.values()) {
    const root = node.kind === 'tool-call' ? (node as ChatNode<'tool-call'>).data.root : undefined
    if (root !== undefined && root.callId === callId && !('kind' in root) && root.phase === 'start') return commandOf(root)
  }
  return undefined
})
```

同文件 `:17-26` 的 `commandOf` 证明**参数是 JSON 字符串**：`const args = JSON.parse(call.argsRaw) as Record<string, unknown>`，再取 `call.name === 'terminal_send' ? args.text : args.command`。工具调用块（`dsh-client-ui-conversation\src\client\contract\records.ts`）：

| 类型 | 行 | 形 |
|---|---|---|
| `ToolCallHead` | `:272-286` | `callId`、`parentCallId?`、`name`、`turn`/`step`/`time`、`subCalls`、`args: ToolArgs` |
| `ToolArgs` / `PreparingToolCall` | `:298` / `:301-303` | `= PartialArguments`；`phase:'preparing'`（**无 `argsRaw`**） |
| `StartedToolCall` / `RunningToolCall` | `:305-309` / `:311-312` | `phase:'start'` + `argsRaw: string`；`= PreparingToolCall \| StartedToolCall` |
| `ToolCallBlock` / `ToolResultNode` | `:314-315` / `:162-185` | `= RunningToolCall \| ToolResultNode`；`kind:'tool-result'`、`callId`、`name`、`args`、`call: { name; argsRaw } \| null`、`content`、`isError`、`error?`、`subCalls` |

取用映射：

| 想要 | 判据 | 字段 |
|---|---|---|
| `name` | `phase === 'start'` | `root.name` |
| `arguments` | 同上 | **`root.argsRaw`（JSON 字符串，需 `JSON.parse`）**；或 `root.args` |
| `result` | `'kind' in root`（`isSettledTool`） | `root.content` / `root.isError` / `root.error` |

辅助判定是**值导出**（`chat\src\client\contract\chat-nodes.ts:119-135`，经 `index.ts:58` 导出）：`isSettledTool(block)` / `isRunningTool(block)`（后者即 `!('kind' in block)`）。`args` 是**惰性读取器** `PartialArguments`（`dsh-util-values\src\partial-json.ts:76`；读者 `closed() keys() has(k) complete(k) stringLength(k) text(k) textPrefix(k,max) value(k)`，`:208-291`；文档 `:70-75` 声明读者全 total、缺失/类型不符返回 `undefined`、绝不抛错）。第三方直接用 `argsRaw` 最省事。

### 4.4 失败 / 未完成时的取值

| 情形 | 取值 | 依据 |
|---|---|---|
| Chat 视图构建器尚未注册 | `EMPTY_CHAT_SNAPSHOT`：`nodes.get()`→`undefined`、`values()`→空数组 | `chat…snapshot.ts:145-171` |
| `callId` 不在已加载窗口 | 扫描不到 → `undefined` | `ToolResultNode.call === null` 即「paired call 落在窗口外」，`records.ts:175-176` |
| 仍在流式准备（`phase:'preparing'`） | **无 `argsRaw`** | `records.ts:301-303` |
| 已派发无结果 | `StartedToolCall`，无 `content` | `records.ts:305-315` |
| 节点被隐藏 | 仍能扫到（`values()` 给 materialized nodes），`node.visibility === 'hidden'` | `snapshot.ts:53-54`、`chat-nodes.ts:13` |

## 5. `callId` 在 Chat 侧与审批侧是否同一个标识？

**是**，两侧都是 `string`/`ToolCallId`、**字段名都叫 `callId`**，语义都是 Session 日志 `tool/call` 的 `data.callId`。

| 侧 | 字段 | 来源 |
|---|---|---|
| Chat 节点 | `ToolCallHead.callId` / `ToolResultNode.callId` | `records.ts:274`、`:168`；投影 `conversation-nodes\tool.ts:45` `callId: String(match.event.data.callId)`；`event-projection.ts:119` `{ kind:'tool-call', callId: String(block.id), name: block.name, argsRaw: block.arguments }` |
| 审批 owner props | `ApprovalDetailOwnerProps.callId` | `ui-approval…slots.ts:55-59` |
| 审批卡片输入 | `ApprovalCardInput.callId?: ToolCallId` | `:219` |
| 待答交互 | `PendingApproval.callId: ToolCallId \| undefined` | `:91-92`、`:116` |
| Host 请求 / 审计事件 | `ApprovalRequestEvent.callId?`、`approval/asked.callId?` | `dsh-user-approval\src\types.ts:63-75`、`:44-49` |
| 转发 | `...req.callId !== undefined ? { callId: req.callId } : {}` | `dsh-user-approval\src\index.ts:255` |

**不同之处是交互身份，不是 `callId`**：`PendingApproval.key` = `` `approval:${n}` ``（进程内自增，「渲染身份 + 一次性重挂载轴」，`ui-approval…slots.ts:112-114`），与工具调用无关；`PendingApproval.result` 是 `Promise<ApprovalDecision>`；`sessionId` 独立携带。

**关联做法**：`pendingInteraction?.kind === 'approval'`（产品写 `instanceof PendingApproval`，`ui-approval\src\client\index.ts:100-101`）→ 取 `pendingInteraction.callId` → 按 §4.3 扫 `useChat`。**风险**：`callId` 是**可选**的（`PendingApproval.callId` 可为 `undefined`，卡片侧同样 `callId?`），关联必须写成可失败路径。

## 6. 其它可用于关联的 hook

`conversation.composer` 的 `standardProps` 全量见 `slot-catalog.ts:851-871`；类型源头 `ui-session\src\client\index.ts:152-187`、`ui-chat…slots.ts:402-406`、`ui-conversation…slots.ts:395-411`。

| prop | 签名 | 用途 |
|---|---|---|
| `useChat` | `<S>(sel: (s: ChatSnapshot) => S, eq?) => S` | **按 `callId` 关联工具调用（§4）** |
| `useSession` | `SnapshotSelectorHook<SessionSnapshot>` | 当前 Session 生命周期 |
| `sessionId` | `SessionId`（session 作用域恒有值） | Session 身份 |
| `useProjection` | `(key) => V \| undefined` 或 `(key, selector, eq?)` | Host 计算投影 |
| `useSessions` | `SnapshotSelectorHook<SessionListState>` | 列表 + 当前选择 |
| `useSessionStatus` | `SnapshotSelectorHook<SessionStatusSnapshot>` | **`SessionStatus.pendingInteraction`** 的按 id 视图 |
| `useInput` | `SnapshotSelectorHook<InputState>` | composer 输入机 |
| `inputActions` | `InputActions` | 稳定输入动作 |
| `useConversation` | `SnapshotSelectorHook<ConversationSnapshot>` | 目标无关会话装配 |
| `useAccess` | `(action: RemoteEndpoint) => boolean` | 当前 Peer 权限 |

另有 `useTrajectory`、`usePanelInfo`、`useResource`、`useRemoteAccess`、`useContextMenu`、`useWorkspaces`、`useSessionAccess`、`useWorkspaceAccess`、`useSessionRetainInfo`（同表）。

`UseProjection`（`dsh-api-session-controller\src\client\sessions\projection-store.ts:38-45`）是双载：`(key: K) => SessionProjectionMap[K] | undefined`，或 `(key: K, selector, eq?) => S`。`SessionProjectionMap` 是空表 + 声明合并（`dsh-session-projection\src\types.ts:42`），投影名随组合变化，`undefined` 一律表示能力缺失。已知键：`permissions`（`dsh-permission-presets\src\types.ts:53-62`）、`userQuestions`（`dsh-user-questions\src\types.ts:139`）、`plan`（`dsh-plan-mode\src\types.ts:41`）、`goal`（`dsh-goal\src\types.ts:129`）、`inbox` / `modelSelection`（`dsh-agent\src\types.ts:60`、`:97`）、`conversationContinuation` / `sessionListMetadata` / `imageLimits`（`dsh-api-session-controller\src\types.ts:18-28`）。

**没有 `pendingInteraction` 这个投影键**：待答交互走 `SessionStatus.pendingInteraction`（`ui-session\src\client\index.ts:59-67`）与本座位直接给的 `ComposerChainProps.pendingInteraction`。

## 7. renderer 的错误边界行为

`scoped-slots.tsx:444-469`（骨架）：`SlotErrorBoundary` 的 `getDerivedStateFromError` 对 `SlotAssemblyError` / `HocContentError` **原样重抛**，其余 `return { failed: true }`；`componentDidCatch` 打 `console.error(\`slot entry crashed in '<slot>':\`, error)` 并调 `onEntryError`；`render` 在 `failed` 时返回 `this.props.crashed ?? <Anchor data-slot-error={this.props.slotKey} />`。

chain 的报送开关（`scoped-slots.tsx:1386-1392`；注释 *Shadowing kinds abdicate on crash (the cell falls to its next survivor); chain reports without abdicating — election alternatives resolve at select time, and retiring a crashed elected entry would change the static crash face.*）：

```tsx
const onEntryError = (error) => { host.reportEntryError(slotKey, entry, error, { abdicate: spec.kind !== 'chain' }) }
```

core 侧（`SHELL@596850`）：`abdicate` 为真才 `this.abdicated.add(t)` + `markDirty`；为假只广播 `{ abdicated: false }`。

**结论**：既不是「整条链失败」，也不是「该条目被摘掉、其余继续」，而是「**当选者被替换成空崩溃面**」（`<div data-slot-error="conversation.composer">`，因为 `guarded()` 的 session 分支未传 `crashed`）：**登记簿不变、不重新选举**。重新选举只在当选者本身改变时发生，而 React key 是 `entryKeyOf(entry)`（`:366-385`），同一条目仍是当选者 → key 不变 → `failed` 持续。对比：`single`/`keyed`/`list` 崩溃会 abdicate 并落到该单元下一个幸存者，全干涸时渲染 `deadCell()`（`:1436`）；`hoc` 用 `abdicate:false` 且把内层内容当 `crashed`（`:1139-1141`）。

**对「原生 UI 自动兜底」的意义：不能自动兜底。** 因为调用点用 `overlay: true`（§1.5）：第三方当选 → `elected !== null` → 原生 `composerBar` 包裹层 `display:none`；第三方抛错 → 边界把 `elected` 换成空 `div`，但 `abdicate:false` + `select` 仍非 `null` → `elected` 仍非 `null`；于是原生 composer **保持隐藏**，用户看到**空白 composer 区域**。**唯一会自动恢复原生 UI 的路径**是让 `select` 返回 `null`：此时 fallback 的 `display` 变回 `contents`，原生 composer 立刻可见（它一直挂载，状态没丢）。另外 `select` 抛错已被 `catch`，但 `SlotAssemblyError`（缺 provider、声明 `locale` 却无 locale face 等）会重抛到上层，属刻意 fail-loud。

## 8. `ctx.slots.register` 对 chain 条目的选项全集

服务层擦除视图 `registry.ts:84-100` 即权威字段表（`SlotCore` 的 `BaseOptions` 未导出类型，但字段与 core 实际读取的一一对应）：`name: string`、`children?`、`store?`、`inject?`、`key?`、`id?`、`order?`、`label?`、`select?: (owner: never) => unknown`、`priority?: number`、`locale?: string`、`registrant?: string`。

| 选项 | 必填 | 对 chain 的作用 |
|---|---|---|
| `name` | **必填** | 必须是已声明座位；未声明抛 `slot "…" is not declared (a parent entry's children table must declare it)`（`SHELL@591459`） |
| `select` | **必填**（chain 专属硬校验） | 缺则抛 `chain slot "…" requires options.select`；语义见 §1 |
| `priority` | 建议显式 | 缺省 `0`；升序，越小越优先（§1.2） |
| `inject` | 可选 | 返回值成为 `injected` 层；其 `hooks` 子表绑定成 `use<Name>`（`scoped-slots.tsx:188-207`） |
| `locale` | 可选 | 合成 `t` prop；**声明了却无 locale face → `SlotAssemblyError`**（`:604-613`） |
| `children` | 可选 | 声明子座位；**只有含 chain 子座位才拿到 `renderSlotChain`**（`:628-630`） |
| `store` | 可选 | 绑定 Store，给 `useStore`+`actions`（`:617-623`）；工厂形式每次出现新建句柄（`registry.ts:477-480`） |
| `id` / `key` | 可选 | 服务 `list`/`keyed`/`hoc`；chain 不按 id 分组、也无重复检查，写不写不影响选举 |
| `order` | 可选 | **对 chain 完全无效**（排序只用 `priority`） |
| `label` | 可选 | 供 owner 投影显示文本；本座位不投影标签 |
| `registrant` | 可选 | 诊断署名，缺省取 `ctx.fiber.name`（`registry.ts:481`）；只影响日志/错误文案 |

座位级另有 `inject`（`SlotMap` 声明的 `SlotInjectOf`），但 `conversation.composer` **未声明**，故没有座位级 inject。

### 8.1 已占用优先级（决定第三方要写多少）

| 条目 | `priority` | 来源 |
|---|---|---|
| `client-ui-subagent` SubagentReadOnlyComposer | **-10** | `dsh-client-ui-subagent\src\client\index.ts:110-115` |
| `cua` ApplicationApproval | **-1** | `dsh-cua\src\client\mount.ts:39-43` |
| `client-ui-user-questions` QuestionComposer | **未写（=0）** | `dsh-client-ui-user-questions\src\client\index.ts:382-393` |
| `client-ui-approval` ApprovalPanel | **1** | `dsh-client-ui-approval\src\client\index.ts:97-106` |

想抢在所有四个之前 → `priority < -10`（如 `-100`）；想只在其后兜底 → `> 1`（如 `100`）并让 `select` 在 `pendingInteraction !== undefined` 时返回 `null`。

### 8.2 静态插件 vs 动态浏览器半侧

`dsh-cordis-client-runner\src\client\guard.ts:125-132`：*Shadowing kinds get a page-local rank. Later registrations sort first; chain slots keep their own election (select order) untouched.* 代码为 `if (spec === undefined || spec.kind !== 'chain') { priority = env.allocatePriority(); options.priority = priority }`。

- **动态浏览器半侧包**：非 chain 座位被自动分配「低于所有出厂条目」的 priority（故 CLIENT_NOTES `slot-catalog.ts:75` 说「Do NOT pass `priority`」）；但 **chain 座位不分配**，`priority` 原样透传。
- **静态第三方 client 插件**（`package.json` 的 `dsh.client` + `exports["./client"]`，走 `ctx.slots.register` 直连 `SlotRegistry`）：**完全没有自动分配**（`SHELL` 内搜不到 `allocatePriority`）。所以静态插件**必须自己写 `priority`**，否则默认 0，会输给 `-10`/`-1`。

## 结论：第三方接管 composer chain 并关联工具调用的最小可行方式

```ts
// 静态 client 插件入口（dsh.client.platform='web'，exports['./client'] 指向产物）
export const inject = ['slots']                    // 不声明就注册不上
type Props = PropsRuntime<'conversation.composer'> & { matched: PendingApproval }

export function apply(ctx: Context) {
  ctx.slots.inject('conversation.composer', () => ctx.slots.register({
    name: 'conversation.composer',
    priority: -100,                                // 必须自己给：出厂占用 -10 / -1 / 0 / 1
    locale: 'my-ns',                               // 可选；声明了就必须有 locale face
    select: ({ pendingInteraction }) =>            // 弃权只能 return null
      pendingInteraction?.kind === 'approval' ? pendingInteraction : null,
  }, MyComposer))
}

// 产品范式：ApprovalCommand.tsx:34-40
function findCall(s: ChatSnapshot, callId: string): ToolCallBlock | undefined {
  for (const node of s.nodes.values()) {
    if (node.kind !== 'tool-call') continue
    const root = (node as ChatNode<'tool-call'>).data.root
    if (root.callId === callId) return root
  }
  return undefined
}

function MyComposer({ matched, useChat }: Props) {   // 默认相等性是 Object.is：只选原始值或传 eq
  const name    = useChat(s => matched.callId && findCall(s, matched.callId)?.name)
  const argsRaw = useChat(s => {                     // 参数是 JSON 字符串；仅 phase==='start' 才有
    const r = matched.callId ? findCall(s, matched.callId) : undefined
    return r === undefined || 'kind' in r || r.phase !== 'start' ? undefined : r.argsRaw
  })
  const result  = useChat(s => { const r = matched.callId ? findCall(s, matched.callId) : undefined
    return r !== undefined && 'kind' in r ? r : undefined })
  // …渲染自己的 composer；固定定位浮层必须 portal 到 document.body
}
```

落地检查单：① 先 `inject`（座位只在 `conversation.content` Factory 注册期间存在，`slot-catalog.ts:875`）；② `select` 必给；③ 弃权只 `return null`；④ `priority` 显式写（`< -10` 抢位，`> 1` 兜底）；⑤ owner props 只有三件，`callId` 从 `pendingInteraction` 取；⑥ `callId` 可能缺失，须降级；⑦ `useChat` 是 prop 不是 import；⑧ 选择器返回原始值或传 `eq`（`bind.ts:16,24` 默认 `Object.is`）；⑨ **崩溃不会回退到原生 UI**，必须自己兜住，宁可 `select` 返回 `null` 也别抛错；⑩ 固定定位浮层 portal 到 `document.body`（座位契约原文，`contract/slots.ts:286-289`）。

### 对既有文档的一处更正

`docs/research/client-plugin.md:21` 写「组件渲染崩溃 = 该 slot 条目被 abdicate 并替换为 `<div data-slot-error>`」。该结论**只对 shadowing kind（single/keyed/list）成立**；**chain 座位不 abdicate**（`scoped-slots.tsx:1391`），因此 chain 的崩溃面是「静态」的：条目留着、当选不变、不会回落到 owner fallback。

### UNVERIFIED

- `UNVERIFIED:` chain 崩溃（`abdicate:false`）时 `getVersion`/`markDirty` 是否变化 —— 只在 `abdicate:true` 分支看到 `markDirty`，推断「不触发重渲染」但未逐行验证。
- `UNVERIFIED:` `select` 抛错路径的注释称「reported like a crashed entry」，代码却只有 `console.error`，未见 `host.reportEntryError`；可能注释过时，未在测试/产物中找到印证。
- `UNVERIFIED:` 动态浏览器半侧包若**显式**给 chain 写 `priority`，runner 的 ledger/审计是否改写它 —— `guard.ts:128-132` 显示不动，但无测试佐证。
- `UNVERIFIED:` `ChatNodeStore.values()` 在历史窗口截断时的确切内容。仅由 `ToolResultNode.call === null`（`records.ts:175-176`）与 `snapshot.timeline` 间接推断，未读实现。
- `UNVERIFIED:` 无 Chat 视图构建器时 `useChat` 是否一定给 `EMPTY_CHAT_SNAPSHOT`（而非抛错）—— `snapshot.ts:146` 注释这么说，未追到注入点。
- `UNVERIFIED:` 第三方以 `< -10` 接管后，`client-ui-approval` 是否仍有其它生效交互路径（如 toast/横幅）；仅确认了 chain 侧被抢占。
