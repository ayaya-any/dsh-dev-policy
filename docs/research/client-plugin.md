# DSH 0.2.2-rc.5 — 第三方 Bundle 的 Web 端（Client 插件）机制

安装目标：`@deepseek-ai/dsh` **0.2.2-rc.5**（ASAR 内），profile `desktop`。只读研究。
路径简写：

```
BASE    = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai
PROFILE = C:\Users\admin\.dsh\profiles\desktop
SKILL   = %BASE%\dsh-agent-preset\skills\dsh-doc
```

方法：`read` 直读 ASAR 内确切路径；`pwsh` + `$env:DSH_NODE_EXECUTABLE`（`ELECTRON_RUN_AS_NODE=1`）做目录遍历/全文搜索；
试过 `cordis_inspect_query` 的 client 侧 Provider（`Slots/Theme/Service/Builtin`），**全部 10s 超时**
（当前没有可应答的页面），因此 slot 拓扑与 token 列表改用源码 + 预生成目录核对。引用均来自本会话读到的文件。

结论速览（细节见下文）：
1. Web 端半侧就是「一个 classic script，注册 `id == 包名` 的懒工厂」；工厂返回普通 Cordis 插件 `{name?, inject?, apply}`。
2. React 只能从模块表 `require('react')` / `require('react/jsx-runtime')` 取，不能顶层 `import`，也不需要安装 React。
3. 第三方**不能新增 Remote 命名空间**；自建 Host↔Client 通道的受支持做法是 Host 半侧 `ctx.webServer.register()` 自有 HTTP 前缀路由 + Client `fetch`。
4. 设置子页面 = `settings.section` slot；输入框下方 = `conversation.composer.dock`（同域另有 `conversation.input.dock` 等）。
5. 组件渲染崩溃 = 该 slot 条目被「abdicate」并替换为 `<div data-slot-error="<slot>">`，控制台打印 `slot entry crashed in '<slot>'`。

---

## 1. `package.json` 的 `dsh.client` 全部字段

权威解析器：`BASE\dsh-client-modules\src\client\manifest.ts:173-193`（`parseDshClient`），
消费方：`BASE\dsh-client-modules\src\index.ts:891-918`（`resolveMeta`）。

```ts
// manifest.ts:179-192（节选）
if (typeof decl.platform !== 'string') throw new Error(`… dsh.client.platform must be a string`)
const inject = optionalStringArray(pkgName, 'dsh.client.inject', decl.inject)
const external = optionalStringArray(pkgName, 'dsh.client.external', decl.external)
if (decl.immediately !== undefined && typeof decl.immediately !== 'boolean') throw …
return { platform: decl.platform, ...(inject ? { inject } : {}), ...(external ? { external } : {}),
         ...(decl.immediately !== undefined ? { immediately: decl.immediately } : {}) }
```

| 字段 | 必填 | 取值/类型 | 语义（已核对到消费点） |
|---|---|---|---|
| `platform` | **是**（`dsh.client` 存在时必须） | 字符串；本宿主只有 `"web"` 会被采用 | `resolveMeta`：`if (decl === undefined \|\| decl.platform !== 'web') return null`（`src\index.ts:905`）。其它值被**静默跳过**（不报错、不产生 client 行）。 |
| `immediately` | 否 | boolean | 「stage-one 预取」标记。宿主把它写进 boot graph 行（`src\index.ts:536`），页 shell 在 roster 组装前 `prefetchImmediateTier()` 里 `filter(immediately).map(prefetch)`（`dsh-web-frontend\dist\assets\index-Ciz7DZxv.js`，函数体见 `:prefetchImmediateTier` 处）。作用仅为**提前**把脚本拉下来注册工厂，不影响最终加载。 |
| `inject` | 否 | `string[]`（包名） | **包行依赖边**，不是 Cordis 服务注入：`arriveGraphRow` 先把这些行的工厂注册好再 materialize 自己（`dsh-client-modules\src\client\system.ts:253-280`）；宿主 `orderByModuleGraph` 用同一条边排序（`src\index.ts:551-583`）。名字不存在时静默忽略。 |
| `external` | 否 | `string[]`（模块说明符） | 本行在运行时 `require()` 的**非基线**模块。基线种子表内的（react 等）不需要声明；指向已安装 client 包时，宿主补图边、运行时先注册其工厂。`orderByModuleGraph` 禁止自引用（`src\index.ts:569-574`）。 |
| `exports["./client"]` | **是**（`dsh.client` 存在时） | 字符串，或 `{ default: string }` | `clientExportOf` 解析（`src\index.ts:203-214`）；缺失直接抛 `declares dsh.client but exports no "./client" bundle`（`:906-909`）。路径相对 `package.json`；**URL 名固定**为 `/plugins/<包名>/client.js?rev=<hash>`，与实际文件名无关。 |

补充事实：

- 打包体只扫描**宿主 Loader 中已激活行**对应的包：`src\index.ts:2-3`「scans the host Loader's entries for packages declaring `dsh.client`」。所以 `cordis.patch.yml` 必须有 `insert` 且该行处于启用状态，client 半侧才会出现。
- 客户端产物走 `/plugins` 组合资源：`PLUGIN_ROUTE='/plugins'`（`:233`）、`comboUrl = /plugins/??<id>/client.js&rev=<rev>`（`:272-280`）、单行 URL `graphRow`（`:530-539`）。多个 bundle 会被拼成一个 script（`buildComboScript`，`:450-455`），未压缩上限 `MAX_COMBO_URL_BYTES = 3 * 1024`（`:192`、`:316-340`）。
- 宿主会剥掉产物里的 `//# sourceMappingURL=` 与 `//# sourceURL=` 尾注（`prepareSource`，`:349-357`），再按 plugin 资产目录挂 source map。
- bundle 自身仍需 `dsh.bundle.patch`（`dsh.bundle.patch` → `cordis.patch.yml`）才能被安装/挂载；模板与两个真实插件都有。

### 1.1 模板 vs 两个真实第三方实例

| 项 | 模板 `SKILL\templates\decoration` | `dsh-context` 0.87.2 | `dsh-pet` 0.4.9 |
|---|---|---|---|
| `name` / `type` | `@local/my-decoration` / `module` | `dsh-context` / `module` | `dsh-pet` / `module` |
| `exports."."` | `./index.js` | `./lib/index.js`（带 types） | `./lib/index.js`（带 types） |
| `exports."./client"` | `./client.js` | `./lib/client.js` | `./lib/client.js` |
| `exports."./locale/*.json"`、`dsh.bundle.patch` | 有 / `./cordis.patch.yml` | 有 / 同 | 无 / 同 |
| `dsh.client.platform` | `web` | `web` | `web` |
| `dsh.client.immediately` | `true` | **未声明** | **未声明** |
| `dsh.client.inject` | `["@deepseek-ai/dsh-client-ui-conversation"]` | 6 个包（api-remotes、client-connection、client-locale、ui-conversation、ui-settings、sidebar-right） | `["@deepseek-ai/dsh-client-connection"]` |
| `dsh.client.external` | 未声明 | 未声明 | 未声明 |
| client 产物 | 手写 22 行 JS | tsdown 产物 1.03 MB（内含 react 等 external 的 `require`） | tsdown 产物 765 KB |
| Host 半侧 | `export function apply() {}`（空） | 有（真实 Cordis 插件） | 有（HTTP 路由 + 大量逻辑） |

`dsh-pet` 的 `cordis.patch.yml` 还记录了一条市场契约：「id 必须全局唯一且与包名一致」，因为上架预检按行 id 抓 entry ID
（`PROFILE\node_modules\dsh-pet\cordis.patch.yml:12-16`）。

---

## 2. 客户端产物的格式要求

**是**：必须注册一个「id 等于包名」的懒工厂。证据链：

1. 产物由 `<script src>` 加载（默认 `defaultLoadBundle` 建 classic script，`system.ts:16-29`），且多个包被拼在**同一个 script** 里（`buildComboScript`）。
2. 执行期只做注册：`window.__ModuleLoader__.load({ id, factory })`；契约类型 `ClientBundleRegistration`
  （`manifest.ts:362-374`：`id` = 包名/图行 id，`factory(require) => Record<string, unknown>`）。
3. 运行时按图行 id 找工厂：`arrive()` 里 `if (this.factories.has(id)) return 'registered'`，否则抛
  `could not load "<id>": … loaded without registering "<id>" via __ModuleLoader__.load`（`system.ts:209-251`）。
4. 重复注册直接抛错（`register`，`system.ts:166-180`）：
   `duplicate factory registration for "<x>" (bundle executed twice without invalidate?)`。
5. `id` 允许 `<包名>/client` 形式：`stripClientSuffix` 归一（`manifest.ts:209-220`）；等价于包名。

### 2.1 模板 `client.js` 确切形态（全文 22 行）

`SKILL\templates\decoration\client.js`：

```js
window.__ModuleLoader__.load({
  id: '@local/my-decoration',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    function Decoration() {
      return h('svg', { viewBox: '0 0 64 64', width: 48, height: 48, 'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none' } },
        h('circle', { cx: 32, cy: 32, r: 24, fill: '#247bbf' }));
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'my-decoration', order: 5,
        }, Decoration));
      },
    };
  },
});
```

要点：整个文件是**副作用脚本**（无顶层 `import`/`export`）；工厂体（不是脚本顶层）才允许有副作用；
`factory` 返回 `{ inject: ['slots'], apply(ctx) }` —— 就是宿主侧的 Cordis 插件外形（`name` 可省，运行时用行 id）。
另外 `index.js` 是 Host 半侧：`export function apply() {}`；`cordis.patch.yml` 只有 `insert: [{id: my-decoration, name: '@local/my-decoration'}]`。

### 2.2 `ctx.slots.inject` / `ctx.slots.register` 签名

出自 `BASE\dsh-client-ui-renderer\src\client\registry.ts`（renderer 拥有的 `slots` 服务）：

```ts
inject(key: keyof SlotMap & string, callback: () => (() => void) | Iterable<() => void>): () => void   // :209
register(options, component: React.ComponentType): () => void                                        // :740-747
registerFactory(options, component): () => void                                                      // :749-754
```

`register` 的选项（`ErasedRegisterOptions`，`:84-100`）：
`name`（slot key，必填）、`children`、`store`、`inject`（返回对象，作为额外 props 座）、`key`、`id`（cell key，必填语义）、
`order`、`label`（`string | () => string`，导航/页签文案）、`select`、`priority`、`locale`（声明的字典命名空间，renderer 据此合成 `t` 座）、
`registrant`（诊断用，默认取当前 fiber 名）。
注意：**没有** `className` / `style` / `anchor` 这类字段。

`inject` 的语义（`:194-271`）：回调在目标 slot **声明存在**时同步执行；声明塌缩→销毁其 effect，重新声明→再次执行；
返回的 disposer 归调用方 fiber；回调可返回 generator 实现事务式正/反序清理。

### 2.3 React 的获取方式

浏览器模块表（seed）由页 shell 的 `qJ()` 提供（`dsh-web-frontend\dist\assets\index-Ciz7DZxv.js`，`staticModules: qJ()`）：

```js
{ react, "react/jsx-runtime", "react-dom", "react-dom/client", "@deepseek-ai/cordis", zod,
  "@tanstack/react-virtual", "@deepseek-ai/dsh-client-store", "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives", "@deepseek-ai/dsh-client-ui-dockkit" }
```

- 工厂参数 `require` 是同步 CJS 表查询：`ClientBundleRequire`（`manifest.ts:348-360`）=
  `(spec) => unknown`，另带 `require.async(spec)` 与 `require.asset(reference)`。
- 未命中时抛：`require("…") missed the module table — not a platform seed word, not a materialized module, and no registered package factory`
  （`system.ts:335-338`）。因此「**只用 seed 词**」的产物不需要 `dsh.client.external`。
- 不能依赖任何 npm 形式的 React 副本；同一页面只有一个 React 实例（renderer README:58）。

---

## 3. 构建：TS + `tsc` 的注意事项

约束来自产物格式：**单文件、classic script、顶层无 `import`/`export`、模块依赖只经 `factory(require)`**。
两个真实插件都用 `tsdown`（rolldown）产出「单文件 + 注册外壳」；`dsh-pet\src\client\index.ts:1-20` 的注释把这条规矩写死：
「整个文件是普通副作用脚本，不能有顶层 ESM import / export（react 由 factory 的 require 取得）」。

### 3.1 最保守做法（不依赖任何 DSH 客户端包）

1. **首选：直接手写 `client.js`（不构建）** —— 即模板形态。零工具链、零类型、零外部依赖，`React.createElement`（别名 `h`）。
2. **若必须 TS**：写成**单文件**、顶层无 import/export；`tsc` 用 `--module none`（或只做 `--noEmit` 类型检查 + 手写 JS）。
   该文件里：
   - `window.__ModuleLoader__` 自己声明：`declare const window: { __ModuleLoader__: { load(x: { id: string; factory: (require: (s: string) => any) => any }): void } }`；
   - `type Require = (s: string) => any`；
   - React 类型用 `any`，或把 `@types/react` 放 **devDependencies**（只在编译期存在，产物里没有 import）；
   - 组件一律 `React.createElement` / `h(...)`，**不用 JSX**。
3. **JSX 的两种可行姿势**（都不引 DSH 包）：
   - `jsx: "react"` + `jsxFactory: "h"`：tsc 生成 `h(...)`；把 `const h = React.createElement` 与所有 JSX 都放在 factory 闭包内即可（tsc 不会替你在顶层注入 import）。需要 `h` 在作用域内，且类型上要满足，适合「一个文件、工厂里写组件」。
   - `jsx: "react-jsx"`：**不可用**——tsc 会生成 `import { jsx } from 'react/jsx-runtime'`，直接毁掉 classic script。
4. **若确实需要多模块/打包**：用任意 bundler（tsdown/rolldown/esbuild）输出**单文件 CJS 语义**，再套一层手写外壳
   `window.__ModuleLoader__.load({ id, factory(require){ const module = { exports: {} }; <打包体>; return module.exports } })`，
   externals 固定为 `react`、`react-dom`、`react-dom/client`、`react/jsx-runtime` 以及（如需）`@deepseek-ai/*` 的 seed 包。
   这就是 `dsh-context` / `dsh-pet` 的做法（`dsh-pet\src\client\app.ts:28-34` 在工厂里 `require('react')`、`require('react/jsx-runtime')`）。
5. 其它坑：`package.json` 的 `"type": "module"` 只管 **Host 半侧**（Node ESM）；浏览器把它当 classic script 解析，所以 `client.js` 里出现 `export`/`import` 是**语法错误**，不是「ESM 被支持」。
   `require.asset('plugins/<pkg>/assets/x.png')` 可用于包内资源；包内静态文件由 `exports`/`files` 暴露，通过 `/plugins/<pkg>/assets/…` 取（`src\index.ts:236-241`）。

---

## 4. Client 侧可用的运行时 API

### 4.1 核心三件套 + 事件/生命周期（Cordis 原生）

- `ctx.slots`（见 2.2）：另有 `entries(key)`、`entriesOfSlot(key)`、`spec(key)`、`subscribe(key, fn)`、`getVersion(key)`、
  `snapshot(root?)`（只读拓扑导出）、`onEntryError(fn)`（崩溃监督通道，`registry.ts:438-445`）。
- `ctx.locale`（`BASE\dsh-client-locale\src\client\index.ts:390-468`）：`register(ns, dicts)` / `register(ns, locale, dict)`（返回 disposer）、
  `bind(ns) => t`（key + `{name}` 参数）、`getLocale()`、`setLocale(id)`、`addLanguage({id,label,fallback})`；
  事件 `locale/change(snapshot)`（`:97`）。locale 包的 `inject = ['slots','remote','configForms']`（`:558`）。
- `ctx.effect(execute, label?)`：注册即执行，disposer 在 fiber 卸载或手动调用时按反序执行（`BASE\cordis\src\fiber.ts:416-431`）。
- `ctx.on(event, listener, opts?)` / `ctx.once`：返回 disposer，随 fiber 卸载（`BASE\cordis\src\events.ts:110-125`）。
- `ctx.inject(deps, cb)`：服务就绪后再跑（等价 `ctx.plugin({inject, apply})`，`BASE\cordis\src\registry.ts:176-190`）；
  `ctx.provide(name, value)`；timer 动词 `ctx.timeout/interval/setTimeout/setInterval/throttle/debounce`（动态沙箱白名单里明确列出，`dsh-cordis-client-runner\src\client\guard.ts:22-25`）。
- `ctx.get('name')`：**可选查找**（不存在返回 `undefined`，不抛）；直接 `ctx['name']` 访问受自身 `inject` 声明约束。

### 4.2 页面上真实提供的服务（源码核对，非猜测）

`reflect.provide(...)` 收集：`actionCards, documentPreviews, layout, modules, pluginNavigation, resources, sessions,
sidebarRight, sidebarRightTabs, uiRenderer, userQuestionPanels`；
`extends Service`/`new Service(ctx,'…')` 收集：`commandUi, configForms, conversation, fileUpload, inputTriggers, jobs,
modelDirectories, productAnalytics, remote, remoteAccess, settingsSchema, shortcuts, slots, uiConversation, uiSession,
uiWorkspace, webTerminals, workspaces`；另有 `locale`、`theme`（theme 的 `overrideTokens/register` 见 §5）。

常用读接口举例：`ctx.sessions`（会话快照 + create/fork/search）、`ctx.workspaces`（`getSnapshot/subscribe/create/rename/…`）、
`ctx.uiWorkspace.openSession(id)`、`ctx.theme`、`ctx.configForms`（`getSnapshot/subscribe/set/unset/mutate/describe`）、
`ctx.remote`（见 §6）、`ctx.slots`、`ctx.locale`。

`ctx.remote` 的命名空间是**编译期固定**的（`dsh-api-remotes\src\client\index.ts:196-220` 逐个 `$mount`）：
`productAnalytics, agentPresets, commands, agentTeams, settings, account, goals, llm, dynamicCordisRunner, schedule,
pluginInventory, pluginManager, mcpManager, pluginMarket, pluginRegistryProbe, toolResults, messageFeedback,
sessionFeedback, fileUploads, sessionReferences, permissionPresets, subagents, session, job, workspace, workspaceFiles,
terminal, officeKit, userQuestions, web`。方法形如 `ctx.remote.settings.describe()`；返回 `RemoteResult<T>` =
`{ok:true,value}` | `{ok:false,error}`（`dsh-typert-protocol\src\types.ts`）。

### 4.3 slot 组件收到的 props

slot 声明者投影 owner props，renderer 再绑定「标准源」hooks。以本任务两个目标 slot 为例（`dsh-cordis-client-runner\src\client\slot-catalog.ts`）：

- `settings.section`（`:3802`，`kind:'list'`, `scope:'root'`）：owner props = `{ close: () => void }`
  （`dsh-client-ui-settings\src\client\contract\slots.ts:134-137`）；standard props 含
  `useRemoteAccess, useResource, useContextMenu, useWorkspaces, usePanelInfo, useSessions, useSessionStatus,
  useSessionRetainInfo, useSessionAccess, useWorkspaceAccess`。
- `conversation.composer.dock`（`:931`，`kind:'list'`, `scope:'session'`）：**无 owner props**；standard props 额外含
  `useChat, useConversation, useInput, inputActions, useSession, sessionId, useProjection, useAccess, useTrajectory`。
- 相关近邻：`conversation.composer.bar`、`conversation.input.dock`、`conversation.input.left/right/model/…`、
  `settings.general.item`（无需整页的单项设置行）、`settings.section.icon`（导航图标，id 必须等于目标 section 的 id）。
  全站 116 个 slot key，可在 `slot-catalog.ts` 里检索。

---

## 5. 样式约定与主题 token

- token 定义在 `BASE\dsh-client-ui-theme\src\styles\*.css`（`base.css`、`design-platform.css`、`corner-shape.css`、`focus.css`、
  `scrollbar.css`、`gradient-shadow-text.css`、`shiki.css`、`onboarding.css`），去重后 450+ 个 `--dsw-*` 变量。族：
  `--dsw-alias-*`（语义色/面/边框/状态）、`--dsw-static-*`（调色板）、`--dsw-font-*`（字号/行高/字族，含 `--dsw-font-s-14` 这类复合变量）、
  `--dsw-radius-*`、`--dsw-shadow-lv*`、`--dsw-elevation-*`、`--dsw-specific-*`、`--dsw-menu-*`、`--dsw-focus-ring-{color,width}`、`--dsw-corner-shape`。
  常用：`--dsw-alias-label-primary/secondary/tertiary`、`--dsw-alias-bg-layer-1/2/3`、`--dsw-alias-border-l1/l2`、
  `--dsw-alias-button-*`、`--dsw-alias-card-fill(-hover)`、`--dsw-alias-settings-card-fill/stroke`、`--dsw-alias-state-*`、`--dsw-alias-switch-thumb`、`--dsw-alias-tooltip-bg`。
- 不 import 任何 DSH 包即可复用观感：组件里用 `style={{ color: 'var(--dsw-alias-label-primary)' }}`，或在组件内渲染
  `<style>{`...`}</style>`（React 元素随卸载移除）；类名自己起前缀。`practices.md:34-35` 明确：**不要** `require('@deepseek-ai/dsh-client-ui-primitives')`，
  抄 markup/CSS/行为即可；`dsh.client.inject` 只做排序、可以保留。
- `ctx.slots.register` **不支持** `className`/样式参数（选项表见 §2.2）；样式完全归组件自己。
- 运行时查 token：`cordis_inspect_query` 的 client `Theme.listTokens`（本会话不可用）；代码内 `ctx.theme.exportInspectTokens()`
  （`dsh-client-ui-theme\src\client\index.ts` 方法表）。第三方换肤/覆写：`ctx.theme.overrideTokens(source, tokens)`
  （`ThemeRuntime`，theme README:12/44；动态沙箱把 source 强制成包 id，`guard.ts:154-183`），值形如
  `{ '--dsw-alias-…': { light: '…', dark: '…' } }`。

---

## 6. Host ↔ Client 通信

两种「客户端半侧」不要混：静态安装包（本任务）走 `dsh.client` + `/plugins/...` 组合脚本，取 React 用 `require('react')`，
调 Host 用自有 HTTP 路由或只读 `ctx.remote`，`fetch` 可用；动态包（`dsh-cordis-client-runner`）由页面 `new Function` 求值，
React 是闭包参数，`fetch` 被屏蔽，只能用 `host.call(method,args)` ↔ Host 半侧 `harness.handle`（`evaluator.ts:48-52`）。

静态包可用的通道（受支持）：

1. **自有 HTTP 路由（推荐、可写）**。Host 半侧 `ctx.webServer.register(route)`，`route` 支持 `exact` / `prefix`，
   返回 disposer，重复 path 抛错（`BASE\dsh-host-webserver\README.md:61`）。`dsh-pet` 的实装：
   `ctx.webServer.register({ kind:'prefix', path: ROUTE_SEGMENT, handler })` 且用 `ctx.effect` 包住
   （`PROFILE\node_modules\dsh-pet\src\host\plugin\http-route.ts:72-113`）。Client 侧直接 `fetch(ROUTE_PATH + '/config')`
   （`…\src\client\settings\config\http.ts:116-127`），`ROUTE_PATH = mountPrefixOf(document.baseURI) + '/dsh-pet-7340'`
   （`…\src\shared\constants.ts:29-65`）——反向代理/子路径部署时必须这样拼。
2. **只读内置 Remote**。命名空间与方法示例（由各自 `lib\typert.remote-client.js` 实测导出）：
   `session`：`session/list, session/state, session/projections, session/page, session/events, session/follow, session/search, session/prompt, session/rename, session/selectModel, session/fork, session/create, session/cancel, session/observeState, session/observeProjections, session/observeEvent, session/wait, session/modelCatalog, session/control, …`；
   `settings`：`settings/describe, settings/update, settings/replace, settings/mutate, settings/openSettingsDocument` + `credentials/{describe,set,unset}`；
   `workspace`：`workspace/create, workspace/rename, workspace/follow, workspace/archiveSession, workspace/pinSession, …` + `directoryPicker/{list,pick,createDirectory}`。
   客户端写法：`const r = await ctx.remote.settings.describe(); if (r.ok) …`。
   注意 `api-remotes` 的已知限制：「capability set is fixed by explicit build-time value imports」（README:77-78）。
3. **Host 半侧持久化自己的配置**：`ctx.get('configEditor').edit(entry, current => ({...}))`，
   `entry = ctx.fiber.entry`（`SKILL\references\configuration.md:5-12`）；`ConfigEditor` 在 `dsh-base\cordis.patch.yml` 里挂载，
   源码 `BASE\dsh-config-editor\src\index.ts:26-31,87-90`。这是「开关写回 profile patch」的平台途径；插件自己落 JSON 文件也可以（dsh-pet 的做法）。

**不支持**：第三方新增 Remote 命名空间。Remote 贡献是生成物，`dsh-api-remotes` 的 client assembly 在编译期 `import` 完再 `$mount`；
运行期只有 `ctx.remote.$mount/$on/$host/$stream`，没有「注册新 namespace」的入口。要新通道就用 1。

---

## 7. 卸载 / 资源释放 / 崩溃

- **所有权**：`ctx.slots.register` 与 `registerFactory` 内部就是 `this.ctx.effect(...)`（`registry.ts:740-754`），
  `ctx.slots.inject` 也是（`:211`）；因此注册随「调用方 fiber」卸载，无需手动摘。`register` 返回的 disposer 幂等。
- **`inject` 的作用域**是「目标 slot 声明的生命周期」：声明消失→清理；再次声明→重放（`:194-271`）。
  这正是「设置页关掉再打开、条目还在」的机制，不必自己缓存。
- **数据订阅**：用 slot props 的 selector hooks（`useSessions/useInput/…`）订阅最小切片；不要自己写 DOM、不要 `append` 到 `document.body`
  （`practices.md:36`）。
- **崩溃行为**（实测自 `BASE\dsh-client-ui-renderer\lib\client.js` 的 `SlotErrorBoundary`）：
  - `componentDidCatch` 打印 `slot entry crashed in '<slot>': <error>`，并调用 `reportEntryError(..., { abdicate: spec.kind !== 'chain' })`；
  - 渲染态替换为占位元素 `<div data-slot-error="<slot>">`（`inline` slot 为 `<span>`），**该条目被摘掉、不自动重试**；
  - `SlotAssemblyError`（装配错误）会**穿透**边界，可能让整个 outlet 失败——更严重；
  - 动态包额外上报 Host 并由模型可见（`dsh-cordis-client-runner` README:54/116）。
- 避免方式：render 阶段保持「纯且全」（不要在 render 里 await/throw）；异步取数放 `React.useEffect` + 错误状态；
  自己的子树加一层 ErrorBoundary；可选服务用 `ctx.get()` 探测后再用；不 import 不稳定的 DSH client 包（`practices.md:35`）；
  注册用到的 `inject` 座（`inject: () => ({ t })` 之类）失败要能在组件内降级。

---

## 8. 最小可用骨架（纯 JS，不 import 任何 DSH 包）

目录（4 个文件）：`package.json` / `cordis.patch.yml` / `index.js`（Host 半侧）/ `client.js`（浏览器半侧）。

`package.json`：

```json
{ "name": "@acme/dsh-demo", "version": "1.0.0", "private": true, "type": "module",
  "exports": { ".": "./index.js", "./client": "./client.js", "./locale/*.json": "./locale/*.json" },
  "files": ["index.js", "client.js", "cordis.patch.yml", "locale/*.json"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "client": { "platform": "web" } } }
```

`cordis.patch.yml`（行 id 与包名一致；这条行同时负责 Host 半侧激活与 client 半侧扫描）：

```yaml
- insert:
    - id: dsh-demo
      name: '@acme/dsh-demo'
```

`index.js`（Host 半侧：注册自有前缀路由，读/写自己的开关；`configEditor` 是平台持久化入口）：

```js
export const inject = ['webServer'];

export function apply(ctx) {
  const path = '/acme-demo-7340';
  let enabled = false;
  const json = (res, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path, handler: async (req, res) => {
    const rest = new URL(req.url ?? '/', 'http://x').pathname.slice(path.length);
    if (rest === '/state' && req.method === 'GET') return json(res, { ok: true, enabled });
    if (rest === '/toggle' && req.method === 'POST') {
      enabled = !enabled;
      // 可选：写回自己的配置行（只有 profile 运行时有 configEditor；缺了就只改内存）。
      const editor = ctx.get('configEditor');
      if (editor !== undefined && ctx.fiber.entry !== undefined) await editor.edit(ctx.fiber.entry, c => ({ ...c, enabled }));
      return json(res, { ok: true, enabled });
    }
    res.writeHead(404).end();
  } }), '@acme/dsh-demo: http route');
}
```

`client.js`（浏览器半侧：设置子页面 + 输入框下方条目 + 一个开关；React 只从模块表取）：

```js
window.__ModuleLoader__.load({
  id: '@acme/dsh-demo',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const ROUTE = '/acme-demo-7340';   // 子路径部署时改成 mountPrefix + ROUTE
    const NS = 'acme.demo';
    const dicts = {
      en: { nav: 'Demo', title: 'Demo settings', toggle: 'Enable demo' },
      zh: { nav: '示例', title: '示例设置', toggle: '启用示例' },
    };

    // settings.section 组件：props 带 { close } 与标准 hooks，t 由注册时的 inject 面补上。
    const makeSettings = t => function DemoSettings() {
      const [enabled, setEnabled] = React.useState(null);
      const [error, setError] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        fetch(ROUTE + '/state').then(r => r.json()).then(
          b => { if (alive) setEnabled(b.enabled === true) }, e => { if (alive) setError(String(e)) });
        return () => { alive = false };
      }, []);
      const toggle = () => fetch(ROUTE + '/toggle', { method: 'POST' }).then(r => r.json())
        .then(b => setEnabled(b.enabled === true), e => setError(String(e)));
      const track = { position: 'relative', width: 40, height: 22, borderRadius: 11, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-3)' };
      const thumb = { position: 'absolute', top: 2, left: enabled ? 20 : 2, width: 16, height: 16,
        borderRadius: 8, background: 'var(--dsw-alias-switch-thumb)' };
      return h('div', { style: { display: 'grid', gap: 12 } }, [
        h('h2', { key: 't', style: { margin: 0 } }, t('title')),
        h('label', { key: 'row', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
          h('button', { key: 's', type: 'button', role: 'switch', 'aria-checked': enabled === true,
            onClick: toggle, style: track }, h('span', { style: thumb })),
          h('span', { key: 'l' }, t('toggle')),
        ]),
        error === null ? null : h('p', { key: 'e', role: 'alert',
          style: { color: 'var(--dsw-alias-state-error-primary)' } }, error),
      ]);
    };

    // conversation.composer.dock 组件（session 级 list，无 owner props）。
    const DockChip = () => h('span', { style: { display: 'inline-flex', padding: '2px 8px',
      borderRadius: 'var(--dsw-radius-sm)', background: 'var(--dsw-alias-card-fill)',
      color: 'var(--dsw-alias-label-secondary)' } }, 'dsh-demo');

    return {
      name: 'dsh-demo',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dicts), 'dsh-demo: dictionaries');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'dsh-demo', order: 100, label: () => t('nav'), inject: () => ({ t }) },
          makeSettings(t)));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'dsh-demo', order: 100, locale: NS }, DockChip));
        // 另可在此读内置 Host 服务：const r = await ctx.remote.settings.describe()（见 §6，需先探测 ctx.get('remote')）
      },
    };
  },
});
```

安装后在 **设置页** 会出现「示例」页，输入框下方出现一个 `dsh-demo` 小标签；开关调用自有路由并（可选）经 `configEditor` 落盘。
`settings.section.icon` 可另注册导航图标（`id` 必须等于 section id）。

---

## 9. 关键代码位置索引

| 主题 | 位置 |
|---|---|
| `dsh.client` 解析 + 宿主扫描 + URL/图行/external 排序 | `BASE\dsh-client-modules\src\client\manifest.ts:173-193`；`src\index.ts:891-918,203-214,272-340,530-539,551-583` |
| 客户端模块系统（注册/到达/require/去重）+ 契约 | `BASE\dsh-client-modules\src\client\system.ts:126-180,209-251,327-351`；`manifest.ts:52-68,348-374,433-482` |
| 基线模块表（React 等 11 个 seed）+ slots 服务/崩溃边界 | `dsh-web-frontend\dist\assets\index-Ciz7DZxv.js`（`qJ()`）；`dsh-client-ui-renderer\src\client\registry.ts:84-100,194-271,740-754` 与 `lib\client.js` |
| locale / theme / slot 目录 | `dsh-client-locale\src\client\index.ts:390-468`；`dsh-client-ui-theme\src\styles\*.css`；`dsh-cordis-client-runner\src\client\slot-catalog.ts` |
| 两个目标 slot 契约 | `dsh-client-ui-settings\src\client\contract\slots.ts:57,134-137`；`dsh-client-ui-conversation\src\client\contract\slots.ts:315` |
| Remote / HTTP 路由 / 配置持久化 / Cordis | `dsh-api-remotes\src\client\index.ts:196-220`；`dsh-host-webserver\README.md:61`；`dsh-pet\src\host\plugin\http-route.ts:72-113`；`SKILL\references\configuration.md:5-12`；`cordis\src\fiber.ts:416-431` |

---

## 10. UNVERIFIED（本会话无法证实 / 需在真实页面确认）

- `UNVERIFIED:` client 侧 `cordis_inspect_query`（`Slots.listSubTree`、`Theme.listTokens`、`Service.listService`、`Builtin.listBuiltins`）
  连续 4 次 10s 超时（无页面应答）。因此**当前 profile 的实时 slot 拓扑、可用 token 列表、Builtin 列表均未实测**；
  本文表格来自本次安装的源码/预生成目录，不代表运行期一定一致（例如 `dsh.client.inject` 命名的包是否真的作为图行存在）。
- `UNVERIFIED:` `settings.section` 在这个桌面 profile 的**实际渲染**（含导航图标位、`label` 排序）未在浏览器验证；
  §8 骨架也未安装/未构建，只做了静态形状核对。
- `UNVERIFIED:` `ctx.theme.overrideTokens` 对第三方静态包是否被允许（theme README 只写「a composition can register a third-party theme id」，
  `register` 与 `overrideTokens` 的门槛差异未在运行期验证）。
- `UNVERIFIED:` `ctx.remote.settings.describe()` 等读接口在当前 `remoteAccess` 策略下对第三方插件是否放行；
  gateway 的 endpoint/资源权限模型（`ctx.remoteAccess.whenAccess`）未逐条核对。
- `UNVERIFIED:` 崩溃条目的「abdicate」是否会在 locale/主题切换或 slot 重新声明后被重置；
  源码只证明它会调用 `reportEntryError(..., {abdicate:true})` 并在原地渲染 `data-slot-error` 占位。
- `UNVERIFIED:` §8 中把 `enabled` 同时写进 `configEditor`（profile patch）与内存变量，是否会在 `edit()` 触发插件重启后
  与内存状态打架（`edit` 普通字段会重启插件，`configuration.md:12`）；若采用，应把变量改成从 `ctx.config` 读。
- `UNVERIFIED:` `conversation.composer.dock` 的条目在「无会话 / 会话切换」时的挂载细节（session 级 slot，`scope:'session'`），
  以及 `conversation.input.dock` 与 `composer.dock` 的视觉差异（后者是「composer 卡片下方」）。
