/**
 * dsh-dev-policy —— 设置子页面与输入框徽标的浏览器半侧。
 *
 * 产物形态：classic script。整个文件只有一个顶层调用
 * `window.__ModuleLoader__.load({ id, factory })`，工厂里用 `require('react')`
 * 取页面上唯一的 React 实例。这里不能出现任何 ESM 顶层模块语句，否则产物就不再是
 * classic script；所以宿主模块表、类型等全部由本文件的声明/interface 合并提供，
 * 编译后一律消失。
 *
 * 页面通过 Host 半侧注册的根路径前缀路由取数与保存：
 *   GET  {ROUTE}/state
 *   POST {ROUTE}/settings
 * 其中 `ROUTE = mountPrefix() + '/dsh-dev-policy-7342'`，`mountPrefix()` 是部署根
 * （与 dsh-pet 的 `mountPrefixOf` 同一套实现），不再额外拼 `/api` 之类的段。
 * 接口契约见 docs/settings-contract.md。
 *
 * 关于自声明：DOM lib 已经声明了 `window` / `document` / `fetch` / `URL`，
 * 再用 `declare const window: any` 之类的写法与 lib 里的 `declare var` 冲突
 * （strict + noEmitOnError 会直接编译失败）。因此这里只补 DOM lib 没有的部分：
 * `require` 用 `declare const`，`window.__ModuleLoader__` 用 interface 合并。
 */

/** 模块表交给工厂的同步 CJS 查询函数。 */
type BundleRequire = (specifier: string) => any

/** `window.__ModuleLoader__.load()` 的入参形状（dsh-client-modules 的公开契约）。 */
interface ModuleLoaderRegistration {
  /** 图行 id，必须等于包名。 */
  id: string
  /** 懒工厂：返回 Cordis 插件对象。 */
  factory(require: BundleRequire): any
}

/** DOM lib 里没有 `__ModuleLoader__`，在这里把它合并进 `Window`。 */
interface Window {
  __ModuleLoader__: {
    load(registration: ModuleLoaderRegistration): void
  }
}

/** `ctx.locale.bind(ns)` 返回的翻译函数；语言包服务不可用时也要能降级。 */
type Translator = (key: string) => string

/** slot 通过 `inject` 面注入的 props；其余标准 props 一概不依赖。 */
interface DevPolicyProps {
  /** 语言包绑定；注册项的 `inject: () => ({ t })` 提供。 */
  t?: Translator
  /** `settings.section` 的 owner prop；本页不强制使用。 */
  close?: () => void
}

/** 表单草稿。路径类字段在输入框里是「一行一个」的原始文本，数值字段是输入框文本。 */
interface DevPolicyDraft {
  profile: string
  shellTools: string
  trustedRoots: string
  trustCurrentWorkspace: boolean
  protectedPaths: string
  auditEnabled: boolean
  auditRetentionDays: string
  auditMaxFileBytesMiB: string
  profileTimeoutMs: string
  preferOfflineDependencies: boolean
  pathBuild: string
  pathCache: string
  pathTemp: string
  pathConfig: string
  pathVenv: string
  reviewEnabled: boolean
  reviewMode: string
  reviewProvider: string
  reviewModel: string
  reviewTimeoutMs: string
  reviewGitCommit: boolean
  reviewBuildTest: boolean
  reviewRemote: boolean
  reviewSandboxed: boolean
  reviewOnDeny: boolean
}

/** 语言包字典。 */
interface DevPolicyDictionaries {
  zh: Record<string, string>
  en: Record<string, string>
}

/* -------------------------------------------------------------------- */
/* 审批卡片：鸭子类型与数据形状                                          */
/*                                                                       */
/* 浏览器半侧不能 import `@deepseek-ai/dsh-client-ui-approval`（不是可解析  */
/* 依赖），所以 `PendingApproval` 只按结构识别。这里声明的接口是**本文件自己   */
/* 的读取视图**，不是对原生类的复刻：多一个字段就忽略，少一个字段按可失败路径  */
/* 处理。                                                                 */
/* -------------------------------------------------------------------- */

/** 一次待答审批的鸭子类型视图。只有 `kind/answer` 是硬条件，其余读取时都要守卫。 */
interface ApprovalPending {
  /** 判别字面量，恒为 `'approval'`。 */
  kind: string
  /** 渲染身份与重挂载轴，形如 `approval:3`。 */
  key: string
  /** 请求决策的工具名。 */
  toolName: string
  /** 关联的工具调用标识；可能缺失。 */
  callId?: string
  /** 请求方给出的审计原因。 */
  reason?: string
  /** 请求方给出的本地化文案（`{ en, [locale] }`）。 */
  displayReason?: Record<string, string>
  /** 结算之后恒为 `false`；读取要放在 try/catch 里。 */
  answerable?: boolean
  /** 把决定交回 Host waterfall；重复结算会得到 rejected promise。 */
  answer: (outcome: string) => Promise<void>
  /** 决定落定后 settle（`'allowed-once' | 'rejected'`），撤销时 reject。 */
  result?: Promise<string>
}

/** `GET {ROUTE}/approval` 里的脱敏 AI 复核结论；没有发生复核时为 `null`。 */
interface ApprovalReviewFacts {
  /** 复核结论：`approved` / `denied` / `human` / 各类回落。 */
  status: string
  /** 模型决定；失败路径为空串。 */
  decision: string
  /** 受限原因码；失败路径为空串。 */
  reasonCode: string
  /** 一句脱敏理由；可能为空。 */
  reason: string
  /** 复核模型标识。 */
  model: string
  /** 固定提示词版本。 */
  promptVersion: string
  /** 推理耗时（毫秒）；未知为 0。 */
  durationMs: number
  /** 结算时间（ISO 字符串）。 */
  at: string
}

/** `GET {ROUTE}/approval` 归一化之后的事实；缺失字段一律退化成空串/false。 */
interface ApprovalHostFacts {
  decision: string
  reason: string
  ruleIds: string[]
  escalation: string
  message: string
  tool: string
  executable: string
  subcommand: string
  operations: string[]
  targets: string[]
  requiresNetwork: boolean
  modifiesEnvironment: boolean
  compound: boolean
  parseOk: boolean
  profile: string
  sandboxMode: string
  sandboxEnforcement: string
  recordedAt: string
  /** AI 复核结论；没有发生复核（或字段不合规）时为 `null`。 */
  review: ApprovalReviewFacts | null
}

/** 按 `callId` 关联到的工具调用；参数既可能是 JSON 字符串，也可能已经是对象。 */
interface ApprovalToolFacts {
  /** 工具名；取不到时为空串。 */
  name: string
  /** 参数的展示文本（JSON 美化后，或原样的不可解析文本）。 */
  argsText: string
  /** 从参数里识别出的命令原文；识别不到时为空串。 */
  command: string
}

/** Host 审批上下文的取数状态。 */
type ApprovalHostStatus = 'idle' | 'loading' | 'ready' | 'missing' | 'error'

/** 卡片的本地结算状态。 */
type ApprovalPhase = 'idle' | 'submitting' | 'settled' | 'withdrawn'

/** 翻译函数：支持 `{name}` 占位符；`t` 不可用时回退内置字典。 */
type ApprovalTranslate = (key: string, params?: Record<string, string | number>) => string

/**
 * 取消当前回合所需的原生会话入口。
 *
 * 只由 `sessions.binding(sessionId).session` 解析出来，`cancel` 直接调用原生
 * `SessionFace.cancel()`；本文件不自行构造任何停止流程。
 */
interface ApprovalCancelTarget {
  /** 解析到的原生会话；异步结果回来时用来确认仍是同一个会话。 */
  session: any
  /** 原生会话的取消入口。 */
  cancel: () => any
}

/** 按 composer 作用域的 sessionId 解析取消入口；解析不到时返回 `null`。 */
type ApprovalCancelResolver = (sessionId: string) => ApprovalCancelTarget | null

/** `ApprovalContext` 下发给各分区的那一份值。 */
interface ApprovalContextValue {
  /** 当前待答审批（鸭子类型）。 */
  pending: ApprovalPending
  /** `= pending.key`，同时是 React key 与本地状态复位轴。 */
  key: string
  /** Host 审批上下文；取不到时为 `null`。 */
  host: ApprovalHostFacts | null
  /** Host 上下文的取数状态。 */
  hostStatus: ApprovalHostStatus
  /** 按 `callId` 关联到的工具调用；关联不到时为 `null`。 */
  tool: ApprovalToolFacts | null
  /** 翻译函数。 */
  t: ApprovalTranslate
  /** 允许一次 / 拒绝；已防重入，非法取值直接忽略。 */
  answer: (outcome: string) => void
  /** 取消当前回合；解析不到原生取消入口时为 `null`。 */
  cancel: (() => void) | null
  /** 本地结算状态。 */
  state: ApprovalPhase
  /** 已经提交的决定；未提交或他处结算时为 `null`。 */
  outcome: string | null
  /** 最近一次提交失败的原因；没有失败时为 `null`。 */
  error: string | null
  /** 渲染期读到的 `pending.answerable`。 */
  answerable: boolean
  /** 同一 pending 的同步动作闸门是否已被占用（含崩溃降级前的另一条路径）。 */
  blocked: boolean
}

/** 归一化后的 HTTP 结果：`ok` 是 `response.ok`，`body` 解析失败时为 `null`。 */
interface HttpResponse {
  ok: boolean
  status: number
  body: any
}

declare const require: any

window.__ModuleLoader__.load({
  id: 'dsh-dev-policy',
  factory(require: BundleRequire) {
    const React = require('react')
    const h = React.createElement

    /** 与 Host 半侧的 `SETTINGS_ROUTE_PREFIX` 逐字一致。 */
    const ROUTE_PREFIX: string = '/dsh-dev-policy-7342'
    /** 语言包命名空间。 */
    const NS: string = 'dev-policy'

    /**
     * 部署根。与 dsh-pet 的 `mountPrefixOf` 等价：取 `document.baseURI` 的 pathname，
     * 再去掉**所有**尾部斜杠（不是「去掉最后一个路径段」）：
     *   `http://host/`      → ''
     *   `http://host/dsh/`  → '/dsh'
     *   `http://host/dsh`   → '/dsh'
     * `document` 不可用或 URL 解析失败时退化为根路径，绝不抛到渲染期。
     */
    function mountPrefix(): string {
      try {
        const path: string = new URL(document.baseURI).pathname
        return path.replace(/\/+$/, '')
      } catch (cause) {
        return ''
      }
    }

    /** 路由前缀：部署根 + Host 注册的根路径前缀；子路径部署时同样成立。 */
    const ROUTE: string = mountPrefix() + ROUTE_PREFIX

    /* ------------------------------------------------------------------ */
    /* 字典                                                                */
    /* ------------------------------------------------------------------ */

    const dicts: DevPolicyDictionaries = {
      zh: {
        nav: '开发策略',
        title: '开发策略',
        subtitle: '设置由 dsh-dev-policy 插件提供',
        policyActive: '审查状态',
        active: '已接管',
        notActive: '未接管',
        profile: '生效预设',
        rules: '规则条数',
        auditDirectory: '审计目录',
        preset: '策略预设',
        shellTools: '原始 shell 工具',
        shellToolsAsk: '需要确认',
        shellToolsRestrict: '对 Agent 隐藏',
        trustedRoots: '受信任工作区',
        trustCurrentWorkspace: '信任当前工作区',
        trustCurrentWorkspaceHint: '开启后当前会话工作区内的构建与测试直接放行，沙箱仍是最终约束；默认开启。',
        trustedRootsHint: '一行一个绝对路径；受信任工作区里的构建会自动放行。',
        protectedPaths: '受保护路径',
        protectedPathsHint: '一行一个路径或通配模式（支持 * 与 **）；命中这些路径的调用会被拒绝。',
        audit: '审计',
        auditRetention: '审计保留天数',
        auditRetentionHint: '超过该天数的审计文件会被清理；范围 1–3650。',
        auditMaxFile: '审计文件上限（MiB）',
        auditMaxFileHint: '单个审计文件达到该大小时轮转；范围 1–1024 MiB。',
        timeout: 'dev_exec 默认超时（毫秒）',
        timeoutHint: '默认命令超时；不得超过当前硬上限 {max} 毫秒。',
        preferOffline: '依赖安装优先离线',
        preferOfflineHint: '开启后，需要联网的依赖安装会要求确认。',
        directories: '工作区目录',
        layers: '配置分层',
        diagnostics: '配置诊断',
        diagnosticsNone: '无错误',
        reviewTitle: 'AI 复核',
        reviewEnabled: '已启用',
        reviewDisabled: '未启用（人工审批）',
        reviewEffective: '已生效',
        reviewConfiguredButUnavailable: '已启用但未生效',
        reviewMode: '模式',
        reviewProvider: 'Provider',
        reviewModel: '模型',
        reviewTimeout: '单次推理超时',
        reviewOperations: '可复核操作',
        reviewOperationsEmpty: '（无）',
        reviewPending: '在册请求',
        reviewLastSkip: '最近未通过',
        reviewStats: '复核计数',
        reviewReviews: '推理',
        reviewApproved: '批准',
        reviewDenied: '拒绝',
        reviewHuman: '人工',
        reviewFailures: '失败',
        reviewReused: '复用',
        reviewPromptVersion: '提示词版本',
        numberInvalid: '{field}的输入不合法',
        helpPreset: '决定构建、测试、Git 与依赖操作的默认放行范围。',
        helpShellTools: 'ask：原始 shell 命令也需要确认；restrict：对 Agent 隐藏原始 shell，强制使用 dev_exec。',
        helpTrustedRoots: '这些目录里的构建与测试可以免确认；每行一个绝对路径。',
        helpProtectedPaths: '命中这些路径或 glob 的读写一律拒绝；每行一条，在内置保护之外追加。',
        helpTimeout: 'dev_exec 未指定 timeoutMs 时使用的默认值，不得超过硬上限。',
        helpPreferOffline: '开启后，需要联网的依赖安装会要求确认。',
        helpAudit: '是否把决策与结果写入 JSONL 审计文件。',
        helpAuditRetention: '超过该天数的审计文件会被清理。',
        helpAuditMaxFile: '单个审计文件达到该大小时轮转。',
        pathsTitle: '工作区目录',
        helpPaths: '构建、缓存、临时、工具配置与虚拟环境目录；必须位于当前工作区之内，可用 ${WORKSPACE}。',
        pathsHint: '目录必须位于当前工作区之内；支持 ${WORKSPACE} 变量。',
        workspaceRootLabel: '目录校验使用的工作区',
        pathsRequired: '五个工作区目录都必须填写。',
        helpPathBuild: '构建产物目录（编译输出、target、out 等）。',
        helpPathCache: '工具缓存目录（Cargo、npm、pip、ccache 等）。',
        helpPathTemp: '命令临时目录；dev_exec 会把它设为子进程的临时目录。',
        helpPathConfig: '随工作区保存的工具配置目录。',
        helpPathVenv: 'Python 虚拟环境目录。',
        reviewEnable: '启用 AI 复核',
        helpReview: '只对固定的少数动作做一次结构化复核；任何不确定、超时或出错都会回落人工审批。',
        helpReviewEnable: '开启后仍需满足模式、Provider、模型与可复核操作才会生效。',
        reviewEnableHint: '启用前请先用目标模型评测；复核只在资格、事实与沙箱都成立时自动批准。',
        helpReviewMode: 'ask-user 全部交给人工；approve-for-me 把合格请求先交给 Reviewer。',
        helpReviewProvider: '复核使用的 Provider 路由键，例如 deepseek。',
        modelsUnavailable: '模型列表不可用，请手动填写',
        modelListEmpty: '该 Provider 没有可用的模型',
        helpReviewModel: '复核使用的模型标识；模型需要能稳定返回约定的 JSON。',
        helpReviewTimeout: '单次推理超时（1–120 秒）；超时后转人工。',
        helpReviewOperations: '目前只能复核 git commit（git-write）；其它动作保留人工审批。',
        reviewGitCommit: '复核 git commit',
        reviewBuildTest: '复核构建与测试',
        reviewBuildTestHint: '允许 Reviewer 审核静态的已知构建/测试命令（即使工作区未显式信任）。',
        reviewRemote: '复核 Git 远程读写（fetch/clone/push/pull）',
        reviewRemoteHint: '允许 Reviewer 审核非强制的 Git 联网读写；force push 等破坏性操作仍直接拒绝。',
        reviewSandboxed: '复核沙箱内动态命令',
        reviewSandboxedHint: '将无法静态证明的 dev_exec 命令交给 Reviewer；仍受 sandbox、凭据和硬边界约束。',
        reviewOnDeny: '模型拒绝后交回人工审批（允许一次覆盖）',
        reviewOnDenyHint: '开启后模型拒绝会转回原生审批，用户可以“允许一次”覆盖；默认关闭，模型拒绝直接结束。',
        protectedPathsLimit: '受保护路径最多 200 项。',
        reviewOperationsHint: '允许 AI 复核 `git commit`（操作 git-write）',
        reviewNeedsRoute: '启用自动复核前必须填写 Provider 与模型。',
        reviewNeedsOperation: '启用自动复核前必须至少选择一个可复核操作。',
        advancedTitle: '高级设置',
        configPathLabel: '全局配置文件路径',
        helpConfigPath: '该 YAML 是可信层，优先级高于上方表单；同名项会覆盖表单写入的值。',
        advancedHint: '需要批量修改规则或复核动作时，可直接编辑该文件；保存页面的结构化设置不会写入它。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        readonly: '当前部署无法保存设置：没有可用的配置写入器（configEditor 未组合，或插件行信息缺失），保存按钮已禁用。',
        overridden: '被 config.yaml 覆盖的字段',
        overriddenHint: '本页修改不会生效',
        footnote: '只有在输入框下方的权限菜单里选中「开发策略审查」时，本插件才会审查工具调用；否则插件完全放行。',
        loading: '加载中…',
        retry: '重试',
        loadFailed: '加载设置失败',
        saveFailed: '保存失败',
        listSeparator: '、',
        // —— 审批卡片 ——（全部以 approval. 前缀，避免与设置页的键冲突）
        'approval.aria': '审批请求',
        'approval.waiting': '等待审批',
        'approval.toolUnknown': '未知工具',
        'approval.command': '命令预览',
        'approval.commandFallback': '策略摘要（未取到原始参数）',
        'approval.commandEmpty': '没有可显示的命令或参数',
        'approval.hostLoading': '正在获取策略详情…',
        'approval.hostMissing': '无法获取策略详情；仍可允许一次或拒绝。',
        'approval.impact': '影响范围',
        'approval.impactEmpty': '这次调用没有识别出路径影响',
        'approval.impactMore': '还有 {count} 个',
        'approval.risk': '风险与规则',
        'approval.riskHigh': '高风险',
        'approval.riskMedium': '中风险',
        'approval.riskLow': '低风险',
        'approval.riskUnknown': '风险未知',
        'approval.riskNone': '没有额外的风险标记',
        'approval.rules': '命中规则',
        'approval.ruleNone': '没有命中的规则',
        'approval.escalation': '升级原因',
        'approval.network': '需要网络',
        'approval.environment': '会修改环境变量',
        'approval.compound': '复合命令',
        'approval.parseFailed': '解析不完整',
        'approval.details': '详情',
        'approval.detailArgs': '完整参数',
        'approval.detailArgsEmpty': '没有参数',
        'approval.operations': '归类操作',
        'approval.operationsEmpty': '未归类操作',
        'approval.decision': '策略决策',
        'approval.reasonCode': '原因码',
        'approval.executable': '程序',
        'approval.subcommand': '子命令',
        'approval.sandbox': '沙箱',
        'approval.profile': '预设',
        'approval.recordedAt': '记录时间',
        'approval.callId': '调用标识',
        'approval.aiReview': '暂无 AI 复核结论',
        'approval.review': 'AI 复核',
        'approval.reviewStatus': '复核状态',
        'approval.reviewApproved': '已自动批准',
        'approval.reviewDenied': '已自动拒绝',
        'approval.reviewHuman': '转人工（需要你判断）',
        'approval.reviewTimeout': '转人工（复核超时）',
        'approval.reviewCancelled': '转人工（复核已取消）',
        'approval.reviewProviderError': '转人工（复核服务不可用）',
        'approval.reviewInvalid': '转人工（复核输出不合规）',
        'approval.reviewMissingEvidence': '转人工（证据不足）',
        'approval.reviewStale': '转人工（请求事实已变化）',
        'approval.reviewDuplicate': '沿用此前的复核拒绝',
        'approval.reviewDecision': '模型决定',
        'approval.decisionApprove': '批准',
        'approval.decisionDeny': '拒绝',
        'approval.decisionHuman': '转人工',
        'approval.reviewReasonCode': '原因码',
        'approval.reviewReason': '理由',
        'approval.reviewModel': '模型',
        'approval.reviewPromptVersion': '提示词版本',
        'approval.reviewDuration': '耗时',
        'approval.reviewNotice': 'AI 复核：{status}',
        'approval.reviewNoticeReason': 'AI 复核：{status}（{reason}）',
        'approval.allowOnce': '允许一次',
        'approval.reject': '拒绝',
        'approval.cancelTurn': '取消当前回合',
        'approval.cancelling': '正在取消当前回合…',
        'approval.cancelUnavailable': '当前会话无法取消。',
        'approval.cancelRefused': '宿主未接受取消请求。',
        'approval.submitting': '提交中…',
        'approval.settledAllowed': '已允许一次',
        'approval.settledRejected': '已拒绝',
        'approval.settledElsewhere': '该请求已处理',
        'approval.withdrawn': '请求已撤销',
        'approval.answerFailed': '提交失败：{message}',
        'approval.alreadySettled': '该请求已结算，没有重复提交。',
        'approval.keyboardHint': 'Enter 允许一次 · Esc 拒绝',
        'approval.degraded': '增强界面加载失败，已降级为最小审批界面。',
      },
      en: {
        nav: 'Dev Policy',
        title: 'Dev Policy',
        subtitle: 'Settings provided by the dsh-dev-policy plugin',
        policyActive: 'Review status',
        active: 'Active',
        notActive: 'Not active',
        profile: 'Effective preset',
        rules: 'Rules',
        auditDirectory: 'Audit directory',
        preset: 'Policy preset',
        shellTools: 'Raw shell tools',
        shellToolsAsk: 'Ask first',
        shellToolsRestrict: 'Hide from agent',
        trustedRoots: 'Trusted workspaces',
        trustCurrentWorkspace: 'Trust the current workspace',
        trustCurrentWorkspaceHint: 'Builds and tests inside the current session workspace run without approval; the sandbox remains the boundary. Default on.',
        trustedRootsHint: 'One absolute path per line; builds inside trusted workspaces are auto-approved.',
        protectedPaths: 'Protected paths',
        protectedPathsHint: 'One path or glob per line (supports * and **); calls touching them are refused.',
        audit: 'Audit',
        auditRetention: 'Audit retention (days)',
        auditRetentionHint: 'Audit files older than this are removed; range 1–3650.',
        auditMaxFile: 'Audit file limit (MiB)',
        auditMaxFileHint: 'An audit file rotates when it reaches this size; range 1–1024 MiB.',
        timeout: 'dev_exec default timeout (ms)',
        timeoutHint: 'Default command timeout; must not exceed the effective ceiling of {max} ms.',
        preferOffline: 'Prefer offline dependency installs',
        preferOfflineHint: 'When on, dependency installs that need the network require approval.',
        directories: 'Workspace directories',
        layers: 'Configuration layers',
        diagnostics: 'Configuration diagnostics',
        diagnosticsNone: 'No errors',
        reviewTitle: 'AI review',
        reviewEnabled: 'Enabled',
        reviewDisabled: 'Not enabled (human approval)',
        reviewEffective: 'In effect',
        reviewConfiguredButUnavailable: 'Enabled but not in effect',
        reviewMode: 'Mode',
        reviewProvider: 'Provider',
        reviewModel: 'Model',
        reviewTimeout: 'Per-review timeout',
        reviewOperations: 'Reviewable operations',
        reviewOperationsEmpty: '(none)',
        reviewPending: 'Pending requests',
        reviewLastSkip: 'Last skipped',
        reviewStats: 'Review counters',
        reviewReviews: 'Reviews',
        reviewApproved: 'Approved',
        reviewDenied: 'Denied',
        reviewHuman: 'Human',
        reviewFailures: 'Failures',
        reviewReused: 'Reused',
        reviewPromptVersion: 'Prompt version',
        numberInvalid: '{field} is not a valid number',
        helpPreset: 'Selects the default allow/ask range for builds, tests, Git and dependencies.',
        helpShellTools: 'ask: raw shell commands also require approval; restrict: hide raw shell and require dev_exec.',
        helpTrustedRoots: 'Builds and tests inside these absolute paths run without confirmation; one per line.',
        helpProtectedPaths: 'Reads and writes matching these paths or globs are refused; one per line.',
        helpTimeout: 'Default dev_exec timeout when the call omits timeoutMs; must stay under the hard ceiling.',
        helpPreferOffline: 'When on, dependency installs that need the network require approval.',
        helpAudit: 'Whether decisions and results are written to the JSONL audit log.',
        helpAuditRetention: 'Audit files older than this are removed.',
        helpAuditMaxFile: 'An audit file rotates when it reaches this size.',
        pathsTitle: 'Workspace directories',
        helpPaths: 'Build, cache, temp, tool-config and virtualenv directories; they must stay inside the workspace. ${WORKSPACE} is supported.',
        pathsHint: 'Directories must stay inside the current workspace; ${WORKSPACE} is supported.',
        workspaceRootLabel: 'Workspace used for directory validation',
        pathsRequired: 'All five workspace directories are required.',
        helpPathBuild: 'Build output directory (target, out, compiled artifacts).',
        helpPathCache: 'Tool cache directory (Cargo, npm, pip, ccache, ...).',
        helpPathTemp: 'Temporary directory; dev_exec uses it for child processes.',
        helpPathConfig: 'Tool configuration kept with the workspace.',
        helpPathVenv: 'Python virtual environment directory.',
        reviewEnable: 'Enable AI review',
        helpReview: 'Performs one structured review for a small fixed set of actions; any doubt, timeout or error falls back to human approval.',
        helpReviewEnable: 'Still requires a mode, provider, model and at least one reviewable operation.',
        reviewEnableHint: 'Evaluate the target model first; auto-approval only happens when eligibility, facts and sandbox all hold.',
        helpReviewMode: 'ask-user sends everything to a human; approve-for-me hands eligible requests to the reviewer first.',
        helpReviewProvider: 'Provider route key used for review, for example deepseek.',
        modelsUnavailable: 'Model list unavailable; enter the provider manually',
        modelListEmpty: 'This provider has no available models',
        helpReviewModel: 'Model identifier used for review; it must reliably return the agreed JSON.',
        helpReviewTimeout: 'Per-review timeout (1–120 s); on timeout the request goes to a human.',
        helpReviewOperations: 'Only git commit (git-write) can be reviewed for now; other actions keep human approval.',
        reviewGitCommit: 'Review git commit',
        reviewBuildTest: 'Review builds and tests',
        reviewBuildTestHint: 'Allow the reviewer to assess static build/test commands, even in an untrusted workspace.',
        reviewRemote: 'Review Git remote operations (fetch/clone/push/pull)',
        reviewRemoteHint: 'Allow the reviewer to assess non-force Git network operations; destructive force pushes stay denied.',
        reviewSandboxed: 'Review sandboxed dynamic commands',
        reviewSandboxedHint: 'Send dev_exec commands that cannot be statically proven to the reviewer; sandbox and hard boundaries still apply.',
        reviewOnDeny: 'Hand model denials back to human approval (allow once to override)',
        reviewOnDenyHint: 'When enabled, a model denial returns to native approval and the user can allow once; defaults to off.',
        protectedPathsLimit: 'At most 200 protected paths.',
        reviewOperationsHint: 'Let AI review `git commit` (operation git-write)',
        reviewNeedsRoute: 'A provider and model are required before enabling automatic review.',
        reviewNeedsOperation: 'At least one reviewable operation is required before enabling automatic review.',
        advancedTitle: 'Advanced settings',
        configPathLabel: 'Global configuration file',
        helpConfigPath: 'This YAML is the trusted layer and outranks the form above; keys here override form values.',
        advancedHint: 'Edit this file directly for batches of rules or review actions; saving the form does not write it.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        readonly: 'This deployment cannot save settings: no configuration writer is available, so saving is disabled.',
        overridden: 'Fields overridden by config.yaml',
        overriddenHint: 'changes on this page have no effect',
        footnote: 'Tool calls are reviewed only when "Dev Policy Review" is selected in the permission menu below the input box; otherwise the plugin lets everything through.',
        loading: 'Loading…',
        retry: 'Retry',
        loadFailed: 'Failed to load settings',
        saveFailed: 'Save failed',
        listSeparator: ', ',
        // —— Approval card ——（mirrors the zh key set）
        'approval.aria': 'Approval request',
        'approval.waiting': 'Waiting for approval',
        'approval.toolUnknown': 'Unknown tool',
        'approval.command': 'Command preview',
        'approval.commandFallback': 'Policy summary (raw arguments unavailable)',
        'approval.commandEmpty': 'No command or arguments to show',
        'approval.hostLoading': 'Loading policy details…',
        'approval.hostMissing': 'Policy details are unavailable; you can still allow once or reject.',
        'approval.impact': 'Impact',
        'approval.impactEmpty': 'No path impact was identified for this call',
        'approval.impactMore': '{count} more',
        'approval.risk': 'Risk and rules',
        'approval.riskHigh': 'High risk',
        'approval.riskMedium': 'Medium risk',
        'approval.riskLow': 'Low risk',
        'approval.riskUnknown': 'Risk unknown',
        'approval.riskNone': 'No additional risk markers',
        'approval.rules': 'Matched rules',
        'approval.ruleNone': 'No matched rules',
        'approval.escalation': 'Escalation',
        'approval.network': 'Network access',
        'approval.environment': 'Modifies environment',
        'approval.compound': 'Compound command',
        'approval.parseFailed': 'Incomplete parse',
        'approval.details': 'Details',
        'approval.detailArgs': 'Full arguments',
        'approval.detailArgsEmpty': 'No arguments',
        'approval.operations': 'Classified operations',
        'approval.operationsEmpty': 'No classified operation',
        'approval.decision': 'Policy decision',
        'approval.reasonCode': 'Reason code',
        'approval.executable': 'Program',
        'approval.subcommand': 'Subcommand',
        'approval.sandbox': 'Sandbox',
        'approval.profile': 'Preset',
        'approval.recordedAt': 'Recorded at',
        'approval.callId': 'Call ID',
        'approval.aiReview': 'No AI review result for this request',
        'approval.review': 'AI review',
        'approval.reviewStatus': 'Review status',
        'approval.reviewApproved': 'Approved automatically',
        'approval.reviewDenied': 'Rejected automatically',
        'approval.reviewHuman': 'Deferred to you (needs your judgement)',
        'approval.reviewTimeout': 'Deferred to you (review timed out)',
        'approval.reviewCancelled': 'Deferred to you (review was cancelled)',
        'approval.reviewProviderError': 'Deferred to you (review service unavailable)',
        'approval.reviewInvalid': 'Deferred to you (review output was invalid)',
        'approval.reviewMissingEvidence': 'Deferred to you (insufficient evidence)',
        'approval.reviewStale': 'Deferred to you (request facts changed)',
        'approval.reviewDuplicate': 'Reused the earlier review denial',
        'approval.reviewDecision': 'Reviewer decision',
        'approval.decisionApprove': 'Approve',
        'approval.decisionDeny': 'Deny',
        'approval.decisionHuman': 'Hand back',
        'approval.reviewReasonCode': 'Reason code',
        'approval.reviewReason': 'Reason',
        'approval.reviewModel': 'Model',
        'approval.reviewPromptVersion': 'Prompt version',
        'approval.reviewDuration': 'Duration',
        'approval.reviewNotice': 'AI review: {status}',
        'approval.reviewNoticeReason': 'AI review: {status} ({reason})',
        'approval.allowOnce': 'Allow once',
        'approval.reject': 'Reject',
        'approval.cancelTurn': 'Cancel current turn',
        'approval.cancelling': 'Cancelling the current turn…',
        'approval.cancelUnavailable': 'The current session cannot cancel this turn.',
        'approval.cancelRefused': 'The host did not accept the cancel request.',
        'approval.submitting': 'Submitting…',
        'approval.settledAllowed': 'Allowed once',
        'approval.settledRejected': 'Rejected',
        'approval.settledElsewhere': 'This request was already handled',
        'approval.withdrawn': 'Request withdrawn',
        'approval.answerFailed': 'Submission failed: {message}',
        'approval.alreadySettled': 'This request is already settled; nothing was resubmitted.',
        'approval.keyboardHint': 'Enter allows once · Esc rejects',
        'approval.degraded': 'The enhanced view failed to load; showing the minimal approval card.',
      },
    }

    /**
     * 取一条文案：优先用宿主语言包绑定，取不到时回退内置中文，再回退 key 本身。
     */
    function resolveTranslation(bound: any, key: string): string {
      if (typeof bound === 'function') {
        try {
          const value: any = bound(key)
          if (typeof value === 'string' && value !== '' && value !== key) return value
        } catch (cause) {
          // 语言包服务出错时继续使用内置字典。
        }
      }
      const zh: string | undefined = dicts.zh[key]
      if (typeof zh === 'string' && zh !== '') return zh
      const en: string | undefined = dicts.en[key]
      if (typeof en === 'string' && en !== '') return en
      return key
    }

    /** 绑定本命名空间的语言包；服务缺失或抛错时返回纯字典翻译。 */
    function bindTranslator(ctx: any): Translator {
      let bound: any
      try {
        if (ctx !== null && ctx !== undefined && ctx.locale !== undefined && typeof ctx.locale.bind === 'function') {
          bound = ctx.locale.bind(NS)
        }
      } catch (cause) {
        bound = undefined
      }
      return function (key: string): string {
        return resolveTranslation(bound, key)
      }
    }

    /* ------------------------------------------------------------------ */
    /* 纯数据辅助函数                                                      */
    /* ------------------------------------------------------------------ */

    /** 从一个任意值里取稳定的错误文案；没有可用信息时返回空串。 */
    function errorTextOf(body: any): string {
      if (!body || typeof body !== 'object') return ''
      if (typeof body.error === 'string' && body.error !== '') return body.error
      if (Array.isArray(body.errors) && body.errors.length > 0) {
        const first: any = body.errors[0]
        if (first !== null && first !== undefined && typeof first.message === 'string' && first.message !== '') {
          return first.message
        }
      }
      return ''
    }

    /** 把异常转成一行可读文案。 */
    function messageOf(cause: unknown): string {
      if (cause instanceof Error && cause.message !== '') return cause.message
      const text: string = String(cause)
      return text === '' ? '未知错误' : text
    }

    /** 只读展示用的值：字符串/数字之外一律显示破折号。 */
    function displayValue(value: any): string {
      if (typeof value === 'string' && value !== '') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return '—'
    }

    /** 可选预设列表；`state.profiles` 缺失时退回契约里的三个预设。 */
    function profileOptions(state: any): string[] {
      const list: string[] = []
      if (state !== null && state !== undefined && Array.isArray(state.profiles)) {
        for (const entry of state.profiles) {
          if (typeof entry === 'string' && entry !== '' && list.indexOf(entry) < 0) list.push(entry)
        }
      }
      if (list.length === 0) list.push('windows-dev', 'windows-strict', 'windows-build')
      return list
    }

    /** 把 `state.trustedRoots` 变成多行文本。 */
    function trustedRootsText(value: any): string {
      if (!Array.isArray(value)) return ''
      const roots: string[] = []
      for (const entry of value) {
        if (typeof entry === 'string' && entry !== '') roots.push(entry)
      }
      return roots.join('\n')
    }

    /** 把多行文本切成路径数组：按行拆分，去掉空行与首尾空白。 */
    function splitRoots(raw: any): string[] {
      const text: string = typeof raw === 'string' ? raw : ''
      const lines: string[] = text.split(/\r?\n/)
      const roots: string[] = []
      for (const line of lines) {
        const value: string = line.trim()
        if (value !== '') roots.push(value)
      }
      return roots
    }

    /** 把 state 里的数字变成输入框文本；缺失或非法时返回空串。 */
    function numberText(value: any): string {
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? String(value) : ''
    }

    /** 把字节数换成 MiB 文本（最多两位小数，去掉尾随 0）。 */
    function mibText(value: any): string {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      const mib: number = value / (1024 * 1024)
      return String(Math.round(mib * 100) / 100)
    }

    /** 解析一个正整数输入；不是正整数时返回 `null`。 */
    function parsePositiveInteger(raw: any): number | null {
      const text: string = typeof raw === 'string' ? raw.trim() : ''
      if (text === '') return null
      const value: number = Number(text)
      return Number.isInteger(value) && value > 0 ? value : null
    }

    /** 解析一个正数输入（允许小数）；不是正数时返回 `null`。 */
    function parsePositiveNumber(raw: any): number | null {
      const text: string = typeof raw === 'string' ? raw.trim() : ''
      if (text === '') return null
      const value: number = Number(text)
      return Number.isFinite(value) && value > 0 ? value : null
    }

    /** 用 `state` 生成表单草稿；字段缺失时给出契约里的默认值。 */
    function draftOf(state: any): DevPolicyDraft {
      const source: any = state !== null && state !== undefined && typeof state === 'object' ? state : {}
      const presets: string[] = profileOptions(source)
      const profile: string = typeof source.profile === 'string' && source.profile !== '' ? source.profile : presets[0]
      const templates: any = source.pathTemplates !== null && source.pathTemplates !== undefined && typeof source.pathTemplates === 'object'
        ? source.pathTemplates
        : {}
      const review: any = source.review !== null && source.review !== undefined && typeof source.review === 'object'
        ? source.review
        : {}
      const pathText = function (key: string): string {
        return typeof templates[key] === 'string' ? templates[key] : ''
      }
      const operations: string[] = Array.isArray(review.operations)
        ? review.operations.filter(function (entry: any): boolean { return typeof entry === 'string' })
        : []
      return {
        profile: profile,
        shellTools: source.shellTools === 'restrict' ? 'restrict' : 'ask',
        trustedRoots: trustedRootsText(source.trustedRoots),
        trustCurrentWorkspace: source.trustCurrentWorkspace !== false,
        protectedPaths: trustedRootsText(source.protectedPaths),
        auditEnabled: source.auditEnabled !== false,
        auditRetentionDays: numberText(source.auditRetentionDays),
        auditMaxFileBytesMiB: mibText(source.auditMaxFileBytes),
        profileTimeoutMs: numberText(source.profileTimeoutMs),
        preferOfflineDependencies: source.preferOfflineDependencies === true,
        pathBuild: pathText('build'),
        pathCache: pathText('cache'),
        pathTemp: pathText('temp'),
        pathConfig: pathText('config'),
        pathVenv: pathText('venv'),
        reviewEnabled: review.enabled === true,
        reviewMode: review.mode === 'approve-for-me' ? 'approve-for-me' : 'ask-user',
        reviewProvider: typeof review.provider === 'string' ? review.provider : '',
        reviewModel: typeof review.model === 'string' ? review.model : '',
        reviewTimeoutMs: numberText(review.timeoutMs),
        reviewGitCommit: operations.includes('git-write'),
        reviewBuildTest: operations.includes('build') || operations.includes('test'),
        reviewRemote: operations.includes('git-remote-write') || operations.includes('git-remote-read'),
        reviewSandboxed: operations.includes('sandboxed-command'),
        reviewOnDeny: review.onDeny === 'ask-user',
      }
    }

    /** `state.overridden` 里的字段名（去重、去空）。 */
    function overriddenOf(state: any): string[] {
      if (state === null || state === undefined || !Array.isArray(state.overridden)) return []
      const fields: string[] = []
      for (const entry of state.overridden) {
        if (typeof entry === 'string' && entry !== '' && fields.indexOf(entry) < 0) fields.push(entry)
      }
      return fields
    }

    /** 被覆盖字段的展示名。 */
    function fieldLabel(field: string, tr: Translator): string {
      if (field === 'profile') return tr('preset')
      if (field === 'shellTools') return tr('shellTools')
      if (field === 'trustedRoots') return tr('trustedRoots')
      if (field === 'protectedPaths') return tr('protectedPaths')
      if (field === 'auditEnabled') return tr('audit')
      if (field === 'auditRetentionDays') return tr('auditRetention')
      if (field === 'auditMaxFileBytes') return tr('auditMaxFile')
      if (field === 'profileTimeoutMs') return tr('timeout')
      if (field === 'preferOfflineDependencies') return tr('preferOffline')
      if (field === 'pathBuild') return 'build'
      if (field === 'pathCache') return 'cache'
      if (field === 'pathTemp') return 'temp'
      if (field === 'pathConfig') return 'config'
      if (field === 'pathVenv') return 'venv'
      if (field === 'reviewEnabled') return tr('reviewEnable')
      if (field === 'reviewMode') return tr('reviewMode')
      if (field === 'reviewProvider') return tr('reviewProvider')
      if (field === 'reviewModel') return tr('reviewModel')
      if (field === 'reviewTimeoutMs') return tr('reviewTimeout')
      if (field === 'reviewOperations') return tr('reviewOperations')
      return field
    }

    /** 取事件目标的值；拿不到字符串时返回空串。 */
    function eventValue(event: any): string {
      const target: any = event !== null && event !== undefined ? event.target : undefined
      const value: any = target !== null && target !== undefined ? target.value : undefined
      return typeof value === 'string' ? value : ''
    }

    /** `HTTP 409` 之类的状态后缀；没有状态码时为空串。 */
    function httpSuffix(status: number): string {
      return status > 0 ? ' (HTTP ' + String(status) + ')' : ''
    }

    /** 解析 JSON 响应体；不是合法 JSON 或没有 `json()` 时返回 `null`。 */
    function readJson(response: any): Promise<any> {
      if (!response || typeof response.json !== 'function') return Promise.resolve(null)
      return response.json().then(function (body: any): any {
        return body
      }, function (): any {
        return null
      })
    }

    /** 把 fetch 的响应归一化成 `{ ok, status, body }`。 */
    function normalizeResponse(response: any): Promise<HttpResponse> {
      const status: number = response !== null && response !== undefined && typeof response.status === 'number' ? response.status : 0
      const ok: boolean = response !== null && response !== undefined && response.ok === true
      return readJson(response).then(function (body: any): HttpResponse {
        return { ok: ok, status: status, body: body }
      })
    }

    /* ------------------------------------------------------------------ */
    /* 样式：只用主题 token，不写字面色值                                  */
    /* ------------------------------------------------------------------ */

    /** 等宽字体：只给路径类值用。 */
    const MONO_FONT: string = 'ui-monospace, SFMono-Regular, Menlo, monospace'

    /** 页面外壳：居中、限宽，窄屏自然收窄。 */
    const PAGE_STYLE: any = {
      display: 'grid',
      gap: 16,
      width: '100%',
      maxWidth: 720,
      margin: '0 auto',
      minWidth: 0,
      boxSizing: 'border-box',
      color: 'var(--dsw-alias-label-primary)',
    }

    /** 页头：标题 + 一行说明。 */
    const HEADER_STYLE: any = {
      display: 'grid',
      gap: 6,
    }

    const TITLE_STYLE: any = {
      margin: 0,
      fontSize: 16,
      fontWeight: 600,
      lineHeight: '24px',
      color: 'var(--dsw-alias-label-primary)',
    }

    const SUBTITLE_STYLE: any = {
      margin: 0,
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
    }

    /** 卡片：状态区、表单区共用同一套外观。 */
    const CARD_STYLE: any = {
      display: 'grid',
      gap: 16,
      padding: 16,
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 'var(--dsw-radius-lg)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 13,
      lineHeight: '20px',
      minWidth: 0,
      boxSizing: 'border-box',
    }

    /** 表单卡片的字段间距比状态卡更大。 */
    const FORM_CARD_STYLE: any = Object.assign({}, CARD_STYLE, { gap: 20 })

    /** 状态药丸所在的一行。 */
    const PILL_ROW_STYLE: any = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      flexWrap: 'wrap',
      minWidth: 0,
    }

    const PILL_CAPTION_STYLE: any = {
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
      whiteSpace: 'nowrap',
    }

    /** 接管状态药丸：接管用成功色，未接管用三级文字色。 */
    function pillStyle(active: boolean): any {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: 24,
        padding: '0 10px',
        border: '1px solid ' + (active ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-border-l1)'),
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: active ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)',
        fontSize: 12,
        fontWeight: 500,
        lineHeight: '20px',
        whiteSpace: 'nowrap',
      }
    }

    /** 药丸里的小圆点。 */
    function pillDotStyle(active: boolean): any {
      return {
        flex: 'none',
        width: 6,
        height: 6,
        borderRadius: '50%',
        background: active ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)',
      }
    }

    /** 状态区键值网格：宽屏两列，窄屏一列（auto-fit 自动降列）。 */
    const STATUS_GRID_STYLE: any = {
      display: 'grid',
      gap: 12,
      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
    }

    const STATUS_ITEM_STYLE: any = {
      display: 'grid',
      gap: 4,
      minWidth: 0,
    }

    const STATUS_KEY_STYLE: any = {
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
    }

    const STATUS_VALUE_STYLE: any = {
      fontSize: 13,
      lineHeight: '20px',
      color: 'var(--dsw-alias-label-primary)',
      wordBreak: 'break-word',
    }

    /** 状态卡底部的小字（被覆盖字段、只读说明）。 */
    const STATUS_NOTE_STYLE: any = {
      margin: 0,
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
    }

    /** 控件统一外观（输入框/下拉）。 */
    const CONTROL_STYLE: any = {
      width: '100%',
      height: 32,
      padding: '0 10px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-bg-layer-3)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      fontSize: 13,
      lineHeight: '20px',
      outline: 'none',
      boxSizing: 'border-box',
    }

    /** 多行文本：等宽、可纵向拉伸。 */
    const TEXTAREA_STYLE: any = Object.assign({}, CONTROL_STYLE, {
      height: 'auto',
      minHeight: 84,
      padding: '8px 10px',
      resize: 'vertical',
      fontFamily: MONO_FONT,
    })

    /** 控件禁用时的降级外观。 */
    function controlStyle(base: any, disabled: boolean): any {
      if (disabled !== true) return base
      return Object.assign({}, base, { opacity: 0.5, cursor: 'not-allowed' })
    }

    const FIELD_LABEL_STYLE: any = {
      fontSize: 13,
      fontWeight: 500,
      color: 'var(--dsw-alias-label-primary)',
    }

    const FIELD_HINT_STYLE: any = {
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
    }

    /** 标题行：标题 + `?` 徽标；tooltip 以它为定位基准。 */
    const FIELD_LABEL_ROW_STYLE: any = {
      position: 'relative',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      minWidth: 0,
    }

    /** DSH 风格的 `?` 圆形徽标。 */
    const HELP_BADGE_STYLE: any = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: 'none',
      width: 14,
      height: 14,
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: '50%',
      cornerShape: 'round',
      color: 'var(--dsw-alias-label-tertiary)',
      fontSize: 10,
      lineHeight: 1,
      cursor: 'help',
      userSelect: 'none',
      background: 'transparent',
      padding: 0,
      fontFamily: 'inherit',
    }

    /** tooltip：沿用 DSH 的 tooltip token，出现在标题下方。 */
    const TOOLTIP_STYLE: any = {
      position: 'absolute',
      top: '100%',
      left: 0,
      marginTop: 6,
      zIndex: 20,
      maxWidth: 280,
      padding: '6px 8px',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-tooltip-bg)',
      color: 'var(--dsw-alias-tooltip-label)',
      fontSize: 12,
      lineHeight: '18px',
      whiteSpace: 'normal',
      pointerEvents: 'none',
    }

    /** 底部高级设置的展开按钮。 */
    const ADVANCED_TOGGLE_STYLE: any = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      padding: 0,
      border: 'none',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      fontSize: 13,
      fontWeight: 500,
      cursor: 'pointer',
      textAlign: 'left',
    }

    const FIELD_BLOCK_STYLE: any = {
      display: 'grid',
      gap: 6,
      minWidth: 0,
    }

    /** 底部操作条：保存结果提示靠左、保存按钮靠右。 */
    const ACTION_BAR_STYLE: any = {
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      minWidth: 0,
    }

    const ACTION_RESULT_STYLE: any = {
      flex: '1 1 auto',
      minWidth: 0,
      fontSize: 12,
      lineHeight: '18px',
    }

    const SAVED_TEXT_STYLE: any = {
      color: 'var(--dsw-alias-state-success-primary)',
    }

    const SAVE_ERROR_TEXT_STYLE: any = {
      color: 'var(--dsw-alias-state-error-primary)',
      wordBreak: 'break-word',
    }

    /** 错误横幅：只用边框与文字着色，不做半透明底色。 */
    const BANNER_STYLE: any = {
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      padding: '8px 12px',
      border: '1px solid var(--dsw-alias-state-error-primary)',
      borderRadius: 'var(--dsw-radius-md)',
      color: 'var(--dsw-alias-state-error-primary)',
      fontSize: 12,
      lineHeight: '18px',
      wordBreak: 'break-word',
    }

    const LOADING_STYLE: any = {
      margin: 0,
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
    }

    const FOOTER_STYLE: any = {
      margin: 0,
      paddingTop: 12,
      borderTop: '1px solid var(--dsw-alias-border-l1)',
      color: 'var(--dsw-alias-label-tertiary)',
      fontSize: 12,
      lineHeight: '18px',
    }

    const RETRY_BUTTON_STYLE: any = {
      flex: 'none',
      height: 28,
      padding: '0 10px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-bg-layer-3)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
    }

    /**
     * 自绘开关的轨道：DSH 内置的圆头样式。
     *
     * 形状是整圆胶囊：`border-radius` 取一个远大于高度的值，并用 `corner-shape: round`
     * 退出主题统一的超椭圆圆角（否则胶囊两端会被压成方头）。颜色只用主题 token：
     * 关闭态用 idle 态，打开态用品牌主色。
     */
    function switchTrackStyle(on: boolean, disabled: boolean): any {
      return {
        position: 'relative',
        flex: 'none',
        width: 36,
        height: 20,
        padding: 0,
        border: 'none',
        borderRadius: 999,
        cornerShape: 'round',
        background: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-state-idle-primary)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        boxSizing: 'border-box',
        transition: 'background 120ms ease',
      }
    }

    /** 自绘开关的滑块：正圆，落在胶囊两侧。 */
    function switchThumbStyle(on: boolean): any {
      return {
        position: 'absolute',
        top: 2,
        left: on ? 18 : 2,
        width: 16,
        height: 16,
        borderRadius: '50%',
        cornerShape: 'round',
        background: 'var(--dsw-alias-switch-thumb)',
        transition: 'left 120ms ease',
      }
    }

    /** 保存按钮：主色实心，禁用时降到半透明。 */
    function saveButtonStyle(enabled: boolean): any {
      return {
        flex: 'none',
        height: 32,
        padding: '0 14px',
        border: 'none',
        borderRadius: 'var(--dsw-radius-md)',
        // DSH 内置主按钮配色：深色主题下 brand-primary 是近白色，用它做底再配白字
        // 会变成「白底白字」；button-primary-fill + label-primary-foreground 才是
        // 系统里真正成对的组合。
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        fontFamily: 'inherit',
        fontSize: 13,
        fontWeight: 500,
        cursor: enabled ? 'pointer' : 'not-allowed',
        opacity: enabled ? 1 : 0.5,
      }
    }

    /* ------------------------------------------------------------------ */
    /* 小型展示组件                                                        */
    /* ------------------------------------------------------------------ */

    /** 页头：标题 + 一行灰色说明。 */
    function headerBlock(tr: Translator): any {
      return h('div', { key: 'header', style: HEADER_STYLE }, [
        h('h2', { key: 'title', style: TITLE_STYLE }, tr('title')),
        h('p', { key: 'subtitle', style: SUBTITLE_STYLE }, tr('subtitle')),
      ])
    }

    /** 首屏/重试中的一行灰字，避免渲染空白。 */
    function loadingLine(tr: Translator): any {
      return h('p', { key: 'loading', style: LOADING_STYLE }, tr('loading'))
    }

    /** 状态区的一个键值项；路径类值用等宽字体。 */
    function statusItem(key: string, label: string, value: string, mono: boolean): any {
      const valueStyle: any = mono
        ? Object.assign({}, STATUS_VALUE_STYLE, { fontFamily: MONO_FONT, wordBreak: 'break-all' })
        : STATUS_VALUE_STYLE
      return h('div', { key: key, style: STATUS_ITEM_STYLE }, [
        h('span', { key: 'label', style: STATUS_KEY_STYLE }, label),
        h('span', { key: 'value', style: valueStyle }, value),
      ])
    }

    /** 状态卡片：接管药丸 + 键值网格 + 底部小字（被覆盖字段/只读说明）。 */
    function statusCard(state: any, tr: Translator): any {
      const active: boolean = state.policyActive === true

      const pill: any = h('div', { key: 'pill', style: PILL_ROW_STYLE }, [
        h('span', { key: 'caption', style: PILL_CAPTION_STYLE }, tr('policyActive')),
        h('span', { key: 'status', style: pillStyle(active) }, [
          h('span', { key: 'dot', style: pillDotStyle(active), 'aria-hidden': 'true' }),
          h('span', { key: 'text' }, active ? tr('active') : tr('notActive')),
        ]),
      ])

      const items: any[] = [
        statusItem('profile', tr('profile'), displayValue(state.profile), false),
        statusItem('rules', tr('rules'), displayValue(state.rules), false),
        statusItem('auditDirectory', tr('auditDirectory'), displayValue(state.auditDirectory), true),
      ]

      const children: any[] = [
        pill,
        h('div', { key: 'grid', style: STATUS_GRID_STYLE }, items),
      ]

      // 被 config.yaml 覆盖的字段：一行小字，放在状态卡底部。
      const fields: string[] = overriddenOf(state)
      if (fields.length > 0) {
        const names: string = fields.map(function (field: string): string {
          return fieldLabel(field, tr)
        }).join(tr('listSeparator'))
        children.push(h('p', { key: 'overridden', style: STATUS_NOTE_STYLE },
          tr('overridden') + '：' + names + '（' + tr('overriddenHint') + '）'))
      }

      // 只读部署：同样用一行小字说明保存被禁用的原因。
      if (state.writable === false) {
        children.push(h('p', { key: 'readonly', style: STATUS_NOTE_STYLE }, tr('readonly')))
      }

      return h('div', { key: 'status', style: CARD_STYLE }, children)
    }

    /**
     * 运行信息：配置分层与诊断。
     *
     * 工作区目录已经移到可编辑的「工作区目录」卡；这里只保留无法直接编辑的投影。
     */
    function infoCard(state: any, tr: Translator): any {
      const layers: string[] = Array.isArray(state === null || state === undefined ? undefined : state.layers)
        ? state.layers.filter(function (entry: any): boolean { return typeof entry === 'string' && entry !== '' })
        : []
      const diagnostics: any[] = Array.isArray(state === null || state === undefined ? undefined : state.errors)
        ? state.errors
        : []

      const children: any[] = []
      if (layers.length > 0) {
        children.push(h('p', { key: 'layers', style: STATUS_NOTE_STYLE }, tr('layers') + '：' + layers.join(' → ')))
      }
      if (diagnostics.length === 0) {
        children.push(h('p', { key: 'diag-none', style: STATUS_NOTE_STYLE }, tr('diagnostics') + '：' + tr('diagnosticsNone')))
      } else {
        children.push(h('p', { key: 'diag-title', style: STATUS_NOTE_STYLE }, tr('diagnostics') + '：' + String(diagnostics.length)))
        const rows: any[] = diagnostics.slice(0, 20).map(function (entry: any, index: number): any {
          const path: string = entry !== null && entry !== undefined && typeof entry.path === 'string' ? entry.path : ''
          const message: string = entry !== null && entry !== undefined && typeof entry.message === 'string' ? entry.message : ''
          return h('p', { key: 'diag-' + String(index), style: STATUS_NOTE_STYLE },
            (path === '' ? '' : path + '：') + message)
        })
        children.push(h('div', { key: 'diag', style: { display: 'grid', gap: 2 } }, rows))
      }

      if (children.length === 0) return null
      return h('div', { key: 'info', style: CARD_STYLE }, children)
    }

    /** 复核的只读状态与计数：作为可编辑「AI 复核」卡的底部提示。 */
    function reviewMeta(state: any, tr: Translator): any[] {
      const review: any = state === null || state === undefined ? null : state.review
      if (review === null || review === undefined || typeof review !== 'object') return []
      const statusText: string = review.enabled !== true
        ? tr('reviewDisabled')
        : (review.configured === true ? tr('reviewEffective') : tr('reviewConfiguredButUnavailable'))
      const stats: any = review.stats !== null && review.stats !== undefined && typeof review.stats === 'object' ? review.stats : {}
      const pending: number = typeof review.pending === 'number' ? review.pending : 0
      const lastSkip: any = review.lastSkip !== null && review.lastSkip !== undefined && typeof review.lastSkip === 'object'
        ? review.lastSkip
        : null
      const rows: any[] = [
        h('p', { key: 'status', style: STATUS_NOTE_STYLE }, tr('reviewTitle') + '：' + statusText),
      ]
      if (typeof review.promptVersion === 'string' && review.promptVersion !== '') {
        rows.push(h('p', { key: 'prompt', style: STATUS_NOTE_STYLE }, tr('reviewPromptVersion') + '：' + review.promptVersion))
      }
      if (pending > 0) {
        rows.push(h('p', { key: 'pending', style: STATUS_NOTE_STYLE }, tr('reviewPending') + '：' + String(pending)))
      }
      if (lastSkip !== null && typeof lastSkip.reason === 'string' && lastSkip.reason !== '') {
        rows.push(h('p', { key: 'skip', style: STATUS_NOTE_STYLE }, tr('reviewLastSkip') + '：' + lastSkip.reason))
      }
      rows.push(h('p', { key: 'stats', style: STATUS_NOTE_STYLE }, tr('reviewStats') + '：' + [
        tr('reviewReviews') + ' ' + String(stats.reviews ?? 0),
        tr('reviewApproved') + ' ' + String(stats.approved ?? 0),
        tr('reviewDenied') + ' ' + String(stats.denied ?? 0),
        tr('reviewHuman') + ' ' + String(stats.human ?? 0),
        tr('reviewFailures') + ' ' + String(stats.failures ?? 0),
        tr('reviewReused') + ' ' + String(stats.reused ?? 0),
      ].join(tr('listSeparator'))))
      return rows
    }

    /**
     * 标题行 + `?` tooltip。
     *
     * 做成组件而不是在字段块里直接写，是因为 tooltip 的显隐需要局部状态；样式全部来自
     * DSH 的 tooltip token，位置相对标题行。鼠标悬停、键盘聚焦与点击都能打开。
     */
    function FieldLabel(props: any): any {
      const [show, setShow]: any = React.useState(false)
      const help: string = typeof props.help === 'string' ? props.help : ''
      const children: any[] = [
        h('span', { key: 'text', style: FIELD_LABEL_STYLE }, props.text),
      ]
      if (help !== '') {
        children.push(h('button', {
          key: 'help',
          type: 'button',
          'aria-label': String(props.text) + ' 说明',
          onMouseEnter: function (): void { setShow(true) },
          onMouseLeave: function (): void { setShow(false) },
          onFocus: function (): void { setShow(true) },
          onBlur: function (): void { setShow(false) },
          onClick: function (): void { setShow(show !== true) },
          style: HELP_BADGE_STYLE,
        }, '?'))
      }
      if (help !== '' && show === true) {
        children.push(h('span', { key: 'tooltip', role: 'tooltip', style: TOOLTIP_STYLE }, help))
      }
      return h('span', { key: 'label-row', style: FIELD_LABEL_ROW_STYLE }, children)
    }

    /** 一个「标签在上、控件居中、提示在下」的字段块；`help` 渲染为标题后的 ? tooltip。 */
    function fieldBlock(key: string, labelText: string, control: any, hintText?: string, helpText?: string): any {
      const children: any[] = [
        h(FieldLabel, { key: 'label', text: labelText, help: helpText }),
        control,
      ]
      if (typeof hintText === 'string' && hintText !== '') {
        children.push(h('span', { key: 'hint', style: FIELD_HINT_STYLE }, hintText))
      }
      return h('div', { key: key, style: FIELD_BLOCK_STYLE }, children)
    }

    /** 自绘开关（`button[role=switch]`，不引入任何组件库）。 */
    function switchControl(on: boolean, onToggle: () => void, label: string, disabled: boolean): any {
      return h('button', {
        key: 'switch',
        type: 'button',
        role: 'switch',
        'aria-checked': on === true,
        'aria-label': label,
        disabled: disabled === true,
        onClick: onToggle,
        style: switchTrackStyle(on === true, disabled === true),
      }, h('span', { key: 'thumb', style: switchThumbStyle(on === true) }))
    }

    /** 错误横幅；加载失败时带「重试」按钮。 */
    function errorBanner(key: string, message: string, tr: Translator, onRetry: (() => void) | null): any {      const children: any[] = [
        h('span', { key: 'text', style: { flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word' } }, message),
      ]
      if (onRetry !== null) {
        children.push(h('button', {
          key: 'retry',
          type: 'button',
          onClick: onRetry,
          style: RETRY_BUTTON_STYLE,
        }, tr('retry')))
      }
      return h('div', { key: key, role: 'alert', style: BANNER_STYLE }, children)
    }

    /* ------------------------------------------------------------------ */
    /* 设置页：底部高级设置                                                 */
    /* ------------------------------------------------------------------ */

    /** 底部可展开的高级设置：只展示全局配置文件路径（只读）。 */
    function AdvancedSettings(props: any): any {
      const tr: Translator = props.tr
      const state: any = props.state
      const path: string = state !== null && state !== undefined && typeof state.configPath === 'string'
        ? state.configPath
        : ''
      const [open, setOpen]: any = React.useState(false)
      return h('div', { key: 'advanced', style: CARD_STYLE }, [
        h('button', {
          key: 'toggle',
          type: 'button',
          'aria-expanded': open === true,
          onClick: function (): void { setOpen(open !== true) },
          style: ADVANCED_TOGGLE_STYLE,
        }, [
          h('span', {
            key: 'caret',
            'aria-hidden': 'true',
            style: { transition: 'transform 120ms ease', transform: open === true ? 'rotate(90deg)' : 'none' },
          }, '▶'),
          h('span', { key: 'label' }, tr('advancedTitle')),
        ]),
        open === true
          ? h('div', { key: 'body', style: { display: 'grid', gap: 6, marginTop: 8 } }, [
            h(FieldLabel, { key: 'path-label', text: tr('configPathLabel'), help: tr('helpConfigPath') }),
            h('p', {
              key: 'path',
              style: Object.assign({}, STATUS_NOTE_STYLE, { fontFamily: MONO_FONT, wordBreak: 'break-all' }),
            }, path === '' ? '—' : path),
            h('p', { key: 'hint', style: STATUS_NOTE_STYLE }, tr('advancedHint')),
          ])
          : null,
      ])
    }

    /* ------------------------------------------------------------------ */
    /* 设置页组件                                                          */
    /* ------------------------------------------------------------------ */

    function DevPolicySettings(props: DevPolicyProps): any {
      const tr: Translator = function (key: string): string {
        return resolveTranslation(props ? props.t : undefined, key)
      }

      // 所有 hook 都必须在任何分支之前无条件调用；渲染阶段保持纯、不抛错。
      const [view, setView] = React.useState(null)
      const [draft, setDraft] = React.useState(function (): DevPolicyDraft {
        return draftOf(null)
      })
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [reloadToken, setReloadToken] = React.useState(0)
      const [saving, setSaving] = React.useState(false)
      const [saved, setSaved] = React.useState(false)
      const [saveError, setSaveError] = React.useState(null)
      // 模型目录：来自宿主 ctx.llm 的已注册 Provider 及其模型；null 表示还没有结果。
      const [catalog, setCatalog] = React.useState(null)

      // 模型目录独立取数：失败或部署没有模型服务时退回手填。
      React.useEffect(function (): any {
        let alive = true
        fetch(ROUTE + '/models').then(normalizeResponse).then(function (result: HttpResponse): void {
          if (!alive) return
          const body: any = result.body
          if (result.ok === true && body !== null && body !== undefined && typeof body === 'object'
            && body.ok === true && body.available === true) {
            setCatalog(Array.isArray(body.providers) ? body.providers : [])
            return
          }
          setCatalog(null)
        }).catch(function (): void {
          if (alive) setCatalog(null)
        })
        return function (): void { alive = false }
      }, [reloadToken])

      // 首屏取数：fetch(ROUTE + '/state')；ROUTE 已经是「部署根 + 根路径前缀」，不再加 /api。
      React.useEffect(function () {
        let alive = true
        setLoading(true)
        setError(null)
        fetch(ROUTE + '/state').then(normalizeResponse).then(function (result: HttpResponse) {
          if (!alive) return
          setLoading(false)
          const body: any = result.body
          if (result.ok !== true) {
            setError(errorTextOf(body) || (tr('loadFailed') + httpSuffix(result.status)))
            return
          }
          if (!body || typeof body !== 'object') {
            setError(tr('loadFailed'))
            return
          }
          setView(body)
          setDraft(draftOf(body))
          setSaved(false)
          setSaveError(null)
          if (body.ok === false) setError(errorTextOf(body) || tr('loadFailed'))
        }).catch(function (cause: unknown) {
          if (!alive) return
          setLoading(false)
          setError(tr('loadFailed') + '：' + messageOf(cause))
        })
        return function (): void {
          alive = false
        }
      }, [reloadToken])

      /** 重新加载状态。 */
      const reload = function (): void {
        setError(null)
        setLoading(true)
        setReloadToken(function (value: number): number {
          return value + 1
        })
      }

      /** 编辑草稿：同时清掉上一次的成功/失败提示，但不覆盖用户输入以外的内容。 */
      const updateDraft = function (patch: Partial<DevPolicyDraft>): void {
        setSaved(false)
        setSaveError(null)
        setDraft(function (current: DevPolicyDraft): DevPolicyDraft {
          return Object.assign({}, current, patch)
        })
      }

      const onProfileChange = function (event: any): void {
        updateDraft({ profile: eventValue(event) })
      }

      const onShellToolsChange = function (event: any): void {
        updateDraft({ shellTools: eventValue(event) })
      }

      const onTrustedRootsChange = function (event: any): void {
        updateDraft({ trustedRoots: eventValue(event) })
      }

      const toggleTrustCurrentWorkspace = function (): void {
        updateDraft({ trustCurrentWorkspace: draft.trustCurrentWorkspace !== true })
      }

      const onProtectedPathsChange = function (event: any): void {
        updateDraft({ protectedPaths: eventValue(event) })
      }

      const onAuditRetentionChange = function (event: any): void {
        updateDraft({ auditRetentionDays: eventValue(event) })
      }

      const onAuditMaxFileChange = function (event: any): void {
        updateDraft({ auditMaxFileBytesMiB: eventValue(event) })
      }

      const onProfileTimeoutChange = function (event: any): void {
        updateDraft({ profileTimeoutMs: eventValue(event) })
      }

      const toggleAudit = function (): void {
        updateDraft({ auditEnabled: draft.auditEnabled !== true })
      }

      const togglePreferOffline = function (): void {
        updateDraft({ preferOfflineDependencies: draft.preferOfflineDependencies !== true })
      }

      /** 工作区目录的输入处理器：键名与草稿字段一一对应。 */
      const onPathChange = function (key: keyof DevPolicyDraft): any {
        return function (event: any): void {
          const patch: any = {}
          patch[key] = eventValue(event)
          updateDraft(patch)
        }
      }

      const onReviewModeChange = function (event: any): void {
        updateDraft({ reviewMode: eventValue(event) })
      }

      const onReviewProviderChange = function (event: any): void {
        updateDraft({ reviewProvider: eventValue(event) })
      }

      const onReviewModelChange = function (event: any): void {
        updateDraft({ reviewModel: eventValue(event) })
      }

      /** 从下拉选择 Provider：尽量保留当前模型，否则落到该 Provider 的第一个模型。 */
      const onReviewProviderSelect = function (event: any): void {
        const id: string = eventValue(event)
        const entry: any = Array.isArray(catalog)
          ? catalog.find(function (item: any): boolean { return item !== null && item !== undefined && item.id === id })
          : null
        const models: any[] = entry !== null && entry !== undefined && Array.isArray(entry.models) ? entry.models : []
        const keeps: boolean = models.some(function (model: any): boolean { return model !== null && model !== undefined && model.id === draft.reviewModel })
        const nextModel: string = keeps ? draft.reviewModel : (models.length > 0 && typeof models[0].id === 'string' ? models[0].id : '')
        updateDraft({ reviewProvider: id, reviewModel: nextModel })
      }

      const onReviewModelSelect = function (event: any): void {
        updateDraft({ reviewModel: eventValue(event) })
      }

      const onReviewTimeoutChange = function (event: any): void {
        updateDraft({ reviewTimeoutMs: eventValue(event) })
      }

      const toggleReviewEnabled = function (): void {
        updateDraft({ reviewEnabled: draft.reviewEnabled !== true })
      }

      const toggleReviewGitCommit = function (): void {
        updateDraft({ reviewGitCommit: draft.reviewGitCommit !== true })
      }

      const toggleReviewBuildTest = function (): void {
        updateDraft({ reviewBuildTest: draft.reviewBuildTest !== true })
      }

      const toggleReviewRemote = function (): void {
        updateDraft({ reviewRemote: draft.reviewRemote !== true })
      }

      const toggleReviewSandboxed = function (): void {
        updateDraft({ reviewSandboxed: draft.reviewSandboxed !== true })
      }

      const toggleReviewOnDeny = function (): void {
        updateDraft({ reviewOnDeny: draft.reviewOnDeny !== true })
      }

      /** 保存：先做与 Host 相同的边界校验，再提交契约里的全部键。 */
      const submit = function (): void {
        if (saving === true) return
        const invalidNumber = function (fieldKey: string): void {
          setSaved(false)
          setSaveError(fillParams(tr('numberInvalid'), { field: tr(fieldKey) }))
        }

        const retention: number | null = parsePositiveInteger(draft.auditRetentionDays)
        if (retention === null || retention < 1 || retention > 3650) {
          invalidNumber('auditRetention')
          return
        }
        const maxFileMiB: number | null = parsePositiveNumber(draft.auditMaxFileBytesMiB)
        if (maxFileMiB === null || maxFileMiB < 1 || maxFileMiB > 1024) {
          invalidNumber('auditMaxFile')
          return
        }
        const timeout: number | null = parsePositiveInteger(draft.profileTimeoutMs)
        const ceiling: number | null = view !== null && view !== undefined
          && typeof view.maxTimeoutMs === 'number' && view.maxTimeoutMs > 0
          ? view.maxTimeoutMs
          : null
        if (timeout === null || timeout < 1000 || timeout > 86400000) {
          invalidNumber('timeout')
          return
        }
        if (ceiling !== null && timeout > ceiling) {
          setSaved(false)
          setSaveError(tr('timeout') + ' ≤ ' + String(ceiling) + ' ms')
          return
        }

        const pathKeys: Array<keyof DevPolicyDraft> = ['pathBuild', 'pathCache', 'pathTemp', 'pathConfig', 'pathVenv']
        for (const key of pathKeys) {
          if (typeof draft[key] !== 'string' || String(draft[key]).trim() === '') {
            setSaved(false)
            setSaveError(tr('pathsRequired'))
            return
          }
        }

        const reviewTimeout: number | null = parsePositiveInteger(draft.reviewTimeoutMs)
        if (reviewTimeout === null || reviewTimeout < 1000 || reviewTimeout > 120000) {
          invalidNumber('reviewTimeout')
          return
        }
        if (draft.reviewEnabled === true && draft.reviewMode === 'approve-for-me') {
          if (draft.reviewProvider.trim() === '' || draft.reviewModel.trim() === '') {
            setSaved(false)
            setSaveError(tr('reviewNeedsRoute'))
            return
          }
          if (draft.reviewGitCommit !== true && draft.reviewBuildTest !== true
              && draft.reviewRemote !== true && draft.reviewSandboxed !== true) {
            setSaved(false)
            setSaveError(tr('reviewNeedsOperation'))
            return
          }
        }

        const protectedPaths: string[] = splitRoots(draft.protectedPaths)
        if (protectedPaths.length > 200) {
          setSaved(false)
          setSaveError(tr('protectedPathsLimit'))
          return
        }

        setSaving(true)
        setSaved(false)
        setSaveError(null)
        const payload: any = {
          profile: draft.profile,
          shellTools: draft.shellTools,
          trustedRoots: splitRoots(draft.trustedRoots),
          trustCurrentWorkspace: draft.trustCurrentWorkspace === true,
          protectedPaths,
          auditEnabled: draft.auditEnabled === true,
          auditRetentionDays: retention,
          auditMaxFileBytes: Math.round(maxFileMiB * 1024 * 1024),
          profileTimeoutMs: timeout,
          preferOfflineDependencies: draft.preferOfflineDependencies === true,
          paths: {
            build: draft.pathBuild.trim(),
            cache: draft.pathCache.trim(),
            temp: draft.pathTemp.trim(),
            config: draft.pathConfig.trim(),
            venv: draft.pathVenv.trim(),
          },
          reviewEnabled: draft.reviewEnabled === true,
          reviewMode: draft.reviewMode,
          reviewProvider: draft.reviewProvider.trim(),
          reviewModel: draft.reviewModel.trim(),
          reviewTimeoutMs: reviewTimeout,
          reviewOperations: [
            ...(draft.reviewGitCommit === true ? ['git-write'] : []),
            ...(draft.reviewBuildTest === true ? ['build', 'test'] : []),
            ...(draft.reviewRemote === true ? ['git-remote-write', 'git-remote-read'] : []),
            ...(draft.reviewSandboxed === true ? ['sandboxed-command'] : []),
          ],
          reviewOnDeny: draft.reviewOnDeny === true ? 'ask-user' : 'reject',
        }
        fetch(ROUTE + '/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(normalizeResponse).then(function (result: HttpResponse) {
          const body: any = result.body
          if (result.ok === true && body && body.ok === true) {
            const next: any = body.state !== null && body.state !== undefined && typeof body.state === 'object' ? body.state : null
            if (next !== null) {
              setView(next)
              setDraft(draftOf(next))
            }
            setSaving(false)
            setSaved(true)
            return
          }
          setSaving(false)
          const reason: string = errorTextOf(body)
          setSaveError(reason !== '' ? reason : (tr('saveFailed') + httpSuffix(result.status)))
        }).catch(function (cause: unknown) {
          setSaving(false)
          setSaveError(tr('saveFailed') + '：' + messageOf(cause))
        })
      }

      const state: any = view
      const stateLoaded: boolean = state !== null && state !== undefined
      const writable: boolean = stateLoaded ? state.writable !== false : false
      const canSave: boolean = stateLoaded && writable && saving !== true && loading !== true
      const draftDisabled: boolean = saving === true || loading === true
      const showLoading: boolean = loading === true && stateLoaded === false
      const presets: string[] = profileOptions(state)

      const children: any[] = [headerBlock(tr)]

      if (error !== null) {
        children.push(errorBanner('error', String(error), tr, reload))
      }
      if (showLoading) {
        children.push(loadingLine(tr))
      }
      if (stateLoaded) {
        children.push(statusCard(state, tr))
        children.push(infoCard(state, tr))
      }

      // 表单卡片：策略、路径、超时、审计；字段之间 20px。
      const formFields: any[] = [
        fieldBlock('preset', tr('preset'), h('select', {
          key: 'control',
          value: draft.profile,
          disabled: draftDisabled,
          'aria-label': tr('preset'),
          onChange: onProfileChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }, presets.map(function (value: string): any {
          return h('option', { key: value, value: value }, value)
        })), undefined, tr('helpPreset')),
        fieldBlock('shellTools', tr('shellTools'), h('select', {
          key: 'control',
          value: draft.shellTools,
          disabled: draftDisabled,
          'aria-label': tr('shellTools'),
          onChange: onShellToolsChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }, [
          h('option', { key: 'ask', value: 'ask' }, tr('shellToolsAsk')),
          h('option', { key: 'restrict', value: 'restrict' }, tr('shellToolsRestrict')),
        ]), undefined, tr('helpShellTools')),
        fieldBlock('trustCurrentWorkspace', tr('trustCurrentWorkspace'),
          switchControl(draft.trustCurrentWorkspace === true, toggleTrustCurrentWorkspace, tr('trustCurrentWorkspace'), draftDisabled),
          tr('trustCurrentWorkspaceHint'), tr('trustCurrentWorkspaceHint')),
        fieldBlock('trustedRoots', tr('trustedRoots'), h('textarea', {
          key: 'control',
          rows: 4,
          value: draft.trustedRoots,
          disabled: draftDisabled,
          spellCheck: false,
          'aria-label': tr('trustedRoots'),
          onChange: onTrustedRootsChange,
          style: controlStyle(TEXTAREA_STYLE, draftDisabled),
        }), tr('trustedRootsHint'), tr('helpTrustedRoots')),
        fieldBlock('protectedPaths', tr('protectedPaths'), h('textarea', {
          key: 'control',
          rows: 3,
          value: draft.protectedPaths,
          disabled: draftDisabled,
          spellCheck: false,
          'aria-label': tr('protectedPaths'),
          onChange: onProtectedPathsChange,
          style: controlStyle(TEXTAREA_STYLE, draftDisabled),
        }), tr('protectedPathsHint'), tr('helpProtectedPaths')),
        fieldBlock('timeout', tr('timeout'), h('input', {
          key: 'control',
          type: 'number',
          min: 1000,
          max: 86400000,
          step: 1000,
          value: draft.profileTimeoutMs,
          disabled: draftDisabled,
          'aria-label': tr('timeout'),
          onChange: onProfileTimeoutChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }), fillParams(tr('timeoutHint'), {
          max: stateLoaded && typeof state.maxTimeoutMs === 'number' ? state.maxTimeoutMs : '—',
        }), tr('helpTimeout')),
        fieldBlock('preferOffline', tr('preferOffline'),
          switchControl(draft.preferOfflineDependencies === true, togglePreferOffline, tr('preferOffline'), draftDisabled),
          tr('preferOfflineHint'), tr('helpPreferOffline')),
        fieldBlock('audit', tr('audit'), switchControl(draft.auditEnabled === true, toggleAudit, tr('audit'), draftDisabled), undefined, tr('helpAudit')),
        fieldBlock('auditRetention', tr('auditRetention'), h('input', {
          key: 'control',
          type: 'number',
          min: 1,
          max: 3650,
          step: 1,
          value: draft.auditRetentionDays,
          disabled: draftDisabled,
          'aria-label': tr('auditRetention'),
          onChange: onAuditRetentionChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }), tr('auditRetentionHint'), tr('helpAuditRetention')),
        fieldBlock('auditMaxFile', tr('auditMaxFile'), h('input', {
          key: 'control',
          type: 'number',
          min: 1,
          max: 1024,
          step: 0.5,
          value: draft.auditMaxFileBytesMiB,
          disabled: draftDisabled,
          'aria-label': tr('auditMaxFile'),
          onChange: onAuditMaxFileChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }), tr('auditMaxFileHint'), tr('helpAuditMaxFile')),
      ]
      children.push(h('div', { key: 'form', style: FORM_CARD_STYLE }, formFields))

      // 工作区目录：五个可编辑路径（写入当前预设的 paths）。
      const pathInput = function (key: keyof DevPolicyDraft, value: string): any {
        return h('input', {
          key: 'control',
          type: 'text',
          value: value,
          disabled: draftDisabled,
          spellCheck: false,
          'aria-label': String(key),
          onChange: onPathChange(key),
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        })
      }
      const pathFields: any[] = [
        fieldBlock('pathBuild', 'build', pathInput('pathBuild', draft.pathBuild), undefined, tr('helpPathBuild')),
        fieldBlock('pathCache', 'cache', pathInput('pathCache', draft.pathCache), undefined, tr('helpPathCache')),
        fieldBlock('pathTemp', 'temp', pathInput('pathTemp', draft.pathTemp), undefined, tr('helpPathTemp')),
        fieldBlock('pathConfig', 'config', pathInput('pathConfig', draft.pathConfig), undefined, tr('helpPathConfig')),
        fieldBlock('pathVenv', 'venv', pathInput('pathVenv', draft.pathVenv), undefined, tr('helpPathVenv')),
      ]
      children.push(h('div', { key: 'paths', style: FORM_CARD_STYLE }, [
        h(FieldLabel, { key: 'title', text: tr('pathsTitle'), help: tr('helpPaths') }),
        ...pathFields,
        h('p', { key: 'hint', style: STATUS_NOTE_STYLE }, tr('pathsHint')),
        typeof view?.workspaceRoot === 'string' && view.workspaceRoot !== ''
          ? h('p', { key: 'workspace', style: STATUS_NOTE_STYLE }, tr('workspaceRootLabel') + '：' + view.workspaceRoot)
          : null,
      ]))

      // 模型目录：有已注册 Provider 时用下拉，否则退回手填。
      const catalogProviders: any[] = Array.isArray(catalog)
        ? catalog.filter(function (entry: any): boolean {
          return entry !== null && entry !== undefined && typeof entry.id === 'string' && entry.id !== ''
            && Array.isArray(entry.models)
        })
        : []
      const useCatalog: boolean = catalogProviders.length > 0
      const providerChoices: any[] = catalogProviders.map(function (entry: any): any {
        return { id: entry.id, name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id }
      })
      if (useCatalog && draft.reviewProvider !== ''
        && !providerChoices.some(function (choice: any): boolean { return choice.id === draft.reviewProvider })) {
        providerChoices.unshift({ id: draft.reviewProvider, name: draft.reviewProvider })
      }
      const selectedCatalog: any = useCatalog
        ? catalogProviders.find(function (entry: any): boolean { return entry.id === draft.reviewProvider }) ?? null
        : null
      const modelChoices: any[] = selectedCatalog !== null && Array.isArray(selectedCatalog.models)
        ? selectedCatalog.models.map(function (model: any): any {
          return { id: model.id, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id }
        })
        : []
      if (useCatalog && draft.reviewModel !== ''
        && !modelChoices.some(function (choice: any): boolean { return choice.id === draft.reviewModel })) {
        modelChoices.unshift({ id: draft.reviewModel, name: draft.reviewModel })
      }
      const modelListError: string = selectedCatalog !== null && typeof selectedCatalog.error === 'string'
        ? selectedCatalog.error
        : ''
      const modelHint: string = useCatalog
        ? (modelListError !== ''
          ? tr('modelsUnavailable') + '：' + modelListError
          : (modelChoices.length === 0 ? tr('modelListEmpty') : ''))
        : ''

      // AI 复核：六项可编辑配置 + 只读状态与计数。
      const reviewFields: any[] = [
        fieldBlock('reviewEnabled', tr('reviewEnable'),
          switchControl(draft.reviewEnabled === true, toggleReviewEnabled, tr('reviewEnable'), draftDisabled),
          undefined, tr('helpReviewEnable')),
        fieldBlock('reviewMode', tr('reviewMode'), h('select', {
          key: 'control',
          value: draft.reviewMode,
          disabled: draftDisabled,
          'aria-label': tr('reviewMode'),
          onChange: onReviewModeChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }, [
          h('option', { key: 'ask-user', value: 'ask-user' }, 'ask-user'),
          h('option', { key: 'approve-for-me', value: 'approve-for-me' }, 'approve-for-me'),
        ]), undefined, tr('helpReviewMode')),
        fieldBlock('reviewProvider', tr('reviewProvider'), useCatalog
          ? h('select', {
            key: 'control',
            value: draft.reviewProvider,
            disabled: draftDisabled,
            'aria-label': tr('reviewProvider'),
            onChange: onReviewProviderSelect,
            style: controlStyle(CONTROL_STYLE, draftDisabled),
          }, providerChoices.map(function (choice: any): any {
            return h('option', { key: choice.id, value: choice.id },
              choice.name === choice.id ? choice.id : choice.name + '（' + choice.id + '）')
          }))
          : h('input', {
            key: 'control',
            type: 'text',
            value: draft.reviewProvider,
            disabled: draftDisabled,
            spellCheck: false,
            'aria-label': tr('reviewProvider'),
            onChange: onReviewProviderChange,
            style: controlStyle(CONTROL_STYLE, draftDisabled),
          }), undefined, tr('helpReviewProvider')),
        fieldBlock('reviewModel', tr('reviewModel'), useCatalog
          ? h('select', {
            key: 'control',
            value: draft.reviewModel,
            disabled: draftDisabled,
            'aria-label': tr('reviewModel'),
            onChange: onReviewModelSelect,
            style: controlStyle(CONTROL_STYLE, draftDisabled),
          }, modelChoices.map(function (choice: any): any {
            return h('option', { key: choice.id, value: choice.id },
              choice.name === choice.id ? choice.id : choice.name + '（' + choice.id + '）')
          }))
          : h('input', {
            key: 'control',
            type: 'text',
            value: draft.reviewModel,
            disabled: draftDisabled,
            spellCheck: false,
            'aria-label': tr('reviewModel'),
            onChange: onReviewModelChange,
            style: controlStyle(CONTROL_STYLE, draftDisabled),
          }), modelHint !== '' ? modelHint : undefined, tr('helpReviewModel')),
        fieldBlock('reviewTimeout', tr('reviewTimeout'), h('input', {
          key: 'control',
          type: 'number',
          min: 1000,
          max: 120000,
          step: 1000,
          value: draft.reviewTimeoutMs,
          disabled: draftDisabled,
          'aria-label': tr('reviewTimeout'),
          onChange: onReviewTimeoutChange,
          style: controlStyle(CONTROL_STYLE, draftDisabled),
        }), undefined, tr('helpReviewTimeout')),
        fieldBlock('reviewOperations', tr('reviewGitCommit'),
          switchControl(draft.reviewGitCommit === true, toggleReviewGitCommit, tr('reviewGitCommit'), draftDisabled),
          tr('reviewOperationsHint'), tr('helpReviewOperations')),
        fieldBlock('reviewBuildTest', tr('reviewBuildTest'),
          switchControl(draft.reviewBuildTest === true, toggleReviewBuildTest, tr('reviewBuildTest'), draftDisabled),
          tr('reviewBuildTestHint'), tr('reviewBuildTestHint')),
        fieldBlock('reviewRemote', tr('reviewRemote'),
          switchControl(draft.reviewRemote === true, toggleReviewRemote, tr('reviewRemote'), draftDisabled),
          tr('reviewRemoteHint'), tr('reviewRemoteHint')),
        fieldBlock('reviewSandboxed', tr('reviewSandboxed'),
          switchControl(draft.reviewSandboxed === true, toggleReviewSandboxed, tr('reviewSandboxed'), draftDisabled),
          tr('reviewSandboxedHint'), tr('reviewSandboxedHint')),
        fieldBlock('reviewOnDeny', tr('reviewOnDeny'),
          switchControl(draft.reviewOnDeny === true, toggleReviewOnDeny, tr('reviewOnDeny'), draftDisabled),
          tr('reviewOnDenyHint'), tr('reviewOnDenyHint')),
      ]
      children.push(h('div', { key: 'review', style: FORM_CARD_STYLE }, [
        h(FieldLabel, { key: 'title', text: tr('reviewTitle'), help: tr('helpReview') }),
        ...reviewFields,
        h('p', { key: 'warning', style: STATUS_NOTE_STYLE }, tr('reviewEnableHint')),
        ...reviewMeta(state, tr),
      ]))

      // 底部高级设置：可展开，只展示全局配置文件路径。
      children.push(h(AdvancedSettings, { key: 'advanced', state: state, tr: tr }))

      // 底部操作条：左侧保存结果（成功绿色、失败红色），右侧保存按钮。
      const resultHint: any = saved === true
        ? h('span', { key: 'saved', role: 'status', style: SAVED_TEXT_STYLE }, tr('saved'))
        : (saveError !== null
          ? h('span', { key: 'saveError', role: 'alert', style: SAVE_ERROR_TEXT_STYLE }, String(saveError))
          : null)

      children.push(h('div', { key: 'actions', style: ACTION_BAR_STYLE }, [
        h('span', { key: 'result', style: ACTION_RESULT_STYLE }, resultHint),
        h('button', {
          key: 'save',
          type: 'button',
          disabled: canSave !== true,
          onClick: submit,
          style: saveButtonStyle(canSave === true),
        }, saving === true ? tr('saving') : tr('save')),
      ]))

      children.push(h('p', { key: 'footnote', style: FOOTER_STYLE }, tr('footnote')))

      return h('div', {
        style: PAGE_STYLE,
        'aria-busy': loading === true || saving === true,
      }, children)
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：常量与纯数据辅助                                          */
    /* ------------------------------------------------------------------ */

    /**
     * 输入框下方权限菜单里本插件那一项的值。
     *
     * 必须与 Host 半侧 `core/contracts.ts` 的 `POLICY_PRESET_KEY` 逐字一致；
     * 只有当前会话选中它时，本卡片才接管审批（否则把座位让给原生审批）。
     */
    const POLICY_PRESET_VALUE: string = 'dev-policy'

    /** 注入样式元素的 id；用来在同一个页面里只装一份。 */
    const APPROVAL_STYLE_ID: string = 'dsh-dev-policy-approval-style'

    /** 关联工具调用参数与文本的截断上限：只影响展示，不影响判断。 */
    const MAX_ARGS_CHARS: number = 20000
    /** 命令预览的截断上限。 */
    const MAX_COMMAND_CHARS: number = 8000
    /** 单条规则/目标的最大展示长度。 */
    const MAX_ITEM_CHARS: number = 400

    /** 需要按「高风险」着色的操作；来自 `core/contracts.ts` 的 `Operation` 词汇表。 */
    const RISKY_OPERATIONS: string[] = [
      'fs-delete',
      'fs-move',
      'git-force-push',
      'git-hard-reset',
      'git-force-clean-with-ignored',
      'credential-access',
      'global-install',
      'git-global-config',
      'environment-modify',
      'dependency-install',
      'fs-write',
    ]

    /** 把一个任意值收窄成有长度上限的字符串。 */
    function approvalText(value: any, max: number): string {
      if (typeof value === 'string') return value.length > max ? value.slice(0, max) : value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return ''
    }

    /** 把一个任意值收窄成去空的字符串数组，并限制条数与单条长度。 */
    function approvalStrings(value: any, max: number): string[] {
      const list: string[] = []
      if (!Array.isArray(value)) return list
      for (const entry of value) {
        if (typeof entry === 'string' && entry !== '') list.push(approvalText(entry, MAX_ITEM_CHARS))
        if (list.length >= max) break
      }
      return list
    }

    /** 取第一个非空白文本。 */
    function firstApprovalText(values: string[]): string {
      for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') return value
      }
      return ''
    }

    /**
     * 识别一个 `PendingApproval`。
     *
     * 硬条件是 `kind === 'approval'` 与 `answer` 是函数：只有这两点同时成立才可能
     * 由本卡片接管。任何一步不成立都返回 `null`（交给原生）。
     */
    function pendingApprovalOf(value: any): ApprovalPending | null {
      if (value === null || value === undefined || typeof value !== 'object') return null
      if (value.kind !== 'approval') return null
      if (typeof value.answer !== 'function') return null
      if (typeof value.key !== 'string' || value.key === '') return null
      return value as ApprovalPending
    }

    /**
     * 从 `{ projections: { faceOf } }` 读 `permissions.currentValue`。
     *
     * 这是 `dsh-client-ui-permission-presets` 里 `selectionOf` 的同一套读法，
     * 只是改成鸭子类型：不是 `SessionFace` 时返回 `undefined`，绝不抛错。
     */
    function permissionValueOf(holder: any): string | undefined {
      try {
        if (holder === null || holder === undefined || typeof holder !== 'object') return undefined
        const projections: any = holder.projections
        if (projections === null || projections === undefined || typeof projections.faceOf !== 'function') return undefined
        const face: any = projections.faceOf('permissions')
        if (face === null || face === undefined || typeof face.getSnapshot !== 'function') return undefined
        const snapshot: any = face.getSnapshot()
        if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return undefined
        return typeof snapshot.currentValue === 'string' ? snapshot.currentValue : undefined
      } catch (cause) {
        return undefined
      }
    }

    /**
     * 从 sessions 服务里的 `SessionFace` 读同一个投影。
     *
     * `ComposerChainProps.session` 是 `SessionSnapshot`（生命周期快照），当前版本里
     * **没有** `projections` 字段，所以实际数据要走 `ctx.sessions.binding(id).session`。
     * 与 `dsh-client-ui-permission-presets/src/client/index.ts:131-132` 的
     * `sessions.binding(session.sessionId)?.session` 同源。
     */
    function permissionValueViaSessions(ctx: any, owner: any): string | undefined {
      try {
        const sessionId: any = owner === null || owner === undefined ? undefined : owner.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        if (ctx === null || ctx === undefined) return undefined
        const sessions: any = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
        if (sessions === null || sessions === undefined || typeof sessions.binding !== 'function') return undefined
        const binding: any = sessions.binding(sessionId)
        if (binding === null || binding === undefined) return undefined
        return permissionValueOf(binding.session)
      } catch (cause) {
        return undefined
      }
    }

    /**
     * 造一个「当前会话的权限选择是不是 dev-policy」的判据。
     *
     * 两个数据源依次尝试：`owner.session` 上的投影（任务书假定的形状，将来版本可能
     * 成立），以及 sessions 服务里的 `SessionFace`（当前版本实际可用的形状）。
     */
    function createPermissionJudge(ctx: any): (owner: any) => boolean {
      return function (owner: any): boolean {
        try {
          if (owner === null || owner === undefined || typeof owner !== 'object') return false
          const direct: string | undefined = permissionValueOf(owner.session)
          const current: string | undefined = direct !== undefined
            ? direct
            : permissionValueViaSessions(ctx, owner)
          return current === POLICY_PRESET_VALUE
        } catch (cause) {
          return false
        }
      }
    }

    /**
     * 解析 composer 作用域对应的原生取消入口。
     *
     * 只在点击时解析，不在模块级缓存会话：`sessions.binding(sessionId)?.session`
     * 与权限投影同源；缺少服务、绑定、会话或可调用的 `cancel()` 时返回 `null`，
     * 调用方据此保留原有的允许/拒绝路径。
     */
    function createCancelResolver(ctx: any): ApprovalCancelResolver {
      return function (sessionId: string): ApprovalCancelTarget | null {
        try {
          if (typeof sessionId !== 'string' || sessionId === '') return null
          if (ctx === null || ctx === undefined) return null
          const sessions: any = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          if (sessions === null || sessions === undefined || typeof sessions.binding !== 'function') return null
          const binding: any = sessions.binding(sessionId)
          if (binding === null || binding === undefined) return null
          const session: any = binding.session
          if (session === null || session === undefined || typeof session.cancel !== 'function') return null
          return {
            session: session,
            cancel: function (): any {
              return session.cancel()
            },
          }
        } catch (cause) {
          return null
        }
      }
    }

    /** 安全地取一次取消入口；任何异常或不完整形状都返回 `null`。 */
    function cancelTargetOf(resolver: any, sessionId: any): ApprovalCancelTarget | null {
      try {
        if (typeof resolver !== 'function') return null
        if (typeof sessionId !== 'string' || sessionId === '') return null
        const target: any = resolver(sessionId)
        if (target === null || target === undefined || typeof target.cancel !== 'function') return null
        return target as ApprovalCancelTarget
      } catch (cause) {
        return null
      }
    }

    /** 宿主明确返回 `ok: false` 时取一条可读原因；没有原因时返回空串。 */
    function cancelRefusalOf(value: any): string {
      if (value === null || value === undefined || typeof value !== 'object') return ''
      const text: string = errorTextOf(value)
      if (text !== '') return text
      if (typeof value.message === 'string' && value.message !== '') return value.message
      if (typeof value.reason === 'string' && value.reason !== '') return value.reason
      return ''
    }

    /**
     * 造一个「要不要接管这次审批」的判据。
     *
     * **纯函数**：不写任何状态、不做任何 IO，任何异常都收敛成 `null`（= 交给原生）。
     * 返回非 `null` 时一定就是那个通过鸭子类型检查的 pending，绝不返回 `true` 之类的
     * truthy 错误对象。
     */
    function createTakeOver(judgePermission: (owner: any) => boolean): (owner: any) => ApprovalPending | null {
      return function (owner: any): ApprovalPending | null {
        try {
          if (owner === null || owner === undefined || typeof owner !== 'object') return null
          const pending: ApprovalPending | null = pendingApprovalOf(owner.pendingInteraction)
          if (pending === null) return null
          if (judgePermission(owner) !== true) return null
          return pending
        } catch (cause) {
          return null
        }
      }
    }

    /**
     * 从注册 prop 里取当前这张卡片的 pending。
     *
     * `matched` 是 chain 选举的结果，是权威来源；只有它不可用时才退回
     * `pendingInteraction`，两者都不成立则渲染空（不接管任何东西）。
     */
    function matchedPendingOf(props: any): ApprovalPending | null {
      try {
        if (props === null || props === undefined) return null
        const matched: ApprovalPending | null = pendingApprovalOf(props.matched)
        if (matched !== null) return matched
        return pendingApprovalOf(props.pendingInteraction)
      } catch (cause) {
        return null
      }
    }

    /** 取当前界面语言的主语言标签；只用来挑 `displayReason` 的文案。 */
    function approvalLanguage(): string {
      try {
        const declared: any = document.documentElement.lang
        if (typeof declared === 'string' && declared !== '') return declared.toLowerCase().split('-')[0]
      } catch (cause) {
        // document 不可用时继续往下探。
      }
      try {
        const navigatorLanguage: any = navigator.language
        if (typeof navigatorLanguage === 'string' && navigatorLanguage !== '') {
          return navigatorLanguage.toLowerCase().split('-')[0]
        }
      } catch (cause) {
        // 没有 navigator 时按英文处理。
      }
      return 'en'
    }

    /** 按界面语言挑 `displayReason` 的一条文案；挑不到返回空串。 */
    function displayReasonOf(pending: any): string {
      try {
        const localized: any = pending === null || pending === undefined ? undefined : pending.displayReason
        if (localized === null || localized === undefined || typeof localized !== 'object') return ''
        const language: string = approvalLanguage()
        const candidates: string[] = [language, 'zh', 'en']
        for (const candidate of candidates) {
          const value: any = localized[candidate]
          if (typeof value === 'string' && value !== '') return value
        }
        for (const key of Object.keys(localized)) {
          const value: any = localized[key]
          if (typeof value === 'string' && value !== '') return value
        }
      } catch (cause) {
        // 文案读取失败按「没有原因」处理。
      }
      return ''
    }

    /**
     * 把 Host 给的 `aiReview` 收窄成界面事实。
     *
     * 只认固定的八个字段、只做类型与长度收窄，**不推断**任何缺失内容：没有 `status`
     * 或者根本不是映射时返回 `null`，卡片据此隐藏复核分区。任何字段异常都不会抛错。
     */
    function approvalReviewOf(value: any): ApprovalReviewFacts | null {
      if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null
      const status: string = approvalText(value.status, 40)
      if (status === '') return null
      const duration: number = typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0
        ? Math.round(value.durationMs)
        : 0
      return {
        status: status,
        decision: approvalText(value.decision, 20),
        reasonCode: approvalText(value.reasonCode, 60),
        reason: approvalText(value.reason, 200),
        model: approvalText(value.model, 120),
        promptVersion: approvalText(value.promptVersion, 60),
        durationMs: duration,
        at: approvalText(value.at, 40),
      }
    }

    /**
     * 把 `GET {ROUTE}/approval` 的响应体裁剪成界面用的事实。
     *
     * 只读已知字段、只做类型收窄，**不推断**任何缺失内容：Host 没给的字段就留空，
     * 界面据此隐藏对应行。
     */
    function hostFactsOf(body: any): ApprovalHostFacts {
      const source: any = body !== null && body !== undefined && typeof body === 'object' ? body : {}
      const sandbox: any = source.sandbox !== null && source.sandbox !== undefined && typeof source.sandbox === 'object'
        ? source.sandbox
        : {}
      return {
        decision: approvalText(source.decision, 40),
        reason: approvalText(source.reason, 80),
        ruleIds: approvalStrings(source.ruleIds, 16),
        escalation: approvalText(source.escalation, 120),
        message: approvalText(source.message, 400),
        tool: approvalText(source.tool, 80),
        executable: approvalText(source.executable, 120),
        subcommand: approvalText(source.subcommand, 120),
        operations: approvalStrings(source.operations, 16),
        targets: approvalStrings(source.targets, 50),
        requiresNetwork: source.requiresNetwork === true,
        modifiesEnvironment: source.modifiesEnvironment === true,
        compound: source.compound === true,
        parseOk: source.parseOk !== false,
        profile: approvalText(source.profile, 80),
        sandboxMode: approvalText(sandbox.mode, 40),
        sandboxEnforcement: approvalText(sandbox.enforcement, 40),
        recordedAt: approvalText(source.recordedAt, 40),
        review: approvalReviewOf(source.aiReview),
      }
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：按 callId 关联工具调用                                     */
    /* ------------------------------------------------------------------ */

    /**
     * 在 Chat 快照里按 `callId` 找工具调用根节点。
     *
     * 与产品自带的 `chat/src/client/chat/ApprovalCommand.tsx:33-41` 同一套扫描：
     * `ChatNodeStore` 没有 callId 索引，只能遍历 `nodes.values()`。任何异常都返回
     * `undefined`，选择器必须是纯函数且绝不抛错。
     */
    function chatToolRoot(snapshot: any, callId: string): any {
      try {
        if (callId === '') return undefined
        if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return undefined
        const nodes: any = snapshot.nodes
        if (nodes === null || nodes === undefined || typeof nodes.values !== 'function') return undefined
        for (const node of nodes.values()) {
          if (node === null || node === undefined || node.kind !== 'tool-call') continue
          const data: any = node.data
          const root: any = data === null || data === undefined ? undefined : data.root
          if (root === null || root === undefined || typeof root !== 'object') continue
          if (root.callId !== callId) continue
          return root
        }
      } catch (cause) {
        return undefined
      }
      return undefined
    }

    /** `useChat` 选择器：工具名（原始值，`Object.is` 安全）。 */
    function chatToolName(snapshot: any, callId: string): string | undefined {
      const root: any = chatToolRoot(snapshot, callId)
      if (root === undefined) return undefined
      return typeof root.name === 'string' ? root.name : undefined
    }

    /**
     * `useChat` 选择器：工具参数的原始文本（原始值，`Object.is` 安全）。
     *
     * 参数在 `phase === 'start'` 的节点上是 JSON 字符串 `argsRaw`；对象形态也要容错，
     * 但只有普通对象才序列化，避免把惰性读取器 `PartialArguments` 序列化成 `{}`。
     */
    function chatToolArgs(snapshot: any, callId: string): string | undefined {
      const root: any = chatToolRoot(snapshot, callId)
      if (root === undefined || typeof root !== 'object') return undefined
      if (typeof root.argsRaw === 'string' && root.argsRaw !== '') return root.argsRaw
      const args: any = root.args
      if (args === null || args === undefined || typeof args !== 'object') return undefined
      try {
        if (Array.isArray(args) || Object.getPrototypeOf(args) !== Object.prototype) return undefined
        return JSON.stringify(args)
      } catch (cause) {
        return undefined
      }
    }

    /** 从参数对象里挑命令原文：`command` 优先，其次 `text`；都没有时为空串。 */
    function commandTextOf(value: any): string {
      if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return ''
      const command: any = value.command
      if (typeof command === 'string' && command !== '') return command
      const text: any = value.text
      if (typeof text === 'string' && text !== '') return text
      return ''
    }

    /** 把参数原文归一化成展示文本；JSON 解析失败时保留原文。 */
    function argsViewOf(raw: any): { argsText: string, command: string } {
      if (raw === null || raw === undefined) return { argsText: '', command: '' }
      if (typeof raw === 'string') {
        if (raw === '') return { argsText: '', command: '' }
        let parsed: any
        try {
          parsed = JSON.parse(raw)
        } catch (cause) {
          return { argsText: approvalText(raw, MAX_ARGS_CHARS), command: '' }
        }
        if (parsed === null || typeof parsed !== 'object') {
          return { argsText: approvalText(raw, MAX_ARGS_CHARS), command: '' }
        }
        let pretty: string = ''
        try {
          pretty = JSON.stringify(parsed, null, 2)
        } catch (cause) {
          pretty = ''
        }
        return {
          argsText: pretty !== '' ? approvalText(pretty, MAX_ARGS_CHARS) : approvalText(raw, MAX_ARGS_CHARS),
          command: commandTextOf(parsed),
        }
      }
      if (typeof raw !== 'object') return { argsText: '', command: '' }
      let pretty: string = ''
      try {
        pretty = JSON.stringify(raw, null, 2)
      } catch (cause) {
        pretty = ''
      }
      return { argsText: approvalText(pretty, MAX_ARGS_CHARS), command: commandTextOf(raw) }
    }

    /** 把关联到的工具调用收拢成界面事实；两样都取不到时返回 `null`。 */
    function toolFactsOf(name: any, argsRaw: any): ApprovalToolFacts | null {
      const toolName: string = typeof name === 'string' ? name : ''
      const view: { argsText: string, command: string } = argsViewOf(argsRaw)
      if (toolName === '' && view.argsText === '') return null
      return { name: toolName, argsText: view.argsText, command: view.command }
    }

    /** 没有工具调用原文时，用 Host 事实拼一句**摘要**（绝不是伪造的命令原文）。 */
    function commandSummaryOf(host: ApprovalHostFacts | null): string {
      if (host === null) return ''
      const parts: string[] = []
      if (host.executable !== '') {
        parts.push(host.subcommand === '' ? host.executable : host.executable + ' ' + host.subcommand)
      }
      if (parts.length === 0 && host.operations.length > 0) parts.push(host.operations.join(' · '))
      if (parts.length === 0 && host.tool !== '') parts.push(host.tool)
      return parts.join(' · ')
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：风险分级与文案                                             */
    /* ------------------------------------------------------------------ */

    /** 粗分三档风险 + 未知；只看 Host 已经算好的事实，不重新判断策略。 */
    function riskLevelOf(host: ApprovalHostFacts | null): string {
      if (host === null) return 'unknown'
      let high: boolean = false
      for (const operation of host.operations) {
        if (RISKY_OPERATIONS.indexOf(operation) >= 0) {
          high = true
          break
        }
      }
      if (high === true) return 'high'
      if (host.requiresNetwork === true || host.modifiesEnvironment === true) return 'medium'
      if (host.compound === true || host.parseOk !== true || host.escalation !== '') return 'medium'
      return 'low'
    }

    /** 风险徽章文案。 */
    function riskLabelOf(level: string, tr: ApprovalTranslate): string {
      if (level === 'high') return tr('approval.riskHigh')
      if (level === 'medium') return tr('approval.riskMedium')
      if (level === 'low') return tr('approval.riskLow')
      return tr('approval.riskUnknown')
    }

    /** 已提交决定的文案。 */
    function outcomeLabelOf(outcome: string | null, tr: ApprovalTranslate): string {
      if (outcome === 'allowed-once') return tr('approval.settledAllowed')
      if (outcome === 'rejected') return tr('approval.settledRejected')
      return tr('approval.settledElsewhere')
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：AI 复核状态文案                                            */
    /* ------------------------------------------------------------------ */

    /** 复核状态的文案键；未知状态返回空串（界面回退显示原始状态码）。 */
    function reviewStatusKey(status: string): string {
      if (status === 'approved') return 'approval.reviewApproved'
      if (status === 'denied') return 'approval.reviewDenied'
      if (status === 'human') return 'approval.reviewHuman'
      if (status === 'timeout') return 'approval.reviewTimeout'
      if (status === 'cancelled') return 'approval.reviewCancelled'
      if (status === 'provider-error') return 'approval.reviewProviderError'
      if (status === 'invalid-response') return 'approval.reviewInvalid'
      if (status === 'missing-evidence') return 'approval.reviewMissingEvidence'
      if (status === 'stale') return 'approval.reviewStale'
      if (status === 'duplicate-denial') return 'approval.reviewDuplicate'
      return ''
    }

    /** 复核状态的可读文案；没有对应词条时原样显示状态码，绝不编造含义。 */
    function reviewStatusLabel(status: string, tr: ApprovalTranslate): string {
      const key: string = reviewStatusKey(status)
      if (key === '') return status
      const text: string = tr(key)
      return text === key ? status : text
    }

    /** 模型决定的可读文案；空决定返回空串。 */
    function reviewDecisionLabel(decision: string, tr: ApprovalTranslate): string {
      if (decision === 'approve') return tr('approval.decisionApprove')
      if (decision === 'deny') return tr('approval.decisionDeny')
      if (decision === 'human') return tr('approval.decisionHuman')
      return ''
    }

    /**
     * 摘要区的一行复核提示：只说「这次复核给出了什么结论、为什么由人接手」。
     *
     * 没有复核结论时返回空串；`reason` 会先截断，避免长文本撑破卡片。
     */
    function reviewNoticeOf(host: ApprovalHostFacts | null, tr: ApprovalTranslate): string {
      const review: ApprovalReviewFacts | null = host === null ? null : host.review
      if (review === null) return ''
      const status: string = reviewStatusLabel(review.status, tr)
      if (review.reason === '') return tr('approval.reviewNotice', { status: status })
      return tr('approval.reviewNoticeReason', { status: status, reason: approvalText(review.reason, 120) })
    }

    /** 卡片当前的阶段文案（头部副标题与底部状态共用）。 */
    function phaseLabelOf(context: ApprovalContextValue): string {
      if (context.state === 'submitting') {
        return context.outcome === 'cancelled' ? context.t('approval.cancelling') : context.t('approval.submitting')
      }
      if (context.state === 'settled') return outcomeLabelOf(context.outcome, context.t)
      if (context.state === 'withdrawn') return context.t('approval.withdrawn')
      return context.t('approval.waiting')
    }

    /** 造一个支持 `{name}` 占位符的翻译函数；`t` 不可用时回退内置字典（中文优先）。 */
    function cardTranslator(bound: any): ApprovalTranslate {
      return function (key: string, params?: Record<string, string | number>): string {
        if (typeof bound === 'function') {
          try {
            const value: any = bound(key, params)
            if (typeof value === 'string' && value !== '' && value !== key) return fillParams(value, params)
          } catch (cause) {
            // 语言包出错时继续用内置字典。
          }
        }
        const zh: any = dicts.zh[key]
        const en: any = dicts.en[key]
        const text: string = typeof zh === 'string' && zh !== ''
          ? zh
          : (typeof en === 'string' && en !== '' ? en : key)
        return fillParams(text, params)
      }
    }

    /** 把 `{name}` 占位符替换成参数值；缺参数时保留原样。 */
    function fillParams(text: string, params?: Record<string, string | number>): string {
      if (params === undefined || params === null) return text
      let out: string = text
      for (const name of Object.keys(params)) {
        out = out.split('{' + name + '}').join(String(params[name]))
      }
      return out
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：样式                                                      */
    /*                                                                     */
    /* 只写主题 token，不出现字面色值：深色/浅色主题由 token 自己切换。       */
    /* 用 class + <style> 而不是全量内联样式，是因为 :hover / :focus-visible  */
    /* 这些状态没法用内联样式表达；样式元素随 ctx.effect 卸载一起摘除。       */
    /* ------------------------------------------------------------------ */

    const APPROVAL_CSS: string = [
      '.dshdp-root{display:flex;flex-direction:column;align-items:center;width:100%;padding:8px 16px 12px;box-sizing:border-box}',
      '.dshdp-card{display:flex;flex-direction:column;width:100%;max-width:760px;max-height:70vh;overflow:hidden;',
      'border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);',
      'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);',
      'font-size:13px;line-height:20px;box-sizing:border-box}',
      '.dshdp-card:focus{outline:none}',
      '.dshdp-card:focus-visible,.dshdp-btn:focus-visible,.dshdp-discbtn:focus-visible{',
      'outline-style:solid;outline-width:var(--dsw-focus-ring-width,2px);outline-offset:2px;',
      'outline-color:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.dshdp-header{display:flex;align-items:center;gap:8px;min-width:0;padding:10px 16px;',
      'border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dshdp-toolicon{display:inline-flex;flex:none;color:var(--dsw-alias-state-warn-primary)}',
      '.dshdp-heading{display:flex;flex-direction:column;flex:1 1 auto;min-width:0}',
      '.dshdp-toolname{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshdp-substate{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-badge{flex:none;font-size:12px;line-height:18px;padding:0 8px;white-space:nowrap;',
      'border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);',
      'color:var(--dsw-alias-label-secondary)}',
      '.dshdp-risk-high{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',
      '.dshdp-risk-medium{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.dshdp-risk-low{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.dshdp-risk-unknown{border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-body{display:flex;flex-direction:column;gap:10px;min-height:0;padding:12px 16px;overflow-y:auto}',
      '.dshdp-summaryblock{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.dshdp-summary{margin:0;font-size:14px;line-height:22px;font-weight:500;',
      'color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.dshdp-notice{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-section{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dshdp-sectionlabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-command{margin:0;padding:8px 10px;max-height:120px;overflow:auto;',
      'white-space:pre-wrap;word-break:break-all;overflow-wrap:anywhere;',
      'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;',
      'color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3);',
      'border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm)}',
      '.dshdp-disc{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dshdp-discbtn{display:flex;align-items:center;gap:6px;width:100%;padding:2px 0;border:0;',
      'background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;',
      'font-size:12px;line-height:18px;text-align:left;cursor:pointer;border-radius:var(--dsw-radius-sm)}',
      '.dshdp-discbtn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshdp-caret{flex:none;width:12px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-disclabel{flex:none;font-weight:500}',
      '.dshdp-dischint{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-tertiary);',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshdp-discbody{display:flex;flex-direction:column;gap:6px;padding:8px 10px;max-height:40vh;',
      'overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-bg-layer-3)}',
      '.dshdp-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:2px}',
      '.dshdp-listitem{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;word-break:break-all}',
      '.dshdp-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px}',
      '.dshdp-more{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-row{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.dshdp-rowlabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-rowvalue{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);',
      'overflow-wrap:anywhere;word-break:break-all}',
      '.dshdp-chips{display:flex;flex-wrap:wrap;gap:4px}',
      '.dshdp-chip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:18px;',
      'padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);',
      'color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);',
      'overflow-wrap:anywhere;word-break:break-all}',
      '.dshdp-tags{display:flex;flex-wrap:wrap;gap:6px}',
      '.dshdp-tag{font-size:11px;line-height:18px;padding:0 6px;border-radius:var(--dsw-radius-sm);',
      'border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.dshdp-tag-warn{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.dshdp-tag-error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',
      '.dshdp-empty{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-args{margin:0;max-height:32vh;overflow:auto;white-space:pre-wrap;word-break:break-all;',
      'overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;',
      'font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dshdp-actions{position:sticky;bottom:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;',
      'padding:10px 16px;border-top:1px solid var(--dsw-alias-border-l1);',
      'background:var(--dsw-alias-bg-layer-2)}',
      '.dshdp-actionstatus{flex:1 1 120px;min-width:0;font-size:12px;line-height:18px;',
      'color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dshdp-actionerror{color:var(--dsw-alias-state-error-primary)}',
      '.dshdp-keyhint{flex:none;font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshdp-btn{height:32px;padding:0 14px;border-radius:var(--dsw-radius-md);font-family:inherit;',
      'font-size:13px;font-weight:500;line-height:20px;cursor:pointer;',
      'transition:background 120ms ease,color 120ms ease}',
      '.dshdp-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.dshdp-btn-primary{border:1px solid transparent;background:var(--dsw-alias-button-primary-fill);',
      'color:var(--dsw-alias-label-primary-foreground)}',
      '.dshdp-btn-primary:not(:disabled):hover{filter:brightness(1.06)}',
      '.dshdp-btn-secondary{border:1px solid var(--dsw-alias-border-l2);background:transparent;',
      'color:var(--dsw-alias-label-primary)}',
      '.dshdp-btn-secondary:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshdp-btn-reject:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover-danger);',
      'color:var(--dsw-alias-state-error-primary)}',
      '.dshdp-fallback{display:flex;flex-direction:column;gap:8px;padding:16px;',
      'border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);',
      'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dshdp-fallbacknote{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}',
    ].join('')

    /**
     * 注入审批卡片样式；返回幂等的卸载函数。
     *
     * 同一个页面只装一份：已经存在时直接返回空 disposer，不把别人的样式摘掉。
     */
    function installApprovalStyle(): () => void {
      try {
        if (document.getElementById(APPROVAL_STYLE_ID) !== null) return function (): void {}
        const style: any = document.createElement('style')
        style.id = APPROVAL_STYLE_ID
        style.textContent = APPROVAL_CSS
        const head: any = document.head
        if (head === null || head === undefined) return function (): void {}
        head.appendChild(style)
        return function (): void {
          try {
            if (style.parentNode !== null) style.parentNode.removeChild(style)
          } catch (cause) {
            // 卸载阶段 DOM 已经变化时忽略。
          }
        }
      } catch (cause) {
        // 没有 document（非浏览器渲染）或样式被拒绝时，卡片仍然可用。
        return function (): void {}
      }
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：上下文                                                     */
    /* ------------------------------------------------------------------ */

    /** 卡片上下文；`null` 表示有组件被放在了 Provider 之外。 */
    const ApprovalContext: any = React.createContext(null)

    /** 读卡片上下文；不在 Provider 之内时返回 `null`（不抛错）。 */
    function useApprovalContext(): ApprovalContextValue | null {
      try {
        const value: any = React.useContext(ApprovalContext)
        return value === null || value === undefined ? null : value as ApprovalContextValue
      } catch (cause) {
        return null
      }
    }

    /** 卡片数据的下发点；`ApprovalSession` 用它把一份值交给所有分区。 */
    function ApprovalProvider(props: any): any {
      return h(ApprovalContext.Provider, { value: props.value }, props.children)
    }

    /** 卡片内每个可折叠区域的内容 id 前缀；用 pending.key 派生，天然按审批隔离。 */
    function approvalCardId(key: string): string {
      return 'dshdp-' + String(key).replace(/[^A-Za-z0-9_-]/g, '-')
    }

    /** 工具图标：一段内联 SVG（没有任何外部资源）。 */
    function toolGlyph(): any {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', focusable: 'false' }, [
        h('path', {
          key: 'shield',
          d: 'M8 1.4 13.6 3v4.4c0 3.1-2.2 5.7-5.6 7.2C4.6 13.1 2.4 10.5 2.4 7.4V3z',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round',
        }),
        h('path', {
          key: 'check',
          d: 'M5.6 7.9 7.3 9.6l3.2-3.4',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
      ])
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：键盘                                                       */
    /* ------------------------------------------------------------------ */

    /** 事件目标是不是可编辑控件（详情区有输入框时绝不抢键）。 */
    function isEditableTarget(target: any): boolean {
      try {
        if (target === null || target === undefined || typeof target.closest !== 'function') return false
        return target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null
      } catch (cause) {
        return false
      }
    }

    /** 事件目标是不是按钮/链接（Enter 交给它们自己处理）。 */
    function isActivatableTarget(target: any): boolean {
      try {
        if (target === null || target === undefined || typeof target.closest !== 'function') return false
        return target.closest('button, a[href], [role="button"]') !== null
      } catch (cause) {
        return false
      }
    }

    /**
     * 卡片容器的键盘处理：`Enter` = 允许一次，`Escape` = 拒绝。
     *
     * 与原生 `ApprovalCard.tsx:40-52` 同序的守卫：
     *   默认已阻止 → 重复按键 → IME 组合中 → 非 Enter/Escape → 带修饰键 →
     *   可编辑控件 →（Enter 时）按钮/链接 → 卡片此刻不接受决定。
     * `Enter` 必须 `preventDefault()`，否则会触发外层 composer 的发送；
     * 已经结算/提交中时不抢键，把按键留给页面本身。
     */
    function handleCardKeydown(
      event: any,
      answer: (outcome: string) => void,
      composing: { current: boolean },
      compositionEnded: { current: boolean },
      enabled: boolean,
    ): void {
      if (event.defaultPrevented === true) return
      if (event.repeat === true) return
      if (composing.current === true || compositionEnded.current === true) return
      if (event.isComposing === true || event.keyCode === 229) return
      const key: any = event.key
      if (key !== 'Enter' && key !== 'Escape') return
      if (event.ctrlKey === true || event.metaKey === true || event.altKey === true || event.shiftKey === true) return
      if (isEditableTarget(event.target) === true) return
      if (key === 'Enter' && isActivatableTarget(event.target) === true) return
      if (enabled !== true) return
      event.preventDefault()
      event.stopPropagation()
      answer(key === 'Enter' ? 'allowed-once' : 'rejected')
    }

    /**
     * 卡片容器的键盘 / IME 绑定。
     *
     * 上下文可能为 `null`（组件被放在 Provider 之外），此时回调退化成空操作；
     * hook 本身仍然无条件调用，保证同一组件实例的 hook 次数恒定。
     */
    function useCardKeyboard(context: ApprovalContextValue | null): any {
      const composing: any = React.useRef(false)
      const compositionEnded: any = React.useRef(false)
      const answer: (outcome: string) => void = context === null
        ? function (): void {}
        : context.answer
      const enabled: boolean = context !== null && context.answerable === true && context.state === 'idle'
      const onKeyDown: any = React.useCallback(function (event: any): void {
        try {
          handleCardKeydown(event, answer, composing, compositionEnded, enabled)
        } catch (cause) {
          // 按键处理永远不把异常带进渲染期。
        }
      }, [answer, enabled])
      const onCompositionStart: any = React.useCallback(function (): void {
        composing.current = true
      }, [])
      const onCompositionEnd: any = React.useCallback(function (): void {
        composing.current = false
        compositionEnded.current = true
      }, [])
      const onKeyUpCapture: any = React.useCallback(function (): void {
        compositionEnded.current = false
      }, [])
      return {
        onKeyDown: onKeyDown,
        onCompositionStartCapture: onCompositionStart,
        onCompositionEndCapture: onCompositionEnd,
        onKeyUpCapture: onKeyUpCapture,
      }
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：可折叠区域                                                 */
    /* ------------------------------------------------------------------ */

    /**
     * 一个可折叠区域：`button[aria-expanded]` + `aria-controls` 指向内容区。
     *
     * 收起时不渲染内容（`aria-expanded="false"` 时 `aria-controls` 指向的节点不存在，
     * 这是允许的折叠实现）；展开时内容区独立滚动（见 `.dshdp-discbody`）。
     */
    function Disclosure(props: any): any {
      const [open, setOpen]: any = React.useState(props.defaultOpen === true)
      const bodyId: string = String(props.cardId) + '-' + String(props.id)
      const label: string = typeof props.label === 'string' ? props.label : ''
      const hint: string = typeof props.hint === 'string' && props.hint !== '' ? props.hint : ''
      return h('div', { className: 'dshdp-disc' }, [
        h('button', {
          key: 'toggle',
          type: 'button',
          className: 'dshdp-discbtn',
          'aria-expanded': open === true,
          'aria-controls': bodyId,
          onClick: function (): void {
            setOpen(function (value: boolean): boolean { return value !== true })
          },
        }, [
          h('span', { key: 'caret', className: 'dshdp-caret', 'aria-hidden': 'true' }, open === true ? '▾' : '▸'),
          h('span', { key: 'label', className: 'dshdp-disclabel' }, label),
          hint === '' ? null : h('span', { key: 'hint', className: 'dshdp-dischint' }, hint),
        ]),
        open === true
          ? h('div', { key: 'body', id: bodyId, className: 'dshdp-discbody' }, props.children)
          : null,
      ])
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：分区组件                                                   */
    /* ------------------------------------------------------------------ */

    /** 头部：工具名 + 工具图标 + 风险徽章 + 当前阶段。 */
    function ApprovalHeader(): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const toolName: string = typeof context.pending.toolName === 'string' && context.pending.toolName !== ''
        ? context.pending.toolName
        : t('approval.toolUnknown')
      const risk: string = riskLevelOf(context.host)
      return h('div', { className: 'dshdp-header' }, [
        h('span', { key: 'icon', className: 'dshdp-toolicon', 'aria-hidden': 'true' }, toolGlyph()),
        h('div', { key: 'heading', className: 'dshdp-heading' }, [
          h('span', { key: 'name', className: 'dshdp-toolname' }, toolName),
          h('span', { key: 'phase', className: 'dshdp-substate' }, phaseLabelOf(context)),
        ]),
        h('span', { key: 'risk', className: 'dshdp-badge dshdp-risk-' + risk }, riskLabelOf(risk, t)),
      ])
    }

    /**
     * 摘要：`displayReason` 优先，其次 `reason`，再其次 Host 的 `message`。
     *
     * Host 上下文取不到时只加一行说明，绝不自动批准、也不阻止用户操作。
     */
    function ApprovalSummary(): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const pending: any = context.pending
      const localized: string = displayReasonOf(pending)
      const reason: string = typeof pending.reason === 'string' ? pending.reason : ''
      const message: string = context.host === null ? '' : context.host.message
      const text: string = firstApprovalText([localized, reason, message])
      const rows: any[] = []
      if (text !== '') rows.push(h('p', { key: 'text', className: 'dshdp-summary' }, approvalText(text, 2000)))
      if (context.hostStatus === 'loading') {
        rows.push(h('p', { key: 'notice', className: 'dshdp-notice' }, t('approval.hostLoading')))
      } else if (context.hostStatus === 'missing' || context.hostStatus === 'error') {
        rows.push(h('p', { key: 'notice', className: 'dshdp-notice' }, t('approval.hostMissing')))
      }
      // 复核结论（如果有）放在摘要里：用户不必展开详情就能看到「为什么由人来决定」。
      const reviewNotice: string = reviewNoticeOf(context.host, t)
      if (reviewNotice !== '') {
        rows.push(h('p', { key: 'reviewNotice', className: 'dshdp-notice' }, reviewNotice))
      }
      if (rows.length === 0) return null
      return h('div', { className: 'dshdp-summaryblock' }, rows)
    }

    /**
     * 命令预览：优先工具调用的真实参数（`command` → 参数原文），
     * 取不到时退回 Host 事实拼出的**摘要**，并明确标注「未取到原始参数」。
     */
    function ApprovalCommand(): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const tool: ApprovalToolFacts | null = context.tool
      let text: string = ''
      let fallback: boolean = false
      if (tool !== null && tool.command !== '') {
        text = tool.command
      } else if (tool !== null && tool.argsText !== '') {
        text = tool.argsText
      } else {
        const summary: string = commandSummaryOf(context.host)
        if (summary !== '') {
          text = summary
          fallback = true
        }
      }
      const children: any[] = [
        h('span', { key: 'label', className: 'dshdp-sectionlabel' },
          fallback === true ? t('approval.commandFallback') : t('approval.command')),
      ]
      if (text === '') {
        children.push(h('p', { key: 'empty', className: 'dshdp-empty' }, t('approval.commandEmpty')))
      } else {
        children.push(h('pre', { key: 'text', className: 'dshdp-command' }, approvalText(text, MAX_COMMAND_CHARS)))
      }
      return h('div', { className: 'dshdp-section' }, children)
    }

    /** 影响范围：最多 8 条目标 + 「还有 N 个」。 */
    function ApprovalImpact(props: any): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const targets: string[] = context.host === null ? [] : context.host.targets
      const shown: string[] = targets.slice(0, 8)
      const more: number = targets.length - shown.length
      const children: any[] = []
      if (shown.length === 0) {
        children.push(h('p', { key: 'empty', className: 'dshdp-empty' }, t('approval.impactEmpty')))
      } else {
        children.push(h('ul', { key: 'list', className: 'dshdp-list' }, shown.map(function (target: string, index: number): any {
          return h('li', { key: 'target-' + String(index), className: 'dshdp-listitem dshdp-mono' }, target)
        })))
      }
      if (more > 0) {
        children.push(h('p', { key: 'more', className: 'dshdp-more' }, t('approval.impactMore', { count: more })))
      }
      return h(Disclosure, {
        id: 'impact',
        cardId: props.cardId,
        label: t('approval.impact'),
        hint: String(targets.length),
      }, children)
    }

    /** 风险与规则：命中的规则、升级原因、网络/环境/复合/解析标记。 */
    function ApprovalRisk(props: any): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const host: ApprovalHostFacts | null = context.host
      const children: any[] = []
      if (host === null) {
        children.push(h('p', { key: 'empty', className: 'dshdp-empty' }, t('approval.hostMissing')))
      } else {
        const rules: any[] = host.ruleIds.map(function (ruleId: string, index: number): any {
          return h('code', { key: 'rule-' + String(index), className: 'dshdp-chip' }, ruleId)
        })
        children.push(h('div', { key: 'rules', className: 'dshdp-row' }, [
          h('span', { key: 'label', className: 'dshdp-rowlabel' }, t('approval.rules')),
          rules.length === 0
            ? h('span', { key: 'empty', className: 'dshdp-empty' }, t('approval.ruleNone'))
            : h('span', { key: 'chips', className: 'dshdp-chips' }, rules),
        ]))
        if (host.escalation !== '') {
          children.push(h('div', { key: 'escalation', className: 'dshdp-row' }, [
            h('span', { key: 'label', className: 'dshdp-rowlabel' }, t('approval.escalation')),
            h('span', { key: 'value', className: 'dshdp-chips' },
              h('code', { key: 'chip', className: 'dshdp-chip' }, host.escalation)),
          ]))
        }
        const tags: any[] = []
        if (host.requiresNetwork === true) {
          tags.push(h('span', { key: 'network', className: 'dshdp-tag dshdp-tag-warn' }, t('approval.network')))
        }
        if (host.modifiesEnvironment === true) {
          tags.push(h('span', { key: 'environment', className: 'dshdp-tag dshdp-tag-warn' }, t('approval.environment')))
        }
        if (host.compound === true) {
          tags.push(h('span', { key: 'compound', className: 'dshdp-tag' }, t('approval.compound')))
        }
        if (host.parseOk !== true) {
          tags.push(h('span', { key: 'parse', className: 'dshdp-tag dshdp-tag-error' }, t('approval.parseFailed')))
        }
        children.push(tags.length === 0
          ? h('p', { key: 'tags-empty', className: 'dshdp-empty' }, t('approval.riskNone'))
          : h('div', { key: 'tags', className: 'dshdp-tags' }, tags))
      }
      return h(Disclosure, {
        id: 'risk',
        cardId: props.cardId,
        label: t('approval.risk'),
        hint: riskLabelOf(riskLevelOf(host), t),
      }, children)
    }

    /**
     * AI 复核：只展示 Host 已经脱敏并投影过来的结论。
     *
     * 字段固定为状态、模型决定、原因码、理由、模型、提示词版本与耗时；没有复核结论时
     * 整个分区不渲染，也绝不根据缺失字段推断任何结论。
     */
    function ApprovalReview(props: any): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const host: ApprovalHostFacts | null = context.host
      const review: ApprovalReviewFacts | null = host === null ? null : host.review
      if (review === null) return null
      const rows: any[] = [
        detailRow('status', t('approval.reviewStatus'), reviewStatusLabel(review.status, t)),
      ]
      const decision: string = reviewDecisionLabel(review.decision, t)
      if (decision !== '') rows.push(detailRow('decision', t('approval.reviewDecision'), decision))
      if (review.reasonCode !== '') {
        rows.push(detailRow('reasonCode', t('approval.reviewReasonCode'),
          h('code', { key: 'chip', className: 'dshdp-chip' }, review.reasonCode)))
      }
      if (review.reason !== '') {
        rows.push(detailRow('reason', t('approval.reviewReason'), approvalText(review.reason, 200)))
      }
      if (review.model !== '') {
        rows.push(detailRow('model', t('approval.reviewModel'),
          h('span', { key: 'value', className: 'dshdp-mono' }, review.model)))
      }
      if (review.promptVersion !== '') {
        rows.push(detailRow('prompt', t('approval.reviewPromptVersion'),
          h('span', { key: 'value', className: 'dshdp-mono' }, review.promptVersion)))
      }
      if (review.durationMs > 0) {
        rows.push(detailRow('duration', t('approval.reviewDuration'), String(review.durationMs) + ' ms'))
      }
      return h(Disclosure, {
        id: 'review',
        cardId: props.cardId,
        label: t('approval.review'),
        hint: reviewStatusLabel(review.status, t),
      }, rows)
    }

    /** 详情行：标签在上、值在下。 */
    function detailRow(key: string, label: string, value: any): any {
      return h('div', { key: key, className: 'dshdp-row' }, [
        h('span', { key: 'label', className: 'dshdp-rowlabel' }, label),
        h('span', { key: 'value', className: 'dshdp-rowvalue' }, value),
      ])
    }

    /** 详情块：标签在上、块级内容在下（参数原文）。 */
    function detailBlock(key: string, label: string, content: any): any {
      return h('div', { key: key, className: 'dshdp-row' }, [
        h('span', { key: 'label', className: 'dshdp-rowlabel' }, label),
        content,
      ])
    }

    /** 值文本或破折号：Host 没给的字段显示「—」，不编造内容。 */
    function detailText(value: string): string {
      return value === '' ? '—' : value
    }

    /**
     * 详情：完整参数、操作列表、沙箱、预设、Host 原因码等。
     *
     * 环境变量只按 Host 给的布尔值写「会修改环境变量」，绝不展示变量名或取值。
     * 无结论只代表本次调用没有结果；有结论时由独立的复核分区展示。
     */
    function ApprovalDetails(props: any): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const host: ApprovalHostFacts | null = context.host
      const tool: ApprovalToolFacts | null = context.tool
      const rows: any[] = []

      rows.push(detailBlock('args', t('approval.detailArgs'),
        tool !== null && tool.argsText !== ''
          ? h('pre', { key: 'text', className: 'dshdp-args' }, tool.argsText)
          : h('span', { key: 'empty', className: 'dshdp-empty' }, t('approval.detailArgsEmpty'))))

      if (host !== null) {
        const operations: any[] = host.operations.map(function (operation: string, index: number): any {
          return h('code', { key: 'op-' + String(index), className: 'dshdp-chip' }, operation)
        })
        rows.push(detailRow('operations', t('approval.operations'), operations.length === 0
          ? h('span', { key: 'empty', className: 'dshdp-empty' }, t('approval.operationsEmpty'))
          : h('span', { key: 'chips', className: 'dshdp-chips' }, operations)))
        rows.push(detailRow('decision', t('approval.decision'), detailText(host.decision)))
        rows.push(detailRow('reason', t('approval.reasonCode'),
          h('code', { key: 'chip', className: 'dshdp-chip' }, detailText(host.reason))))
        if (host.escalation !== '') {
          rows.push(detailRow('escalation', t('approval.escalation'), host.escalation))
        }
        if (host.executable !== '') {
          rows.push(detailRow('executable', t('approval.executable'),
            h('span', { key: 'value', className: 'dshdp-mono' }, host.executable)))
        }
        if (host.subcommand !== '') {
          rows.push(detailRow('subcommand', t('approval.subcommand'),
            h('span', { key: 'value', className: 'dshdp-mono' }, host.subcommand)))
        }
        const sandbox: string = host.sandboxMode === ''
          ? ''
          : (host.sandboxEnforcement === '' ? host.sandboxMode : host.sandboxMode + ' · ' + host.sandboxEnforcement)
        rows.push(detailRow('sandbox', t('approval.sandbox'), detailText(sandbox)))
        rows.push(detailRow('profile', t('approval.profile'), detailText(host.profile)))
        if (host.recordedAt !== '') {
          rows.push(detailRow('recordedAt', t('approval.recordedAt'), host.recordedAt))
        }
        if (host.review === null) {
          rows.push(h('p', { key: 'aiReview', className: 'dshdp-empty' }, t('approval.aiReview')))
        }
      }

      const callId: string = typeof context.pending.callId === 'string' ? context.pending.callId : ''
      if (callId !== '') {
        rows.push(detailRow('callId', t('approval.callId'),
          h('span', { key: 'value', className: 'dshdp-mono' }, callId)))
      }

      return h(Disclosure, { id: 'details', cardId: props.cardId, label: t('approval.details') }, rows)
    }

    /** 底部操作区：允许一次 / 拒绝 / 取消当前回合 + 状态提示 + 键盘提示。 */
    function ApprovalActions(): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      if (context === null) return null
      const t: ApprovalTranslate = context.t
      const disabled: boolean = context.answerable !== true || context.state !== 'idle' || context.blocked === true
      const cancel: (() => void) | null = context.cancel
      const statusClass: string = context.error === null
        ? 'dshdp-actionstatus'
        : 'dshdp-actionstatus dshdp-actionerror'
      return h('div', { className: 'dshdp-actions' }, [
        h('span', { key: 'status', className: statusClass, role: 'status' },
          context.error === null ? phaseLabelOf(context) : context.error),
        h('span', { key: 'hint', className: 'dshdp-keyhint' }, t('approval.keyboardHint')),
        h('button', {
          key: 'cancel',
          type: 'button',
          className: 'dshdp-btn dshdp-btn-secondary',
          disabled: disabled === true || cancel === null,
          onClick: function (): void {
            if (cancel !== null) cancel()
          },
        }, t('approval.cancelTurn')),
        h('button', {
          key: 'reject',
          type: 'button',
          className: 'dshdp-btn dshdp-btn-secondary dshdp-btn-reject',
          disabled: disabled === true,
          onClick: function (): void { context.answer('rejected') },
        }, t('approval.reject')),
        h('button', {
          key: 'allow',
          type: 'button',
          className: 'dshdp-btn dshdp-btn-primary',
          disabled: disabled === true,
          onClick: function (): void { context.answer('allowed-once') },
        }, t('approval.allowOnce')),
      ])
    }

    /** 卡片本体：把各分区组装成一张卡，容器自己监听键盘。 */
    function ApprovalCard(): any {
      const context: ApprovalContextValue | null = useApprovalContext()
      // hook 先无条件调用，再决定渲染什么：上下文缺席也不改变 hook 次数。
      const keyboard: any = useCardKeyboard(context)
      if (context === null) return null
      const cardId: string = approvalCardId(context.key)
      const rootProps: any = Object.assign({
        className: 'dshdp-card',
        'data-approval-key': context.key,
        role: 'group',
        'aria-label': context.t('approval.aria'),
        tabIndex: 0,
      }, keyboard)
      return h('div', { className: 'dshdp-root' },
        h('div', rootProps, [
          h(ApprovalHeader, { key: 'header' }),
          h('div', { key: 'body', className: 'dshdp-body' }, [
            h(ApprovalSummary, { key: 'summary' }),
            h(ApprovalCommand, { key: 'command' }),
            h(ApprovalImpact, { key: 'impact', cardId: cardId }),
            h(ApprovalRisk, { key: 'risk', cardId: cardId }),
            h(ApprovalReview, { key: 'review', cardId: cardId }),
            h(ApprovalDetails, { key: 'details', cardId: cardId }),
          ]),
          h(ApprovalActions, { key: 'actions' }),
        ]))
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：工具调用关联                                               */
    /* ------------------------------------------------------------------ */

    /**
     * `useChat` 关联层。
     *
     * 只有父组件确认 `useChat` 是函数时才挂载本组件，这样 hook 的调用次数在一个
     * 组件实例的生命周期里恒定（条件写在父级的元素选择上，不写在 hook 调用上）。
     * 两个选择器都只返回**原始值**，因此默认的 `Object.is` 比较足够稳定。
     */
    function ApprovalToolScope(props: any): any {
      const useChat: any = props.useChat
      const callId: string = typeof props.callId === 'string' ? props.callId : ''
      const nameSelector: any = React.useCallback(function (snapshot: any): string | undefined {
        return chatToolName(snapshot, callId)
      }, [callId])
      const argsSelector: any = React.useCallback(function (snapshot: any): string | undefined {
        return chatToolArgs(snapshot, callId)
      }, [callId])
      const name: any = useChat(nameSelector)
      const argsRaw: any = useChat(argsSelector)
      const facts: ApprovalToolFacts | null = React.useMemo(function (): ApprovalToolFacts | null {
        return toolFactsOf(name, argsRaw)
      }, [name, argsRaw])
      return props.children(facts)
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：同一 pending 的同步动作闸门                                */
    /*                                                                     */
    /* 增强卡片（`ApprovalSession`）与错误降级卡片（`ApprovalBoundary`）可能  */
    /* 先后操作**同一个**待答请求：增强卡片已经把取消送到宿主，随后渲染崩溃  */
    /* 切到降级卡片。两条路径各有一份 React 状态，只看自己的 phase 会重复取   */
    /* 消或放行应答，所以这里给同一个 pending 发一把同步锁，两边都先抢锁。    */
    /*                                                                     */
    /* 只以 pending 对象为 WeakMap 键：不保留任何 pending 内容，也不延长其     */
    /* 寿命；新 pending 自然得到新锁。                                       */
    /* ------------------------------------------------------------------ */

    /** 一把只允许一个持有者的同步闸门。 */
    function createActionGate(): any {
      const listeners: Array<() => void> = []
      let holder: string | null = null
      const notify = function (): void {
        for (const listener of listeners.slice()) {
          try {
            listener()
          } catch (cause) {
            // 订阅方出错不影响闸门本身。
          }
        }
      }
      return {
        /** 同步抢锁；已被占用（包括自己重复点击）时返回 `false`。 */
        hold(owner: string): boolean {
          if (holder !== null) return false
          holder = owner
          notify()
          return true
        },
        /** 只释放自己持有的锁。 */
        release(owner: string): void {
          if (holder !== owner) return
          holder = null
          notify()
        },
        /** 待答请求结算/撤回时，无论谁持有都释放。 */
        clear(): void {
          if (holder === null) return
          holder = null
          notify()
        },
        /** 当前持有者；空闲时为 `null`。 */
        holder(): string | null {
          return holder
        },
        /** 订阅闸门变化（升降级切换时状态展示要跟着变）。 */
        subscribe(listener: () => void): () => void {
          listeners.push(listener)
          return function (): void {
            const index = listeners.indexOf(listener)
            if (index >= 0) listeners.splice(index, 1)
          }
        },
      }
    }

    /** 同一个 pending 的全部入口共享一把闸门。 */
    const actionGates: any = new WeakMap()

    function actionGateOf(pending: any): any {
      if (pending === null || pending === undefined || typeof pending !== 'object') return createActionGate()
      let gate: any = actionGates.get(pending)
      if (gate === undefined) {
        gate = createActionGate()
        actionGates.set(pending, gate)
      }
      return gate
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：会话适配层（取 Host 上下文与本地结算状态）                  */
    /* ------------------------------------------------------------------ */

    /**
     * 一张待答审批的全部本地状态。
     *
     * 状态全部落在组件实例里（模块级不存任何 pending），并随 `pending.key` 复位；
     * `pending.result` 的落定会立刻禁用两个按钮。
     */
    function ApprovalSession(props: any): any {
      const pending: ApprovalPending = props.pending
      const t: ApprovalTranslate = props.t
      const callId: string = typeof pending.callId === 'string' && pending.callId !== '' ? pending.callId : ''
      const sessionId: string = typeof props.sessionId === 'string' ? props.sessionId : ''
      // 渲染期先探一次取消入口：没有能力时按钮保持禁用，但不影响允许/拒绝。
      const cancelTarget: ApprovalCancelTarget | null = cancelTargetOf(props.resolveCancel, sessionId)

      const [state, setState]: any = React.useState('idle')
      const [outcome, setOutcome]: any = React.useState(null)
      const [error, setError]: any = React.useState(null)
      const [host, setHost]: any = React.useState(null)
      const [hostStatus, setHostStatus]: any = React.useState(callId === '' ? 'idle' : 'loading')

      // 与降级卡片共享的同步闸门：崩溃切换后，已经发出的提交不会被再发一次。
      const gate: any = actionGateOf(pending)
      const alive: any = React.useRef(true)
      const chosen: any = React.useRef(null)
      const requestToken: any = React.useRef(0)
      // 异步结果只允许修改「发起时那张卡片、那个会话」；旧回调一律作废。
      const currentRequest: any = React.useRef({ pending: pending, sessionId: sessionId, token: 0 })
      currentRequest.current.pending = pending
      currentRequest.current.sessionId = sessionId

      // 挂载标志：卸载后不再 setState。
      React.useEffect(function (): any {
        alive.current = true
        return function (): void { alive.current = false }
      }, [])

      // 换一条 pending（key 变化）就复位本地状态并作废旧请求的异步结果。
      React.useEffect(function (): void {
        requestToken.current = requestToken.current + 1
        currentRequest.current.token = requestToken.current
        gate.release('session')
        chosen.current = null
        setState('idle')
        setOutcome(null)
        setError(null)
      }, [pending.key])

      // Host 审批上下文：只在同时有 callId 与会话标识时请求，任何失败都只降级为「无法获取策略详情」。
      React.useEffect(function (): any {
        let live: boolean = true
        // 查询必须带会话标识：Host 用它核对审批详情的会话归属，缺了就查不到。
        if (callId === '' || sessionId === '') {
          setHost(null)
          setHostStatus(callId === '' ? 'idle' : 'missing')
          return function (): void { live = false }
        }
        setHost(null)
        setHostStatus('loading')
        fetch(ROUTE + '/approval?callId=' + encodeURIComponent(callId)
          + '&sessionId=' + encodeURIComponent(sessionId)).then(normalizeResponse).then(function (result: HttpResponse): void {
          if (!live) return
          const body: any = result.body
          if (result.ok !== true || body === null || body === undefined || typeof body !== 'object' || body.ok !== true) {
            setHost(null)
            setHostStatus('error')
            return
          }
          if (body.found !== true) {
            setHost(null)
            setHostStatus('missing')
            return
          }
          setHost(hostFactsOf(body))
          setHostStatus('ready')
        }).catch(function (): void {
          if (!live) return
          setHost(null)
          setHostStatus('error')
        })
        return function (): void { live = false }
      }, [callId, sessionId, pending.key])

      // 结算 / 撤销：请求结束时立即禁用全部操作按钮，并把结果显示出来。
      React.useEffect(function (): any {
        let live: boolean = true
        const result: any = pending === null || pending === undefined ? undefined : pending.result
        if (result === null || result === undefined || typeof result.then !== 'function') {
          return function (): void { live = false }
        }
        result.then(function (value: any): void {
          // 原生 pending 已结算：闸门不再需要，降级卡片也据此解除占用。
          gate.clear()
          if (!live) return
          setState(function (previous: string): string {
            return previous === 'withdrawn' ? previous : 'settled'
          })
          setOutcome(function (previous: string | null): string | null {
            if (previous !== null && previous !== undefined) return previous
            return value === 'allowed-once' || value === 'rejected' ? value : null
          })
        }, function (): void {
          gate.clear()
          if (!live) return
          setState('withdrawn')
        })
        return function (): void { live = false }
      }, [pending])

      // 允许一次 / 拒绝：沿用原有应答路径，本地防重入 + answerable 闸门。
      const answer: (decision: string) => void = React.useCallback(function (decision: string): void {
        if (decision !== 'allowed-once' && decision !== 'rejected') return
        // 旧卡片（旧 pending / 旧会话）上的回调永远不能提交到新请求。
        if (currentRequest.current.pending !== pending || currentRequest.current.sessionId !== sessionId) return
        if (gate.holder() !== null) return
        if (state !== 'idle') return
        let canAnswer: boolean = false
        try {
          canAnswer = pending.answerable !== false
        } catch (cause) {
          canAnswer = false
        }
        if (canAnswer !== true) {
          setState('withdrawn')
          setError(t('approval.alreadySettled'))
          return
        }
        if (gate.hold('session') !== true) return
        chosen.current = decision
        setState('submitting')
        setOutcome(decision)
        setError(null)
        let settled: any
        try {
          settled = pending.answer(decision)
        } catch (cause) {
          gate.release('session')
          chosen.current = null
          setState('idle')
          setOutcome(null)
          setError(t('approval.answerFailed', { message: messageOf(cause) }))
          return
        }
        Promise.resolve(settled).then(function (): void {
          if (alive.current !== true) return
          setState('settled')
          setOutcome(chosen.current)
        }, function (cause: any): void {
          gate.release('session')
          if (alive.current !== true) return
          let stillAnswerable: boolean = false
          try {
            stillAnswerable = pending.answerable !== false
          } catch (inner) {
            stillAnswerable = false
          }
          // 只做提示，不重试：已结算时按钮直接停在不可用状态。
          setState(stillAnswerable === true ? 'idle' : 'withdrawn')
          setOutcome(stillAnswerable === true ? null : chosen.current)
          setError(t('approval.answerFailed', { message: messageOf(cause) }))
        })
      }, [pending, state, t])

      const cancelTurn: () => void = React.useCallback(function (): void {
        // 卸载后的旧卡片入口一律失效：不再对任何会话发出取消。
        if (alive.current !== true) return
        // 同步防重入：React 重渲染前的连续点击也必须只提交一次。
        if (currentRequest.current.pending !== pending || currentRequest.current.sessionId !== sessionId) return
        if (gate.holder() !== null) return
        if (state !== 'idle') return
        let canAnswer: boolean = false
        try {
          canAnswer = pending.answerable !== false
        } catch (cause) {
          canAnswer = false
        }
        if (canAnswer !== true) {
          setState('withdrawn')
          setError(t('approval.alreadySettled'))
          return
        }
        // 点击时重新核对当前会话绑定；渲染期解析到的入口不能跨会话复用，
        // 绑定被替换成另一个 SessionFace 时也不能把取消打到新会话上。
        const target: ApprovalCancelTarget | null = cancelTargetOf(props.resolveCancel, sessionId)
        if (target === null || (cancelTarget !== null && target.session !== cancelTarget.session)) {
          setError(t('approval.cancelUnavailable'))
          return
        }
        const token: number = requestToken.current
        const failCancel: (cause: any, fallback: string) => void = function (cause: any, fallback: string): void {
          // 失败即释放共享闸门（即使卡片已卸载，降级卡片也要能重试）。
          gate.release('session')
          if (alive.current !== true) return
          if (currentRequest.current.pending !== pending || currentRequest.current.sessionId !== sessionId) return
          if (currentRequest.current.token !== token) return
          let stillAnswerable: boolean = false
          try {
            stillAnswerable = pending.answerable !== false
          } catch (inner) {
            stillAnswerable = false
          }
          setState(stillAnswerable === true ? 'idle' : 'withdrawn')
          setOutcome(null)
          setError(t('approval.answerFailed', { message: fallback }))
        }
        if (gate.hold('session') !== true) return
        setState('submitting')
        setOutcome('cancelled')
        setError(null)
        let received: any
        try {
          received = target.cancel()
        } catch (cause) {
          failCancel(cause, messageOf(cause))
          return
        }
        Promise.resolve(received).then(function (value: any): void {
          if (alive.current !== true) return
          if (currentRequest.current.pending !== pending || currentRequest.current.sessionId !== sessionId) return
          if (currentRequest.current.token !== token) return
          if (value !== null && value !== undefined && typeof value === 'object' && value.ok === false) {
            const reason: string = cancelRefusalOf(value)
            failCancel(value, reason === '' ? t('approval.cancelRefused') : reason)
            return
          }
          // 宿主已接收：保持禁用，等待原生 pending 的结算或撤回驱动界面。
        }, function (cause: any): void {
          failCancel(cause, messageOf(cause))
        })
      }, [pending, state, t, sessionId, props.resolveCancel, cancelTarget])

      let answerable: boolean = false
      try {
        answerable = pending.answerable !== false
      } catch (cause) {
        answerable = false
      }

      const renderCard: (tool: ApprovalToolFacts | null) => any = function (tool: ApprovalToolFacts | null): any {
        const value: ApprovalContextValue = {
          pending: pending,
          key: pending.key,
          host: host,
          hostStatus: hostStatus,
          tool: tool,
          t: t,
          answer: answer,
          cancel: cancelTarget === null ? null : cancelTurn,
          state: state,
          outcome: outcome,
          error: error,
          answerable: answerable,
          blocked: gate.holder() !== null,
        }
        return h(ApprovalProvider, { value: value }, h(ApprovalCard, { key: pending.key }))
      }

      // `useChat` 是 session 座位的标准 prop；缺失时直接不关联工具调用。
      if (typeof props.useChat !== 'function') return renderCard(null)
      // 关联工具调用只是「更好看的命令预览」：这一层单独兜错，失败时退回没有预览的
      // 完整卡片，而不是整张卡片降级。（组件定义见下方「错误边界与降级卡片」一节。）
      return h(ApprovalToolBoundary, {
        fallback: function (): any { return renderCard(null) },
      }, h(ApprovalToolScope, {
        useChat: props.useChat,
        callId: callId,
        children: renderCard,
      }))
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：错误边界与降级卡片                                         */
    /* ------------------------------------------------------------------ */

    /** React 类组件构造器的形状；本文件拿不到 react 的类型，只能按运行时鸭子类型声明。 */
    const ComponentBase: new (props: any) => {
      props: any
      state: any
      setState(update: any, callback?: () => void): void
      forceUpdate(): void
      render(): any
    } = React.Component

    /**
     * 工具调用关联层的错误边界。
     *
     * 只吞「读 Chat 快照」这一段的异常：命令预览取不到就退回不带预览的完整卡片，
     * 策略详情、规则与两个动作都保持不变。
     */
    class ApprovalToolBoundary extends ComponentBase {
      constructor(props: any) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError(): any {
        return { failed: true }
      }

      componentDidCatch(error: any): void {
        try {
          console.error('[dsh-dev-policy] tool-call lookup failed:', error)
        } catch (cause) {
          // 控制台不可用时忽略。
        }
      }

      render(): any {
        if (this.state.failed === true) {
          try {
            return this.props.fallback()
          } catch (cause) {
            return null
          }
        }
        return this.props.children
      }
    }

    /**
     * 整张卡片的错误边界。
     *
     * chain 条目崩溃**不会**回退到原生审批（election 已选中、fallback 被
     * `display:none` 且 chain 不 abdicate），所以这里必须自带降级：一旦捕获异常就
     * 渲染最小可用卡片，而不是留一个空白 composer。
     */
    class ApprovalBoundary extends ComponentBase {
      /**
       * 是否仍然挂载：卸载后不再 setState。
       *
       * 初值取 `true`：如果子组件在首次挂载时崩溃，边界会直接进入降级态，
       * `componentDidMount` 未必先于降级卡片上的点击执行；卸载时再置回 `false`。
       */
      private mounted: boolean = true

      /** 与增强卡片共享的同步动作闸门：同一个 pending 只有一把锁。 */
      private gate: any = null

      /** 最近一次渲染解析到的原生会话；点击时用来拒绝已被替换的绑定。 */
      private cancelFace: any = null

      /** 闸门变化订阅的退订函数。 */
      private unsubscribeGate: any = null

      constructor(props: any) {
        super(props)
        this.state = { failed: false, phase: 'idle', outcome: null, error: null, blocked: false }
        this.mounted = true
        this.gate = actionGateOf(props === null || props === undefined ? undefined : props.pending)
        this.cancelFace = null
        this.unsubscribeGate = null
        this.handleAnswer = this.handleAnswer.bind(this)
        this.handleCancel = this.handleCancel.bind(this)
      }

      /** React 错误边界协议：渲染期异常直接切到降级卡片。 */
      static getDerivedStateFromError(): any {
        return { failed: true }
      }

      componentDidMount(): void {
        this.mounted = true
        // 增强卡片可能正持有闸门：降级卡片要跟着显示「提交中」并禁用动作。
        const self: any = this
        try {
          this.unsubscribeGate = this.gate.subscribe(function (): void {
            if (self.mounted !== true) return
            self.setState({ blocked: self.gate.holder() !== null })
          })
        } catch (cause) {
          this.unsubscribeGate = null
        }
        this.setState({ blocked: this.gate.holder() !== null })
        this.watchResult()
      }

      componentWillUnmount(): void {
        this.mounted = false
        try {
          if (typeof this.unsubscribeGate === 'function') this.unsubscribeGate()
        } catch (cause) {
          // 退订失败不影响卸载。
        }
        this.unsubscribeGate = null
      }

      /** 换了一条 pending 就换锁并重新订阅闸门变化。 */
      componentDidUpdate(previousProps: any): void {
        const previous: any = previousProps === null || previousProps === undefined ? undefined : previousProps.pending
        const next: any = this.props === null || this.props === undefined ? undefined : this.props.pending
        if (previous === next) return
        try {
          if (typeof this.unsubscribeGate === 'function') this.unsubscribeGate()
        } catch (cause) {
          // 退订失败继续换锁。
        }
        this.unsubscribeGate = null
        this.gate = actionGateOf(next)
        const self: any = this
        try {
          this.unsubscribeGate = this.gate.subscribe(function (): void {
            if (self.mounted !== true) return
            self.setState({ blocked: self.gate.holder() !== null })
          })
        } catch (cause) {
          this.unsubscribeGate = null
        }
        this.setState({ blocked: this.gate.holder() !== null })
      }

      /** 只记一条控制台错误；日志失败不影响降级渲染。 */
      componentDidCatch(error: any): void {
        try {
          console.error('[dsh-dev-policy] approval card crashed:', error)
        } catch (cause) {
          // 控制台不可用时忽略。
        }
      }

      /** 订阅 `pending.result`：撤销或他处结算时，降级卡片也要立刻禁用按钮。 */
      watchResult(): void {
        try {
          const pending: any = this.props.pending
          if (pending === null || pending === undefined) return
          const result: any = pending.result
          if (result === null || result === undefined || typeof result.then !== 'function') return
          const self: any = this
          result.then(function (value: any): void {
            // 原生 pending 已结算/撤回：释放共享闸门。
            self.gate.clear()
            if (self.mounted !== true) return
            const current: any = self.state.outcome
            self.setState({
              phase: 'settled',
              outcome: current !== null && current !== undefined
                ? current
                : (value === 'allowed-once' || value === 'rejected' ? value : null),
            })
          }, function (): void {
            self.gate.clear()
            if (self.mounted !== true) return
            self.setState({ phase: 'withdrawn' })
          })
        } catch (cause) {
          // 订阅失败不影响手动操作。
        }
      }

      /** 降级卡片上的两个动作：直接调 `pending.answer`，自己防重入。 */
      handleAnswer(decision: string): void {
        try {
          if (decision !== 'allowed-once' && decision !== 'rejected') return
          if (this.gate.holder() !== null || this.state.phase !== 'idle') return
          const pending: any = this.props.pending
          if (pending === null || pending === undefined || typeof pending.answer !== 'function') return
          if (pending.answerable === false) {
            this.setState({ phase: 'withdrawn', error: this.props.t('approval.alreadySettled') })
            return
          }
          if (this.gate.hold('fallback') !== true) return
          this.setState({ phase: 'submitting', outcome: decision, error: null })
          let settled: any
          try {
            settled = pending.answer(decision)
          } catch (cause) {
            this.gate.release('fallback')
            this.setState({
              phase: 'idle',
              outcome: null,
              error: this.props.t('approval.answerFailed', { message: messageOf(cause) }),
            })
            return
          }
          const self: any = this
          Promise.resolve(settled).then(function (): void {
            if (self.mounted !== true) return
            self.setState({ phase: 'settled' })
          }, function (cause: any): void {
            if (self.mounted !== true) return
            // 与增强卡片同一条规则：只提示、不重试；已经结算就停在撤销态。
            let stillAnswerable: boolean = false
            try {
              stillAnswerable = pending.answerable !== false
            } catch (inner) {
              stillAnswerable = false
            }
            self.gate.release('fallback')
            self.setState({
              phase: stillAnswerable === true ? 'idle' : 'withdrawn',
              outcome: stillAnswerable === true ? null : decision,
              error: self.props.t('approval.answerFailed', { message: messageOf(cause) }),
            })
          })
        } catch (cause) {
          // 降级路径绝不把异常抛给渲染期。
        }
      }

      /** 降级卡片上的「取消当前回合」：只走原生 `SessionFace.cancel()`。 */
      handleCancel(): void {
        try {
          // 卸载后的旧卡片入口一律失效。
          if (this.mounted !== true) return
          if (this.gate.holder() !== null || this.state.phase !== 'idle') return
          const pending: any = this.props.pending
          if (pending === null || pending === undefined) return
          if (pending.answerable === false) {
            this.setState({ phase: 'withdrawn', error: this.props.t('approval.alreadySettled') })
            return
          }
          const sessionId: string = typeof this.props.sessionId === 'string' ? this.props.sessionId : ''
          const target: ApprovalCancelTarget | null = cancelTargetOf(this.props.resolveCancel, sessionId)
          // 渲染期绑定的 SessionFace 已被替换时，旧卡片不能向新绑定取消。
          if (target === null || (this.cancelFace !== null && target.session !== this.cancelFace)) {
            this.setState({ error: this.props.t('approval.cancelUnavailable') })
            return
          }
          const self: any = this
          const failCancel: (cause: any, fallback: string) => void = function (cause: any, fallback: string): void {
            // 失败即释放共享闸门（降级卡片可以重试）。
            self.gate.release('fallback')
            if (self.mounted !== true) return
            if (self.props.pending !== pending || self.props.sessionId !== sessionId) return
            let stillAnswerable: boolean = false
            try {
              stillAnswerable = pending.answerable !== false
            } catch (inner) {
              stillAnswerable = false
            }
            self.setState({
              phase: stillAnswerable === true ? 'idle' : 'withdrawn',
              outcome: null,
              error: self.props.t('approval.answerFailed', { message: fallback }),
            })
          }
          if (this.gate.hold('fallback') !== true) return
          this.setState({ phase: 'submitting', outcome: 'cancelled', error: null })
          let received: any
          try {
            received = target.cancel()
          } catch (cause) {
            failCancel(cause, messageOf(cause))
            return
          }
          Promise.resolve(received).then(function (value: any): void {
            if (self.mounted !== true) return
            if (self.props.pending !== pending || self.props.sessionId !== sessionId) return
            if (value !== null && value !== undefined && typeof value === 'object' && value.ok === false) {
              const reason: string = cancelRefusalOf(value)
              failCancel(value, reason === '' ? self.props.t('approval.cancelRefused') : reason)
              return
            }
            // 宿主已接收：保持禁用，等待原生 pending 撤回或结算。
          }, function (cause: any): void {
            failCancel(cause, messageOf(cause))
          })
        } catch (cause) {
          // 降级路径绝不把异常抛给渲染期。
        }
      }

      render(): any {
        if (this.state.failed === true) {
          try {
            const sessionId: string = typeof this.props.sessionId === 'string' ? this.props.sessionId : ''
            const target: ApprovalCancelTarget | null = cancelTargetOf(this.props.resolveCancel, sessionId)
            // 记住本次渲染绑定的原生会话；点击时比对，拒绝已被替换的绑定。
            this.cancelFace = target === null ? null : target.session
            const cancelAvailable: boolean = target !== null
            // 共享闸门被增强卡片占着时，降级卡片同样保持「提交中」并禁用全部动作。
            const phase: string = this.gate.holder() !== null && this.state.phase === 'idle'
              ? 'submitting'
              : this.state.phase
            return h(ApprovalFallbackCard, {
              pending: this.props.pending,
              t: this.props.t,
              phase: phase,
              outcome: this.state.outcome,
              error: this.state.error,
              cancelAvailable: cancelAvailable,
              onAnswer: this.handleAnswer,
              onCancel: this.handleCancel,
            })
          } catch (cause) {
            return h('div', { role: 'alert' }, '审批界面不可用')
          }
        }
        return this.props.children
      }
    }

    /**
     * 降级卡片：一行说明 + 允许一次/拒绝/取消当前回合。
     *
     * 纯函数组件、只用内联样式与原始组件，不依赖卡片样式表、不读上下文、不抛错。
     */
    function ApprovalFallbackCard(props: any): any {
      const bound: any = props.t
      const t: ApprovalTranslate = typeof bound === 'function'
        ? bound as ApprovalTranslate
        : function (key: string): string { return key }
      const pending: any = props.pending
      let answerable: boolean = false
      try {
        answerable = pending !== null && pending !== undefined && pending.answerable !== false
      } catch (cause) {
        answerable = false
      }
      const phase: string = typeof props.phase === 'string' ? props.phase : 'idle'
      const disabled: boolean = answerable !== true || phase !== 'idle'
      let status: string
      if (phase === 'submitting') {
        status = props.outcome === 'cancelled' ? t('approval.cancelling') : t('approval.submitting')
      }
      else if (phase === 'settled') status = outcomeLabelOf(props.outcome === undefined ? null : props.outcome, t)
      else if (phase === 'withdrawn') status = t('approval.withdrawn')
      else status = t('approval.waiting')
      const onAnswer: any = typeof props.onAnswer === 'function' ? props.onAnswer : function (): void {}
      const onCancel: any = typeof props.onCancel === 'function' ? props.onCancel : function (): void {}
      const cancelDisabled: boolean = disabled === true || props.cancelAvailable !== true
      const cardStyle: any = {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 16,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 'var(--dsw-radius-lg)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: '20px',
      }
      const secondaryStyle: any = {
        height: 32,
        padding: '0 14px',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'inherit',
        fontSize: 13,
        cursor: disabled === true ? 'not-allowed' : 'pointer',
        opacity: disabled === true ? 0.5 : 1,
      }
      const primaryStyle: any = {
        height: 32,
        padding: '0 14px',
        border: '1px solid transparent',
        borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        fontFamily: 'inherit',
        fontSize: 13,
        fontWeight: 500,
        cursor: disabled === true ? 'not-allowed' : 'pointer',
        opacity: disabled === true ? 0.5 : 1,
      }
      return h('div', { className: 'dshdp-root' }, h('div', { className: 'dshdp-card dshdp-fallback', style: cardStyle }, [
        h('p', { key: 'note', className: 'dshdp-fallbacknote', style: { margin: 0 } }, t('approval.degraded')),
        h('p', { key: 'status', className: 'dshdp-notice', style: { margin: 0 } }, status),
        props.error === null || props.error === undefined
          ? null
          : h('p', {
            key: 'error',
            className: 'dshdp-empty',
            style: { margin: 0, color: 'var(--dsw-alias-state-error-primary)' },
          }, String(props.error)),
        h('div', {
          key: 'actions',
          className: 'dshdp-actions',
          style: {
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
            borderTop: '1px solid var(--dsw-alias-border-l1)',
            paddingTop: 8,
          },
        }, [
          h('button', {
            key: 'cancel',
            type: 'button',
            className: 'dshdp-btn dshdp-btn-secondary',
            style: cancelDisabled === true
              ? Object.assign({}, secondaryStyle, { cursor: 'not-allowed', opacity: 0.5 })
              : secondaryStyle,
            disabled: cancelDisabled === true,
            onClick: function (): void { onCancel() },
          }, t('approval.cancelTurn')),
          h('button', {
            key: 'reject',
            type: 'button',
            className: 'dshdp-btn dshdp-btn-secondary',
            style: secondaryStyle,
            disabled: disabled === true,
            onClick: function (): void { onAnswer('rejected') },
          }, t('approval.reject')),
          h('button', {
            key: 'allow',
            type: 'button',
            className: 'dshdp-btn dshdp-btn-primary',
            style: primaryStyle,
            disabled: disabled === true,
            onClick: function (): void { onAnswer('allowed-once') },
          }, t('approval.allowOnce')),
        ]),
      ]))
    }

    /* ------------------------------------------------------------------ */
    /* 审批卡片：chain 座位组件                                             */
    /* ------------------------------------------------------------------ */

    /**
     * `conversation.composer` chain 的座位组件。
     *
     * 只有在 `select` 已经选中本条目时才会挂载；正常路径渲染增强卡片，任何崩溃由
     * `ApprovalBoundary` 收敛成降级卡片。`key` 用 `pending.key`，让每条审批各自
     * 拥有一份干净的本地状态。
     */
    function ApprovalComposer(props: any): any {
      const pending: ApprovalPending | null = matchedPendingOf(props)
      if (pending === null) return null
      const t: ApprovalTranslate = cardTranslator(props === null || props === undefined ? undefined : props.t)
      const sessionId: string = props !== null && props !== undefined && typeof props.sessionId === 'string'
        ? props.sessionId
        : ''
      const resolveCancel: any = props === null || props === undefined ? undefined : props.resolveCancel
      return h(ApprovalBoundary, {
        key: pending.key,
        pending: pending,
        t: t,
        sessionId: sessionId,
        resolveCancel: resolveCancel,
      }, h(ApprovalSession, {
        pending: pending,
        t: t,
        sessionId: sessionId,
        resolveCancel: resolveCancel,
        useChat: props === null || props === undefined ? undefined : props.useChat,
      }))
    }

    /** 注册时使用的名字（与 `ApprovalComposer` 是同一个组件）。 */
    const DevPolicyApprovalComposer: any = ApprovalComposer

    /* ------------------------------------------------------------------ */
    /* Cordis 插件                                                         */
    /* ------------------------------------------------------------------ */

    return {
      name: 'dsh-dev-policy',
      inject: ['slots', 'locale'],
      apply(ctx: any): void {
        ctx.effect(function (): any {
          return ctx.locale.register(NS, dicts)
        }, 'dsh-dev-policy: 字典')

        const t: Translator = bindTranslator(ctx)

        /**
         * 注册一个设置座位。`ctx.slots.inject` 只在目标 slot 声明存在时才执行回调，
         * 因此座位不存在时它只是不触发；这里不做任何主动探测，也绝不抛错。
         * 两个座位共用同一个组件：`settings.section` 与 `settings.plugins.tab`。
         */
        const registerSettings = function (slot: string, order: number): (() => void) {
          const slots: any = ctx.slots
          if (slots === null || slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
            return function (): void {}
          }
          return slots.inject(slot, function (): () => void {
            return slots.register({
              name: slot,
              id: 'dev-policy',
              order: order,
              label: function (): string {
                return t('nav')
              },
              inject: function (): any {
                return { t: t }
              },
            }, DevPolicySettings)
          })
        }

        ctx.effect(function (): () => void {
          return registerSettings('settings.section', 120)
        }, 'dsh-dev-policy: 设置分区')

        ctx.effect(function (): () => void {
          return registerSettings('settings.plugins.tab', 50)
        }, 'dsh-dev-policy: 插件页')

        /**
         * 审批卡片：样式 + `conversation.composer` chain 接管。
         *
         * chain 的语义（`scoped-slots.tsx:1451-1479`）：按 `priority` **升序**逐个调用
         * 纯同步 `select(owner)`，第一个返回值 `!== null` 的条目当选。判据是
         * `matched !== null`，所以 `select` 只能有两个出口：命中的 pending，或**显式**
         * `return null`（弃权、交给原生审批）。绝不能出现隐式 `undefined`。
         *
         * 原生审批注册在同座位的 `priority: 1`，因此这里用 `priority: 0` 抢先；出厂
         * 还有 `-10`（subagent）与 `-1`（CUA），它们照旧优先，不是本插件要抢的范围。
         */
        ctx.effect(function (): () => void {
          return installApprovalStyle()
        }, 'dsh-dev-policy: 审批卡片样式')

        const judgePermission: (owner: any) => boolean = createPermissionJudge(ctx)
        const takeOver: (owner: any) => ApprovalPending | null = createTakeOver(judgePermission)
        const resolveCancel: ApprovalCancelResolver = createCancelResolver(ctx)

        ctx.effect(function (): () => void {
          const slots: any = ctx.slots
          if (slots === null || slots === undefined
            || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
            return function (): void {}
          }
          return slots.inject('conversation.composer', function (): () => void {
            return slots.register({
              name: 'conversation.composer',
              priority: 0,
              locale: NS,
              select: function (owner: any): any {
                // 两个出口：命中的 pending，或显式 null（`undefined` 也会当选，绝不能漏）。
                try {
                  const pending: ApprovalPending | null = takeOver(owner)
                  if (pending === null) return null
                  return pending
                } catch (cause) {
                  // select 抛错会被 renderer 当作弃权，但这里自己先收敛，绝不冒泡。
                  return null
                }
              },
              inject: function (): any {
                return { resolveCancel: resolveCancel }
              },
            }, DevPolicyApprovalComposer)
          })
        }, 'dsh-dev-policy: 审批卡片接管')
      },
    }
  },
})
