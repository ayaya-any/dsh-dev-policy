# dsh-dev-policy

一个 DeepSeek Harness（DSH）插件包（Bundle）：对工具执行链路施加用户自有的 **allow / ask / deny**
策略，并新增一个受控的执行入口 `dev_exec`——在会话工作区沙箱中运行开发命令，使用项目内的构建、
缓存与临时目录。

- **策略预设** —— `windows-dev`（默认）、`windows-strict`、`windows-build`。
- **受控执行** —— `dev_exec` 只接受一条静态命令，在启动任何进程之前重新校验决策，并原样返回
  宿主给出的退出码、超时、取消与沙箱事实。
- **可选 AI 复核** —— 默认关闭；部署显式配置 Provider/模型后，对固定的边界动作（`git commit -m`、
  静态构建/测试、非强制 Git 远程读写）以及显式启用的 sandboxed 动态命令，在原生审批链里做一次
  结构化复核，任何失败都回落人工。
- **诊断** —— `dev_policy_status`、`dev_policy_explain`、`dev_policy_validate`（均为只读）。
- **审计** —— 关联的 JSONL 记录写入 `${DSH_HOME}/dev-policy/audit`，机密信息会被脱敏。

插件从不绕过宿主审批，也不会削弱沙箱。`allow` 只表示「本插件没有异议」；宿主审批链与沙箱仍然
决定最终结果。

## 已验证的兼容性

| 组件 | 已验证取值 |
| --- | --- |
| DSH | `@deepseek-ai/dsh` **0.2.2-rc.5**（打包版 Desktop，`app.asar`） |
| Profile | Windows 上的 `desktop` |
| Node | `>=24.9.0`（宿主运行时 24.21.0） |
| 沙箱 | 默认 `workspace-write`，Windows ACL 后端 |
| shell 执行器 | `@deepseek-ai/dsh-pwsh-sandbox`（受约束的 PowerShell） |
| 测试 | 274 个用例（10 个文件：单元 + 集成）在 Node 24.22.3 全部通过，包含真实 Windows Junction。Host 和 Client 严格模式构建通过 |
| Desktop 实机 | 三个审批按钮、两个设置入口、DeepSeek V4.1 Flash 的批准与拒绝、Provider 故障回落均已验证。见[实机记录](docs/auto-approval-design.md#第四阶段实机验收记录) |

本插件依据的宿主契约记录在 [`docs/research/`](docs/research)：工具链路、shell 执行与沙箱、系统
提示与文件系统意图、Bundle 安装。源码里的宿主接口字段来自这些已核对的契约，而不是凭记忆编写。

## 安装

> 从干净 checkout 安装前先在本目录执行 `npm run build`。`dist/` 不提交到仓库，DSH 也不会
> 构建 bundle；链接式本地安装直接使用当前目录的 `dist/`。

```powershell
# 从本目录安装（链接式本地安装；由 DSH 执行，不要自己运行 pnpm）
dsh plugin --profile desktop add E:\Tools\dsh-dev-policy
dsh --profile desktop
```

也可以在 Desktop 应用里操作：**插件** → **添加插件** → 选择本目录。

卸载：在 **插件** 中移除 `dsh-dev-policy` bundle，或执行
`dsh plugin --profile desktop remove dsh-dev-policy`。

安装后会向该 Profile 的每个会话新增一行插件（`dev-policy`）、一个工具（`dev_exec`，仅在组合出
可约束进程的 shell 执行器时注册）、三个只读工具，以及一个策略监听器。它**不会**改变已配置的
沙箱模式或审批应答器。

**改完插件源码后要重启 DSH。** 本地安装链接的是本目录，但 Host 在激活时保留了当时加载的模块
代际，因此源码改动（包括本 README 的版本）只有在重启、或移除后重新添加插件之后才会生效。
`dev_policy_status` 会在首行打印正在运行的版本号，这是确认当前生效的是哪一份副本最快的方式。

### 首次使用

默认配置 `workspace.trustCurrentWorkspace: true`，与 Codex 的 workspace 沙箱和 Claude Code 的
auto/acceptEdits 一致：**当前会话工作区内的已知构建与测试直接放行**，沙箱仍是最终约束。
读取与普通编辑本来就直接放行。

如果希望只信任显式列出的项目，关闭该开关并配置 `${DSH_HOME}/dev-policy/config.yaml`：

```yaml
schemaVersion: 1
workspace:
  trustCurrentWorkspace: false
  trustedRoots:
    - 'E:/Tools/dsh-dev-policy'
```

关闭后，没有受信任根时每次构建与测试都会询问。构建免确认还要求程序身份可信：安装在用户目录的
原生工具可通过 `tools.trustedRoots` 配置信任；一般脚本入口仍需人工确认。可信安装目录中、
与受信任 `node.exe` 同级的 `npm` / `pnpm` / `yarn` 启动垫片是例外（见“Node 与包管理器”）。

### 启用审查：输入框下方的权限菜单

插件**安装后默认不接管**工具调用。要让本插件审查模型发起的工具调用，请在会话输入框下方的
权限选择菜单里选「**开发策略审查**」（内部 key 为 `dev-policy`）。该选项的沙箱模式与审批策略
和默认的 `workspace-write` 完全一致，所以切换它不改变任何权限，只是把审查交给本插件：

| 权限菜单里的选择 | 谁决定工具调用 |
| --- | --- |
| `read-only` / `workspace-write` / `danger-full-access` / `custom` | 宿主的默认链路，本插件完全不介入 |
| `开发策略审查`（`dev-policy`） | 本插件按下面的预设与规则计算 allow/ask/deny，宿主审批与沙箱仍然生效 |

该选项是按会话记录的：不同会话可以选不同模式，`dev_policy_status` 与设置页面都会显示当前状态。

## 设置页面

插件在 DSH 设置里提供一个自己的子页面（「插件」分区内一页，同时在设置分区里也有一页），
用于查看和调整部署级策略：

- **策略预设**：`windows-dev` / `windows-strict` / `windows-build` 三选一；
- **原始 shell 工具**：`ask`（升级为审批）或 `restrict`（对 Agent 隐藏，强制走 `dev_exec`）；
- **信任当前工作区**：默认开启；当前会话工作区内的已知构建与测试直接放行（沙箱仍是边界）；
- **受信任工作区**：额外列出的绝对路径；只有关闭“信任当前工作区”时，这里列出的目录才决定构建免确认；
- **受保护路径**：一行一个路径或 glob，在内置凭据/系统保护之外追加拦截；
- **`dev_exec` 默认超时**：毫秒；不得超过当前生效的硬上限（预设上限与部署上限中较小者，页面只读展示）；
- **依赖优先离线**：开启后，需要联网的依赖安装会要求确认；
- **审计**：开关、保留天数（1–3650）与单个文件上限（MiB）；
- **工作区目录**：可编辑 build / cache / temp / config / venv 五个路径（支持 `${WORKSPACE}`，必须留在工作区内）；页面同时显示目录校验使用的工作区，越界错误会带上该路径；
- **AI 复核**：可编辑启用开关、模式（ask-user / approve-for-me）、Provider、模型、超时、
  「复核 git commit」「复核构建与测试」「复核 Git 远程读写」「复核沙箱内动态命令」与模型拒绝后的处置
  （reject / ask-user，后者允许人工“允许一次”覆盖）；
  Provider / 模型直接取 DSH 当前配置的模型列表（下拉），目录不可用时退回手填；
  底部显示生效状态、提示词版本、在册请求、最近未通过原因与复核计数；
- **底部高级设置**：可展开，只显示全局配置文件（`${DSH_HOME}/dev-policy/config.yaml`）的路径；
- 只读信息：当前是否接管、规则条数、审计目录、配置分层、配置诊断，以及被全局配置文件覆盖的字段。

每个设置项标题后都有一个 `?` 徽标：悬停、键盘聚焦或点击会显示说明 tooltip（使用 DSH 的 tooltip
token），不依赖任何客户端组件库。

开关使用与 DSH 内置一致的**圆头开关**：胶囊轨道 + 正圆滑块，颜色全部来自 `--dsw-alias-*` 主题
token（`corner-shape: round` 退出主题统一的超椭圆圆角），亮色与暗色主题都按内置观感显示。

工作区目录必须位于当前工作区之内，Host 会在保存前解析并拒绝越界；AI 复核只有在启用、模式为
`approve-for-me`、Provider/模型与可复核操作都齐全时才生效，任何不确定、超时或出错都会回落人工。

数组与数值字段在页面与 Host 两侧各校验一次：`protectedPaths` 最多 200 项；超时必须 ≤ 硬上限；
复核超时 1–120 秒；数值范围写错会直接在页面上提示，不会发出请求。审计保留天数与轮转大小、
工作区目录与复核配置都在插件重新挂载后生效。

设置页不提供 `policy.timeoutMs` 与 `limits.maxOutputBytes`：它们在当前执行链里没有消费方
（`dev_exec` 的超时来自 `profiles.<preset>.timeoutMs`/`maxTimeoutMs`，输出截断由宿主 shell 负责），
放出来会变成无效开关。

保存通过宿主提供的配置编辑器写进**本插件行的 `config`（部署补丁层）**，因此不需要手改
`cordis.patch.yml`；保存会让 Host 重新挂载本插件，这是宿主的行为。保存响应按刚写入的配置
重新加载后计算，因此页面不会再用保存前的快照覆盖用户刚改好的值。如果同时存在手写的
`${DSH_HOME}/dev-policy/config.yaml`，后者的同名项优先级更高，页面会把这类字段标出来。
没有组合 `configEditor` 的部署里，设置页面是只读的。

Host 侧的 HTTP 接口注册结果可以在 `dev_policy_status` 里查看：「设置接口：已注册 <路径>」或
「设置接口：未注册（原因）」。页面报「加载设置失败」时先看这一行，就能分清是 Host 没挂上路由
还是浏览器侧地址不对。

## 审批卡片（浏览器半侧）

当会话在权限菜单里选中「开发策略审查」时，本插件会用自研的卡片替换原生审批提示，把「为什么
要确认」讲清楚：工具与命令行、影响的目标路径、命中的规则、是否联网或改动环境、AI 复核结论，
以及可展开的完整参数与沙箱信息。卡片提供三个动作：允许一次、拒绝、取消当前回合。

- **接管方式**：注册 `conversation.composer` 的 **chain** 条目，`priority: 0`（原生审批是同座位
  的 `priority: 1`）。chain 按 `priority` 升序取第一个 `select` 返回非 `null` 的条目，所以只有
  「本会话选中了 dev-policy」且「待答交互是审批」时我们才接管，其余一律 `return null` 交回原生。
- **复用原生对象**：不新建审批请求、不订阅 `approval/request`、不发布第二个 `PendingApproval`、
  不注册 `conversation.approval.card` Factory。批准/拒绝直接调用原生对象上的
  `answer('allowed-once')` / `answer('rejected')`，因此宿主审批结果、审计与沙箱约束完全不变。
- **数据来源**：命令与参数来自 Chat 的工具调用节点（按 `callId` 关联，`argsRaw` 按 JSON 解析并
  容错）；风险、规则 ID、影响路径、联网/环境标记、沙箱事实与 AI 复核结论来自 Host 已经算好的
  决策（`GET /dsh-dev-policy-7342/approval?callId=…&sessionId=…`），本插件不重新判断一次策略。
  该接口要求 `callId` 与 `sessionId` 同时匹配，会话不一致时只回 `found:false`。
- **交互**：Enter = 允许一次，Esc = 拒绝，「取消当前回合」调用原生 `SessionFace.cancel()`；
  三个动作共用同一把提交闸门，带 IME 组合态保护、输入框内不抢键、防重复提交、
  请求撤销后立即禁用全部动作、每个待答请求用各自的 `PendingApproval.key` 复位状态。
- **AI 复核状态**：发生复核时，摘要里用一行说明「为什么由人接手」（例如
  「AI 复核：转人工（复核超时）（复核推理超时）」），并多出一个可展开的「AI 复核」分区，
  展示状态、模型决定、原因码、理由、模型、提示词版本与耗时。没有结论时显示「暂无 AI 复核结论」。
- **降级**：卡片自带错误边界，渲染失败时退化为一个只含「取消当前回合 / 拒绝 / 允许一次」的
  朴素卡片，并与常规卡片共用同一把闸门；`select` 在任何一步读不到会话或权限选择时返回 `null`，
  由原生 UI 接管。

已知限制：

- **崩溃不会自动变回原生卡片。** 宿主 chain 的语义是「胜出条目崩溃就换成空占位」，不会重新选举，
  所以一旦接管，渲染异常由我们自己的错误边界兜住（降级卡片），而不是切回原生 `ApprovalPanel`。
- **取消是会话级动作。** 按钮只调用宿主原生 `SessionFace.cancel()`，停止的是当前会话的回合；
  插件不自行构造停止流程，也不额外鉴权，宿主负责记录审批结论与工具结果。
- **不展示环境变量取值。** 只给「会/不会修改环境变量」的布尔标记；凭据与命令原文不进 Host 侧缓存。

## AI 复核（可选，默认关闭）

0.5.0 在宿主原生的 `approval/request` waterfall 上接入一个可选的 Reviewer。它**只判断
一小部分已经进入原生审批的请求**，不改变规则、不绕过宿主审批，也不放宽沙箱：批准等价于
「替用户点了允许一次」，之后仍然要经过宿主的 Guard 与沙箱。

默认 `review.enabled: false`，每一次 `ask` 都交给人工，审批行为与 0.4.0 完全一致（审计记录会多出
几个恒为 `null` 的复核字段）。启用需要同时满足四个条件：

1. 可信配置里设置 `review.enabled: true` 与 `review.mode: approve-for-me`；
2. 配置 `review.provider` 与 `review.model`（`ctx.llm` 必须可用）；
3. `review.operations` 非空（可写 `git-write`、`build`、`test`、`git-remote-write`、`git-remote-read`、`sandboxed-command`）；
4. 会话在权限菜单里选中「开发策略审查」。

**可复核动作分五类：**

- `git commit -m <非空消息>`：仍然只接受这一种提交形态；省略提交信息、`--dry-run`、
  `--amend`、追加路径或选项都回落人工。
- 已知构建/测试命令（`cargo build/test`、`npm test`、`dotnet build` 等静态单命令）：
  即使工作区未显式信任也可以复核；要求程序身份可信、目标在工作区内、无网络。
- 非强制 Git 远程写（`push` / `pull`）与远程读（`fetch` / `clone` / `ls-remote`）：
  允许复核，但仍然要求工作区受信任、`workspace-write` 沙箱和静态单命令。
- `sandboxed-command`：显式启用后，无法静态证明的 `dev_exec` 命令（动态、复合、
  `parseOk: false`、未知程序）也可以交给 Reviewer，对齐 Codex 的“sandbox 边界 +
  AI 审查越界请求”模式。Reviewer 会拿到完整脱敏命令和 sandbox 事实；批准后仍由
  宿主 sandbox 执行，不会扩大文件或网络权限。硬边界（凭据、环境改写、shell 再入）
  仍然不可复核；工作区外写入即使 Reviewer 批准，也可能被 `workspace-write` 拦截。
- `rebase`、`filter-branch`、`reset --hard`、`clean -fdx`、`force push`、依赖安装、
  未知/复合命令在**未启用** `sandboxed-command` 时仍保持原语义，不能由 Reviewer 自动批准。

配置只能从这份白名单里移除操作，不能新增；项目层的同类改动会被判为违规。
设置页勾选「复核沙箱内动态命令」等价于把 `sandboxed-command` 加入 `review.operations`。

> `sandboxed-command` 是对齐 Codex sandbox-first 的放宽，不是安全保证：Reviewer 只看到
> 脱敏后的请求，最终仍依赖宿主 sandbox。当前 Windows 后端的 enforcement 可能显示
> `partial`，且网络隔离不由本插件提供；不熟悉风险时保持关闭。

资格判定的顺序是固定的，任何一步不成立都只写一条诊断原因并回到原生人工应答：

| 检查 | 要求 |
| --- | --- |
| 部署 | 已启用、模式为 `approve-for-me`、Provider/模型齐备、`ctx.llm` 可用、配置未降级 |
| 请求来源 | 只处理 `dev_exec`，且必须是本插件把宿主 `allow` 提升为 `ask` 的那一次 |
| 动作 | 单条静态命令、可解析、非复合、无变量、不改受管环境、命中动作白名单；联网仅限已列出的 Git 远程动作。启用 `sandboxed-command` 后，动态/复合/未知命令也可交给 Reviewer |
| 环境 | `workspace-write` 沙箱、所有目标都在工作区内（≤16 个）；Git 远程动作要求受信任工作区，构建/测试可以放宽；sandboxed 命令由 Reviewer 判断边界，实际执行仍受 sandbox 约束 |
| 授权证据 | 能读到最近一条直接用户指令的摘录；命令不疑似包含机密 |
| 预算 | 本回合未因连续拒绝耗尽复核预算 |

子 Agent 会话不在首批范围内：它们的「用户消息」由父模型撰写，读不到用户原话，因此同样转人工。

模型只返回 `{ decision, reasonCode, reason }` 三个字段：`decision` ∈ `approve|deny|human`，
`reasonCode` 是 7 个受限值之一，`reason` ≤ 400 字符（展示与审计截断到 200）。代码块、前后说明、
重复/多余键、决定与原因码不匹配、超长理由都算非法响应。

| 情形 | 结果 |
| --- | --- |
| 模型批准，且等待期间事实未变 | `allowed-once`；不再打扰人工 |
| 模型拒绝 | `rejected`；同一回合内等价的第二个请求直接复用拒绝，不再推理 |
| 模型要求人工 / 超时 / Provider 错误 / 非法输出 / 快照过期 / 事实变化 / 无 Provider | `next()`：交回原生人工应答；没有应答者时沿用宿主的 `unavailable` |
| 宿主取消 | `cancelled`（宿主审批服务的原生语义），迟到的模型输出只进审计 |

其它保证：

- **每个请求最多推理一次。** 闸门按 `sessionId + callId` 记录一次快照，Answerer 原子取用；
  标识缺失、工具/agent 不匹配或快照过期都直接转人工。
- **复核通过后仍要过 Guard。** 进入分发前重新读取配置修订、会话选择、工作区、沙箱模式，
  并比较当前命令的分析事实；任一变化就以 `DEV_POLICY_REVIEW_STALE_*` 结束该次调用。
- **拒绝预算。** 每会话按回合统计：连续 3 次拒绝，或最近 50 次复核里累计 10 次拒绝后，
  本回合剩余请求改为人工应答。取消、超时与失败分别记录，不计入拒绝。
- **审计。** 复核会先写一条 `outcome: "review"` 的记录（`reviewOutcome`、`reviewDecision`、
  `reviewReasonCode`、`reviewReason`、`reviewModel`、`reviewPromptVersion`、
  `reviewDurationMs`、`approvalOutcome`），工具结果再写一条，两者用同一个 `callId` 关联。
  命令原文、用户任务摘录与模型输入都不写审计。
- **界面。** 审批上下文里的 `aiReview` 会带脱敏的复核结论；卡片据此显示「转人工（原因）」这类
  摘要提示，并提供可展开的「AI 复核」分区。`dev_policy_status` 与设置页都会显示复核配置、
  可复核动作与计数。
- **启停。** 设置页的「AI 复核」卡可以启用/停用并选择模式、Provider、模型、超时与可复核操作；
  启用前请先完成目标模型评测，启用后任何不确定、超时或出错都会回落人工审批。

已知限制：真实模型输出是否符合协议、人工应答者的真实先后顺序、回合取消与热重载、
审批详情接口的请求方身份认证，都还需要在 Desktop 里验收（见
[`docs/auto-approval-design.md`](docs/auto-approval-design.md) 第 6 节）。

## 配置

五个分层，越靠后优先级越高：

| 分层 | 路径 | 信任 |
| --- | --- | --- |
| Bundle 默认值 | `config/default.yaml` | 可信，随包发布 |
| 预设 | `config/<preset>.yaml` | 可信，随包发布 |
| 部署（补丁行） | `cordis.patch.yml` → `config:` | 可信 |
| 全局 | `${DSH_HOME}/dev-policy/config.yaml` | 可信，由用户管理 |
| 项目 | `${WORKSPACE}/.dsh-dev-policy.yaml` | **不可信，只能收紧** |

```yaml
# ${DSH_HOME}/dev-policy/config.yaml
schemaVersion: 1
profile: windows-dev            # windows-dev | windows-strict | windows-build

workspace:
  trustCurrentWorkspace: true    # 默认信任当前会话工作区；关闭后只看 trustedRoots
  trustedRoots:                 # 关闭上一项后，这些目录里的构建与测试可以免确认
    - 'D:/Projects/my-project'
  protectedPaths:               # 在内置保护之外追加
    - 'D:/Company/secrets/**'

policy:
  # 预设缺少 shellTools 时的兜底；内置预设都自带该字段，通常应改下面的预设级值。
  shellTools: ask               # ask | restrict

profiles:
  windows-dev:
    shellTools: ask             # 设置页面写的是这一层，运行时优先读取它

# 可选 AI 复核。默认关闭；四项齐备且会话选中审查时才生效。
review:
  enabled: false
  mode: ask-user                # ask-user | approve-for-me
  provider: ''                  # 例如 deepseek
  model: ''                     # 例如 deepseek-chat
  timeoutMs: 15000
  operations: []                # 可写 git-write / build / test / git-remote-write / git-remote-read / sandboxed-command
  onDeny: reject                # reject | ask-user；ask-user 允许用户用“允许一次”覆盖模型拒绝

rules:
  - id: local-cargo-build
    priority: 100
    action: allow
    match: { tool: dev_exec, executable: cargo, subcommand: [check, build, test], operation: [build, test], trustedWorkspace: true }
  - id: dependency-change
    priority: 200
    action: ask
    match: { tool: dev_exec, operation: [dependency-install, dependency-restore] }
  - id: deny-dangerous-git
    priority: 1000
    action: deny
    match: { tool: dev_exec, executable: git, operation: [git-hard-reset, git-force-push] }
```

项目文件只能**收紧**：它可以追加 `deny`/`ask` 规则、额外的受保护路径、收窄超时，并要求
`shellTools: restrict`。它不能新增受信任根、改变预设、改变沙箱模式、放宽超时，或把 `ask`/`deny`
变成 `allow`。对 AI 复核它同样只能收紧：可以关闭复核、把 `approve-for-me` 改回 `ask-user`、
缩短 `review.timeoutMs`、从 `review.operations` 移除条目，但不能启用复核、不能新增可复核操作，
也不能更换负责复核的 Provider 或模型。任何越界尝试都会作为配置错误上报，受影响的能力被禁用。

项目层最终决策还会与加载项目文件前的完整可信策略取更严格结果。因此，项目新增 `ask` 规则
也不能把预设或部署规则的 `deny` 降级成确认。严格预设的联网限制同样适用于显式 `ask` 规则。

### 程序身份

自动放行前会检查真实程序文件：原生 `.exe` / `.com` 必须位于可信安装目录，默认包括
`Program Files`、`Program Files (x86)`、Windows 的 `System32` / `SysWOW64`，可在可信配置里追加：

```yaml
tools:
  trustedRoots:
    - 'C:/Toolchains/bin'
```

工作区信任与程序安装目录信任分别配置。默认 `workspace.trustCurrentWorkspace: true`，当前会话
工作区视为受信任；显式关闭后，只有 `workspace.trustedRoots` 里的目录才允许构建与测试自动运行。
相对程序路径、缺失的程序、不可信 PATH 遮蔽、
普通 `.ps1` / `.cmd` / `.bat` 脚本入口，以及无法确认的程序身份都需要人工确认，AI 复核也不能代批。
例外是可信安装目录中与受信任 `node.exe` 同级的 `npm` / `pnpm` / `yarn` 垫片：它们按包管理器
启动器处理，指纹同时覆盖垫片与 `node.exe`。
链接后的真实路径必须仍在可信目录内。`--version` / `--help` 不豁免身份校验。

`& 'C:\Program Files\...\cmake.exe' --build ...` 这类**字面绝对原生程序**的调用运算符会在
分析时还原为普通命令，继续按程序身份、操作和目标判断；相对路径、变量拼接、脚本或
`.ps1` 目标仍按调用运算符的保守路径处理。

`dev_exec` 的可信单命令执行时会绑定真实程序的绝对路径；包括原始 shell 和持久终端在内的
受管执行入口会记录程序真实路径和文件元数据，执行前重新校验。相对路径即使省略扩展名也会
记录身份，但仍需人工确认。程序文件或 PATH 解析发生变化则中止调用。复合、动态或解析不完整的输入
默认不能自动放行；复合命令只有在每一段都命中本预设 allow、无重定向/变量/联网/未知段且未命中规则时，
才会以 `compound-allow` 放行。持久终端与普通原始 shell 一样纳入审批。

### PowerShell 只读内置命令

宿主 shell 使用 `-NoProfile -NonInteractive`，因此下列内置命令在单条静态命令中不会被函数/
别名覆盖，可以直接归类为文件读取或搜索：

- 读取：`Get-Content` / `gc` / `cat` / `type`、`Get-Item` / `gi`、`Get-ItemProperty` / `gp`、
  `Test-Path`、`Resolve-Path`；
- 搜索：`Select-String` / `sls`、`Get-ChildItem` / `gci` / `ls` / `dir`。

它们会提取 `-Path` / `-LiteralPath`、位置参数并进入 `fs-read` / `fs-search`；工作区外读取沿用
`windows-dev` 的允许语义，凭据/受保护路径仍然硬拒绝。注册表、证书、环境变量等 Provider 路径
（`HKLM:`、`Cert:`、`Env:` 等）仍然落到 `unknown`，变量和子表达式仍然是动态命令。若 PATH 中
真的存在同名原生文件，程序身份按真实文件判定，不会因为名字相同就信任。

只读管道额外支持 `Select-Object` / `select`、`Write-Output` / `write` / `echo`、
`Get-Location` / `gl` / `pwd`、`Where-Object` / `?` 的简化语法或只读谓词、
`Sort-Object`、`Measure-Object`、`Group-Object`、`Format-Table` / `Format-List` /
`Format-Wide`、`Out-String`、`Get-Command`、`Get-Help`、`Get-Member`、`Get-Process`、
`Get-Service`、`Get-Date`、`Split-Path`、`Join-Path`、`Convert-Path`、`Write-Host`、
`Out-Host`、`Compare-Object`、`Get-Unique`、`Get-FileHash`，以及窄范围的
`ForEach-Object`：脚本块只能访问 `$_` 的只读属性或调用 `Replace`/`Trim`/`ToLower`
等只读字符串方法，并允许其中出现 `Get-Location`。`Remove-Item`、`$_.Delete()`、
管道内再调用其它命令、外部变量和赋值都会退回人工确认。

### CMake、Cargo 与 MSVC

- `cmake --build`、`cmake -S -B`、`cmake -G`、`cmake --preset`、`cmake --workflow` → `build`；
  `cmake --install` 归为构建产物安装（`--prefix` 在工作区外会被越界拒绝）；
- `ctest` → `test`；`cpack` → `build`；
- `cargo build/check/test/bench/run/doc/clippy/fmt/fix/clean/rustc` → `build` 或 `test`
  （`fmt/fix/clean` 写工作区）；`cargo tree/metadata/pkgid/locate-project` 只读；
  `cargo install/uninstall`、`cargo login/logout` 仍然拒绝，`fetch/update/add/publish/yank/search`
  保留联网/依赖语义；
- `msbuild`、`cl`、`clang-cl`、`link`、`lib`、`nmake`、`devenv`、`vcbuild` → `build`；
  `vstest.console` / `vstest` → `test`。MSVC 的 `/p:`、`/Fo` 等选项不会被当成目标；
- 程序身份：CMake/MSVC 通常位于 `Program Files`，默认可信；`cargo`/`rustc` 的 rustup 代理、
  Go/Python 的用户级工具链、`%APPDATA%\Python` 脚本、`.local/bin`、`.dotnet/tools` 与 pyenv
  垫片也在默认可信目录内；Maven/Gradle 位于 `Program Files` 的 `.cmd`/`.bat` 启动器同样可信。
  其它用户级安装仍可通过 `tools.trustedRoots` 追加。用户级默认目录只对
  Cargo/Go/Python/CMake/Maven/Gradle 等工具名白名单生效，不会因为目录里存在同名
  `git.exe`/`ssh.exe` 就信任它。

### Python、Go、Java 与代码质量工具

- Python：`python script.py` 按 build/test 分类；`python -m pytest/unittest` → test；
  `python -m build/compileall/py_compile/venv/virtualenv` → build；`python -m pip` 沿用 pip 语义；
  `python -c`、未知模块和 `http.server` 仍需确认；
- Go：`go build/run/clean/fmt` → build；`go test/vet` → test；`go mod why/graph` 只读；
  `go mod tidy/download/vendor`、`go get` 保留依赖/联网确认；`go install` 拒绝；`gofmt`/`goimports`
  归为格式化；
- Java：`java`/`javac`/`jar` → build；`mvn test/package/install` 等按 Gradle/Maven 目标归为 test/build，
  `mvn deploy`、`gradle publish` 仍因联网写需要确认；`mvnw`/`gradlew` 是项目脚本，仍按脚本身份处理；
- 格式化/静态检查：`ruff check`、`mypy`、`pylint`、`pyright`、`flake8`、`golangci-lint`、`staticcheck`
  归为 test；`black`、`isort`、`ruff format/fix`、`clang-format`、`rustfmt` 归为 build。

### Node 与包管理器

- `node <工作区内 .js/.mjs/.cjs/.ts>`：文件名包含 test/spec/check/lint 或带 `--test` 时归为
  `test`，其余归为 `build`；脚本目标必须留在工作区内，`node -e/--eval/--print` 仍然是未知
  动态命令，`--inspect` 仍因联网意图需要确认；
- `npm` / `pnpm` / `yarn`：只有位于可信安装目录、且同目录存在受信任 `node.exe` 的 `.ps1`/`.cmd`
  垫片才被信任；否则仍然是脚本入口，需要人工确认；
- 垫片的指纹同时包含垫片文件和 `node.exe`，运行前替换任意一个都会使快照失效。

### 三个预设

| 操作 | `windows-dev` | `windows-strict` | `windows-build` |
| --- | --- | --- | --- |
| 工作区文件读取 / 搜索 | allow | allow | allow |
| 工作区创建 / 修改 | allow | ask | ask |
| 删除 / 移动 / 批量重写 | ask | ask | ask |
| 已识别的 Git 读取 | allow | ask | allow |
| 暂存明确文件、创建分支 | allow | ask | ask |
| 提交、切换、合并、恢复、仓库配置 | ask | ask | ask |
| `fetch`、`clone` | ask | ask | ask |
| `pull`、`push`、子模块更新 | ask | ask | **deny** |
| 受信任的构建 / 测试 | allow | ask | allow |
| 未启用当前工作区信任的构建 / 测试 | ask | ask | ask |
| 依赖安装 / 还原 | ask | ask（联网 ⇒ **deny**） | ask（优先离线） |
| 路径越界、凭据、系统路径、全局配置/安装 | **deny** | **deny** | **deny** |

结构性限制在规则之后生效：规则可以放宽预设的*默认值*（例如把破坏性的 Git 操作降级为 `ask`），
但在 `windows-strict` 下永远不能放行不受信任的构建或需要联网的依赖安装，也永远不能越过硬边界。

### 目录与环境变量

| 工具 | `dev_exec` 设置的变量 | 位置 |
| --- | --- | --- |
| Cargo | `CARGO_HOME`、`CARGO_TARGET_DIR` | `.dsh-work/cache/cargo-home`、`.dsh-work/build/cargo` |
| npm / pnpm | `npm_config_cache`、`npm_config_store_dir`、`PNPM_HOME` | `.dsh-work/cache/{npm,pnpm,pnpm-home}` |
| pip / uv | `PIP_CACHE_DIR`、`UV_CACHE_DIR` | `.dsh-work/cache/{pip,uv}` |
| Python | 预设的 `venv` 目录 | `.dsh-work/venv` |
| vcpkg / Conan | `VCPKG_DOWNLOADS`、`CONAN_HOME` | `.dsh-work/cache/{vcpkg,conan}` |
| NuGet | `NUGET_PACKAGES` | `.dsh-work/cache/nuget` |
| ccache / sccache | `CCACHE_DIR`、`SCCACHE_DIR` | `.dsh-work/cache/{ccache,sccache}` |
| Git | `GIT_TERMINAL_PROMPT=0`、`GIT_PAGER=cat`、`GIT_OPTIONAL_LOCKS=0` | 每次调用 |
| CMake / Ninja / MSBuild | 沿用项目现有配置，或 `-B .dsh-work/build/...` | `.dsh-work/build` |

除这些变量之外，`dev_exec` 只为子进程设置临时目录 `TMPDIR` 与本插件自己的 `DSH_DEV_POLICY_*`
标识；宿主环境、`HOME`、`USERPROFILE`、`RUSTUP_HOME` 与 `DSH_*` 保持宿主设置的原样。插件从不
写 `.gitignore`，只报告 `.dsh-work` 是否已被忽略。

## 工作区边界语义

策略引擎先算硬边界，再算规则，最后才落到预设与兜底。硬边界不受规则影响：任何规则都不能把
「工作区之外的写入」或「凭据读取」变成 `ask` 或 `allow`。

| 目标 | 读取 / 搜索 | 写入 / 删除 / 移动 |
| --- | --- | --- |
| 会话工作区内 | 按预设（三个预设均为 `allow`） | 按预设（`windows-dev` = `allow`，`windows-strict` / `windows-build` = `ask`） |
| 会话工作区之外 | `windows-dev`、`windows-build` 为 `allow`；`windows-strict` 需要确认（`outside-workspace-scope`） | 一律拒绝（`deny-path-outside-workspace`） |
| 凭据路径 | 拒绝（`deny-credentials`） | 拒绝（`deny-credentials`） |
| Windows 系统目录、程序目录 | 不由本插件拦截（仍受预设与宿主约束） | 拒绝（`deny-system-path`） |
| DSH home、仓库配置（`.git/config`、`.git/hooks/**`） | 不由本插件拦截 | 拒绝（`deny-protected-path`） |
| 用户自定义 `workspace.protectedPaths` | 拒绝（`deny-protected-path`） | 拒绝（`deny-protected-path`） |

- 凭据类路径包括 `~/.ssh`、`~/.aws`、`~/.azure`、`~/.config/gcloud`、`~/.gnupg`、
  `.git-credentials`、`.npmrc`、`.pypirc`、`.netrc`、`.docker/config.json` 与 `.kube/config`；
  它们按路径组件匹配，因此 `x\.ssh\id_rsa` 同样命中，而仅仅叫 `notes.ssh.txt` 的文件不命中。
- Windows 系统目录、程序目录、DSH home 与仓库配置只在**写入**方向拦截；读取是否允许仍由预设
  与宿主决定。
- `protectedPaths` 的 glob 支持 `*`、`**` 与 `?`；不含通配符的条目会连同其下全部内容一起保护。
  可用占位符为 `${WORKSPACE}`、`${USERPROFILE}` 与 `${DSH_HOME}`。
- 解析层面另有一组稳定的拒绝事实：设备命名空间（`\\?\`、`\\.\`）、备用数据流
  （`file.txt:stream`）、非法字符、组件末尾的点或空格、盘符相对路径（`C:foo`）以及格式错误的
  UNC 前缀。这些输入永远不会被“清洗”成看似安全的目标，也不会被自动放行。
- 复合命令默认需要一次确认；但全部由本预设 allow 的本地单元组成、无重定向/变量/联网/未知段且
  未命中任何规则的复合命令会自动放行（`compound-allow`）。无法解析、会再入 shell 或对生成文本
  求值的命令永远不会自动批准。

## 工具

### `dev_exec`

```jsonc
{ "description": "简短标签", "command": "一条静态 PowerShell 命令行", "timeoutMs": 120000 }
```

`dev_exec` 只在会话选中「开发策略审查」时可用；未选中时它直接返回错误，而不是退化成
一个绕过宿主审批的普通执行入口。

启动任何进程之前，它依次：

1. 校验参数（`command` 与 `description` 必须为非空字符串；`timeoutMs` 若给出必须为正数）；
2. 用与预执行相同的分析器重新分析真正要运行的命令；
3. 核对决策快照：命令文本、配置修订号与会话工作区都必须与审批时一致；
4. 重新评估策略，命中 `deny` 就在生成进程之前拒绝；
5. 解析沙箱策略，要求 `mode ∈ {workspace-write, read-only}`，且根目录为会话工作区；
6. 检查每个预设目录都解析在工作区内，并在写模式下创建它们；
7. 调用 `ctx.shell.resolve()`；
8. 复核解析出的规格：工作目录、超时（不超过部署上限）、`onExpiry: 'kill'` 与沙箱模式；
9. 最后才调用 `ctx.shell.execute()`。

返回值：`cwd`、`profile`、`exitCode`（可空）、`timedOut`、`aborted`、`timeoutMs`、`stdout`、
`stderr`、截断标志、`sandboxMode`、`sandboxEnforcement`、`sandboxDenied`、`durationMs` 与
`policyDecision`。如果宿主没有报告沙箱事实，或报告的模式与已校验的不一致，插件会把它视为
**守卫失败**，并停用后续调用的 `dev_exec`。

渲染结果的最后一行固定是执行元信息：

```text
[dev_exec: 预设 windows-dev · 沙箱 workspace-write (partial) · 退出码 0 · 1234ms · E:\Tools\dsh-dev-policy]
```

没有输出时渲染 `（无输出）`；stderr 以 `[stderr]` 分块；截断、沙箱拒绝、超时、中止与非零退出
各自有独立的标记行。

### `dev_policy_status` / `dev_policy_explain` / `dev_policy_validate`

三个工具都返回纯文本，标签为中文，形状稳定。`status` 报告当前生效的预设、工作区与信任状态、
沙箱能力、执行可用性、已配置目录、规则数量、shell 工具模式、审计去向、最近决策与配置诊断，首行
是正在运行的版本号。`explain` 对你提供的命令运行与真实调用相同的分析器，返回决策、命中的规则
ID、原因码与所依据的事实——但不会运行任何东西。`validate` 报告各层的 schema 错误、项目层的
收紧违规、目录路径检查与规则摘要。

## 审计

按 UTC 日期每天一个 JSONL 文件：`${audit.dir}`，未配置时为
`${DSH_HOME}/dev-policy/audit/audit-YYYY-MM-DD.jsonl`。记录用 `sessionId` / `agentId` / `callId` /
`tool` 关联决策与结果，字段包括 `timestamp`、`day`、`executable`、`subcommand`、`profile`、
`ruleIds`、`policyDecision`、`reason`、`escalation`、`outcome`、`errorCode`、
`sandbox { mode, enforcement, denied }`、`exitCode`、`durationMs`、`truncated`、`message` 与
`pathNames`。`outcome` 区分 `blocked-before-approval`、`blocked-before-exec`、`sandbox-denied`、
`timed-out`、`aborted`、`succeeded`、`failed`、`launch-failed`、`host-error`、`host-success`
与 `review`。

启用 AI 复核后，每个复核过的调用还会带上 `reviewOutcome`、`reviewDecision`、`reviewReasonCode`、
`reviewReason`、`reviewModel`、`reviewPromptVersion`、`reviewDurationMs` 与 `approvalOutcome`。
「Reviewer 同意」与「沙箱允许实际执行」是两个字段，不会混为一谈。命令原文、用户任务摘录与
模型输入永远不写审计。

原始命令参数、环境变量取值与工具输出永远不会写入；消息里的 token、密码与带认证信息的 URL 会被
脱敏。文件在达到 `maxFileBytes` 时轮转，超过 `retentionDays` 后清理。审计写入失败只会记录一条
警告，绝不改变策略决策。

## 已知限制

- **仅面向 Windows。** 路径处理、受保护路径表与沙箱假设都针对 Windows。
- **保守的分析器。** 打包的宿主无法在每次工具调用时运行 PowerShell AST 解析器，因此
  `src/parser/powershell.ts` 是一个刻意保守的静态分析器。它无法证明的写法——变量、子表达式、
  脚本块、重定向、命令串联、调用运算符、`Invoke-Expression`、再入 `cmd`/`pwsh`、`--%`
  ——都不会被自动放行；只有每一段都明确 allow 的安全复合命令例外（见“安全复合命令”）。
- **原始 shell 工具不会被替换。** `windows-dev` 与 `windows-build` 把原始 shell 调用升级为审批；
  只有 `windows-strict` 会隐藏它们（`profiles.windows-strict.shellTools: restrict`），而且是在
  创建 agent 时按 agent 施加。
- **不使用 `fs/write-intent` 做拒绝。** 该事件只用于选择 provider guard，没有拒绝分支；拒绝走
  `tools/pre-execute` 与 `ctx.tools.guard`，与随包发布的文档一致。
- **Windows 进程沙箱会忽略 `additionalWritableRoots`。** 因此不支持会话工作区之外的构建或缓存
  目录；插件会拒绝这类配置。
- **联网意图只做分类。** `requiresNetwork` 决定哪些操作需要确认，真正的网络隔离必须由宿主的
  防火墙或代理策略提供。
- **AI 复核默认关闭，覆盖普通 `git commit -m`、静态构建/测试、非强制 Git 远程操作，以及显式启用的 `sandboxed-command`。**
  Desktop 已验证真实模型的批准和拒绝，以及 Provider 出错时人工接手。`review.onDeny: ask-user`
  可让模型拒绝交回人工，用户允许一次即完成覆盖；默认 `reject` 仍直接结束。推理中的取消、
  插件热重载和其它模型仍需实机验证。`sandboxed-command` 是 sandbox-first 的放宽：Reviewer
  可能批准动态命令，但最终仍受宿主 sandbox 和硬边界约束，不能保证工作区外写入成功。
- **运行中的回合不会热加载配置。** 配置每次调用都会按 mtime 检查并重新读取，决策快照与配置
  修订号绑定，因此审批与执行之间的改动会中止调用，而不是沿用过期事实。
- **不选中就不接管。** 插件安装后默认不审查工具调用；只有在输入框下方的权限菜单里选中
  「开发策略审查」时才接管。读不到该选择时（服务缺失、抛错）也按「未选中」处理，不会误接管。
  `dev_exec` 在未选中时同样拒绝执行，因此不会成为绕过宿主审批的入口。
- **权限菜单条目是全进程的。** 该条目写在 `permission-presets` 行的 config 里，所有会话都能看到；
  会话之间只通过「各自选中了哪一项」区分。另一个第三方 Bundle 若也整块改写同一行 config，
  两边的条目会互相覆盖（后写入者生效）。
- **设置页面写的是部署补丁层。** 保存经宿主的 `configEditor` 写入本插件行的 `config`，并会让宿主
  重新挂载本插件；手写的 `${DSH_HOME}/dev-policy/config.yaml` 优先级更高，页面会把被覆盖的字段标出来。
  没有组合 `configEditor` 的部署里，设置页面是只读的。
- **设置入口取决于宿主页面。** Desktop 的两个设置入口均已实机验证加载。部署若未提供两个设置座位，
  插件其余能力继续可用。
- **权限菜单里本插件那一项没有图标。** DSH 客户端把权限选项的图标写死在
  `dsh-client-ui-permission-presets/src/client/PermissionSelect.tsx` 的一张映射表里（只认
  `read-only`、`workspace-write`、`danger-full-access`、`auto` 四个值），没有给第三方预设留扩展点，
  所以菜单行与触发器都不会显示我们的图标。曾试过在输入框工具条上加一枚同风格的盾牌徽标来补足，
  但那会与权限菜单里的文字重复、视觉上像第二个控件，已按反馈移除。若一定要让菜单行本身带图标，
  只能替换整个 `conversation.input.permission` 座位（`single`，会遮蔽内置控件），需要自备目录读取
  与 `/permission <preset>` 写入，并且宿主升级后容易失效，因此未采用。

## 与 `docs/writing-block-optimized.md` 的差异

设计文档是规范；下列内容之所以实现不同，是因为目标发行版的限制、更保守的取舍，或两者兼有：

| 设计 | 实际实现 | 原因 |
| --- | --- | --- |
| TypeScript 源码 + 构建步骤，宿主接口使用 DSH 的类型声明 | TypeScript 源码，用 `tsc` 编译到 `dist/`；宿主边界一律显式 `any`，类型只覆盖插件自身的逻辑 | Desktop 发行版位于 `app.asar` 内，宿主不提供可导入的 TypeScript 类型声明，因此宿主边界上拿不到真实类型；编译产物必须落在可被链接的目录里。 |
| PowerShell `System.Management.Automation.Language.Parser` | 只接受已验证窄语法的保守静态分析器 | 每次工具调用都启动 `pwsh` 做真实解析既慢又本身无法验证；设计明确规定，保守解析器只自动放行已验证的子集。 |
| 用 `tools.restrict()` 处理原始 shell 工具 | 仅在 `windows-strict` 下、按 agent 施加 | 限制需要带作用域的（`agent.ctx`）上下文，且对未知名字会抛错，因此在 `agent/created` 时对实际注册的名字施加，其余情况退回 `ask`。 |
| 用库解析 YAML | 严格的 YAML 子集解析器 | 链接安装的 bundle 不能假定宿主的依赖树；解析器遇到 anchors、tags、块标量与重复键会直接报错，而不是猜测。 |
| 插件行的 `Config`（Schemastery） | 由插件自己的 schema 校验配置文件 | 避免从 `app.asar` 内部导入 `@deepseek-ai/schemastery`；插件不导出 `Config`，而是在 `apply` 里校验。 |
| 由插件自己处理 `ask` | 把 `{ kind: 'ask' }` 返回给管线 | 宿主管线自己消费审批接缝；调用 `ctx.approval.request()` 会重复询问并破坏成对的审计记录。 |

## 开发

构建并运行全部测试：

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.json
node --experimental-test-isolation=none --test dist/tests/unit/config.test.js dist/tests/unit/audit.test.js dist/tests/unit/executables.test.js dist/tests/unit/paths.test.js dist/tests/unit/powershell.test.js dist/tests/unit/settings-api.test.js dist/tests/unit/client-approval.test.js dist/tests/unit/review.test.js dist/tests/integration/plugin.test.js dist/tests/integration/review.test.js
```

第一条命令把 Host 的 `src/**/*.ts` 与 `tests/**/*.ts` 编译到 `dist/`（入口是 `dist/src/index.js`，
编译后的测试在 `dist/tests/`）；第二条命令在编译产物上运行 10 个测试文件。Windows 沙箱会阻止测试
运行器为每个文件启动子进程（管道 stdio 上是 `spawn EPERM`），所以 `--experimental-test-isolation=none`
让运行器在同一个进程内跑完全部文件。直接 `node dist/tests/unit/config.test.js` 运行单个文件同样
可行。`npm run build` 编译 Host 与 Client；`npm test` 先编译两者，再运行全部测试。

`npm test` 还会通过 `tsconfig.client.json` 编译浏览器半侧；单独执行上面的 Host 编译命令不含该步骤。
完整文件系统回归需要运行环境允许创建临时 Windows Junction，受限沙箱若报 `EPERM`，需在有权限的本机环境运行。

### 审批卡片实机验收（可选）

审批卡片的真实点击验收不在 `npm test` 里（需要重启 DSH Desktop）。脚本通过 Chrome DevTools
Protocol 连接 Desktop 自身的渲染进程，完成允许一次 / 拒绝 / 取消当前回合，并从会话事件日志与
插件审计里核对原生结论：

```powershell
npm run acceptance:self-test     # 零 GUI 自检：多帧 zstd、证据抽取、断言生成
npm run acceptance:discover      # 只读：连接 CDP、列出页面元素、截图
npm run acceptance:run           # 发送测试提示并点击三个动作（会创建新会话）
```

运行前必须带 `--remote-debugging-port=9222` 重启 Desktop，并按
[运行手册](docs/acceptance/approval-card-runbook.md) 检查选择器与证据落盘位置。脚本零依赖，
不修改仓库；证据默认写入 `.dsh-work/tmp/acceptance/`（已被忽略）。

## 目录结构

```
src/
  index.ts         插件入口：装配与决策闸门
  core/            共享词汇与运行时状态
  config/          YAML 子集解析器、schema、分层合并、加载器
  parser/          保守的 PowerShell 分析器
  policy/          工具清单、分类器、决策引擎
  security/        Windows 路径包含关系与受保护路径
  environment/     工作区目录与子进程环境
  executor/        dev_exec 工具
  review/          AI 复核：资格判定、提示词、输出校验、注册表、Provider 适配与 Answerer
  prompt/          系统提示分节与上下文
  audit/           JSONL 审计日志与脱敏
  tools/           只读诊断工具
config/            默认值 + 三个预设
scripts/           实机验收脚本（零依赖，不参与构建；见 docs/acceptance/）
tests/             单元与集成测试
docs/research/     本插件依据的、已核对的 DSH 契约
dist/              tsc 输出：dist/src 为入口，dist/tests 为编译后的测试
tsconfig.json      strict、rootDir "."、outDir "dist"、module/moduleResolution nodenext
cordis.patch.yml   插入 id 为 dev-policy 的插件行
locale/            插件元数据的 en / zh 文案
icon.svg           插件图标
```
