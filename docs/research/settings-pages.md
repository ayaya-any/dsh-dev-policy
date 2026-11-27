# DSH「插件自己的子设置页面」可行做法 — 只读源码研究

目标：**`@deepseek-ai/dsh` 0.2.2-rc.5**（ASAR 内）+ live `desktop` profile。只读：未改 Profile、未装包、未跑 pnpm。

```
BASE    = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai
PROFILE = C:\Users\admin\.dsh\profiles\desktop
```

方法：`read` 精确读 ASAR 路径；列目录/搜字符串用打包 Electron 运行时（`ELECTRON_RUN_AS_NODE=1` + `fs`）。`cordis_inspect_query` 的 client 查询本会话超时（无页面应答），故运行时 Slot 树未取到——结论全部来自随包 `src/`、README 与 profile 里两个真实第三方 bundle。引用为包相对路径 `包名/src/file.ts:行号`。

> 版本错配：`dsh-client-ui-primitives` / `dsh-client-ui-slots` **无独立包目录**（`BASE` 下不存在），只存在于浏览器模块表种子（§5）；关于它们的结论只能引用调用方或打包产物。

---

## 1. Slot 拓扑：两套外壳

### 1.1 Settings 对话框（`sidebar.settings` 的占位者）

SlotMap 契约源是 `dsh-client-ui-settings/src/client/contract/slots.ts`（settings 域基座拥有 slot 类型，渲染它的 shell 不是所有者，`:1-10`）。真正**声明**这些 slot 的是 ui-settings-general 对 `sidebar.settings` 的一次注册（`dsh-client-ui-settings-general/src/client/index.ts:232-247`）：

```ts
ctx.slots.register({ name: 'sidebar.settings', locale: NS, store: shellStore,
  children: { 'settings.section': { kind: 'list', scope: 'root' },
    'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
    /* 另有 launcher/trigger/header/action/close/onboarding */ },
  inject: shellInjected }, SettingsRoot)
```

`settings.general.item` 由 General section 声明（`ui-settings-general/src/client/index.ts:266-273`），`settings.plugins.tab` 由 Plugins section 声明（`ui-settings-plugins/src/client/index.ts:76-84`：**“子页面”不是 slot，而是该 section 在 `children` 里声明出来的 slot**）。内容列只渲染**当前选中**的 section，owner props 只有 `close`（`SettingsRoot.tsx:108-110`）；导航图标按 section id 二次寻址、未注册回落齿轮，且要求图标 registration 的 `id` 等于目标 section 的 `id`、`label` 不显示（`SettingsRoot.tsx:92-94`；`slots.ts:58-65`）；tab 由 section 按 `label` 出按钮、按 `id` 挂 `renderSlot('settings.plugins.tab', {}, { only: row.id })`（`PluginsSettingsSection.tsx:57-115`）。

### 1.2 Plugins 页面（侧栏 `plugins` 面板）— 当前插件配置的主场

`main` 注册一次声明整套 slot（`ui-plugin-manager/src/client/index.ts:129-149`）：`plugins.add.actions` / `plugins.tab` / `plugins.item`(list)、`plugins.bundle.activation` / `plugins.bundle.config` / `plugins.row.config`(keyed)、`plugins.detail.actions|badge|section`(list)。相关的三条（契约 `slot-contract.ts:132-187`）：

| slot key | kind | 注册选项 | owner props | 渲染位置 |
|---|---|---|---|---|
| `plugins.item` | list | `id`(必填)、`order`、`label` | `PluginConfigViewProps` | Official 卡片一行(`summary`) + 卡片页正文(`page`，带 `form`) |
| `plugins.bundle.config` | keyed | `key` = **bundle 包名** | 同上 | bundle 详情页，描述后、rows 前；**只 `view:'page'`，不带 `form`** |
| `plugins.row.config` | keyed | `key` = `` `${包名}#${rowId}` `` | 同上 | 该 row 的独立页（row 上出现 Configure），带 `form` |

`plugins.item` 有明确禁令：“OCCUPIED by the official settings pages … a bundle's configuration belongs in `plugins.bundle.config` or `plugins.row.config` instead.”（`slot-contract.ts:145-153`）。渲染点 `PluginManagerPage.tsx:611`(item 摘要)、`:665`(item 页+`form`)、`:711`(row 页+`form`)、`:822`：

```tsx
{renderSlot('plugins.bundle.config', { view: 'page' }, { entryKey: pkg.name })}   // 无 form
```

是否出现由 ledger 决定：`configLedgerSource` 把三个 slot 投影成 `{ items, bundles:Set<key>, rows:Set<key> }`（`config-ledger.ts:40-77`），详情页 `ledger.bundles.has(pkg.name)` 才画 `data-plugin-config` 段（`PluginManagerPage.tsx:819-825`）——**没注册就没有配置区，也不显示空壳**。

**该往哪注册**：推荐 `plugins.bundle.config`（key = 自己的包名），理由见 §3；要“Settings 左侧独立页”用 `settings.section`（+ 可选 `settings.section.icon`）；只要一行开关用 `settings.general.item`（`slots.ts:86-107`）。**不要** `plugins.item`（官方保留位）、**不要** `root`（single slot 会被阴影化，`registry.ts:28-46` 专门警告）。

---

## 2. 注册方式

### 2.1 `ctx.slots.inject(key, callback)`：`key` 是**目标 slot 名**（不是 owner id、不是插件 id）

语义 = 把注册绑到“该 slot 的生命周期”：声明消失即撤、重现即重跑、随调用者 fiber 卸载（`dsh-client-ui-renderer/src/client/registry.ts:194-271`）：

```ts
/** The callback runs synchronously when the declaration already exists; otherwise it runs inside the
 *  declaring `register()` call after the declaration is committed. Collapse disposes the effect and a later
 *  declaration runs it again. … plugin unload cancels a pending wait and removes any active contribution. */
inject(key: keyof SlotMap & string, callback: () => SlotInjectionEffect): () => void
```

`SlotInjectionEffect = (() => void) | Iterable<() => void>`（`:117`），故常见 `function* () { yield ctx.slots.register(...) }`。**必须**包在 `inject` 内：往未声明的 slot 注册直接抛错（`:181-184`）。

### 2.2 `ctx.slots.register(options, Component)` 选项字段（`registry.ts:83-100`）

```ts
name: string        // 必填：目标 slot key
id?: string         // list/hoc 必填（同 id 重复注册抛错）
key?: string        // keyed 必填
order?: number      // list 升序排序
label?: string | (() => string)          // thunk 每次投影重读 → 自动跟随语言
locale?: string     // 字典命名空间：渲染器据此合成 `t` 座位
inject?: () => Record<string, unknown>   // 注入面：返回值成为组件 props（hooks.* → useXxx）
children?: Record<string, SlotSpec>      // 自己声明子 slot（section 才需要）
select?/store?/registrant?               // chain / store 句柄 / 诊断
priority?: number   // 阴影化手段（同格取最低者）；插件作者不要传
```

list/hoc 按 `(priority, order)` 升序；`keyed` 缺 `key`、`list`/`hoc` 缺 `id`、`single` 同 priority 第二份注册均抛错（SlotCore，实现在前端产物 `dsh-web-frontend/dist/assets/index-Ciz7DZxv.js` 的 `AN` 类）。

### 2.3 组件 props = owner props + 框架座位

- **owner props**：`settings.section` → `{ close }`（`slots.ts:134-137`）；`plugins.*` 配置类 → `{ view, form? }`（`slot-contract.ts:26-31`）。
- **`t`**：注册带 `locale: NS` 时合成（`registry.ts:96-98` “the renderer synthesizes the `t` seat from it”；类型面 `PropsLocale<'ns'>`）。
- **`renderSlot`**：本次注册用 `children` 声明子 slot 时出现（`PluginsSettingsSection.tsx:26-30`：`PropsRuntime<'settings.section'> & PropsLocale<'settings.plugins'> & PropsRenderSlots<…> & InjectFace<…>`）。
- **inject 面**：`inject: () => ({ t })` 的键成为同名 props（`dsh-pet/src/client/app.ts:194`）；`hooks:{tabs}` → 自动生成 `useTabs` 选择器 hook（`PluginsSettingsSection.tsx:18-23,33`）。standard props 全清单见 slot 目录 `dsh-cordis-client-runner/src/client/slot-catalog.ts:3077-3088`。

### 2.4 两个可照抄的真实形态

官方子页面（跟随命名空间，Host 不提供就不挂）——`ui-settings-shell/src/client/index.ts:50-52`：

```ts
ctx.effect(() => ctx.configForms.whileServed([BASH_NS, PWSH_NS], served => ctx.slots.inject('plugins.item', () =>
  ctx.slots.register({ name: 'plugins.item', id: 'shell', order: 40, label: () => t('title'), locale: NS,
    inject: () => (served.has(PWSH_NS) ? pwsh : bash).inject() }, ShellCard))), 'ui-settings-shell: page')
```

第三方 Settings 页（profile 里 `dsh-pet`）——`dsh-pet/src/client/app.ts:192-197`：

```ts
ctx.slots.inject('settings.section', function* () {
  yield ctx.slots.register(
    { name: 'settings.section', id: 'pet-config', order: 30, label: () => t('nav'), inject: () => ({ t }) },
    PetConfigSection)
})
```

---

## 3. 「插件」分区现在展示什么？第三方 bundle 已有入口吗？

- **Settings → Built-in plugins**（`settings.section` id `plugins`）：导航外壳 + tabs，唯一 tab 是**只读** “Plugin list”（`host-plugin-inventory/README.md:12,28-44`，走 Remote `pluginInventory/list`）。配置页不在这里：section 包注释 “The configuration pages of the host-plane plugins live in their own companion packages, which register into the Plugins page; this section owns the Settings navigation entry and the tab chrome only.”（`ui-settings-plugins/src/client/index.ts:1-8`）；四个官方配置页都在 Plugins 页（`slot-catalog.ts:3093-3098`）。
- **Plugins 页面**：装好 bundle 就有卡片 + 详情页（图标、标题、包名、描述、details 文档（`plugin-detail/README.md:32-38`）、`plugins.bundle.config` 段、rows、Versions、Source、`plugins.detail.section`，顺序见 `PluginManagerPage.tsx:801-838`）。**详情入口是白送的；页面里有没有表单取决于是否注册 `plugins.bundle.config`**（`:819-825`）。该座位**不带 `form`**（bundle-wide 配置可能跨多个 entry，`ui-plugin-manager/README.md:149`）；要 owner 供 values+mutate 就用 `plugins.row.config`（`:711`）或 `plugins.item`（`:665`），其 `form` 形状见 `PluginManagerPage.tsx:1565-1569`：

  ```ts
  const form = props.configForm<Record<string, unknown>>(id)      // = ctx.configForms.get(id)
  return { state: form.getSnapshot(), mutate: (ops, revision) => form.mutate(ops, revision) }
  ```

两个真实第三方（均在本机 profile）。**`dsh-context` 0.87.2** → `plugins.bundle.config`，key = 自己包名，`lib/client.js`（minified）：

```js
e.inject(['configForms'], t => { … if (typeof i.get !== 'function' || typeof i.whileServed !== 'function') return;
  t.effect(() => i.whileServed([_y], () => t.slots.inject('plugins.bundle.config', () =>
    t.slots.register({ name: 'plugins.bundle.config', key: _y, locale: _y, inject: d }, e => u.createElement(a, e)))),
    'dsh-context: plugins-page card') })      // _y = 'dsh-context'，即其 Loader entry id
```

其 `cordis.patch.yml` 是 `- insert: [{ id: dsh-context, name: dsh-context }]`。**`dsh-pet` 0.4.9** → `settings.section` id `pet-config`（§2.4），页面全自绘，配置**不进** settings 文档，自己写 JSONC + 自己的 HTTP 前缀路由（§4c）。

**结论**：`settings.plugins.tab` 是 Settings Plugins 分区的 tab 座位（现只有只读清单）；要放自定义表单，现成位置是 `plugins.bundle.config`（Plugins 页，README `:87-89` 明说 “A plugin that carries its own configuration renders it on this page rather than in Settings”，Settings 只留只读清单 `:14`）或 `settings.section`（Settings 页），两者都能放任意 React 表单。

---

## 4. 值的持久化：三条路径

### (a) `ctx.settings` / `ctx.configForms` —— 官方设置文档

**命名空间 = 该插件在 profile 里的 Loader entry id**（非包名，除非两者相同）。Host 侧 `SettingsForms` 从 `configEditor.configuration()` 逐 entry 取 `entry.options.id` 当 `ns`（`dsh-settings/src/index.ts:302-341`），所以插件**无需注册命名空间**，只要导出 `Config` schema 且 entry 在跑。

**硬限制：只有 `volatile` 字段可写。** 表单是 `volatileForm(schema)` 的过滤结果（`dsh-settings/src/schema.ts:37-47`），写入再逐路径校验（`dsh-settings/src/index.ts:385-390`）：

```ts
const form = volatileForm(schema)
if (form === undefined) throw new Error(`Plugin entry "${ns}" has no volatile fields`)                  // :387
if (path.length && !isVolatilePath(schema, path)) throw new Error(`Config field "…" is not volatile`)  // :389
```

Host 半侧最小形态（`Config` 导出即注册）：

```ts
import z from '@deepseek-ai/schemastery'
export interface Config { enabled: boolean }
export const Config = z.object({ enabled: z.boolean().default(true).volatile() })   // 可写必须 .volatile()
export function apply(ctx: Context): void {
  ctx.inject(['settings'], c => { c.effect(() => c.settings.configure({ auto: false }, ctx.fiber)) })  // 可选
}
```

Host 服务面（`dsh-settings/src/index.ts`）：`describe()`(`:302`)、`update(ns,patch,rev?)`(`:348`)、`replace(ns,section,rev?)`(`:358`)、`mutate(ns,ops,rev?)`(`:368`)、`configure({auto},owner?)`(`:266`)、`writable`(`:290`)、`documentPath`(`:292`)；每次成功变更 emit `settings/document-updated(ns, revision)`（`:317`、`:338`；事件声明 `types.ts:66-76`）。浏览器侧**不要**直连 remote，用基座服务 `ctx.configForms`（`ui-settings/src/client/config-form.ts:236-328`）：

```ts
const form = ctx.configForms.get<MySettings>('my-entry-id')   // 全浏览器共享同一 form + 写队列
form.getSnapshot()   // { status, value, base, user, revision, writable }   (config-form-types.ts:8-31)
await form.set('enabled', false)          // 单字段（带 revision 围栏，冲突自动 reload）
await form.unset('hint')                  // 清用户层 → 回落 composition 默认
await form.mutate([{ op: 'set', path: ['a'], value: 1 }])    // 原子多字段
ctx.effect(() => ctx.configForms.whileServed(['my-entry-id'], () => /* ctx.slots.inject(...) */), 'my page')
```

（API 形状 `config-form-types.ts:36-74`；`whileServed` 语义 `config-form.ts:295-327`。）失效通知由 ui-settings 的唯一 describe 镜像订阅并重读（`ui-settings/src/client/index.ts:41-52`），组件只订阅 `form`，不要轮询。**限制**：仅 volatile；payload 必须 JSON 纯净（`cloneJsonShaped`，`dsh-settings/src/index.ts:134-166` 拒 Date/Map/BigInt/循环引用）；`role('secret')` 字段永不回明文，只能按路径 `unset`/`set`（`:73-83`）。

### (b) `configEditor.edit(entry, change)` —— 直接改 profile patch

Host 服务 `ctx.configEditor`（`dsh-config-editor/src/index.ts:26-27`）：

```ts
async edit(entry: Entry, change: (current, inherited) => Record<string, unknown>): Promise<void>   // :87-90
```

内部：文件锁 → 读 profile patch YAML → `change(current, inherited)` → `fiber.resolveConfig(next)`（**完整** Config 校验，不限 volatile）→ 覆盖检测（home patch/CLI overlay 覆盖即报错）→ `writeFileAtomic` → `reconcileProfilePatches`（失败回滚）（`:91-152`）。最小形态：

```ts
const entry = ctx.configEditor.entries().find(e => e.options.id === 'my-entry-id')            // :39-44
await ctx.configEditor.edit(entry, (current, inherited) => ({ ...current, enabled: false })) // 返回整份 raw config
```

（Settings 自己的写路径就是这样：`dsh-settings/src/index.ts:383-422`。）**限制**：① Host 服务，浏览器半侧不可用；② 不做 volatile 限制 → 改非 volatile 字段会触发插件重挂载/重载（官方页刻意只动 volatile）；③ 回调返回**整份 raw config**，合并策略自己定；④ 仅对 profile patch id 唯一的 entry 有效（`entries()` 剔除重名 id）；⑤ 绕过 `expectedRevision` 冲突语义（(a) 会抛 `SettingsConflictError`）。

### (c) 插件自己写文件（真实先例 `dsh-pet`）

```ts
// host：挂前缀路由，随插件卸载摘除（dsh-pet/src/host/plugin/http-route.ts:72-78）
ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE_SEGMENT, handler /* … */ }),
  `dsh-pet: ${ROUTE_SEGMENT} asset route`)
// host：自己的文件路径集（dsh-pet/src/host/config/constants.ts:82-92）
export interface ConfigPaths { defaultFile: string; userFile: string /* ~/.dsh/dsh-pet/main-config.jsonc */; petDir: string }
// 写入：白名单重建 + writeFileSync（dsh-pet/src/host/config/save.ts:26-45）；浏览器侧 fetch(PUT `/config`)
```

（挂载前缀拼法见 `dsh-pet/src/shared/constants.ts:53-58` 的 `routePathOf(baseURI)`。）**限制**：① 与 settings 文档、`settings/document-updated`、revision 围栏、`Overridden/Reset` 语义**完全无关**（用户在 Settings 里看不到也无法重置）；② 鉴权/大 body/错误分类/断开要自己处理（`http-route.ts:78-110`）；③ 自己的校验与迁移（`save.ts`）；④ 备份/审计、home/CLI overlay 覆盖检测都没有。

**选型**：少量标量开关、要“用户覆盖/重置默认”语义 → **(a)**；非 volatile 字段、Host 侧程序化批量写 → **(b)**；非“插件配置”的大结构化数据/外部文件 → **(c)**。详见 §8。

---

## 5. 一个页面需要的最小结构

**外壳给什么**：Settings 对话框只给导航行（`label` 投影）、内容列、`close`、`t`（带 `locale` 时）、`renderSlot`（声明 children 时）；Plugins 页只给详情页骨架 + 一个 `<section data-plugin-config>` 容器与 `form`（仅 item/row）。**标题、分组、控件都要自己画**（`dsh-pet` 自绘 `h('section', …)`；官方页用 primitives 的 `SettingsForm`/`SettingsValueField`，`ui-settings-shell/src/client/ShellCard.tsx:4,26-53`）。

**能否 import `@deepseek-ai/dsh-client-ui-primitives`？编译过的 bundle 可以。** 浏览器模块表**种子**（shell 内核硬编码；打包产物 `dsh-web-frontend/dist/assets/index-Ciz7DZxv.js` 同一行）：

```js
function qJ(){return{react:rS,"react/jsx-runtime":aS,"react-dom":fS,"react-dom/client":mS,"@deepseek-ai/cordis":jC,
  zod:tN,"@tanstack/react-virtual":cN,"@deepseek-ai/dsh-client-store":NN,"@deepseek-ai/dsh-client-ui-slots":RN,
  "@deepseek-ai/dsh-client-ui-primitives":DK,"@deepseek-ai/dsh-client-ui-dockkit":FJ}}
```

这些是 **baseline externals**，无需在 `dsh.client.external` 声明（`dsh-package-manifest/src/types.ts:94-99` “Exact module-table requests beyond the implicit client baseline … Type-only imports are erased”）；解析顺序 seed → 已物化模块 → 图行 → 抛错（`dsh-client-modules/src/client/system.ts:136,328-336,383-392`）。第三方实例直接 `require('@deepseek-ai/dsh-client-ui-primitives')` 并在缺失时降级（`dsh-pet/src/client/app.ts:36-42`），其 `package.json` 把它列为 peerDependency，`dsh-context` 列为 **optional** peer。同一性由静态模块表保证：“React, React DOM, Cordis, ui-slots, and ui-primitives retain one browser identity through the web shell's static module table”（`ui-renderer/README.md:58`）。**例外**：`dsh-cordis-client-runner` 跑的“动态临时浏览器半侧”是纯 JS、无 import，只能 `React.createElement` + `styles.insert(css)`（`slot-catalog.ts:76`；`cordis-client-runner/README.md:30-34`）——那是临时半侧的限制，不是 bundle 的。另有**构建期纯度闸门**：插件包之间禁止跨插件 value import（只能 `import type`），协作走 service（`ui-settings/src/client/config-form.ts:229-235`）；primitives/slots 是库不是插件，不受限。

**主题 token**：`--dsw-*`（alias 语义色/材质/阴影）与 `--dsh-*`（字号/字体/发丝线）由 ui-theme 注入；要求 CSS 里用 `var(--dsw-alias-…)`、不写字面色（`slot-catalog.ts:76`；`ui-theme/README.md:12,28,55,64-84`）。自定义主题可经 `ctx.theme` 注册别名覆盖（`ui-theme/README.md:42-44`）。样式：官方包用 `*.module.css`，动态半侧用 `styles.insert`。

---

## 6. Client locale

服务 `ctx.locale`（Context merge 见 `dsh-client-locale/src/client/index.ts:85-86`）：

```ts
const off = ctx.locale.register('myPage', { zh, en /* … */ })   // 幂等；同 (ns,locale) 重复注册抛错  :390-441
const t = ctx.locale.bind('myPage')                            // t(key, params?)；每次调用读当前语言  :452-468
const text = ctx.locale.resolveText(wireText)                  // 解析 Host 回的 LocalizedText          :215
ctx.locale.getSnapshot() /* {active,locales,revision} */       // :228；subscribe(fn) 跟随语言切换      :239
```

组件里更省事：注册带 `locale: NS` → 渲染器合成 `t` 座位（`registry.ts:96-98`；`ShellCard` 用 `PropsLocale<'settings.shell'>`）。导航/卡片标题用 **thunk** `label: () => t('nav')`，owner 每次投影重读，**不需要**语言切换时重注册（`slot-catalog.ts:3878-3883`）。`locale/<lang>.json` + `meta.title/description` 供 Plugins 卡片/详情页显示（`ui-plugin-manager/README.md:38`）；类型合并用 `LocaleNamespaceMap`（如 `dsh-pet/src/client/settings/locales/index.ts:19`）。

---

## 7. 有没有“插件设置页”的通用机制？—— 没有

包清单只有 `bundle / profile / client` 三个作者字段（`dsh-package-manifest/src/types.ts:32-41`），`client` 只有 `platform / inject / immediately / external`（`:87-100`）——**没有 “settings 组件导出” 之类的声明位**，每个插件都得自己 `ctx.slots.register`。半成品是 Host 的 `SettingsDescriptor.autoGenerate`（默认 true，`dsh-settings/src/index.ts:312`；`configure({auto:false})` 可关 `:266-277`），注释 “Whether the UI may generate a page when no custom page exists”（`:23`），wire 上也带 `autoGenerate`（`types.ts:22-45`）。但随包客户端源码**没有任何消费者**：对 `BASE\*\src` 全量搜 `autoGenerate` 只命中 `dsh-api-settings-controller`、`dsh-settings`（生产者）、`dsh-tool-cordis/src/api-catalog.ts`（类型文档）。`UNVERIFIED:` 本版本内未发现客户端读取点，即“自动生成设置页”未落地成 UI。

---

## 8. 结论：第三方 Bundle 加子设置页的最小实现

| 目标 | slot key | 必填注册选项 | 组件拿到 |
|---|---|---|---|
| Plugins 页 → 自己 bundle 详情页（推荐） | `plugins.bundle.config` | `name`, `key:'<包名>'` | `{ view:'page' }`（**无 form**） |
| 某 row 的独立配置页 | `plugins.row.config` | `name`, `key:'<包名>#<rowId>'` | `{ view:'page', form }` |
| Settings 左侧独立页 | `settings.section`（+ `.icon`） | `name`,`id`,`order`,`label` | `{ close }` |
| Settings → General 一行 | `settings.general.item` | `name`,`id`,`order` | `{}` |

**注册代码形态**（浏览器半侧；`dsh.client.inject` 至少含 `@deepseek-ai/dsh-client-ui-settings` 与 `@deepseek-ai/dsh-client-ui-plugin-manager`，仅 types 引用亦可）：

```ts
const react = require('react'), h = require('react/jsx-runtime').jsx          // 模块表种子
const { SettingsForm, SettingsValueField } = require('@deepseek-ai/dsh-client-ui-primitives')  // 可选
function apply(ctx) {
  const t = ctx.locale.bind('acme')
  ctx.effect(() => ctx.locale.register('acme', { zh, en }), 'acme: dictionaries')
  ctx.inject(['configForms'], child => {                       // 可选服务，缺失就整段不挂
    const cf = child.configForms
    if (cf === undefined || typeof cf.whileServed !== 'function') return
    const form = cf.get('acme-coupled')                        // 命名空间 = Loader entry id
    child.effect(() => cf.whileServed(['acme-coupled'], () => child.slots.inject('plugins.bundle.config', () =>
      child.slots.register({ name: 'plugins.bundle.config', key: 'acme-coupled', locale: 'acme',
        inject: () => ({ hooks: { settings: form }, set: (k, v) => form.set(k, v) }) }, AcmeCard))),
      'acme: plugins-page card')
  })
}
```

（`dsh-context` 实测即此写法；`plugins.bundle.config` 无 `form`，想用 owner 的 `form`/`view` 就改注册 `plugins.row.config`，或自己 `ctx.configForms.get()`。）

**持久化选型**：默认 (a) —— `Config` 里把可写字段标 `.volatile()`，浏览器侧只经 `ctx.configForms.get(ns)` 读写（自动落 profile patch、revision 冲突保护、base/user 与“恢复默认”、事件自动刷新）；需要非 volatile 或 Host 侧程序化写入用 (b)；结构化数据/外部文件用 (c)（脱离 settings 语义，代价见 §4c）。

**最小页面结构（4 点，缺一不可）**：① `ctx.slots.inject(key, () => ctx.slots.register({…}, Comp))`；② 注册带 `id`/`key` + `order` + `label: () => t('…')`；③ 组件自绘标题/分组/控件（或 import primitives），颜色只用 `var(--dsw-*)`；④ 所有可见文案经 `ctx.locale`，随 `locale/*.json` 走。

**UNVERIFIED**

- `UNVERIFIED:` client 端 Slot 实时树（`cordis_inspect_query` client 查询本会话超时），故“当前页面某 slot 是否已声明/有无 occupants”未在运行时核对；结论来自随包 `src/` 与 slot 目录（自述 “compile-time contract of the shipped web bundle”，`slot-catalog.ts:1-14`）。
- `UNVERIFIED:` `plugins.bundle.config` 在“Plugins 面板尚未打开”时的声明状态——契约说它存在 “while that entry is mounted”，`ctx.slots.inject` 会随声明消失/重挂自动撤下与重跑，但首次进入前的可见副作用未实测。
- `UNVERIFIED:` 第三方把 `@deepseek-ai/dsh-client-ui-primitives` 写成**必需** peerDependency 时 Profile 安装是否产生 unmet peer 警告/阻断（本机 profile 无 `@deepseek-ai/*` 目录仍安装成功；`dsh-context` 用 optional peer、`dsh-pet` 用必需 peer，两者都能装）。
- `UNVERIFIED:` `settings.section.icon` 的第三方实测（本版 `SettingsRoot.tsx:92-94` 明确支持；但官方 section 无一注册图标，profile 里的 `dsh-pet` 反而用 DOM hack 注入导航图标 `dsh-pet/src/client/nav-icon.ts`，本版本可能已非必要）。
