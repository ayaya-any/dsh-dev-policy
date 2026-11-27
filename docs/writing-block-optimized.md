# dsh-dev-policy 设计文档

| 项目 | 内容 |
| --- | --- |
| 文档版本 | 1.1.0 |
| 目标交付 | `dsh-dev-policy` 0.1.0，DeepSeek Harness（DSH）Cordis Bundle |
| 目标环境 | Windows 11、PowerShell 7、TypeScript / Node.js |
| 默认策略预设 | `windows-dev` |
| 兼容性状态 | 设计参考 DSH 上游文档。目标 DSH 发行版、实际 Profile 组合和 Windows 沙箱行为待集成验证。 |

## 1. 目标与范围

插件在 DSH 的工具执行链路中应用用户策略，自动放行明确受控的日常开发操作，将可确认的风险交给 DSH 原生审批，并拒绝越权操作。插件为构建、测试和依赖工具提供工作区内的构建、缓存和临时目录，记录每次策略决策及执行结果。

- **审批**覆盖工具、命令语义和目标路径，输出 `allow`、`ask` 或 `deny`，保留宿主审批和沙箱限制。
- **开发环境**通过 `dev_exec` 向单次子进程注入环境，支持 Git、MSVC / Visual Studio、Qt 5/6、CMake / Ninja、Rust / Cargo、npm / pnpm、Python / pip / uv、vcpkg / Conan、.NET / NuGet、ccache / sccache。工具安装路径由可信部署配置提供或由宿主发现。
- **模型上下文与诊断**提供当前策略预设、工作区和目录约定，以及 `dev_policy_status`、`dev_policy_explain`、`dev_policy_validate` 三个只读工具。
- **版本范围**以 Windows 本地前台执行为首版交付。后台任务、策略热切换、共享缓存、网络强制隔离和其他 Shell 可独立扩展。

本文称 DSH 的可启动组合为 **宿主 Profile**，例如 `web`。`windows-dev`、`windows-strict`、`windows-build` 是 Bundle 内的 **策略预设**，在同一个宿主 Profile 中任选其一。

## 2. 架构与执行链路

| 组件 | 职责 |
| --- | --- |
| 配置与环境 | 校验并合并配置，解析策略预设、工具路径和每次调用的环境变量。 |
| 命令与路径分析 | 从 PowerShell AST、工具参数和文件操作提取事实，验证程序身份、目标路径与操作类型。 |
| 策略引擎 | 按第 3 节计算策略决策，保留规则、匹配原因和执行前校验所需的调用快照。 |
| DSH 集成 | 接入原生工具审批、最终 Guard、Shell、文件工具与沙箱，按 Agent 作用域启用限制。 |
| 审计与诊断 | 归并策略阶段和最终结果，输出脱敏审计记录及只读诊断。 |

```mermaid
flowchart TD
    A[DSH 工具调用] --> B[tools/pre-execute 分析与策略决策]
    B -->|allow 或 ask| C[合并宿主审批链结果]
    B -->|deny 或取消| X[结束调用]
    C -->|允许| G[最终 Guard]
    C -->|要求确认| D[DSH 单次人工审批]
    C -->|拒绝或取消| X
    D -->|批准| G
    D -->|拒绝、取消或不可用| X
    G -->|拒绝| X
    G -->|无拒绝| E[工具侧执行前校验]
    E -->|通过| F[原生文件工具或受沙箱约束的 dev_exec]
    E -->|失败| X
    F --> R[tools/result 归并最终结果]
    X --> R
```

`allow` 表示插件同意继续执行宿主审批链。人工批准仅适用于当前调用。最终 Guard 在工具本体执行前仍可拒绝，并以放弃决策表示无异议。文件工具与 `dev_exec` 各自保留宿主的执行及沙箱约束。 [DSH 工具执行链路](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-execution-pipeline.md) · [Tools API](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/tools.md)

## 3. 审批策略

### 3.1 决策优先级

按以下顺序计算，有命中即采用该层最严格的结果。

1. **强制拒绝。** 禁止使用可绕开策略的工具入口、向工作区外写入、显式访问受保护凭据或修改系统目录、修改全局开发配置或安装全局软件。兼容性检查失败、执行环境越权或必需防护无法确认时也拒绝。实际生效的只读沙箱禁止写入型调用，包括插件为了构建或缓存创建目录的操作。
2. **规则决策。** 匹配的规则按 `deny > ask > allow` 合并。数字 `priority` 仅用于在同一动作内选择主解释，数值越大优先级越高。同一动作、同一优先级按规则 ID 排序，记录全部相关规则。重复 ID 和无效条件属于配置错误，跨动作重叠由上述顺序确定。
3. **回退决策。** 未匹配规则、未知命令或无法完整解析的命令，在强制边界可以验证时使用 `ask`。若调用目标或影响无法确认，同时缺少执行时约束，使用 `deny`。不存在或未纳入受管作用域的工具遵从 DSH 的工具注册和可见性规则。

规则同时考虑工具、已解析的程序身份、子命令、选项、路径、读写类型、网络相关操作、工作区信任状态和实际沙箱模式。同一条规则里的不同条件必须全部匹配。审批解释应说明命中的规则、风险条件和当前工作区，避免要求用户为不明确的目标授权。审批中发生配置、工作区、可执行文件或目标身份变化时，旧批准失效，当前调用必须停止。

### 3.2 默认策略与预设差异

下表适用于已纳入策略的工具，且强制边界检查已通过。`allow` 行还要求命令和参数落在相应的受支持形式内。无法证实对应条件时按第 3.1 节回退。

| 操作 | `windows-dev`（默认） | `windows-strict` | `windows-build` |
| --- | --- | --- | --- |
| 工作区内的文件工具读取、搜索 | `allow` | `allow` | `allow` |
| 工作区内普通文件创建、修改 | `allow` | `ask` | `ask` |
| 工作区内删除、移动或批量改写 | `ask` | `ask` | `ask` |
| Git 只读命令的受控形式 | `allow` | `ask` | `allow` |
| Git 暂存明确且安全的文件、新建分支的受控形式 | `allow` | `ask` | `ask` |
| Git 批量暂存、普通提交、分支切换、合并、回退工作区内容、修改仓库级配置 | `ask` | `ask` | `ask` |
| Git 远程读取，如 `fetch`、`clone` | `ask` | `ask` | `ask` |
| Git 更新本地工作树或写入远程，如 `pull`、`push`、子模块更新 | `ask` | `ask` | `deny` |
| 可信工作区内的受控构建、测试 | `allow` | `ask` | `allow` |
| 非可信工作区的构建与测试 | `ask`，须能约束所需文件效果 | `ask`，仅限已验证有相应隔离的后端 | `ask`，须能约束所需文件效果 |
| 依赖安装、更新、下载或显式还原 | `ask` | `ask`，含联网则 `deny` | `ask`，优先验证离线形式 |
| 越权写入、凭据及系统路径、全局配置修改、全局安装 | `deny` | `deny` | `deny` |

`windows-strict` 的工作区读取边界在受管文件工具上执行。若操作者要求 Shell 同样具备完整的工作区读取隔离，只有经过验证能够提供该边界的后端才可执行相应调用。Windows ACL 的 `partial` 状态见第 5 节。

### 3.3 Git、构建与依赖

- **Git 只读。** 候选命令包括 `git status`、`git diff`、`git diff --cached`、`git log`、`git show`、`git branch --list`、`git rev-parse`。仅自动放行解析器已支持的参数组合，并确认仓库、Git 元数据路径和配置效果符合策略。自动放行需排除外部帮助程序及工作区外访问等未获授权的副作用。
- **Git 变更。** `git add` 仅对逐一校验的普通项目文件自动放行。目录、通配符、批量暂存和无法排除敏感内容的目标需要确认。硬重置、强制清理含忽略文件的内容、强制推送及直接调用凭据管理命令默认拒绝。可信全局配置可以对可配置的破坏性 Git 操作改为单次确认。全局或系统级配置修改、受保护凭据访问等强制拒绝始终有效。
- **构建与测试。** `cmake --build`、Ninja、MSBuild、`dotnet build/test`、`cargo check/build/test`、受支持的 npm / pnpm 脚本及 pytest 均为候选。自动放行要求用户明确信任该工作区，且程序、参数、输出路径和介入的依赖操作满足策略。构建脚本、测试代码和插件在工具权限下运行，工作区信任包含对这些项目代码的信任。需要隐式依赖还原的命令遵守依赖审批规则。
- **依赖。** 审批覆盖 npm / pnpm 的安装及增改依赖、Cargo 的 `fetch` / `add`、`pip install`、uv 的 `sync` / `add`、vcpkg / Conan 的 `install`、`dotnet restore` 等。优先沿用现有的包管理器、锁文件和可信用户配置的源。安装可能运行项目或第三方脚本，审批理由应说明相关副作用。离线策略以目标工具实际支持并验证的参数为准。

## 4. DSH 集成契约

### 4.1 版本核对和注册

实现起点应记录目标 DSH、Node.js、PowerShell 的版本，以及目标宿主 Profile 启用的执行器、审批、工具、文件和沙箱服务。以上游文档确定候选接口，以该发行版的 TypeScript 类型、运行时行为及官方示例完成验证。发现差异时，使用目标版本支持的等效方式，并在 README 记录差异与受影响能力。关键防护缺失时，受影响的执行能力保持禁用。

| 需求 | 上游参考入口及约束 |
| --- | --- |
| 预审批 | `ctx.on('tools/pre-execute', …)` 从只读调用身份和参数计算策略。`allow` 通过 `next()` 保留宿主决策。插件要求 `ask` 时，保留宿主的拒绝、取消或确认决策，仅将下游 `allow` 收紧为 `ask`。`deny` 或取消结束调用。验证目标版本的 Hook 顺序和短路行为。 |
| 最终拒绝 | `ctx.tools.guard()` 在审批后、分派前检查强制拒绝。Guard 同步返回拒绝原因或无决策，需要异步取得的事实提前准备，在工具执行前复核。 |
| 工具可见性 | 基于实际注册清单，在适用 Agent 作用域内使用 `ctx.tools.restrict()` 过滤原始 Shell、持久终端等全局工具。按 Agent 验证子 Agent 和 PTC（程序化工具调用）覆盖。对范围外或不能可靠接入同一执行约束的入口，在宿主 Profile 中禁用相应能力。 |
| 工作区 | 经 Working Directory 服务获取当前 Session 的工作目录，与最终 Sandbox Policy 的工作区根目录核对。切换工作区时使旧调用快照失效。 |
| 执行 | 使用沙箱型 PowerShell 执行器提供的 `ctx.shell.resolve(request)` 和 `ctx.shell.execute(spec)`。Bundle 消费已有执行器，宿主 Profile 保证只有一个适用 Provider。 |
| 环境与沙箱 | 使用 `ctx.shellEnv.collect(exec)` 获取 DSH 管理的 `DSH_*` 快照，通过 `ctx.sandboxPolicy.resolve({ session })` 取得当前会话策略。通过 Shell 的能力声明及实际配置核对启用情况。 |
| 模型提示 | `ctx.systemPrompt.section()` 注册固定约定，`ctx.systemPrompt.context()` 提供由有效配置生成的当前工作区、策略预设、构建与缓存目录、沙箱能力和审批摘要。保持固定内容稳定，动态内容只随相关状态变化。 |
| 最终结果 | 通过 `tools/result` 观察宿主的最终结果，包括在工具本体执行前拒绝或取消的调用。 |

`tools/pre-execute` 保留已经记录及展示的参数。环境注入及沙箱选择在注册工具的执行体内根据可信配置完成。现有的原始 Shell、持久化工具及其他代码执行能力要同时检查可见性与实际调度边界。 [DSH 扩展指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/extension-cookbook.md) · [能力接入点](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/capability-seams.md) · [工具目录](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-catalog.md) · [System Prompt](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/system-prompt.md)

### 4.2 `dev_exec` 工具契约

```typescript
interface DevExecArgs {
  description: string
  command: string
  timeoutMs?: number
}
```

`description` 用于展示，审批基于实际 `command`。参数 Schema 只接受上述字段。工作目录、进程环境、沙箱策略、可写路径、启动选项及输出上限由插件和宿主控制。

1. 校验调用身份及一次性决策快照，绑定 Agent、Session、调用 ID、原参数、配置版本和工作区身份。复核程序、目标路径及强制边界，调用中止或事实变化时停止。决策快照在成功、失败、拒绝、取消时均清理，且不能跨 Session 或重试复用。
2. 解析策略预设和子进程环境，并取得当前 Session 的沙箱策略。执行前确认工作区吻合、模式受限、所需后端可用。普通变量使用 `ShellExecRequest.env`，DSH 变量使用 `dshEnv`，传递 `sandboxPolicy` 和调用的取消信号。
3. 用 `ctx.shell.resolve()` 生成实际请求，复核工作目录、沙箱策略和超时等关键参数，再通过 `ctx.shell.execute()` 执行。首版等待前台结果，默认超时 `120000 ms`、上限 `600000 ms`，以插件限制和宿主限制中较严者为准。超时或取消由宿主管理进程范围，等待结果稳定后结束调用。
4. 保留原生非零退出、超时、取消、启动失败、沙箱拒绝和后端不可用的语义。对成功启动的调用返回 `cwd`、策略预设、可空退出码、`timedOut`、`aborted`、有界 stdout / stderr、截断标识和可用的沙箱事实。向模型展示前按敏感数据约定处理输出；宿主内部溢出文件路径默认保留在宿主内部。

相同调用可能经过不同 Agent 或调度方式，但必须采用同一份分析策略。策略与实际执行程序无法绑定的调用不能自动批准。运行后发现沙箱事实缺失或与预期不符时记为防护故障，停止后续受影响的执行并提供诊断。实际隔离能力应在启动进程前确认。 [DSH Shell Executor](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/shell.md)

## 5. 命令、文件与沙箱边界

### 5.1 PowerShell 与工具语义

- 优先采用 PowerShell 的 `System.Management.Automation.Language.Parser`，用固定入口做纯解析。记录语法错误、命令节点、字面量参数、变量展开、调用方式、管道、重定向、脚本块、路径和环境变量写入。保守解析器只可在已验证的窄语法范围内自动放行。
- 解析器单独确认实际程序身份，以可信工具路径和有效进程环境为准。别名、函数、脚本、相对路径、模块自动加载和参数歧义均应体现在置信状态里。支持的工具使用各自的参数适配器识别子命令、选项、路径、文件效果、依赖还原及联网意图。
- 首版仅对已验证的单条静态命令开放自动批准。复合命令逐项检查并使用最严格结果，任一子项明确拒绝则整体拒绝，子项均允许时整体仍至少 `ask`。动态调用、管道、重定向、脚本块等默认至少 `ask`，第 3.1 节的拒绝条件照常生效。
- 对 `CARGO_HOME`、`PATH`、`DSH_*` 等受管理变量的未经授权写入，以及用户级、系统级环境变更，按强制拒绝处理。

PowerShell AST 只提供语法事实。工具适配器与宿主运行时约束共同决定可授权范围。 [Microsoft PowerShell Parser API](https://learn.microsoft.com/en-us/dotnet/api/system.management.automation.language.parser.parseinput)

### 5.2 文件工具与 Windows 路径

- 依据宿主实际注册的工具覆盖 `read`、`read_image`、文件搜索、`write`、`edit`、`apply_patch` 及同类工具。补丁逐项检查新增、更新、删除和移动的源、目标路径。若无法可靠枚举将被修改的位置，只有在执行侧能对所有路径拦截时才可进入人工确认。
- 以 Session 工作区根解析相对路径。规范化并按路径组件比较 Windows 路径，识别盘符相对路径、越界、UNC / 设备路径、备用数据流和非法字符。对现有目标解析物理路径，对新目标解析最近已存在的父目录。将 Junction、符号链接、其他重解析点、硬链接和路径更换竞争纳入风险处理。
- 权限比较针对物理目标。跨越工作区边界或指向受保护路径的操作应拒绝。在读写或变更前重新验证可获得的目标身份，使用宿主文件工具的实际文件边界和种类适用的保护处理检查与使用之间的竞争。
- 使用 `fs/write-intent`、`fs/edit-intent` 或 `fs/delete-intent` 前确认目标版本的决策语义和与 `fs-observation-policy` 的组合方式。有多个插件依赖同一决策入口时保留双方约束，并用集成测试验证真实分派结果。 [DSH Filesystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/filesystem.md)

默认保护用户 SSH、AWS、Azure、Google Cloud 凭据目录，以及 `.git-credentials`、用户 `.npmrc`、`.pypirc` 等认证文件，亦保护 Windows 系统目录和程序目录。路径从可信宿主配置解析，识别本机实际系统路径。凭据匹配应覆盖工作区内可确定的敏感目标。只向已授权的工具提供所需环境，禁止将密钥、令牌或带认证信息的 URL 复制到项目缓存或审计记录。

### 5.3 Windows 沙箱能力及降级

- 宿主 Profile 以 `workspace-write` 为默认执行模式。保留更严格的 `read-only`，禁止 `dev_exec` 使用 `danger-full-access`。执行器或后端不可用、模式无法确定、沙箱拒绝或启动失败时终止调用。人工批准不改变沙箱策略，重试也保留原边界。
- Windows ACL 后端可能报告 `partial`，保护能力受到读取隔离、既有 ACL 和链接行为限制。它适用于接受该边界的部署。需要完整读取隔离、严格副作用控制或网络强制限制的调用，应选择经验证满足要求的后端，否则拒绝。依赖安装和远程操作的策略分类只针对可识别的命令意图，网络强制边界由防火墙、代理策略或隔离环境提供。
- Windows 子进程与 DSH 文件工具对 `additionalWritableRoots` 的支持不同。首版写入路径默认限制在当前 Session 工作区，宿主受管临时区适用其原生规则。工作区外构建或共享缓存需单独设计并验证，无效的额外写入授权不能作为可用能力公布。 [DSH Process Sandbox](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md)

## 6. 配置和开发环境

### 6.1 配置来源与校验

| 配置来源 | 路径与职责 |
| --- | --- |
| Bundle 内置 | `config/default.yaml` 和三个预设文件，定义安全默认值。初始 `trustedRoots` 为空。 |
| 可信全局配置 | `${DSH_HOME}/dev-policy/config.yaml`，由用户管理，选择策略预设、设置信任根、保护路径、工具路径和可配置规则。 |
| 项目配置 | `${WORKSPACE}/.dsh-dev-policy.yaml`，视为不可信数据，允许设置经过验证的工作区内目录与受支持的构建选项，也可追加更严格的规则。 |

安全限制取交集。项目配置不能新增信任、增加可写根、替换可执行程序或依赖源、修改沙箱模式、注入任意环境变量或将 `ask` / `deny` 变成 `allow`。项目配置缺省时使用全局及内置值。已提供的全局或项目配置无效时禁用该配置影响的执行能力，并提供字段级诊断。配置更新以整体校验后切换为单位，运行中的调用遵守第 3.1 节的快照规则。

Schema 校验覆盖版本、类型、未知或重复字段、规则 ID、优先级、枚举、匹配语义、占位符、路径根和环境变量合法性。路径只展开受支持的占位符，展开后重新校验物理边界。错误报告包含配置来源和字段位置，保护敏感值。

### 6.2 全局 YAML 配置示例

以下为插件自有 Schema 的最小示例，演示对单个仓库启用可信构建以及追加规则。实际发布包应提供完整预设和对应 Schema。`operation` 由工具参数适配器按已识别的实际操作生成，多个候选值任一匹配即可。

```yaml
schemaVersion: 1
profile: windows-dev

defaults:
  unknownTool: ask
  unknownCommand: ask
  parseError: ask
  unmatched: ask

workspace:
  trustedRoots:
    - 'D:/Projects/my-project'
  protectedPaths:
    - '${USERPROFILE}/.ssh/**'
    - '${USERPROFILE}/.aws/**'
    - '${USERPROFILE}/.git-credentials'

profiles:
  windows-dev:
    timeoutMs: 120000
    maxTimeoutMs: 600000
    paths:
      build: '${WORKSPACE}/.dsh-work/build'
      cache: '${WORKSPACE}/.dsh-work/cache'
      temp: '${WORKSPACE}/.dsh-work/tmp'
      pythonVenv: '${WORKSPACE}/.dsh-work/venv'
    behavior:
      preferExistingLockfiles: true
      preferOfflineDependencies: true
      useExistingCmakePresets: true

rules:
  - id: local-cargo-build
    priority: 100
    action: allow
    match:
      tool: dev_exec
      executable: cargo
      subcommand: [check, build, test]
      operation: [build, test]
      trustedWorkspace: true
      pathsWithinWorkspace: true
  - id: dependency-change
    priority: 200
    action: ask
    match:
      tool: dev_exec
      operation: [dependency-install, dependency-restore]
  - id: git-destructive
    priority: 1000
    action: deny
    match:
      tool: dev_exec
      executable: git
      operation: [git-hard-reset, git-force-clean-with-ignored, git-force-push]
```

`pathsWithinWorkspace` 针对受策略约束的操作目标与输出路径，工具安装位置通过受信任程序解析另行检查。配置里的命令名对应已确认的程序身份。`protectedPaths` 补充内置保护。构建调用若兼有依赖还原或安装操作，`dependency-change` 的 `ask` 优先。策略预设自身的限制仍然生效。

### 6.3 目录、环境变量与工具配置

默认目录以 `${WORKSPACE}/.dsh-work` 为根，包含 `build/`、`cache/`、`config/`、`tmp/` 和 `venv/`。相对路径相对于当前 Session 工作区。插件可报告 `.dsh-work` 是否被 Git 忽略，由用户或经授权的修改流程决定是否调整 `.gitignore`。

| 工具 | 环境变量或设置 | `.dsh-work` 下的默认位置 |
| --- | --- | --- |
| Cargo | `CARGO_HOME`、`CARGO_TARGET_DIR` | `cache/cargo-home`、`build/cargo` |
| npm / pnpm | `npm_config_cache`、pnpm `store-dir` | `cache/npm`、`cache/pnpm` |
| pip / uv | `PIP_CACHE_DIR`、`UV_CACHE_DIR` | `cache/pip`、`cache/uv` |
| Python | 开发环境选用的 venv | `venv` |
| vcpkg / Conan | `VCPKG_DOWNLOADS`、`CONAN_HOME` | `cache/vcpkg`、`cache/conan` |
| NuGet | `NUGET_PACKAGES` | `cache/nuget` |
| ccache / sccache | `CCACHE_DIR`、`SCCACHE_DIR` | `cache/ccache`、`cache/sccache` |
| CMake / Ninja、MSBuild | 项目现有配置或经校验的输出目录 | `build/cmake`、`build/msbuild` |

发布前针对支持的工具版本验证设置有效，包括 pnpm 是否通过 `npm_config_store_dir` 接收配置。保留项目现有 CMake Presets、Visual Studio 解决方案、Qt 安装、Rust 工具链及可用虚拟环境，当对应路径和行为满足策略时优先复用。无现有 CMake 配置时可使用 `cmake -S . -B .dsh-work/build/cmake -G Ninja` 配置，再从已验证的目录构建。若现有配置指向工作区外输出，提示调整至可写目录。vcpkg 下载路径与安装路径、Conan 和 NuGet 的缓存与认证配置分别管理。

普通环境变量按调用注入，保持宿主的 `process.env`、用户与系统环境以及 `HOME`、`USERPROFILE`、`APPDATA`、`RUSTUP_HOME` 的原有设置。宿主沙箱管理 `TMP`、`TEMP` 时遵从宿主，其他可控临时操作使用配置的项目目录。Git 的非交互提示、分页器和可选锁可通过进程变量控制，例如 `GIT_TERMINAL_PROMPT=0`、`GIT_PAGER=cat`、`GIT_OPTIONAL_LOCKS=0`，按操作与工具版本验证。不得把私有 Registry、PyPI、NuGet 或 Git 凭据迁移到项目目录。

## 7. 审计、模型提示与只读工具

审计默认写入 `${DSH_HOME}/dev-policy/audit/`，按 UTC 日期生成 JSONL 文件，并配置单文件大小和保留期限。按 Session、Agent 和调用 ID 关联策略决策与 DSH 最终结果。区分插件要求人工确认、用户拒绝、用户取消、审批不可用、沙箱拒绝及工具自身失败。审计写入错误进入宿主诊断，已有拒绝继续生效。

```json
{
  "timestamp": "2026-11-27T02:00:00.000Z",
  "sessionId": "session-id",
  "agentId": "agent-id",
  "callId": "call-id",
  "tool": "dev_exec",
  "executable": "cargo",
  "subcommand": "check",
  "profile": "windows-dev",
  "ruleIds": ["local-cargo-build"],
  "policyDecision": "allow",
  "outcome": "succeeded",
  "sandbox": { "mode": "workspace-write", "enforcement": "partial", "denied": false },
  "exitCode": 0,
  "durationMs": 12000
}
```

记录原因码和最少必要的路径信息。默认排除原始命令参数、完整输出与环境变量值，对错误消息中的令牌、密码和认证 URL 脱敏。模型静态提示简述工具入口、项目目录、现有工具链与锁文件、全局配置和凭据约定。动态提示展示可公开的有效参数，禁止将项目配置中的任意文字用作系统指令。权限约束由实际工具执行链路负责。

| 工具 | 输入 | 输出 |
| --- | --- | --- |
| `dev_policy_status` | 当前 Session | 生效策略预设、工作区、可公开目录、沙箱能力、规则数量、配置错误及最近审批结果。 |
| `dev_policy_explain` | `command` | 使用与真实调用相同的分析器，返回插件决策、规则 ID、原因和适用条件。分析不启动命令，宿主最终审批以真实调用为准。 |
| `dev_policy_validate` | 当前全局及项目配置 | Schema、路径、规则和合并结果诊断。只读检查，不写入配置或更改权限。 |

## 8. 项目结构、打包与安装

```text
dsh-dev-policy/
├── package.json
├── tsconfig.json
├── cordis.patch.yml
├── README.md
├── LICENSE
├── src/
│   ├── index.ts
│   ├── config/        # Schema、装载和合并
│   ├── policy/        # 决策、解释和调用快照
│   ├── parser/        # PowerShell AST 与工具参数
│   ├── security/      # 路径、环境、Guard 和沙箱检查
│   ├── environment/   # 预设、目录和进程变量
│   ├── executor/      # dev_exec 与结果映射
│   ├── prompt/        # 静态约定和运行时上下文
│   ├── audit/         # 记录、脱敏和轮转
│   └── tools/         # 只读管理工具
├── config/
│   ├── default.yaml
│   ├── windows-dev.yaml
│   ├── windows-strict.yaml
│   └── windows-build.yaml
└── tests/
    ├── unit/
    └── integration/
```

Bundle 的 `package.json` 将 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，发布构建后的入口、预设、Patch 和 README。`engines.dsh` 依据实际兼容矩阵填写。与宿主共享运行时实例的 DSH 包通过 `peerDependencies` 声明，并按本地构建与测试需要列入 `devDependencies`。Patch 将插件以稳定 ID 插入宿主组合，并明确依赖的执行器和 Provider。测试 Profile 应检查合成结果，特别是后续配置层能否覆盖插件、执行器或防护步骤。

以下为采用本地开发目录的上游 CLI 安装流程。先构建 Bundle，并将 `web` 换成目标 DSH 发行版中已配置相应能力的宿主 Profile。

```powershell
dsh plugin --profile web add ./dsh-dev-policy
dsh --profile web --dump-config
dsh --profile web
```

发布验收同时测试打包后的产物，以发现遗漏构建入口、Patch、配置文件或运行时依赖等问题。README 提供安装、配置、诊断、卸载及目标 DSH 兼容性说明。 [DSH Bundle 打包、安装及配置层顺序](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

## 9. 实施顺序与验收

| 阶段 | 工作内容 | 通过条件 |
| --- | --- | --- |
| 1. 宿主接入 | 固定版本与测试 Profile，验证 Bundle、审批、Guard、工具可见性和沙箱型 PowerShell Provider。 | 能加载 Bundle，验证 `allow` / `ask` / `deny` 的原生链路，发现缺失的能力时停止对应执行。 |
| 2. 受控执行 | 实现 `dev_exec`、工作区与环境注入、沙箱、原生结果映射、超时和取消。 | 使用无副作用的受控命令验证前台执行、调用绑定、环境与失败语义。尚未有完整命令和路径规则时保持自动执行范围关闭。 |
| 3. 策略与路径 | 完成 AST、工具语义、路径分析、文件工具及替代入口保护。 | 已验证的范围可自动批准，未知调用和路径风险符合第 3、5 节，目标宿主 Profile 的子 Agent 和 PTC 路径也通过检查。 |
| 4. 开发环境 | 实现三个预设和各工具的工作区目录映射，注册模型提示。 | 切换预设后按规则表运行，实际子进程和工具输出证明缓存、构建与虚拟环境位置生效。 |
| 5. 诊断和发布 | 完成审计、管理工具、打包、README 和兼容矩阵。 | 可对每种审批或失败给出脱敏依据。从打包产物安装并完成端到端验收。 |

### 最低测试矩阵

| 类别 | 代表性场景 | 验收观察 |
| --- | --- | --- |
| 规则与配置 | Git 只读与远程操作、可信 `cargo check`、`npm install`、未知命令、配置错误、重叠规则、项目请求提升权限。 | 与第 3 节决策一致，解释结果可复现，项目配置无法放宽限制。 |
| 命令分析 | 普通命令、复合命令、管道、重定向、无法解析的表达式、受管理变量修改。 | 逐项检查，危险或不确定状态按规则处理，复合调用不会产生部分执行。 |
| 文件与路径 | 相对路径、越界、大小写变化、未创建的父目录或目标、UNC、ADS、Symlink、Junction、硬链接、目标替换和补丁移动。 | 源和目标均受检查。在临时测试工作区验证文件实际效果，路径不确定性与残余限制可见。 |
| 宿主审批 | 用户同意、拒绝和取消，审批服务不可用，批准后工作区或关键事实变化，后续 Guard 拒绝。 | 原生状态可区分，批准只适用于同一调用，拒绝路径不会触发工具本体。 |
| 执行入口 | 原始 PowerShell、Bash、持久终端、PTC、子 Agent 及测试 Profile 里的其他代码执行工具。 | 受管操作经过等效执行约束，否则保持不可用。 |
| 环境 | Cargo、npm / pnpm、Python / uv、CMake / Ninja、MSBuild 及其他已声明支持的工具。 | 使用实际工具验证支持的路径设置。宿主进程环境和用户全局配置没有写入，凭据没有落盘。 |
| 沙箱和进程 | `read-only`、`workspace-write`、`danger-full-access` 请求、后端缺失或拒绝、Windows `partial`、超时、取消、输出截断。 | 只在允许的受限模式下启动，禁止越权重试，保留实际结果。测试应覆盖 Windows 子进程和原生文件工具的差异。 |
| 审计与诊断 | 原生拒绝、启动失败、非零退出、日志轮转、写入失败、测试凭据脱敏、只读模拟。 | 调用可关联且结果可区分，敏感数据未出现，模拟不产生执行副作用。 |

### 发布交付物

- 完整 TypeScript 源码与可安装 DSH Bundle。
- 完整默认 YAML、三个策略预设与配置 Schema。
- 单元测试、目标 Windows / DSH Profile 的集成测试与测试报告。
- README，包括安装与卸载、配置示例、实际 DSH 兼容版本、权限边界、已验证工具版本及已知限制。

后续能力可包括由 `ctx.jobs` 管理的后台任务、热切换、共享缓存、网络隔离和额外 Shell。AI Reviewer 可提供风险判断依据，不能将确定性拒绝改成允许，也不能在没有确定性规则授权时直接批准。
