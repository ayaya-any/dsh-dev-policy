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
  "trustCurrentWorkspace": true,
  "workspaceRoot": "E:\\Tools\\dsh-dev-policy",
  "protectedPaths": [],
  "auditEnabled": true,
  "auditRetentionDays": 30,
  "auditMaxFileBytes": 4194304,
  "profileTimeoutMs": 120000,
  "maxTimeoutMs": 600000,
  "preferOfflineDependencies": false,
  "auditDirectory": "C:\\Users\\admin\\.dsh\\dev-policy\\audit",
  "writable": true,
  "overridden": [],
  "errors": [],
  "directories": { "build": "…", "cache": "…", "temp": "…", "config": "…", "venv": "…" },
  "pathTemplates": { "build": "${WORKSPACE}/.dsh-work/build", "cache": "…", "temp": "…", "config": "…", "venv": "…" },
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
    "promptVersion": "dev-policy-review/4",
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
| `protectedPaths` | string[] | 额外的受保护路径（glob；只增加保护） |
| `auditEnabled` | boolean | 审计是否开启 |
| `auditRetentionDays` | number | 审计保留天数（1–3650） |
| `auditMaxFileBytes` | number | 单个审计文件轮转阈值（64 KiB–1 GiB） |
| `profileTimeoutMs` | number | 当前预设的 `dev_exec` 默认超时（毫秒） |
| `maxTimeoutMs` | number | 实际生效的单次命令硬上限：预设上限与部署上限中较小者（只读） |
| `preferOfflineDependencies` | boolean | 当前预设是否优先离线处理依赖安装 |
| `pathTemplates` | object | 五个目录的**原始配置文本**（可含 `${WORKSPACE}`），用于编辑框回填 |
| `writable` | boolean | 是否可以保存（取决于 `configEditor` 是否组合） |
| `overridden` | string[] | 被 `${DSH_HOME}/dev-policy/config.yaml` 覆盖、因而设置页写入不生效的字段名（`profile` / `shellTools` / `trustedRoots` / `protectedPaths` / `auditEnabled` / `auditRetentionDays` / `auditMaxFileBytes` / `profileTimeoutMs` / `preferOfflineDependencies` / `pathBuild`…`pathVenv` / `reviewEnabled`…`reviewOperations`） |
| `errors` | `{path,message}[]` | 配置诊断 |
| `directories` | object | `.dsh-work` 下各目录解析后的绝对路径 |
| `layers` | string[] | 参与合并的配置层 |
| `rules` | number | 已配置规则条数 |
| `review` | object | AI 复核的状态与计数；`enabled` / `mode` / `provider` / `model` / `timeoutMs` / `operations` 是设置页编辑时的当前值 |
| `review.configured` | boolean | 是否具备生效条件：`enabled` + `approve-for-me` + provider/model + `ctx.llm` 可用 + 配置未降级 |
| `review.reviewableActions` | string[] | 代码里固定的首批可复核动作（目前只有 `git commit`） |
| `review.lastSkip` | `{reason,at} \| null` | 最近一次未通过复核资格判定的原因码 |
| `review.stats` | object | 进程内复核计数；`budgetExhausted` 表示最近一次结算的会话已经耗尽拒绝预算 |

设置页不使用 `review` 之外的字段时可以直接忽略它；`review` 的可编辑值仍通过下面的
`POST /settings` 写入受信任的部署补丁层，资格判定与失败回落逻辑不变。

## `GET {ROUTE}/models`

只读返回**当前 DSH 配置的模型列表**，数据源是宿主的 `ctx.llm`：`listProviders()` 给出已注册的
Provider，再逐个调用 `listModels(provider)` 取适配器声明的模型目录。

```json
{
  "ok": true,
  "available": true,
  "error": null,
  "providers": [
    {
      "id": "deepseek",
      "name": "DeepSeek",
      "models": [
        { "id": "deepseek-chat", "name": "DeepSeek Chat" },
        { "id": "deepseek-reasoner", "name": "DeepSeek Reasoner" }
      ],
      "error": null
    }
  ]
}
```

- 没有组合 `ctx.llm` 时 `available: false`、`providers: []`，并带一条 `error`；设置页退回手填。
- 单个 Provider 读取失败或超过 5 秒超时，只写在该条目的 `error` 上，不影响其它 Provider。
- 模型按 Provider 返回顺序去重；`name` 缺失时回退到 `id`。

## `POST {ROUTE}/settings`

请求体 `application/json`，只接受下面这些键，允许部分提供；未出现的键保持原值：

```json
{
  "profile": "windows-strict",
  "shellTools": "restrict",
  "trustedRoots": ["E:/x"],
  "protectedPaths": ["E:/secret/**"],
  "auditEnabled": false,
  "auditRetentionDays": 14,
  "auditMaxFileBytes": 2097152,
  "profileTimeoutMs": 60000,
  "preferOfflineDependencies": true,
  "paths": {
    "build": "${WORKSPACE}/.dsh-work/build",
    "cache": "${WORKSPACE}/.dsh-work/cache",
    "temp": "${WORKSPACE}/.dsh-work/tmp",
    "config": "${WORKSPACE}/.dsh-work/config",
    "venv": "${WORKSPACE}/.dsh-work/venv"
  },
  "reviewEnabled": true,
  "reviewMode": "approve-for-me",
  "reviewProvider": "deepseek",
  "reviewModel": "deepseek-chat",
  "reviewTimeoutMs": 15000,
  "reviewOperations": ["git-write"]
}
```

Host 行为：

1. 逐键校验，任一项非法 → `400 { "ok": false, "error": "<中文说明>" }`：
   - `profile` ∈ 三个预设；`shellTools` ∈ `ask|restrict`；
   - `trustedRoots` / `protectedPaths` 是字符串数组，每项非空（`protectedPaths` 最多 200 项）；
   - `auditEnabled` / `preferOfflineDependencies` / `reviewEnabled` 是布尔；
   - `auditRetentionDays` 是 1–3650 的整数；`auditMaxFileBytes` 是 64 KiB–1 GiB 的整数；
   - `profileTimeoutMs` 是 1000–86400000 的整数，且不得超过当前生效的 `maxTimeoutMs`；
   - `paths` 必须包含五个键，每个都是非空字符串，且解析后位于当前工作区之内；
   - `reviewMode` ∈ `ask-user|approve-for-me`；`reviewProvider` / `reviewModel` 为最长 120 字符的字符串；
     `reviewTimeoutMs` 是 1000–120000 的整数；`reviewOperations` 是
     `git-write` / `build` / `test` / `git-remote-write` / `git-remote-read` / `sandboxed-command` 的子集；
   - 跨字段：`reviewEnabled=true` 且 `reviewMode=approve-for-me` 时，Provider、模型与至少一个
     可复核操作都不能为空。
2. `writable === false`（没有 `configEditor` 或 `ctx.fiber.entry` 缺失）→ `409 { "ok": false, "error": "当前部署无法保存设置…" }`。
3. 保存：把上述值写进**本插件行的 `config`**（部署补丁层），再用 `configEditor.edit(entry, current => next)`：
   - `profile` → `config.profile`
   - `shellTools` → `config.profiles.<profile>.shellTools`
   - `trustedRoots` → `config.workspace.trustedRoots`
   - `protectedPaths` → `config.workspace.protectedPaths`
   - `auditEnabled` → `config.audit.enabled`
   - `auditRetentionDays` → `config.audit.retentionDays`
   - `auditMaxFileBytes` → `config.audit.maxFileBytes`
   - `profileTimeoutMs` → `config.profiles.<profile>.timeoutMs`
   - `preferOfflineDependencies` → `config.profiles.<profile>.behavior.preferOfflineDependencies`
   - `paths.<key>` → `config.profiles.<profile>.paths.<key>`
   - `reviewEnabled` / `reviewMode` / `reviewProvider` / `reviewModel` / `reviewTimeoutMs` / `reviewOperations`
     → `config.review.enabled` / `mode` / `provider` / `model` / `timeoutMs` / `operations`
   `<profile>` 是**本次保存后**生效的预设：同一次请求里给了 `profile` 就写新预设，否则写当前预设。
   只覆盖请求里出现的键，其余原样保留。
   `shellTools` 必须写预设级字段：运行时读取顺序是 `profiles.<preset>.shellTools` 优先、
   `policy.shellTools` 兜底，写 `policy` 级会被内置预设的同名字段遮住。
4. 成功 → `200 { "ok": true, "state": { …与 GET /state 同构… } }`。
   保存会触发宿主重新挂载插件；`state` 必须按刚写入的插件行配置重新加载后计算，
   不能复用保存前运行时的配置快照，否则页面会把「已保存」误显示成保存前的值。
   如果编辑器没有返回可读的已写入配置，可以省略 `state`；浏览器半侧会保留用户输入。

5. `edit()` 抛错 → `500 { "ok": false, "error": "保存失败：<消息>" }`，不要吞掉原因。

保存会让 Host 重新挂载本插件（配置行变更），这是宿主行为，不需要补偿；审计保留天数与轮转大小
在重新挂载后生效。工作区目录与 AI 复核在重新挂载后按新配置生效。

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
    "promptVersion": "dev-policy-review/4",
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
  2. 状态卡：是否接管（`policyActive`）、生效预设、规则条数、审计目录；被覆盖字段与只读原因。
  3. 运行信息卡（只读）：`layers` 配置分层与 `errors` 配置诊断。
  4. AI 复核卡（可编辑）：启用开关、模式（ask-user/approve-for-me）、Provider、模型、超时（1–120 秒）、
     可复核操作（「复核 git commit」「复核构建与测试」「复核 Git 远程读写」「复核沙箱内动态命令」）；Provider / 模型优先使用 `/models` 返回的 DSH 模型目录
     渲染下拉，当前值不在目录中时仍保留为选项；`/models` 不可用时退回文本框。底部以只读小字显示生效状态、
     提示词版本、在册请求、最近未通过原因与复核计数。
  5. 工作区目录卡（可编辑）：`pathTemplates` 回填 build/cache/temp/config/venv 五个路径；
     保存时 Host 校验它们位于当前工作区之内。
  6. 主表单：预设（下拉）、原始 shell 工具（下拉 ask/restrict）、受信任工作区（多行文本）、
     受保护路径（多行文本）、`dev_exec` 默认超时（数字，毫秒，不得超过 `maxTimeoutMs`）、
     依赖优先离线（圆头开关）、审计（圆头开关）、审计保留天数（数字）、审计文件上限（数字，MiB）。
  7. 每个设置项的标题后有一个 `?` 徽标：悬停、键盘聚焦或点击时显示 tooltip；tooltip 使用
     `--dsw-alias-tooltip-bg` / `--dsw-alias-tooltip-label` 与 `--dsw-radius-md`，不引入组件库。
  8. 底部「高级设置」可展开区块：只展示 `configPath`（全局配置文件路径）与一句说明；不在页面内
     编辑或打开该文件。
  9. 「保存」按钮：先在客户端校验数值与复核前置条件，再 POST；成功后用返回的 `state` 刷新本地状态；
     失败显示红色提示，不丢用户输入。
  10. 只读提示：`writable === false` 时禁用保存并说明原因；`overridden` 非空时列出「被 config.yaml 覆盖」的字段。
  11. 底部说明：只有在输入框下方的权限菜单里选中「开发策略审查」时，本插件才会审查工具调用。
- 开关样式与 DSH 内置一致：**圆头胶囊**轨道（`border-radius: 999` + `corner-shape: round`）与正圆滑块；
  颜色只用 `--dsw-alias-*` token（关闭态 `state-idle-primary`，打开态 `brand-primary`，滑块 `switch-thumb`）。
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
| 复核提示词版本 | `dev-policy-review/4` |
