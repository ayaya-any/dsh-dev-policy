# 设置页面实现契约（Host ↔ Client）

本文件是「设置子页面」两个半侧的接口契约。Host 半侧与浏览器半侧分别实现，必须严格对上。

## 路由

Host 半侧用 `ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler })` 注册一条前缀路由，
`ROUTE = '/dsh-dev-policy-7342'`（常量 `SETTINGS_ROUTE_PREFIX`，Host 与 Client 都用同一个值）。

浏览器半侧必须把前缀拼到**部署根**之后，而不是写死根路径：

```js
function mountPrefix() {
  try {
    // 与 dsh-pet 同款：去掉所有尾部斜杠。'/' → ''，'/dsh/' → '/dsh'
    return new URL(document.baseURI).pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}
const ROUTE = mountPrefix() + '/dsh-dev-policy-7342'
```

同一个 Host 进程只允许注册一次该前缀（重复 path 会抛错）。

## `GET {ROUTE}/state`

响应 `200 application/json`，键固定如下（缺失时给默认值，不要省略键）：

```json
{
  "ok": true,
  "version": "0.5.0",
  "policyActive": false,
  "profile": "windows-dev",
  "profiles": ["windows-dev", "windows-strict", "windows-build"],
  "shellTools": "ask",
  "trustedRoots": [],
  "auditEnabled": true,
  "auditDirectory": "C:\\Users\\admin\\.dsh\\dev-policy\\audit",
  "writable": true,
  "overridden": [],
  "errors": [],
  "directories": { "build": "…", "cache": "…", "temp": "…", "config": "…", "venv": "…" },
  "rules": 0,
  "layers": ["bundle-default", "bundle-preset", "bundle-row"],
  "configPath": "C:\\Users\\admin\\.dsh\\dev-policy\\config.yaml",
  "review": {
    "enabled": false,
    "mode": "ask-user",
    "configured": false,
    "provider": "",
    "model": "",
    "timeoutMs": 15000,
    "operations": [],
    "reviewableActions": ["git commit"],
    "promptVersion": "dev-policy-review/1",
    "pending": 0,
    "lastSkip": null,
    "stats": {
      "reviews": 0, "approved": 0, "denied": 0, "human": 0,
      "failures": 0, "reused": 0, "consecutiveDenials": 0, "budgetExhausted": false
    }
  }
}
```

字段含义：

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `policyActive` | boolean | 当前进程里是否存在任意会话选中了 `dev-policy` 权限项（设置页只是提示，不按会话区分） |
| `profile` | string | 生效的策略预设 |
| `profiles` | string[] | 可选预设全集 |
| `shellTools` | `'ask' \| 'restrict'` | 原始 shell 工具的处理方式 |
| `trustedRoots` | string[] | 受信任工作区根目录 |
| `auditEnabled` | boolean | 审计是否开启 |
| `writable` | boolean | 是否可以保存（取决于 `configEditor` 是否组合） |
| `overridden` | string[] | 被 `${DSH_HOME}/dev-policy/config.yaml` 覆盖、因而设置页写入不生效的字段名（`profile` / `shellTools` / `trustedRoots` / `auditEnabled`） |
| `errors` | `{path,message}[]` | 配置诊断 |
| `directories` | object | `.dsh-work` 下各目录的绝对路径 |
| `rules` | number | 已配置规则条数 |
| `review` | object | AI 复核的只读状态与计数（0.5.0 新增） |
| `review.configured` | boolean | 是否具备生效条件：`enabled` + `approve-for-me` + provider/model + `ctx.llm` 可用 + 配置未降级 |
| `review.reviewableActions` | string[] | 代码里固定的首批可复核动作（目前只有 `git commit`） |
| `review.lastSkip` | `{reason,at} \| null` | 最近一次未通过复核资格判定的原因码 |
| `review.stats` | object | 进程内复核计数；`budgetExhausted` 表示最近一次结算的会话已经耗尽拒绝预算 |

设置页不使用 `review` 之外的字段时可以直接忽略它；`POST /settings` **不接受**任何 `review`
字段（复核资格属于可信配置，不能从这个接口放宽）。

## `POST {ROUTE}/settings`

请求体 `application/json`，只接受这四个键，允许部分提供：

```json
{ "profile": "windows-strict", "shellTools": "restrict", "trustedRoots": ["E:/x"], "auditEnabled": false }
```

Host 行为：

1. 逐键校验：`profile` ∈ 三个预设；`shellTools` ∈ `ask|restrict`；`trustedRoots` 是字符串数组且每项非空；
   `auditEnabled` 是布尔。任一项非法 → `400 { "ok": false, "error": "<中文说明>" }`。
2. `writable === false`（没有 `configEditor` 或 `ctx.fiber.entry` 缺失）→ `409 { "ok": false, "error": "当前部署无法保存设置…" }`。
3. 保存：把上述值写进**本插件行的 `config`**（部署补丁层），再用 `configEditor.edit(entry, current => next)`：
   - `profile` → `config.profile`
   - `shellTools` → `config.policy.shellTools`
   - `trustedRoots` → `config.workspace.trustedRoots`
   - `auditEnabled` → `config.audit.enabled`
   只覆盖请求里出现的键，其余原样保留。
4. 成功 → `200 { "ok": true, "state": { …与 GET /state 同构… } }`。
5. `edit()` 抛错 → `500 { "ok": false, "error": "保存失败：<消息>" }`，不要吞掉原因。

保存会让 Host 重新挂载本插件（配置行变更），这是宿主行为，不需要补偿。

## `GET {ROUTE}/approval?callId=…&sessionId=…`

只读地回一次调用的审批上下文。**必须同时给出 `callId` 与发起这次调用的 `sessionId`**：Host 缓存里的上下文记录了它所属的会话，两者不一致、或任一项缺失时一律返回
`{ "ok": true, "found": false, "callId": "…", "aiReview": null }`——不返回任何字段，也不透露这次调用是否存在，因此一个会话读不到另一个会话的审批详情。
（这是进程内的归属核对，不是身份认证；请求方鉴权仍由宿主的 Web 服务负责。）

存在上下文时返回决策、分析事实、目标、沙箱与 `aiReview`：

```json
{
  "ok": true,
  "found": true,
  "callId": "call-1",
  "decision": "ask",
  "reason": "preset-default",
  "ruleIds": [],
  "message": "windows-dev 预设要求确认 git-write。",
  "tool": "dev_exec",
  "executable": "git",
  "subcommand": "commit",
  "operations": ["git-write"],
  "targets": [],
  "requiresNetwork": false,
  "modifiesEnvironment": false,
  "compound": false,
  "parseOk": true,
  "profile": "windows-dev",
  "sandbox": { "mode": "workspace-write", "enforcement": null },
  "aiReview": {
    "status": "approved",
    "decision": "approve",
    "reasonCode": "authorized-in-scope",
    "reason": "任务明确要求提交",
    "model": "deepseek:deepseek-chat",
    "promptVersion": "dev-policy-review/1",
    "durationMs": 850,
    "at": "2026-11-27T08:00:00.000Z"
  },
  "recordedAt": "2026-11-27T07:59:59.000Z"
}
```

`aiReview` 在没有发生复核时为 `null`；有值时只包含这八个脱敏字段，不包含命令原文、用户任务摘录
或模型输入。`status` 的取值属于复核关闭词汇（`approved` / `denied` / `human` / `timeout` /
`cancelled` / `provider-error` / `invalid-response` / `missing-evidence` / `stale` /
`duplicate-denial`）。

浏览器半侧在卡片摘要里展示「AI 复核：<状态>（<理由>）」，并在可展开的「AI 复核」分区展示上表字段；
`found: false` 或 `aiReview: null` 时分别显示「无法获取策略详情」与「未启用 AI 复核」。

## 浏览器半侧

- 产物形态：classic script，`window.__ModuleLoader__.load({ id: 'dsh-dev-policy', factory(require) { … } })`，
  顶层不允许 `import`/`export`，React 用 `require('react')`，组件用 `React.createElement`（不用 JSX）。
- 工厂返回 Cordis 插件：`{ name: 'dsh-dev-policy', inject: ['slots', 'locale'], apply(ctx) { … } }`。
- 注册两个座位（都失败要能降级，不要抛到渲染期）：
  - `settings.section`：`{ name:'settings.section', id:'dev-policy', order: 120, label: () => t('nav'), inject: () => ({ t }) }`
  - `settings.plugins.tab`：`{ name:'settings.plugins.tab', id:'dev-policy', order: 50, label: () => t('nav'), inject: () => ({ t }) }`
  同一个组件，用 `ctx.slots.inject(<slot>, () => ctx.slots.register(opts, Component))`，外面用 `ctx.effect` 包住。
- 页面内容（全中文，带 `en`/`zh` 两套字典，默认中文）：
  1. 标题「开发策略」，副标题「设置由 dsh-dev-policy 插件提供」。
  2. 状态行：是否接管（`policyActive`）、生效预设、规则条数、审计目录。
  3. 四个控件：预设（下拉）、原始 shell 工具（下拉 ask/restrict）、受信任工作区（多行文本，每行一个路径）、审计（开关）。
  4. 「保存」按钮：POST 成功后用返回的 `state` 刷新本地状态；失败显示红色提示，不丢用户输入。
  5. 只读提示：`writable === false` 时禁用保存并说明原因；`overridden` 非空时列出「被 config.yaml 覆盖」的字段。
  6. 底部说明：只有在输入框下方的权限菜单里选中「开发策略审查」时，本插件才会审查工具调用。
- 样式：只用 `var(--dsw-alias-*)` 之类的主题 token，不用字面色值（图标类美术除外）；不 import 任何 DSH 客户端包。
- 首屏取数放在 `React.useEffect`，组件在 render 阶段必须纯且不会抛错；异步错误进 `error` 状态。

## 常量（两边保持一致）

| 常量 | 值 |
| --- | --- |
| `SETTINGS_ROUTE_PREFIX` | `/dsh-dev-policy-7342` |
| `POLICY_PRESET_KEY` | `dev-policy` |
| 预设全集 | `windows-dev` / `windows-strict` / `windows-build` |
| shellTools 取值 | `ask` / `restrict` |
| 复核模式 | `ask-user` / `approve-for-me` |
| 复核提示词版本 | `dev-policy-review/1` |
