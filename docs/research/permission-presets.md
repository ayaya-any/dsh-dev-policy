# DSH 权限选择菜单（permission presets）研究报告

目标：**@deepseek-ai/dsh 0.2.2-rc.5**（ASAR 内实际文件）。只读研究：未安装、未改 Profile、未写插件代码；本文件是唯一写入。引用格式 `包名/src/文件.ts:行`（按本机 ASAR 内 `src/*.ts`，`lib/*.js` 与之一致）。

```
BASE    = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai
PROFILE = C:\Users\admin\.dsh\profiles\desktop
```

方法：① 文件工具直读 ASAR 内确切路径；② 打包 Electron 以 Node 运行（`ELECTRON_RUN_AS_NODE=1`）遍历目录/全包检索；③ Live Host `cordis_inspect_query`（`Service.listService`）核对 `ctx.permissionPresets` 的运行时方法目录；④ 只读读 `PROFILE/package.json`、`cordis*.yml`。Client Slot 的 live 树因 Inspect 入参校验拒绝未取到（`"input" must be an object`），§5 全部来自源码。

---

## 1. 这个菜单是什么：三层数据 + 两个表面

| 层 | 类型 | 来源 | 生命周期 |
|---|---|---|---|
| 部署 Config 层 | `Config.presets: Record<string, PresetSpec>` | Loader 行 `id: permission` 的 `config` | 进程内固定 |
| 进程目录层 | `PermissionCatalog { options, defaultOptions, defaultPreset }` | `ctx.permissionPresets.catalog()` Remote | 随 Auto 贡献变 |
| 会话投影层 | `PermissionSelection { currentValue }` | Session projection key `permissions` | 与日志同寿、可重放 |

```ts
// dsh-permission-presets/src/index.ts:57-67 —— 一个条目在 Config 里的全部字段
export interface PresetSpec {
  sandbox: SandboxMode        // 要写入的 sandbox/mode
  approval: ApprovalPolicy    // 要写入的 approval/policy
  name?: string               // 显示标签，缺省用表 key
  description?: string        // 一句用户说明
}
// dsh-permission-presets/src/types.ts:13-33 —— wire 形状
export interface PresetOption { value: string; name: string; description?: string }
export interface PermissionCatalog {
  options: PresetOption[]        // 当前可选，按贡献顺序（= 配置表序 + 活动 auto）
  defaultOptions: PresetOption[] // 仅配置表条目，可作未来会话默认
  defaultPreset: string
}
// dsh-permission-presets/src/types.ts:36-39
export interface PermissionSelection { currentValue: string }
```

**没有图标字段**：图标是 Client 按 value 硬编码，只认 4 个值，表外值无图标但仍渲染（`dsh-client-ui-permission-presets/src/client/PermissionSelect.tsx:28-38`）。

默认 Web（本机 desktop Profile）的条目就是 base patch 给出的三条：

```yaml
# dsh-base/cordis.patch.yml:264-276
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only:          { sandbox: read-only,          approval: ask }
      workspace-write:    { sandbox: workspace-write,    approval: ask }
      danger-full-access: { sandbox: danger-full-access, approval: never }
```

Client 把这三个 key 换成 `Read Only / Workspace Write / Full access`（`dsh-client-ui-permission-presets/src/client/presentation.ts:15-19`、`:44-53`）；表外 key 按 kebab-case 标题化（`:32-35`）。`custom` 是派生显示态、永不作为可选条目（`dsh-permission-presets/src/index.ts:73`、`:384-390`）。

两个 UI 表面 + 一个 Settings 行，别混：

1. **输入框工具行的 chip**：Slot `conversation.input.permission`，注册于 `dsh-client-ui-permission-presets/src/client/index.ts:177-184`，渲染于 `dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx:528-531`（`renderSlot('conversation.input.permission', { locked })`），下拉是 `Menu`（`PermissionSelect.tsx:164-192`）。这就是「输入框下方的权限选择菜单」。
2. **`/permission` popup**：`ctx.commandUi.decorate` 挂到宿主 `/permission` 命令（`client/index.ts:186-201`），与 chip 共用同一 process catalog。
3. **General Settings 默认行**：Slot `settings.general.item`，只写设置命名空间 `permission` 的 `defaultPreset`，只影响**之后新建**的会话（`client/index.ts:169-175`；`settings-store.ts:110-140`；host 侧 `index.ts:224-228`）。

---

## 2. 条目从哪来；第三方能否增加一个条目

### 2.1 只有 Config 表 + 固定 Auto，没有注册表/provider API

```ts
// dsh-permission-presets/src/index.ts:283-298
get names(): readonly string[] {
  return [...Object.keys(this.presets), ...(this.autoAdmit === undefined ? [] : [AUTO_PRESET])]
}
@Remote('catalog')
catalog(): PermissionCatalog {
  return { options: this.names.map(n => this.optionOf(n)),
           defaultOptions: Object.keys(this.presets).map(n => this.optionOf(n)),
           defaultPreset: this.defaultSettings().defaultPreset }
}
```

`permission-presets/catalog-changed` **只是无 payload 的通知**，不是贡献入口：

```ts
// dsh-permission-presets/src/types.ts:41-50
'permission-presets/catalog-changed'(): void   // "Payload-free by design: consumers subscribe first, then re-read the complete catalog."
```

运行期唯一改目录的公开 API 是**固定身份的独占槽**：Auto 的 bundle 在服务内部写死，且重复注册直接抛错：

```ts
// dsh-permission-presets/src/index.ts:83-86
const AUTO_PRESET_SPEC: PresetSpec = { sandbox: 'danger-full-access', approval: 'ask' }
// :306-316
registerAuto(admit: () => void): () => Promise<void> {
  return this.ctx.effect(() => {
    if (this.autoAdmit !== undefined) throw new Error('permission: preset "auto" is already registered')
    ...
```

README 明说边界：`dsh-permission-presets/README.md:60`「**Callers cannot publish another preset through a generic contribution API**」；`:135`「**The configured preset table is fixed for the plugin lifetime** — only the fixed Auto contribution can change the live process catalog without reloading this service」。

**结论：没有通用的预设贡献/注册 API。** 全包检索 `registerPreset|contributePreset|presetProvider|addPreset|registerPermission` 零命中；本次 live `Service.listService` 实查 `permissionPresets` 的方法目录也只有 `catalog / registerAuto / current / resolve / optionOf / set`（2026-11-27）。

### 2.2 但 Config 可被 Loader patch：第三方 Bundle **可以**加条目（必须整表重述）

Loader 的合并语义是「整块替换 `config`，不深合并」：

```ts
// @deepseek-ai/cordis-plugin-include/src/patch.ts:102-105
for (const [key, value] of Object.entries(overrides)) { if (key === 'id') continue; target[key] = value }
// dsh-app-boot/src/config-schema/document.ts:29（对外契约）
// "Other patches replace supplied fields; config is replaced wholesale, not deep-merged."
// dsh-base/cordis.patch.yml:2-10
// "Later bundle patches and the user's profile cordis.patch.yml address these rows by id,
//  with the last write winning per row. A patch replaces the targeted row's whole config rather than merging into it"
```

层序 = `PROFILE/package.json` 的 `dsh.profile.bundles` 数组顺序，再叠用户 patch（`dsh-app-boot/src/profile.ts:689-712`；`composeEntries` 见 `:755-761`）。本机 `PROFILE/package.json:6-12` 的顺序是 `dsh-base → dsh-web-app → dsh-context → dsh-pet → dsh-dev-policy`，所以**本 Bundle 的 patch 在 base 之后生效，可覆写 `id: permission`**。

**确切写法**（放进本 Bundle 的 `cordis.patch.yml`；`name` 断言不匹配会被跳过并告警，`patch.ts:97-100`）：

```yaml
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only:          { sandbox: read-only,          approval: ask }
      workspace-write:    { sandbox: workspace-write,    approval: ask }
      dev-policy:         # 新增条目；custom/auto 是保留名（index.ts:209-214）
        sandbox: workspace-write   # 与当前默认 bundle 相同 → 选中时不写 knob 事件（§7-A）
        approval: ask
        name: 'Dev policy'
        description: '保留工作区沙箱；由 dsh-dev-policy 复核受管工具调用。'
      danger-full-access: { sandbox: danger-full-access, approval: never }
```

由源码推出的四个硬约束：

1. **必须整表重述**内置三条，否则菜单里内置条目消失（表即 `Object.keys(this.presets)`）。
2. **表序影响默认值**：`defaultPreset` 未显式配置时，构造器取 `derive(EMPTY_KNOBS)` 的**第一个**匹配项（`index.ts:218-223`、`:348-361`）。base patch 不设 `defaultPreset`，默认 bundle 是 workspace-write+ask，故同 bundle 条目必须排在 `workspace-write` **之后**。
3. **两个第三方 Bundle 互相覆盖**：同一行 config 是 last-write-wins 整块替换（`patch.ts:102-105`），多 Bundle 想加条目必须写进同一条 config 协作。
4. 条目对整个进程所有会话生效，不能按会话/Agent 隐藏。

### 2.3 本机当前没有 `auto`

`auto` 只由 `dsh-experimental-auto-review` 组合时贡献（`.../src/index.ts:783-786`）。本机 `PROFILE/package.json` 的 bundles 不含它；遍历所有 bundle patch，仅该包自己的 `cordis.patch.yml:2-3` 有 `auto-review` 行。故本机菜单 = 三条内置；第三方 `registerAuto()` 目前不会撞车，但用户一旦启用 Auto review 就会撞 `preset "auto" is already registered`（`index.ts:308`）。

---

## 3. 选中后发生什么；Host 如何读「当前选中项」

### 3.1 写路径：一条 Session 事件（+ 最多两条 knob 事件），不写 settings/domain

chip 与 popup 都只提交命令行：`live.command('/permission <preset>')`（`dsh-client-ui-permission-presets/src/client/index.ts:133-142`、`:199`）→ 宿主命令处理器（`dsh-permission-presets/src/index.ts:254-275`）→ `apply()`：

```ts
// dsh-permission-presets/src/index.ts:403-417（核心）
private apply(session: Session, name: string, setApproval: (p: ApprovalPolicy) => void): void {
  const spec = this.resolve(name)
  if (name === AUTO_PRESET) this.autoAdmit?.()
  const current = this.current(session)
  const knobs = this.permissionState(session)
  const updateKnobs = (): void => {
    if (spec.sandbox !== (knobs.sandbox ?? this.ctx.shell.sandboxMode)) setSandboxMode(session, spec.sandbox)
    if (spec.approval !== (knobs.approval ?? this.ctx.approval.config.policy ?? 'ask')) setApproval(spec.approval)
  }
  if (current !== name) session.append('permission/preset', { preset: name })
  updateKnobs()
}
```

事件是 **log-only**（durable、可重放、不进模型 transcript、非 surface）：`index.ts:45-55` 声明 `'permission/preset': { preset: string }`；`dsh-session/src/known-event-types.ts:50` 收录；`dsh/docs/persistence-schema.json:34` 标 `"surface": false`。knob 各走自己的 canonical setter：`session-mode.ts:53-55`（只 append `sandbox/mode`）、`dsh-user-approval/src/index.ts:117-122`（只 append `approval/policy`）。

UI 路径的额外副作用：命令传的是 `ctx.approval.setPolicy(agent, policy)`（`index.ts:271`），策略真的变化时会向模型注入一条「用户改了审批策略」的 user 消息（`dsh-user-approval/src/index.ts:211-222`）；而 `set()` 用无通知的 `setApprovalPolicy`（`index.ts:398-400`）。

### 3.2 Host 读取当前选中的确切方法

**推荐（第三方可用）**：`ctx.permissionPresets.current(session): string`（`index.ts:343-345`），返回配置 key / `'auto'` / `'custom'`。内部读 `permissions` 投影状态：

```ts
// index.ts:88-99
export interface KnobState {
  preset: string | null        // 最后一次 permission/preset 的 payload
  sandbox: SandboxMode | null  // 最后一次 sandbox/mode
  approval: ApprovalPolicy | null
}
```

其它等价/辅助读法：

- 该投影 host state = `KnobState + seeded`，**wire view 只有 `{ currentValue }`**：`index.ts:236-246`（`wire: { view: state => ({ currentValue: this.derive(state) }) }`）。
- 注册表旧接口 `ctx.sessionProjections.stateOf(session, 'permissions')` 可读任意已注册投影（会打 deprecation 警告，只适合诊断）：`dsh-session-projection/src/index.ts:446-465`。
- 只看 knob：`ctx.sandboxPolicy.overrideOf(session)`（`dsh-sandbox-policy/src/index.ts:268-270`）、`ctx.approval.overrideOf(session)`（`dsh-user-approval/src/index.ts:279-281`）。
- 不要自己扫 `permission/preset` 日志；源码把读取收敛到投影/服务。

### 3.3 新建/恢复会话也带选择

`agent/created` 前插钩子给每个 Agent 钉初始权限（`index.ts:231-235`、`:247-249`）：全新会话写 `defaultPreset` + 两条 knob；seeded/部分初始化的会话只补缺失事实并保留已有值（`index.ts:429-457`）。所以接管逻辑必须覆盖「新建即带你的预设」和「恢复重放」，不能只看用户点选。

---

## 4. 与 `sandboxPolicy.resolve()` 的 mode、审批策略的关系

**会改**——这正是 preset 的定义；但只改两类 knob。

```ts
// dsh-sandbox-policy/src/index.ts:208-220（节选）
return {
  mode: request.mode ?? (session === undefined ? undefined : this.overrideOf(session)) ?? this.defaultMode,
  workspaceRoot: this.sessionWorkspaceRoot(session), ...
// :268-270
overrideOf(session: Session): SandboxMode | undefined {
  return this.sandboxModeProjectionHandle.stateOf(session) ?? undefined
}
```

部署默认来自 base patch 的 `sandbox-policy` Config（`dsh-base/cordis.patch.yml:243-247`：`mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'`），并经 shell 能力事实暴露（`dsh-shell/src/index.ts:69-76`；`dsh-pwsh-sandbox/src/index.ts:75-85` 取 `ctx.sandboxPolicy.defaultMode`）。

审批：`effective = override ?? config.policy ?? 'ask'`，且 `'never'` 在 waterfall **之前**直接 rejected：

```ts
// dsh-user-approval/src/index.ts:270-272
private effectivePolicy(session) { return this.overrideOf(session) ?? this.config.policy ?? 'ask' }
// :296-301
if (this.effectivePolicy(session) === 'never') return 'rejected'
```

| 选择 | `resolve().mode` | 审批 | 备注 |
|---|---|---|---|
| `read-only` | 写 `sandbox/mode` → read-only | 若不同则写 `ask` | 已运行进程保持旧策略（`sandbox-policy:200-207`） |
| `danger-full-access` | → danger-full-access | → `never` | 不再限制；审批问题直接 rejected |
| bundle 与当前相同的自定义条目 | **不写** | **不写** | 仅追加 `permission/preset`，权限零变化 |
| 只追加 `permission/preset` | 无影响 | 无影响 | 该事件只被 `derive()` 读（`index.ts:128-144`），执行侧不消费 |

`registerWritableRoot()`（`sandbox-policy:244-261`）与会话额外可写目录有关，preset 完全不触碰；`resolve()` 把配置根与运行时注册合并（`:210-219`）。

---

## 5. Client 侧：Slot、数据来源、第三方需要注册什么

```ts
// dsh-client-ui-conversation/src/client/contract/slots.ts:352-355
/** Current-session permission control inside the composer tool row; ... */
'conversation.input.permission': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
```
```tsx
// dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx:528-531
<div className={css.modes}>
  {sessionId === undefined ? null : renderSlot('conversation.input.permission', { locked })}
  ...
```
child 声明在 `dsh-client-ui-conversation/src/client/apply.ts:471`。**kind 是 `single`**：只能一个占用者，内置 Client 包已占用（`dsh-client-ui-permission-presets/src/client/index.ts:177-184`）。

数据来源：

- 可选条目 = Remote `catalog()`：
  ```ts
  // dsh-client-ui-permission-presets/src/client/catalog.ts:130-149
  const operation = this.ctx.remote.permissionPresets.catalog().then((result) => { ...; this.store.set({ value: result.value }) })
  ```
  依赖在 `client/index.ts:59-63` 的 `inject` 显式列 `'remote.permissionPresets'`；失效订阅 `ctx.remote.$on('permission-presets/catalog-changed', ...)`（`catalog.ts:44-54`，事件名在转发白名单 `dsh-api-remotes/src/remote-events.ts:49`）。
- 当前值 = Session 投影 `permissions`：`session.projections.faceOf('permissions').getSnapshot()`（`client/index.ts:72-75`；组件里 `useProjection('permissions')`，`PermissionSelect.tsx:80`）。
- 选项映射：`optionsOf()` 把每条映射成 `SelectOption { id, label, detail, active }`，只有 `auto` 加 badge，只有 `danger-full-access`/`auto` 加风险确认（`client/index.ts:78-106`）。

**第三方要注册什么：**

- 走 §2.2 的 Config patch → **什么都不用注册**。菜单渲染的是 `catalog.options` 全量数组，label 用 `optionOf()` 的 `name`（`index.ts:384-390`），缺省 kebab-case 标题化。代价：无图标、无风险确认、文案不走产品 locale。
- 想在输入框下方加**独立控件**：不能塞进 `conversation.input.permission`（single），可用同层 list Slot `conversation.input.left` / `right`（`slots.ts:320-325`）。需要自带的浏览器半侧（`package.json` 的 `dsh.client` + `exports["./client"]`，结构可参考 `PROFILE/node_modules/dsh-pet/package.json` 与 `dsh-context/cordis.patch.yml` 注释）。但那已不是「权限菜单里的选项」。

---

## 6. 有没有「不改变宿主权限、只让某插件接管」的既有机制

### 6.1 有先例但会改权限：Auto review

`dsh-experimental-auto-review` 就是「只有选中才接管」的官方实现：发布固定 `auto` 预设 + 在 `tools/pre-execute` 前插闸门，**按会话读当前选择**：

```ts
// dsh-experimental-auto-review/src/index.ts:741-751（节选）
const stopListener = ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
  const agent = exec.agent
  if (agent === undefined || (exec.parent === undefined && exec.name === RUN_CODE_NAME)) return next()
  if (permissionPresets.current(agent.session) !== AUTO_PRESET) return next()   // ← 只在选中时接管
  ...
// :783-786
const stopContribution = permissionPresets.registerAuto(() => { if (!accepting) throw new Error(...) })
```
拒绝按策略分流（`never` 直接 deny，`ask` 让下游先表态再转 `ask`，`:770-776`）；卸载时把仍选中 auto 的会话迁到 full access（`:787-801`）。注入声明见 `:153`。**但它不是零权限变化**：`auto` 的 bundle 写死 `danger-full-access + ask`（`dsh-permission-presets/src/index.ts:83-86`），且身份/locale/徽标/确认框都由内置 Client 写死（`client/index.ts:86-104`、`PermissionSelect.tsx:28-33`）。

### 6.2 可复用的通用接管点

| 接管点 | API | 出处 |
|---|---|---|
| 执行前闸门 | `ctx.on('tools/pre-execute', handler, { prepend?: true })` → `allow/deny/cancel/ask` | `dsh-tools/src/events.ts:6-18`、`contracts.ts:366-379` |
| 审批应答者 | `ctx.on('approval/request', (req, next) => ...)`（waterfall，agent scope） | `dsh-user-approval/src/types.ts:78-92`；实例 `dsh-acp/src/index.ts:158`、`dsh-sdk-jsonrpc-server/src/server.ts:123` |
| 工具可见性/硬校验 | `ctx.tools.restrict()` / `ctx.tools.guard()` | `dsh-tools` 方法目录（live 实查） |
| 读当前选择 | `ctx.permissionPresets.current(session)` | `dsh-permission-presets/src/index.ts:343-345` |

本仓库插件已在用 `tools/pre-execute`（`E:\Tools\dsh-dev-policy\src\index.ts:83-90`，「先让宿主链路决定，只会收紧」），所以「按选择接管」只需再加一个 `current()` 判断。

### 6.3 「按会话的插件开关」：不存在

插件行启用/禁用是**进程级 Profile 组合**（Loader rows / `plugin_manager.set_plugin`），没有按 Session 的插件开关 API。最接近的是 **Agent preset**（按声明式组合选某 Agent 的 tools / prompt sections / skills；`ctx.agentPresets.select(agent, id)` 只允许首轮前，见 `dsh-tool-cordis/src/api-catalog.ts:166-253`、`:243-246`；README `dsh-agent-preset-registry/README.md:12,46-48`）。它既不是权限菜单、也不改权限 knob，不能作为本任务路径。

---

## 7. 结论：第三方 Bundle 的可选实现路径

### 路径 A（推荐）：Config patch 加条目 + `current()` 门控，bundle 与现状相同 → 选中时权限零变化

成立依据（全部出自上文源码）：

1. 条目来自 Config 表，Loader patch 可整块覆写（§2.2）；
2. 若新条目 `sandbox/approval` 与「当前生效值」相同，`apply()` 只追加 `permission/preset`，两条 knob 因值相同都不写（`index.ts:408-416`）；
3. `derive()` 因「最后选择仍匹配」继续返回你的 key（`index.ts:348-361`），故 `current(session) === '<你的key>'` 是可靠的接管信号；
4. 反选回内置条目同理：只追加一条 `permission/preset`，knob 不变。

实现要点：

- `cordis.patch.yml` 加 §2.2 的 `- id: permission` patch（整表重述，自己的条目排 `workspace-write` 之后）；
- Host 插件 `inject` 加 `permissionPresets`（字符串注入即可；第三方包不要 `import` ASAR 内包——本机 `PROFILE/node_modules/@deepseek-ai` 不存在，本仓库也只用 `ctx: any`）；
- 在 `tools/pre-execute` 里先 `await next()` 再读 `ctx.permissionPresets.current(exec.agent.session)`，等于自己的 key 才施加额外审查（与现有 `src/index.ts:83-90` 的「只收紧」结构一致）；
- 新会话/恢复会话也要覆盖：`current()` 在 `agent/created` 时已可读（pinning 先于普通创建观察者，`index.ts:231-235`），无需订阅；
- Client 零改动；菜单自动出现「Dev Policy」条目（无图标、无风险确认）。

风险：

1. **整块替换**：upstream 未来给 `Config` 加预设字段时，你的 patch 会变成过期配置，升级 rc 后需复核 `dsh-base/cordis.patch.yml` 的 presets 表。
2. **多 Bundle 冲突**：另一个 Bundle patch 同一行会整体覆盖你（last-write-wins，`patch.ts:102-105`）。
3. **它会被列为“未来会话默认”**：`defaultOptions` 含全部配置条目，General Settings 会把它作为可选默认（`settings-store.ts:44-54`）；用户设成默认后所有新会话都带你的身份（bundle 相同故仍不改 knob）。
4. **表序敏感**：放在 `workspace-write` 之前会改变隐式 `defaultPreset`（`index.ts:218-223`）。
5. **保留名**：不能用 `custom`/`auto`（`index.ts:209-214`）。
6. **只在“当前 bundle 相同”时零变化**：用户正在 `danger-full-access` 时选中你的条目会降回 workspace-write+ask（preset 的语义就是 bundle）；若想从任何模式选中都不改权限，需为每个起始 bundle 各加一条，或接受一次权限变更并在文档说明。
7. **无风险确认**：Client 只对 `danger-full-access`/`auto` 弹 RiskConfirmation（`client/index.ts:94-104`），别人可能误以为你的条目“无副作用”。
8. `permission/preset` 只是用户意图，不是执行开关；接管逻辑不要依赖 knob 事件推断（`custom` 场景会失配）。

### 路径 B（不能改内置行 config / 需要完全隔离时）

- **B1 复用 `registerAuto()`**：仅当 Auto review 未启用、且能接受 `danger-full-access + ask` 和内置 Auto 文案（“Auto review” + EXP 徽标 + 风险确认）时可行；等于劫持别人的产品身份，且与 Auto review 互斥（第二次注册即抛，`index.ts:308`）。不建议。
- **B2 自建同层控件**：在 `conversation.input.left`/`right`（list，session scope，`slots.ts:320-325`）注册自己的菜单，自带 Host/Client 两半；会话状态用自定义 Session 事件 + 自定义 projection（两种声明都是 merge-extensible，可参照 `dsh-permission-presets/src/index.ts:45-55` 与 `types.ts:52-63`；`ctx.sessionProjections.register` 见 `dsh-session-projection/src/index.ts:322-338`），接管点仍用 `tools/pre-execute`。代价：不是“权限菜单里的选项”，而是并列控件，且要构建/联调 Client bundle。
- **B3 整体替换菜单**：`- id: ui-permission, disabled: true` 关掉内置 Client 行（`dsh-web-app/cordis.patch.yml:450-451`），由自己的 Client 占用 `conversation.input.permission`。代价最高、最易随版本破碎。

### 建议

选 **A**：它是唯一「菜单真的多一项 + 只有本插件被选中才接管 + 选中动作本身不改变宿主权限」的组合，实现量是一段 YAML patch + 现有 `tools/pre-execute` 里的一个 `current()` 判断。B2 只在“绝对不能碰内置行 config”的前提下才有意义。

### `UNVERIFIED:` 清单（未执行验证，只读约束下不可测）

1. `UNVERIFIED:` 从 **bundle 层**（而非用户 profile 层）用 `- id: permission` 覆写 `config` 在本机真实启动时生效并出现在菜单——源码路径（`profile.ts:689-712` 层序 + `patch.ts:62-105` 按 id 覆盖）完全支持，但未实际重启验证。
2. `UNVERIFIED:` 覆写后用户已存的 `defaultPreset`（settings 层）是否原样保留。`dsh-settings/src/index.ts:168-185` 的 `mergeLayers` 是「设置层递归叠在 Config 之上」，理论上保留，未实测。
3. `UNVERIFIED:` 本机 Client 的 `conversation.input.permission` 实际占用者与 Slot 树（Client `Slots` Inspect 因入参校验失败）；结论基于 `ui-permission` 行（`dsh-web-app/cordis.patch.yml:450-451`）与源码。
4. `UNVERIFIED:` `ctx.sessionProjections.stateOf(session, 'permissions')` 在 live 会话返回的确切对象（源码 `index.ts:107-116` 的 zod schema 为 `{preset,sandbox,approval,seeded}`，未运行时读取）。
5. `UNVERIFIED:` 本机 desktop Profile 当前会话是否已落到 `custom`；这会影响“零变化”条目的首次切换观感（按 §3.3，pinning 只补缺失事实，不覆盖已有值）。
6. `UNVERIFIED:` 若同时启用 `dsh-experimental-auto-review`，两个「按 `current()` 接管」的插件在 `tools/pre-execute` 上的先后（都用 `prepend`）是否互相遮蔽，需实测（auto-review 用 `{ prepend: true }`，`:781`）。
