/**
 * 把原始工具调用转换成策略引擎需要的事实。
 *
 * 两个入口：
 *   - `analyseExecCommand`：处理 `dev_exec` 与原始 shell 工具
 *   - `analyseFsCall`：处理宿主自带的文件工具
 *
 * 每个适配器都刻意保守：识别不了的参数形式一律报成未知操作（由预设映射到 `ask`），
 * 绝不猜测成某个被放行的操作。
 */

import { existsSync, statSync } from 'node:fs'

import {
  OPERATION,
  TOOL_KIND,
  normaliseExecutable,
  type Analysis,
  type Operation,
  type ToolKind,
} from '../core/contracts.js'
import { analyseShellCommand } from '../parser/powershell.js'
import { describePath, isWithin, physicalPathSync, resolveTarget } from '../security/paths.js'
import { resolveExecutableIdentity } from '../security/executables.js'

/** 会执行编译器或构建系统的程序；包装器适配器用它来决定内部的分类。 */
const BUILD_PROGRAMS = new Set([
  'cargo', 'rustc', 'cmake', 'ninja', 'msbuild', 'dotnet', 'make', 'nmake',
  'npm', 'pnpm', 'yarn', 'cl', 'gcc', 'g++', 'clang', 'clang++', 'go', 'mvn', 'gradle', 'bazel',
])

/**
 * 分析一个工具调用时可以传入的选项。
 *
 * `isDirectory` 与 `exists` 是宿主可选注入的判断函数；省略时分别落到
 * `defaultIsDirectory` 与 `defaultExists`。
 */
export interface AnalyseOptions {
  /** 可信部署配置的额外程序安装根；不使用工作区信任代替程序信任。 */
  trustedToolRoots?: readonly string[]
  /** 会话工作区根目录，用于解析目标路径并判断是否越界。 */
  workspaceRoot: string
  /** 可选的目录判断函数。 */
  isDirectory?: (path: string) => boolean
  /** 可选的存在性判断函数。 */
  exists?: (path: string) => boolean
}

/** 从 shell 解析结果里取出的一条简单命令。 */
export interface Statement {
  /** 第一个词：已去掉引号，未做路径归一化。 */
  program: string | null
  /** 其余参数：已去掉引号。 */
  args: string[]
  /** 该语句的原始文本。 */
  raw: string
}

/** 一个适配器给出的分类结果。 */
export interface AdapterOutcome {
  /** 适配器识别出的子命令，识别不出时是 `null`。 */
  subcommand: string | null
  /** 这条命令对应的操作；多条时由引擎挑选最严格的一条。 */
  operations: Operation[]
  /** 命令里直接写出的目标，尚未解析成绝对路径。 */
  targets: string[]
  /** 该操作是否会访问网络。 */
  requiresNetwork: boolean
  /** 给用户/模型看的非致命提醒。 */
  warnings: string[]
}

/** 分析选项加上 `git -C` 指定的基准目录。 */
interface ScopedOptions extends AnalyseOptions {
  /** 解析目标路径时替换工作区根目录的基准目录。 */
  baseDir?: string
}

/** 适配器的输入：程序名、参数，以及本次分析的选项。 */
interface AdapterInput {
  /** 归一化后的程序名。 */
  program: string
  /** 该语句的参数。 */
  args: string[]
  /** 本次分析的选项，可能带着 `baseDir`。 */
  options: ScopedOptions
}

/** 适配器函数的形状。 */
type AdapterFn = (input: AdapterInput) => AdapterOutcome

/** `result` 的入参：适配器只描述自己识别到的部分即可。 */
interface OutcomeInput {
  /** 识别出的子命令。 */
  subcommand?: string | null
  /** 分类出的操作。 */
  operations?: Operation[]
  /** 命令里直接写出的目标。 */
  targets?: string[]
  /** 是否访问网络。 */
  requiresNetwork?: boolean
  /** 非致命提醒。 */
  warnings?: string[]
}

/** `baseUnit` 生成的一条语句单元。 */
interface Unit {
  /** 归一化后的程序名。 */
  executable: string | null
  /** 适配器识别出的子命令。 */
  subcommand: string | null
  /** 这条语句涉及的操作。 */
  operations: Operation[]
  /** 解析出的绝对目标路径。 */
  targets: string[]
  /** 无法安全解析的目标（ADS、尾随点/空格、设备路径等）。 */
  rejectedPaths: string[]
  /** 全部目标都在工作区内。 */
  pathsWithinWorkspace: boolean
  /** 这条语句本身是否解析成功。 */
  parseOk: boolean
  /** 是否包含变量或生成的文本。 */
  dynamic: boolean
  /** 是否由多条语句、管道或重定向组成。 */
  compound: boolean
  /** 是否访问网络。 */
  requiresNetwork: boolean
  /** 是否写入受管环境变量。 */
  modifiesEnvironment: boolean
  /** 是否重新进入了 shell 或解释器。 */
  invokesShell: boolean
  /** 面向用户/模型的提醒。 */
  warnings: string[]
}

/** `aggregate` 的入参：可选的汇总字段，加上逐语句单元。 */
interface AggregateInput extends Partial<Unit> {
  /** 工具粗分类。 */
  toolKind?: ToolKind
  /** 解析错误码，保持英文原样。 */
  parseErrors?: string[]
  /** 逐语句单元。 */
  units: Unit[]
}

/** `aggregate` 的返回：契约里的 `Analysis` 再加上引擎要用的逐语句明细。 */
interface AggregatedAnalysis extends Analysis {
  /** 逐语句单元，引擎按它做逐条匹配。 */
  units: Unit[]
  /** 是否重新进入了 shell 或解释器。 */
  invokesShell: boolean
}

/** 补丁里声明过的目标与动作。 */
interface PatchTargets {
  /** 是否成功定位到目标。 */
  ok: boolean
  /** 补丁涉及的目标路径。 */
  targets: string[]
  /** 补丁里有删除文件。 */
  hasDelete: boolean
  /** 补丁里有移动文件。 */
  hasMove: boolean
}

/** 判断补丁是否删除/移动时用到的标记。 */
interface PatchFlags {
  /** 补丁里有删除文件。 */
  patchDeletes?: boolean
  /** 补丁里有移动文件。 */
  patchMoves?: boolean
}

/** 一次 shell 解析的结果，直接取解析器自身的返回类型。 */
type ParsedShell = ReturnType<typeof analyseShellCommand>

/**
 * 补齐选项里的默认注入函数。
 *
 * 显式构造而不是展开 `...options`：展开会把未传的可选字段写成 `undefined`，
 * 既破坏类型也让默认值失效；实际调用方只会传 `workspaceRoot` 与 `baseDir`。
 */
function withDefaultHelpers(options: ScopedOptions): ScopedOptions {
  const resolved: ScopedOptions = {
    workspaceRoot: options.workspaceRoot ?? '',
    isDirectory: options.isDirectory ?? defaultIsDirectory,
    exists: options.exists ?? defaultExists,
  }
  if (options.baseDir !== undefined) resolved.baseDir = options.baseDir
  return resolved
}

/**
 * 把 `& 'C:\...\cmake.exe' ...` 这种静态调用运算符还原成普通命令。
 *
 * 只有同时满足以下条件才还原：运算符是 `&`、目标是无变量/插值的绝对
 * `.exe/.com` 路径、其余参数也没有变量或子表达式。其它调用运算符保持原样。
 */
function normalizeLiteralCallOperators(parsed: ParsedShell): ParsedShell {
  const statements = parsed.statements ?? []
  let normalized = 0
  let unresolved = 0
  const normalizedStatements = statements.map((statement) => {
    if (statement.program !== null) return statement
    const raw = statement.raw.trimStart()
    const target = statement.args[0] ?? ''
    const absolute = describePath(target).absolute
    const native = /\.(exe|com)$/i.test(target)
    const literal = target !== '' && !/[$`(){};|&<>]/.test(target)
      && statement.args.slice(1).every((arg) => !/[$`(){};|&<>]/.test(arg))
    if (raw.startsWith('&') && absolute && native && literal) {
      normalized += 1
      return { ...statement, program: target, args: statement.args.slice(1) }
    }
    if (statement.program === null && raw.startsWith('&')) unresolved += 1
    return statement
  })
  if (normalized === 0 || unresolved > 0) return parsed

  const residualErrors = (parsed.parseErrors ?? []).filter((code) => code !== 'call-operator')
  const dynamicCodes = new Set(['variable', 'parenthesis', 'expression', 'script-block', 'subexpression'])
  return {
    ...parsed,
    statements: normalizedStatements,
    parseOk: residualErrors.length === 0 ? true : parsed.parseOk !== false,
    parseErrors: residualErrors,
    dynamic: parsed.dynamic === true && residualErrors.some((code) => dynamicCodes.has(String(code))),
    warnings: (parsed.warnings ?? []).filter((warning) => !warning.includes('调用运算符')),
  }
}

/**
 * 分析一条 `dev_exec`（或原始 shell）命令字符串。
 *
 * @param command 待分析的命令文本
 * @param options 工作区根目录与可选的注入函数
 */
export function analyseExecCommand(command: string, options: AnalyseOptions): Analysis {
  const settings = withDefaultHelpers(options)
  const rawParsed: ParsedShell = typeof command === 'string'
    ? analyseShellCommand(command)
    : { parseOk: false, compound: false, dynamic: false, statements: [], parseErrors: ['not-a-string'], warnings: [], modifiesEnvironment: false, invokesShell: false }
  const parsed = normalizeLiteralCallOperators(rawParsed)

  const units: Unit[] = []
  for (const statement of parsed.statements ?? []) {
    units.push(analyseStatement(statement, parsed, settings))
  }

  const warnings = [...(parsed.warnings ?? [])]
  if (parsed.dynamic) warnings.push('命令里使用了变量或生成的文本，因此只能给出保守判定。')
  if (parsed.invokesShell) warnings.push('命令启动了另一个 shell，或执行了生成的文本。')

  const analysis = aggregate({
    toolKind: TOOL_KIND.EXEC,
    units,
    parseOk: parsed.parseOk !== false && units.length > 0,
    parseErrors: parsed.parseErrors ?? [],
    warnings,
    compound: parsed.compound === true || units.length > 1,
    dynamic: parsed.dynamic === true,
    modifiesEnvironment: parsed.modifiesEnvironment === true,
    invokesShell: parsed.invokesShell === true,
    executable: units[0]?.executable ?? null,
    subcommand: units[0]?.subcommand ?? null,
  })
  return { ...analysis, safeReadOnly: isSafeReadOnlyPowerShell(parsed), executables: parsed.statements.map((statement) => {
    const identity = resolveExecutableIdentity(statement.program ?? '', options.trustedToolRoots, options.workspaceRoot)
    // 宿主 shell 使用 -NoProfile -NonInteractive；单个静态内置命令没有被函数或
    // 别名覆盖的入口。若 PATH 中真的存在同名原生文件，保留真实身份判定。
    if (identity.path === null
        && parsed.invokesShell !== true
        && isPowerShellBuiltInProgram(statement.program)) {
      return { ...identity, trusted: true }
    }
    return identity
  }) }
}

/**
 * 从没有专用适配器的命令参数里保守地收集绝对路径。
 *
 * 只认完全限定的盘符/UNC 路径，不猜测相对路径或选项值；上限 16 个，避免异常长命令
 * 放大路径检查。这些目标只用于硬边界（凭据、系统、越界写入）判断，不会让命令自动
 * 变成可放行的具体操作。
 */
function absolutePathArguments(args: string[]): string[] {
  const targets: string[] = []
  for (const arg of args) {
    if (typeof arg !== 'string' || arg === '' || isOption(arg)) continue
    if (!/^[A-Za-z]:[\\/]/.test(arg) && !arg.startsWith('\\\\')) continue
    targets.push(arg)
    if (targets.length >= 16) break
  }
  return targets
}

/** 只用来询问工具自身信息的参数。 */
const INFO_FLAGS = new Set(['--version', '-v', '-version', '--help', '-h', '-help', '/?', '-?'])

/**
 * 分析一条简单语句。
 *
 * @param statement 解析器切出来的一条命令
 * @param parsed 整条命令的解析结果，用来继承 `parseOk`
 * @param options 本次分析的选项
 */
function analyseStatement(statement: Statement, parsed: ParsedShell, options: ScopedOptions): Unit {
  const program = normaliseExecutable(statement.program)
  if (!program) {
    return baseUnit({ operations: [OPERATION.UNKNOWN], parseOk: false })
  }
  const args: string[] = Array.isArray(statement.args) ? statement.args : []

  // `<tool> --version` / `<tool> --help` 只是报告自身信息，因此归类和其它只读操作一样，
  // 而不是落进“未知”分支。
  if (args.length > 0 && args.every((arg) => INFO_FLAGS.has(String(arg).toLowerCase()))) {
    return baseUnit({
      executable: program,
      subcommand: null,
      operations: [OPERATION.TOOL_INFO],
      parseOk: parsed.parseOk !== false,
    })
  }

  const adapter: AdapterFn | undefined = ADAPTERS[program]
  const adapted: AdapterOutcome = adapter
    ? adapter({ program, args, options })
    : {
        subcommand: firstBareWord(args),
        operations: [OPERATION.UNKNOWN],
        // 没有专用适配器的程序（Get-Content、type、copy、robocopy 等）不认识参数语义，
        // 但绝对路径参数仍然可以被当作读取/写入目标做凭据与越界检查。这不会把命令
        // 自动归类成可放行操作，只会让“字面量凭据路径”进入硬边界。
        targets: absolutePathArguments(args),
        requiresNetwork: false,
        warnings: [],
      }

  const resolved = resolveTargets(adapted.targets, options)
  return baseUnit({
    executable: program,
    subcommand: adapted.subcommand ?? null,
    operations: dedupe(adapted.operations?.length ? adapted.operations : [OPERATION.UNKNOWN]),
    targets: resolved.targets,
    rejectedPaths: resolved.rejected,
    pathsWithinWorkspace: resolved.within,
    requiresNetwork: adapted.requiresNetwork === true,
    warnings: adapted.warnings ?? [],
    parseOk: parsed.parseOk !== false,
  })
}

/**
 * 造一条带全部默认字段的语句单元，再用传入的字段覆盖。
 *
 * @param values 需要覆盖的字段
 */
function baseUnit(values: Partial<Unit> = {}): Unit {
  const unit: Unit = {
    executable: null,
    subcommand: null,
    operations: [OPERATION.UNKNOWN],
    targets: [],
    rejectedPaths: [],
    pathsWithinWorkspace: true,
    parseOk: true,
    dynamic: false,
    compound: false,
    requiresNetwork: false,
    modifiesEnvironment: false,
    invokesShell: false,
    warnings: [],
    ...values,
  }
  return unit
}

/* ------------------------------------------------------------------ */
/* 命令适配器                                                         */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* PowerShell 只读内置命令                                             */
/* ------------------------------------------------------------------ */

/** 读取文件内容或元数据的 PowerShell 内置命令/别名。 */
const POWERSHELL_READ_PROGRAMS: ReadonlySet<string> = new Set([
  'get-content', 'gc', 'cat', 'type',
  'get-item', 'gi',
  'get-itemproperty', 'gp',
  'get-filehash',
  'test-path',
  'resolve-path',
])

/** 搜索文件内容或目录的 PowerShell 内置命令/别名。 */
const POWERSHELL_SEARCH_PROGRAMS: ReadonlySet<string> = new Set([
  'select-string', 'sls',
  'get-childitem', 'gci', 'ls', 'dir',
])

/** 只读管道聚合/输出命令；它们只操作内存中的对象。 */
const POWERSHELL_PIPELINE_PROGRAMS: ReadonlySet<string> = new Set([
  'select-object', 'select', 'write-output', 'write', 'echo',
  'get-location', 'gl', 'pwd', 'foreach-object', '%',
  'where-object', '?', 'sort-object', 'sort', 'measure-object', 'measure',
  'group-object', 'group', 'format-table', 'ft', 'format-list', 'fl',
  'format-wide', 'out-string', 'ost', 'get-command', 'gcm', 'get-help', 'help', 'man',
  'get-member', 'gm', 'get-process', 'gps', 'get-service', 'gsv', 'get-date', 'date',
  'split-path', 'join-path', 'convert-path', 'get-host', 'get-culture',
  'get-uiculture', 'get-timezone', 'write-host', 'out-host', 'compare-object',
  'compare', 'diff', 'get-unique',
])

/** `Where-Object` 允许出现的比较/逻辑运算符。 */
const SAFE_WHERE_OPERATORS: ReadonlySet<string> = new Set([
  '-eq', '-ne', '-like', '-notlike', '-match', '-notmatch', '-gt', '-ge', '-lt', '-le',
  '-contains', '-notcontains', '-in', '-notin', '-and', '-or', '-not', '!',
])

/** `Where-Object` 表达式中允许出现的只读命令。 */
const SAFE_WHERE_COMMANDS: ReadonlySet<string> = new Set(['get-date', 'get-location'])

/** 允许出现在 Where-Object 表达式里的只读日期方法。 */
const SAFE_WHERE_DATE_METHODS: ReadonlySet<string> = new Set([
  'adddays', 'addhours', 'addminutes', 'addmonths', 'addyears',
])

/** 只读表达式中的允许属性；用于 `ForEach-Object` 的窄白名单。 */
const SAFE_FOREACH_PROPERTIES: ReadonlySet<string> = new Set([
  'fullname', 'name', 'basename', 'extension', 'directory', 'directoryname', 'path',
  'psiscontainer', 'length', 'lastwritetime', 'creationtime', 'mode', 'attributes',
])

/** 只读表达式中的允许方法；刻意排除 Delete/MoveTo/Open 等会改文件的方法。 */
const SAFE_FOREACH_METHODS: ReadonlySet<string> = new Set([
  'replace', 'trim', 'trimstart', 'trimend', 'tolower', 'toupper', 'substring',
  'split', 'join', 'tostring', 'padleft', 'padright',
])

/** 只读 `ForEach-Object` 表达式里允许出现的命令。 */
const SAFE_FOREACH_COMMANDS: ReadonlySet<string> = new Set(['get-location'])

/** 判断程序名是否是受支持的 PowerShell 只读内置命令或别名。 */
export function isPowerShellBuiltInProgram(program: string | null | undefined): boolean {
  if (typeof program !== 'string') return false
  const name = program.trim().toLowerCase()
  return POWERSHELL_READ_PROGRAMS.has(name)
    || POWERSHELL_SEARCH_PROGRAMS.has(name)
    || POWERSHELL_PIPELINE_PROGRAMS.has(name)
}

/** `$_` 成员链只允许只读属性和字符串/日期方法。 */
function isSafeMemberChain(value: string, extraMethods: ReadonlySet<string> = new Set()): boolean {
  if (!/^\$_(?:\.|$)/i.test(value)) return false
  for (const match of value.matchAll(/\.([A-Za-z][A-Za-z0-9_]*)/g)) {
    const member = match[1].toLowerCase()
    if (!SAFE_FOREACH_PROPERTIES.has(member)
        && !SAFE_FOREACH_METHODS.has(member)
        && !extraMethods.has(member)) return false
  }
  return true
}

/**
 * 检查 `ForEach-Object` 的脚本块是否只包含 `$_` 属性和只读字符串方法。
 *
 * 这不是完整 PowerShell 表达式解析器；它只接受在常见只读管道中可证明安全的
 * 窄子集。任何命令调用（除 Get-Location）、成员删除/移动方法、管道和语句分隔
 * 都会让整条命令退回人工。
 */
export function isSafeForEachArguments(args: string[]): boolean {
  const first = args[0] ?? ''
  if (!isSafeMemberChain(first)) return false
  for (const arg of args.slice(1)) {
    if (/[;|&<>]/.test(arg)) return false
    if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(arg)) {
      if (!SAFE_FOREACH_COMMANDS.has(arg.toLowerCase())) return false
      continue
    }
    if (/^\$/.test(arg) && !/^\$_(?:\.|$)/i.test(arg)) return false
    if (/^[A-Za-z_][A-Za-z0-9_]*::/.test(arg)) return false
  }
  return true
}

/**
 * 检查 `Where-Object` 的简化语法或脚本块谓词。
 *
 * 脚本块只允许 `$_` 只读成员、比较/逻辑运算符、字面量，以及 Get-Date/Get-Location
 * 这两个只读命令；简化语法只允许「属性 运算符 字面量」这类无副作用参数。
 */
export function isSafeWhereArguments(args: string[]): boolean {
  if (args.length === 0) return false
  const first = args[0] ?? ''
  const scriptStyle = /^\$_(?:\.|$)/i.test(first)
  if (!scriptStyle) {
    // 简化语法：必须有属性名、比较运算符和值；不能有脚本块/变量/管道。
    // 也接受 `-Property Name -Like '*.cpp'` 这种显式写法。
    const offset = (args[0] ?? '').toLowerCase() === '-property' ? 1 : 0
    if (args.length < offset + 3 || !SAFE_WHERE_OPERATORS.has(args[offset + 1]?.toLowerCase() ?? '')) return false
    return args.slice(offset).every((arg) => !/[$`{};|&<>]/.test(arg))
  }
  if (!isSafeMemberChain(first, SAFE_WHERE_DATE_METHODS)) return false
  for (const arg of args.slice(1)) {
    const lower = arg.toLowerCase()
    if (SAFE_WHERE_OPERATORS.has(lower)) continue
    if (/^\$_(?:\.|$)/i.test(arg)) {
      if (!isSafeMemberChain(arg, SAFE_WHERE_DATE_METHODS)) return false
      continue
    }
    if (SAFE_WHERE_COMMANDS.has(lower)) continue
    if (/^\$/.test(arg)) return false
    // 形如 Remove-Item / Test-Path 的命令名必须显式出现在只读白名单里。
    if (/^[A-Za-z][A-Za-z0-9]*-[A-Za-z][A-Za-z0-9-]*$/.test(arg) && !SAFE_WHERE_COMMANDS.has(lower)) return false
    if (/[;|&<>{}`]/.test(arg)) return false
  }
  return true
}

/** 只读 PowerShell 管道：命令都在白名单内，且非动态语句的参数是字面量。 */
function isSafeReadOnlyPowerShell(parsed: { statements: Array<{ program: string | null; args: string[] }>; parseErrors?: string[]; invokesShell?: boolean; modifiesEnvironment?: boolean; requiresNetwork?: boolean }): boolean {
  if (parsed.invokesShell === true || parsed.modifiesEnvironment === true || parsed.requiresNetwork === true) return false
  if (!Array.isArray(parsed.statements) || parsed.statements.length === 0) return false
  const allowedErrors = new Set(['separator', 'pipe', 'chain', 'script-block', 'variable', 'parenthesis', 'expression'])
  if ((parsed.parseErrors ?? []).some((code) => !allowedErrors.has(String(code)))) return false
  for (const statement of parsed.statements) {
    const program = normaliseExecutable(statement.program)
    if (program === null || !POWERSHELL_PIPELINE_PROGRAMS.has(program) && !POWERSHELL_SEARCH_PROGRAMS.has(program)) return false
    if (program === 'foreach-object' || program === '%') {
      if (!isSafeForEachArguments(statement.args)) return false
      continue
    }
    if (program === 'where-object' || program === '?') {
      if (!isSafeWhereArguments(statement.args)) return false
      continue
    }
    if (statement.args.some((arg) => /[$`(){}]/.test(arg))) return false
  }
  return true
}

/**
 * 选项名（小写）到“该选项会吃掉下一个词”的映射。
 * 只用于不把选项值误当成路径；未知选项按开关处理。
 */
const POWERSHELL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-path', '-literalpath', '-filter', '-include', '-exclude', '-pattern',
  '-encoding', '-delimiter', '-totalcount', '-tail', '-readcount', '-context',
  '-inputobject', '-attributes', '-depth', '-stream',
  '-erroraction', '-errorvariable', '-warningaction', '-warningvariable',
  '-informationaction', '-informationvariable', '-outvariable', '-outbuffer',
  '-credential', '-certificate', '-pipelinevariable',
  '-ea', '-ev', '-wa', '-wv', '-infa', '-iv', '-psvariable',
])

/** 该参数是否是 PowerShell Provider 路径（注册表、证书、环境变量等）。 */
function isPowerShellProviderPath(value: string): boolean {
  const text = value.trim()
  if (/^[A-Za-z][A-Za-z0-9]*::/.test(text)) return true
  const match = /^([A-Za-z][A-Za-z0-9]*):/.exec(text)
  // 盘符是单字母；`HKLM:` / `Env:` / `Cert:` 这类长度大于 1 的前缀是 Provider。
  return match !== null && match[1].length > 1
}

/** 取出不属于选项或选项值的裸参数。 */
function powershellPositionals(args: string[]): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (isOption(arg)) {
      const [flag, inline] = arg.split('=', 2)
      if (inline === undefined && POWERSHELL_VALUE_OPTIONS.has(flag.toLowerCase())) index += 1
      continue
    }
    values.push(arg)
  }
  return values
}

/**
 * 分类一个只读 PowerShell 内置命令。
 *
 * 只接受文件系统 Provider；注册表、证书、环境变量等 Provider 路径仍然落到
 * unknown，避免把 `Get-ItemProperty HKLM:` 之类的调用自动放行。
 */
function classifyPowerShell({ program, args }: AdapterInput): AdapterOutcome {
  const name = program.toLowerCase()
  const search = POWERSHELL_SEARCH_PROGRAMS.has(name)
  if (args.some((arg) => isPowerShellProviderPath(String(arg)))) {
    return result({
      subcommand: null,
      operations: [OPERATION.UNKNOWN],
      targets: [],
      warnings: ['PowerShell Provider 路径不在文件系统只读适配器范围内。'],
    })
  }
  const dynamic = (value: string): boolean => /[$`]/.test(value)
  const targets: string[] = optionValues(args, ['-Path', '-LiteralPath']).filter((value) => !dynamic(value))
  const positionals = powershellPositionals(args).filter((value) => !dynamic(value))
  if (name === 'select-string' || name === 'sls') {
    // `Select-String <pattern> <path>` 的第一个裸参数是模式；`-Pattern` 已给出时
    // 所有裸参数都是路径。
    const hasPattern = args.some((arg) => /^-pattern(?:=|$)/i.test(arg))
    if (!hasPattern) positionals.shift()
  }
  targets.push(...positionals)
  return result({
    subcommand: null,
    operations: [search ? OPERATION.FS_SEARCH : OPERATION.FS_READ],
    targets,
  })
}

/** 分类 `node`：只接受“运行工作区内静态脚本”和 `--test`，不接受 `-e` 等动态求值。 */
function classifyNode({ args }: AdapterInput): AdapterOutcome {
  const flags = new Set(args.filter((arg) => isOption(arg)).map((arg) => arg.toLowerCase()))
  if (flags.has('-e') || flags.has('--eval') || flags.has('-p') || flags.has('--print')) {
    return result({
      subcommand: null,
      operations: [OPERATION.UNKNOWN],
      warnings: ['`node -e/--eval/--print` 会执行内联代码，不能静态分析。'],
    })
  }
  if (flags.has('--version') || flags.has('-v') || flags.has('--help') || flags.has('-h')) {
    return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
  }
  const positionals = args.filter((arg) => !isOption(arg))
  const script = positionals.find((arg) => /\.(?:c|m)?js$/i.test(arg) || /\.ts$/i.test(arg)) ?? null
  const testing = flags.has('--test') || positionals.some((arg) => /(^|[\\/])[^\\/]*(?:test|spec|check|lint)[^\\/]*\.(?:(?:c|m)?js|ts)$/i.test(arg))
  if (testing) {
    return result({
      subcommand: 'test',
      operations: [OPERATION.TEST],
      targets: script === null ? [] : [script],
      requiresNetwork: flags.has('--inspect') || flags.has('--inspect-brk'),
    })
  }
  if (script !== null && !/[$`]/.test(script)) {
    return result({
      subcommand: 'run',
      operations: [OPERATION.BUILD],
      targets: [script],
      requiresNetwork: flags.has('--inspect') || flags.has('--inspect-brk'),
    })
  }
  return result({ subcommand: null, operations: [OPERATION.UNKNOWN] })
}

/** 只读管道聚合/输出命令：没有文件目标。 */
function classifyPipelineInfo(_input: AdapterInput): AdapterOutcome {
  return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
}

/** `ForEach-Object` 只有窄只读表达式白名单才按 tool-info 处理。 */
function classifyForEachObject({ args }: AdapterInput): AdapterOutcome {
  if (isSafeForEachArguments(args)) {
    return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
  }
  return result({
    subcommand: null,
    operations: [OPERATION.UNKNOWN],
    warnings: ['ForEach-Object 脚本块不是受支持的只读表达式。'],
  })
}

/** `Where-Object` 的简化语法/只读谓词按 tool-info 处理。 */
function classifyWhereObject({ args }: AdapterInput): AdapterOutcome {
  if (isSafeWhereArguments(args)) {
    return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
  }
  return result({
    subcommand: null,
    operations: [OPERATION.UNKNOWN],
    warnings: ['Where-Object 谓词不是受支持的只读表达式。'],
  })
}

/** 适配器表：程序名到适配器的映射，认不出的程序会落到未知操作。 */
const ADAPTER_TABLE: Record<string, AdapterFn> = {
  git: classifyGit,
  cargo: classifyCargo,
  rustc: classifyRustc,
  node: classifyNode,
  nodejs: classifyNode,
  npm: classifyNpm,
  pnpm: classifyNpm,
  yarn: classifyNpm,
  cmake: classifyCmake,
  ctest: classifyCtest,
  cpack: classifyCpack,
  ninja: classifyNinja,
  msbuild: classifyMsbuild,
  cl: classifyMsvcToolchain,
  'clang-cl': classifyMsvcToolchain,
  link: classifyMsvcToolchain,
  lib: classifyMsvcToolchain,
  nmake: classifyMsvcToolchain,
  devenv: classifyMsvcToolchain,
  vcbuild: classifyMsvcToolchain,
  'vstest.console': classifyVstest,
  vstest: classifyVstest,
  dotnet: classifyDotnet,
  pytest: classifyPytest,
  pip: classifyPip,
  pip3: classifyPip,
  uv: classifyUv,
  python: classifyPython,
  python3: classifyPython,
  py: classifyPython,
  go: classifyGo,
  gofmt: classifyFormatter,
  goimports: classifyFormatter,
  'golangci-lint': classifyLinter,
  staticcheck: classifyLinter,
  make: classifyMake,
  gmake: classifyMake,
  java: classifyJava,
  javac: classifyJava,
  jar: classifyJava,
  mvn: classifyMaven,
  mvnw: classifyMaven,
  gradle: classifyGradle,
  gradlew: classifyGradle,
  ruff: classifyRuff,
  black: classifyFormatter,
  isort: classifyFormatter,
  autopep8: classifyFormatter,
  yapf: classifyFormatter,
  flake8: classifyLinter,
  mypy: classifyLinter,
  pylint: classifyLinter,
  pyright: classifyLinter,
  'clang-format': classifyFormatter,
  rustfmt: classifyFormatter,
  vcpkg: classifyVcpkg,
  conan: classifyConan,
  nuget: classifyNuget,
  ccache: classifyWrapper,
  sccache: classifyWrapper,
  winget: classifyGlobalInstaller,
  choco: classifyGlobalInstaller,
  scoop: classifyGlobalInstaller,
  'get-content': classifyPowerShell,
  gc: classifyPowerShell,
  cat: classifyPowerShell,
  type: classifyPowerShell,
  'get-item': classifyPowerShell,
  gi: classifyPowerShell,
  'get-itemproperty': classifyPowerShell,
  gp: classifyPowerShell,
  'get-filehash': classifyPowerShell,
  'test-path': classifyPowerShell,
  'resolve-path': classifyPowerShell,
  'select-string': classifyPowerShell,
  sls: classifyPowerShell,
  'get-childitem': classifyPowerShell,
  gci: classifyPowerShell,
  ls: classifyPowerShell,
  dir: classifyPowerShell,
  'select-object': classifyPipelineInfo,
  select: classifyPipelineInfo,
  'write-output': classifyPipelineInfo,
  write: classifyPipelineInfo,
  echo: classifyPipelineInfo,
  'get-location': classifyPipelineInfo,
  gl: classifyPipelineInfo,
  pwd: classifyPipelineInfo,
  'foreach-object': classifyForEachObject,
  '%': classifyForEachObject,
  'where-object': classifyWhereObject,
  '?': classifyWhereObject,
  'sort-object': classifyPipelineInfo,
  sort: classifyPipelineInfo,
  'measure-object': classifyPipelineInfo,
  measure: classifyPipelineInfo,
  'group-object': classifyPipelineInfo,
  group: classifyPipelineInfo,
  'format-table': classifyPipelineInfo,
  ft: classifyPipelineInfo,
  'format-list': classifyPipelineInfo,
  fl: classifyPipelineInfo,
  'format-wide': classifyPipelineInfo,
  'out-string': classifyPipelineInfo,
  ost: classifyPipelineInfo,
  'get-command': classifyPipelineInfo,
  gcm: classifyPipelineInfo,
  'get-help': classifyPipelineInfo,
  help: classifyPipelineInfo,
  man: classifyPipelineInfo,
  'get-member': classifyPipelineInfo,
  gm: classifyPipelineInfo,
  'get-process': classifyPipelineInfo,
  gps: classifyPipelineInfo,
  'get-service': classifyPipelineInfo,
  gsv: classifyPipelineInfo,
  'get-date': classifyPipelineInfo,
  date: classifyPipelineInfo,
  'split-path': classifyPipelineInfo,
  'join-path': classifyPipelineInfo,
  'convert-path': classifyPipelineInfo,
  'get-host': classifyPipelineInfo,
  'get-culture': classifyPipelineInfo,
  'get-uiculture': classifyPipelineInfo,
  'get-timezone': classifyPipelineInfo,
  'write-host': classifyPipelineInfo,
  'out-host': classifyPipelineInfo,
  'compare-object': classifyPipelineInfo,
  compare: classifyPipelineInfo,
  diff: classifyPipelineInfo,
  'get-unique': classifyPipelineInfo,
}

/** 冻结后的适配器表，运行期依然是普通对象。 */
const ADAPTERS: Readonly<Record<string, AdapterFn>> = Object.freeze(ADAPTER_TABLE)

/** 分析 `git` 子命令。 */
function classifyGit({ args, options }: AdapterInput): AdapterOutcome {
  // 取值型选项（如 `-C <dir>`）本身占一个位置参数，不能当成子命令。
  const positionals = gitPositionals(args)
  const subcommand = (positionals[0] ?? '').toLowerCase()
  const rest = positionals.slice(1)
  const baseDirOption = optionValue(args, ['-C'])
  // `git -C <dir>` 只改变后续路径的解析基准，`resolveTarget` 返回单个解析结果。
  const baseDir: string | undefined = baseDirOption
    ? resolveTarget(options.workspaceRoot, baseDirOption).absolute
    : undefined
  const localOptions: ScopedOptions = { ...options, ...(baseDir ? { baseDir } : {}) }

  switch (subcommand) {
    case 'status':
    case 'log':
    case 'show':
    case 'rev-parse':
    case 'ls-files':
    case 'describe':
    case 'blame':
    case 'shortlog':
    case 'cat-file':
    case 'show-ref':
    case 'for-each-ref':
    case 'help':
    case 'version':
      return result({ subcommand, operations: [OPERATION.GIT_READ] })

    case 'diff': {
      // `git diff --no-index <fileA> <fileB>` 会把任意文件内容当作文本差异输出；
      // 必须把文件参数纳入 targets，否则凭据路径读取会绕过硬边界。
      return result({
        subcommand,
        operations: [OPERATION.GIT_READ],
        targets: rest.filter((arg) => !isOption(arg)),
      })
    }

    case 'branch':
    case 'tag': {
      const listing = hasFlag(args, ['-l', '--list', '-a', '--all', '-r', '--remotes', '-v', '--verbose'])
      // `--force`/`-f` 会把已有分支或标签移到另一个提交，属于改写引用，不是“创建”。
      const destructive = hasFlag(args, ['-d', '-D', '--delete', '-m', '-M', '--move', '-f', '--force'])
      if (destructive) return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
      if (listing || rest.length === 0) return result({ subcommand, operations: [OPERATION.GIT_READ] })
      // 新建的分支名不是文件系统路径，因此永远不会成为目标。
      return result({ subcommand, operations: [OPERATION.GIT_BRANCH_CREATE] })
    }

    case 'switch':
    case 'checkout': {
      const creates = hasFlag(args, ['-b', '-B', '--create', '--force-create'])
      if (creates) return result({ subcommand, operations: [OPERATION.GIT_BRANCH_CREATE] })
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    }

    case 'add':
      return classifyGitAdd(subcommand, rest, localOptions)

    case 'commit':
    case 'merge':
    case 'rebase':
    case 'cherry-pick':
    case 'revert':
    case 'am':
    case 'apply':
    case 'rm':
    case 'mv':
    case 'restore':
    case 'stash':
    case 'worktree':
    case 'notes':
    case 'gc':
    case 'prune':
    case 'filter-branch':
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })

    case 'submodule':
      // 子模块更新通常会访问网络并写入工作区；按远程写处理，让 build 预设拒绝。
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_WRITE], requiresNetwork: true })

    case 'reset': {
      if (hasFlag(args, ['--hard'])) return result({ subcommand, operations: [OPERATION.GIT_HARD_RESET] })
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    }

    case 'clean': {
      const forced = hasFlag(args, ['-f', '--force'])
      const ignored = hasFlag(args, ['-x', '-X'])
      if (forced && ignored) return result({ subcommand, operations: [OPERATION.GIT_FORCE_CLEAN_IGNORED] })
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    }

    case 'push': {
      if (hasFlag(args, ['-f', '--force', '--force-with-lease', '--force-if-includes'])) {
        return result({ subcommand, operations: [OPERATION.GIT_FORCE_PUSH], requiresNetwork: true })
      }
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_WRITE], requiresNetwork: true })
    }

    case 'fetch':
    case 'ls-remote':
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_READ], requiresNetwork: true })

    case 'clone':
      // clone 的目标目录默认由仓库派生；URL 也不是本地路径，因此这里不报告任何目标，
      // 交给沙箱去判断。
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_READ], requiresNetwork: true })

    case 'pull':
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_WRITE], requiresNetwork: true })

    case 'config':
      return classifyGitConfig(subcommand, args, rest)

    case 'credential':
    case 'credential-helper':
      // `OPERATION` 里没有 credential 相关成员：旧实现在这里取到的是 `undefined`，
      // 该值随后被 `dedupe` 丢掉，`git credential` 最终归入未知操作。为保持行为一致，
      // 这里沿用同样的取值。
      return result({ subcommand, operations: [OPERATION.CREDENTIAL_ACCESS] })

    case 'remote': {
      if (rest.length === 0 || hasFlag(args, ['-v', '--verbose'])) return result({ subcommand, operations: [OPERATION.GIT_READ] })
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    }

    default:
      return result({ subcommand, operations: [OPERATION.UNKNOWN] })
  }
}

/**
 * 分析 `git add`：只点名了一个普通文件时才允许走单文件放行。
 *
 * @param subcommand 子命令名
 * @param files `add` 后面的位置参数
 * @param options 本次分析的选项（含 `-C` 给出的基准目录）
 */
function classifyGitAdd(subcommand: string, files: string[], options: ScopedOptions): AdapterOutcome {
  if (files.length === 0) return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
  for (const file of files) {
    if (file === '.' || file === '*' || file.endsWith('/') || /[*?[\]]/.test(file)) {
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    }
    // `git add` 的目录参数是相对当前工作目录（或 `-C` 基准）的；必须解析成绝对
    // 路径再问注入的判定函数，否则 Desktop 里 process.cwd() 不是会话工作区时，
    // 目录会被当成单个文件而直接放行。
    const resolved = resolveTarget(options.baseDir ?? options.workspaceRoot, file)
    if (options.isDirectory?.(resolved.absolute) === true) {
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    }
  }
  return result({ subcommand, operations: [OPERATION.GIT_ADD], targets: files })
}

/**
 * 分析 `git config`：改全局/系统配置、读配置与写仓库配置是三件事。
 *
 * @param subcommand 子命令名
 * @param args 原始参数
 * @param positionals 去掉选项后的位置参数
 */
function classifyGitConfig(subcommand: string, args: string[], positionals: string[]): AdapterOutcome {
  const scope = hasFlag(args, ['--global', '--system'])
  const reading = hasFlag(args, ['--get', '--get-all', '--get-regexp', '-l', '--list'])
  // `git config --file <path>` / `-f <path>` 会读取任意配置文件。
  const fileTargets = optionValues(args, ['--file', '-f'])
  // 这些写法都会写 `.git/config`；`positionals.length <= 1` 不能作为只读判据，
  // 因为 `git config --unset key` / `--remove-section section` 也只有一个位置参数。
  const writing = hasFlag(args, [
    '--unset', '--unset-all', '--add', '--replace-all',
    '--rename-section', '--remove-section', '--edit', '-e',
  ])
  if (scope) return result({ subcommand: 'config', operations: [OPERATION.GIT_GLOBAL_CONFIG], targets: fileTargets })
  if (writing) return result({ subcommand: 'config', operations: [OPERATION.GIT_WRITE], targets: fileTargets })
  if (reading || positionals.length <= 1) {
    return result({ subcommand: 'config', operations: [OPERATION.GIT_READ], targets: fileTargets })
  }
  return result({ subcommand: 'config', operations: [OPERATION.GIT_WRITE], targets: fileTargets })
}

/** 分析 `cargo` 子命令。 */
function classifyCargo({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  const targets = optionValues(args, ['--manifest-path', '--target-dir'])
  switch (subcommand) {
    case 'check':
    case 'build':
    case 'clippy':
    case 'doc':
    case 'bench':
    case 'run':
    case 'test':
    case 'fmt':
    case 'fix':
    case 'clean':
    case 'rustc':
      return result({
        subcommand,
        operations: [subcommand === 'test' ? OPERATION.TEST : OPERATION.BUILD],
        targets,
        requiresNetwork: false,
      })
    case 'install':
    case 'uninstall':
      return result({ subcommand, operations: [OPERATION.GLOBAL_INSTALL] })
    case 'fetch':
    case 'update':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_RESTORE], requiresNetwork: true })
    case 'add':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'publish':
    case 'yank':
    case 'owner':
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_WRITE], requiresNetwork: true })
    case 'search':
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_READ], requiresNetwork: true })
    case 'login':
    case 'logout':
      return result({ subcommand, operations: [OPERATION.CREDENTIAL_ACCESS] })
    case 'metadata':
    case 'tree':
    case 'pkgid':
    case 'locate-project':
      return result({ subcommand, operations: [OPERATION.GIT_READ] })
    case 'version':
    case 'help':
      return result({ subcommand, operations: [OPERATION.TOOL_INFO] })
    default:
      return result({ subcommand, operations: [OPERATION.UNKNOWN] })
  }
}

/** 分析 `rustc`：只产出构建，`-o`/`--out-dir` 与源文件都交给沙箱判断。 */
function classifyRustc({ args }: AdapterInput): AdapterOutcome {
  return result({
    subcommand: null,
    operations: [OPERATION.BUILD],
    targets: [
      ...optionValues(args, ['-o', '--out-dir']),
      ...args.filter((arg) => !isOption(arg)),
    ],
  })
}

/**
 * `npm` / `pnpm` / `yarn` 共用同一套命令行。
 */
function classifyNpm({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  const global = hasFlag(args, ['-g', '--global'])
  if (global) return result({ subcommand, operations: [OPERATION.GLOBAL_INSTALL] })
  switch (subcommand) {
    case 'install':
    case 'i':
    case 'add':
    case 'update':
    case 'up':
    case 'upgrade':
    case 'dedupe':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'ci':
    case 'fetch':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_RESTORE], requiresNetwork: true })
    case 'run':
    case 'run-script':
    case 'start':
    case 'build':
    case 'test':
    case 't':
    case 'lint':
    case 'exec':
    case 'dlx': {
      const script = args.filter((arg) => !isOption(arg)).slice(1).join(' ')
      const isTest = /test|spec|lint|check|typecheck/i.test(script) || subcommand === 'test' || subcommand === 't'
      return result({ subcommand: script ? `${subcommand} ${script}` : subcommand, operations: [isTest ? OPERATION.TEST : OPERATION.BUILD] })
    }
    case 'publish':
      return result({ subcommand, operations: [OPERATION.GIT_REMOTE_WRITE], requiresNetwork: true })
    case 'list':
    case 'ls':
    case 'why':
    case 'get':
      return result({ subcommand, operations: [OPERATION.GIT_READ] })
    case 'view':
    case 'outdated':
      // 这两个子命令会查询注册表；不能因为内部操作用 git-read 表示就直接放行。
      return result({ subcommand, operations: [OPERATION.GIT_READ], requiresNetwork: true })
    case 'config': {
      // `npm config get/list` 只读；`set/delete/edit` 会改写 `.npmrc`（默认是用户级
      // 配置文件，在工作区之外），不能和读取共用同一个放行分支。
      const positionals = args.filter((arg) => !isOption(arg)).map((arg) => arg.toLowerCase())
      const action = positionals[1] ?? ''
      if (['set', 'delete', 'del', 'edit', 'fix', 'rm', 'remove'].includes(action)) {
        return result({ subcommand, operations: [OPERATION.ENVIRONMENT_MODIFY] })
      }
      return result({ subcommand, operations: [OPERATION.GIT_READ] })
    }
    default:
      return result({ subcommand, operations: [OPERATION.UNKNOWN] })
  }
}

/** 分析 `cmake`：构建、安装、配置三种用法分开归类。 */
function classifyCmake({ args }: AdapterInput): AdapterOutcome {
  // `-P` 是脚本执行模式，优先于构建/配置参数；否则 `-S ... -B ... -P evil.cmake`
  // 会先命中 configure 分支，把脚本执行当成普通构建。
  if (hasFlag(args, ['-P'])) {
    // `cmake -P script.cmake` 会执行任意 CMake 脚本（`execute_process` 可启动进程），
    // 不能当成只读的 Git 操作放行。
    return result({
      subcommand: null,
      operations: [OPERATION.SCRIPT_EXEC],
      warnings: ['`cmake -P` 会执行脚本，属于任意脚本执行入口。'],
    })
  }
  if (hasFlag(args, ['--build'])) {
    return result({ subcommand: 'build', operations: [OPERATION.BUILD], targets: optionValues(args, ['--build']) })
  }
  if (hasFlag(args, ['--install'])) {
    return result({
      subcommand: 'install',
      operations: [OPERATION.BUILD],
      targets: [...optionValues(args, ['--install']), ...optionValues(args, ['--prefix'])],
    })
  }
  if (hasFlag(args, ['--preset', '--workflow'])) {
    return result({ subcommand: 'configure', operations: [OPERATION.BUILD], targets: [] })
  }
  if (hasFlag(args, ['-S', '--source', '-B', '--build-dir']) || hasFlag(args, ['-G'])) {
    const targets = [...optionValues(args, ['-B', '--build-dir'])]
    return result({ subcommand: 'configure', operations: [OPERATION.BUILD], targets })
  }
  if (hasFlag(args, ['--system-information', '--help', '--version', '-h'])) {
    return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
  }
  return result({ subcommand: null, operations: [OPERATION.UNKNOWN] })
}

/** 分析 `ctest`：运行测试；`--build-and-test` 还包含一次构建。 */
function classifyCtest({ args }: AdapterInput): AdapterOutcome {
  if (hasFlag(args, ['--build-and-test'])) {
    return result({ subcommand: 'build-and-test', operations: [OPERATION.BUILD], targets: [] })
  }
  return result({
    subcommand: 'test',
    operations: [OPERATION.TEST],
    targets: optionValues(args, ['--test-dir']),
  })
}

/** 分析 `cpack`：打包属于构建产物处理。 */
function classifyCpack({ args }: AdapterInput): AdapterOutcome {
  return result({ subcommand: 'package', operations: [OPERATION.BUILD], targets: optionValues(args, ['-B', '--config']) })
}

/** MSVC 风格选项（`/O2`、`/p:...`、`-nologo`）；盘符路径不以斜杠开头。 */
function isMsvcOption(arg: string): boolean {
  return /^[/-][A-Za-z?]/.test(arg)
}

/** 分析 `cl` / `link` / `lib` / `nmake` / `devenv` 等 MSVC 工具链命令。 */
function classifyMsvcToolchain({ program, args }: AdapterInput): AdapterOutcome {
  const name = program.toLowerCase()
  const plain = args.filter((arg) => !isMsvcOption(arg))
  if (name === 'nmake' || name === 'devenv' || name === 'vcbuild') {
    return result({ subcommand: 'build', operations: [OPERATION.BUILD], targets: plain.slice(0, 1) })
  }
  // 只把源码/对象/库等文件当作目标；`/I` 的包含目录、`/LIBPATH` 等
  // 外部读取路径不应触发布局边界。
  const targets = plain.filter((arg) => /\.(?:c|cc|cpp|cxx|h|hpp|obj|lib|def|res|rc|sln|vcxproj)$/i.test(arg))
  return result({ subcommand: 'build', operations: [OPERATION.BUILD], targets })
}

/** 分析 `vstest.console` / `vstest`：运行测试。 */
function classifyVstest({ args }: AdapterInput): AdapterOutcome {
  return result({
    subcommand: 'test',
    operations: [OPERATION.TEST],
    targets: args.filter((arg) => !isMsvcOption(arg)).slice(0, 4),
  })
}

/** 分析 `ninja`：总是构建，`-C` 指定构建目录。 */
function classifyNinja({ args }: AdapterInput): AdapterOutcome {
  return result({ subcommand: 'build', operations: [OPERATION.BUILD], targets: optionValues(args, ['-C']) })
}

/** 分析 `msbuild`：第一个非选项参数是工程或解决方案。 */
function classifyMsbuild({ args }: AdapterInput): AdapterOutcome {
  return result({
    subcommand: 'build',
    operations: [OPERATION.BUILD],
    targets: args.filter((arg) => !isOption(arg) && !isMsvcOption(arg)).slice(0, 1),
  })
}

/** 分析 `dotnet` 子命令。 */
function classifyDotnet({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  const positionals = args.filter((arg) => !isOption(arg))
  const targets = [...positionals.slice(1), ...optionValues(args, ['--project'])]
  switch (subcommand) {
    case 'build':
    case 'msbuild':
    case 'publish':
    case 'pack':
    case 'run':
      return result({ subcommand, operations: [OPERATION.BUILD], targets })
    case 'test':
      return result({ subcommand, operations: [OPERATION.TEST], targets })
    case 'restore':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_RESTORE], requiresNetwork: true })
    case 'add':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'tool':
      return hasFlag(args, ['--global', '-g'])
        ? result({ subcommand: 'tool install', operations: [OPERATION.GLOBAL_INSTALL] })
        : result({ subcommand: 'tool', operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'nuget':
      return result({ subcommand: 'nuget', operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'format':
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    default:
      return result({ subcommand, operations: [OPERATION.UNKNOWN] })
  }
}

/** 分析 `pytest`：用例里带 `::` 的不是路径，因此不作为目标。 */
function classifyPytest({ args }: AdapterInput): AdapterOutcome {
  const targets = positionalValues(args, [
    '-k', '-m', '--rootdir', '-c', '--config-file', '--color', '--log-level',
    '--junitxml', '--cov-report', '--cov-config', '--maxfail', '--tb', '--durations',
    '--ignore', '--import-mode', '--basetemp', '--capture',
  ]).filter((arg) => !arg.includes('::'))
  return result({ subcommand: null, operations: [OPERATION.TEST], targets })
}

/** 分析 `pip` 子命令。 */
function classifyPip({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  switch (subcommand) {
    case 'install':
    case 'download':
    case 'wheel':
      return hasFlag(args, ['--user']) || hasFlag(args, ['--target'])
        ? result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
        : result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'uninstall':
      return result({ subcommand, operations: [OPERATION.GIT_WRITE] })
    case 'list':
    case 'show':
    case 'freeze':
    case 'check':
      return result({ subcommand, operations: [OPERATION.GIT_READ] })
    default:
      return result({ subcommand, operations: [OPERATION.UNKNOWN] })
  }
}

/** 分析 `uv` 子命令。 */
function classifyUv({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  switch (subcommand) {
    case 'sync':
    case 'lock':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_RESTORE], requiresNetwork: true })
    case 'add':
    case 'remove':
    case 'pip':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'run':
    case 'build':
      return result({ subcommand, operations: [OPERATION.BUILD] })
    case 'pytest':
      return result({ subcommand, operations: [OPERATION.TEST] })
    default:
      return result({ subcommand, operations: [OPERATION.UNKNOWN] })
  }
}

/** 分析 `python`：脚本、`-m` 模块和版本查询分开归类。 */
function classifyPython({ args, options }: AdapterInput): AdapterOutcome {
  if (hasFlag(args, ['-c', '--command'])) {
    return result({
      subcommand: null,
      operations: [OPERATION.UNKNOWN],
      warnings: ['`python -c` 会执行内联代码，不能静态分析。'],
    })
  }
  if (hasFlag(args, ['-V', '--version', '-h', '--help'])) {
    return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
  }
  if (args.includes('-m')) {
    const index = args.indexOf('-m')
    const module = (args[index + 1] ?? '').toLowerCase()
    const rest = args.slice(index + 2)
    if (module === 'pytest' || module === 'unittest') {
      return result({ subcommand: module, operations: [OPERATION.TEST] })
    }
    if (module === 'pip') return classifyPip({ program: 'pip', args: rest, options })
    if (module === 'build' || module === 'compileall' || module === 'py_compile') {
      return result({ subcommand: module, operations: [OPERATION.BUILD] })
    }
    if (module === 'venv' || module === 'virtualenv') {
      return result({
        subcommand: module,
        operations: [OPERATION.BUILD],
        targets: rest.filter((arg) => !isOption(arg)).slice(0, 1),
      })
    }
    if (module === 'ruff' || module === 'black' || module === 'isort' || module === 'flake8'
        || module === 'mypy' || module === 'pylint' || module === 'pyright') {
      return classifyPythonTool(module, rest)
    }
    return result({ subcommand: module || null, operations: [OPERATION.UNKNOWN] })
  }
  const script = args.find((arg) => !isOption(arg) && /\.py$/i.test(arg)) ?? null
  if (script !== null && !/[$`]/.test(script)) {
    const testing = /(^|[\\/])[^\\/]*(?:test|check|lint)[^\\/]*\.py$/i.test(script)
    return result({
      subcommand: testing ? 'test' : 'run',
      operations: [testing ? OPERATION.TEST : OPERATION.BUILD],
      targets: [script],
    })
  }
  return result({ subcommand: null, operations: [OPERATION.UNKNOWN], targets: args.filter((arg) => !isOption(arg)).slice(0, 1) })
}

/** 静态检查工具中会接收独立值的选项；这些值不是目标路径。 */
const LINTER_VALUE_OPTIONS: readonly string[] = [
  '--config-file', '--config', '-c', '--rcfile', '--project', '--ignore', '--exclude',
  '--include', '--select', '--extend-select', '--extend-ignore', '--extend-exclude',
  '--python-version', '--platform', '--cache-dir',
  '--output-format', '--output', '-o',
]

/** 格式化工具中会接收独立值的选项；这些值不是目标路径。 */
const FORMATTER_VALUE_OPTIONS: readonly string[] = [
  '--config', '--config-file', '-l', '--line-length', '--target-version', '--profile',
  '--settings-path', '--include', '--exclude', '--extend-exclude', '--style',
  '--edition', '--emit', '--output', '-o',
]

/** 分析 Python 格式/静态检查工具。 */
function classifyPythonTool(program: string, args: string[]): AdapterOutcome {
  const name = program.toLowerCase()
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  const formatting = name === 'black' || name === 'isort'
    || (name === 'ruff' && (subcommand === 'format' || subcommand === 'fix'))
  return result({
    subcommand: name === 'ruff' ? subcommand || 'check' : name,
    operations: [formatting ? OPERATION.BUILD : OPERATION.TEST],
    targets: positionalValues(args, [
      ...LINTER_VALUE_OPTIONS,
      ...FORMATTER_VALUE_OPTIONS,
    ]).slice(0, 16),
  })
}

/** 分析 `go` 子命令。 */
function classifyGo({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  const positionals = args.filter((arg) => !isOption(arg))
  // `./...` / `example.com/...` 是 Go 包模式，不是文件系统路径。
  const files = positionals.slice(1).filter(isGoTarget)
  switch (subcommand) {
    case 'build':
    case 'run':
    case 'clean':
      return result({
        subcommand,
        operations: [OPERATION.BUILD],
        targets: [...optionValues(args, ['-o']), ...files],
      })
    case 'test':
    case 'vet':
      return result({ subcommand, operations: [OPERATION.TEST], targets: files })
    case 'fmt':
      return result({ subcommand, operations: [OPERATION.BUILD], targets: files })
    case 'mod': {
      const action = (positionals[1] ?? '').toLowerCase()
      if (action === 'tidy' || action === 'download' || action === 'vendor') {
        return result({ subcommand: `mod ${action}`, operations: [OPERATION.DEPENDENCY_RESTORE], requiresNetwork: true })
      }
      if (action === 'why' || action === 'graph') {
        return result({ subcommand: `mod ${action}`, operations: [OPERATION.GIT_READ] })
      }
      return result({ subcommand: 'mod', operations: [OPERATION.BUILD] })
    }
    case 'get':
      return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
    case 'install':
      return result({ subcommand, operations: [OPERATION.GLOBAL_INSTALL] })
    case 'list':
      return result({ subcommand, operations: [OPERATION.GIT_READ] })
    case 'env':
    case 'version':
    case 'help':
      return result({ subcommand, operations: [OPERATION.TOOL_INFO] })
    default:
      return result({ subcommand: subcommand || null, operations: [OPERATION.UNKNOWN] })
  }
}

/** 分析 `make` / `gmake`：构建目标。 */
function classifyMake({ args }: AdapterInput): AdapterOutcome {
  return result({
    subcommand: 'build',
    operations: [OPERATION.BUILD],
    targets: [
      ...optionValues(args, ['-C', '-f']),
      ...args.filter((arg) => !isOption(arg)),
    ],
  })
}

/** 取出不属于选项或选项值的裸参数。 */
function positionalValues(args: string[], valueOptions: readonly string[]): string[] {
  const values = new Set(valueOptions.map((option) => option.toLowerCase()))
  const result: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (isOption(arg)) {
      const [flag, inline] = arg.split('=', 2)
      if (inline === undefined && values.has(flag.toLowerCase())) index += 1
      continue
    }
    result.push(arg)
  }
  return result
}

/** Go 的包模式/导入路径不是文件系统目标。 */
function isGoTarget(arg: string): boolean {
  if (arg.includes('...')) return false
  return arg === '.' || arg.startsWith('./') || arg.startsWith('.\\')
    || /^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith('\\\\')
}

/** 分析 Java 编译/运行/打包。 */
function classifyJava({ args }: AdapterInput): AdapterOutcome {
  if (hasFlag(args, ['-version', '--version', '-h', '--help'])) {
    return result({ subcommand: null, operations: [OPERATION.TOOL_INFO] })
  }
  const positionals = positionalValues(args, [
    '-cp', '-classpath', '-jar', '-d', '-sourcepath', '--module-path', '-p',
    '--add-modules', '--add-opens', '--add-exports', '-m', '--module',
  ])
  return result({
    subcommand: 'build',
    operations: [OPERATION.BUILD],
    targets: [...optionValues(args, ['-jar', '-d']), ...positionals],
  })
}

/** 分析 Maven：测试/构建/发布分开归类。 */
function classifyMaven({ args }: AdapterInput): AdapterOutcome {
  const goals = args.filter((arg) => !isOption(arg) && !arg.startsWith('-D'))
  const deploy = goals.some((goal) => /(^|:)deploy$/i.test(goal))
  if (deploy) {
    return result({ subcommand: goals.join(' '), operations: [OPERATION.GIT_REMOTE_WRITE], requiresNetwork: true })
  }
  const testing = goals.some((goal) => /(^|:)(test|verify|check)$/i.test(goal))
  return result({
    subcommand: goals.join(' '),
    operations: [testing ? OPERATION.TEST : OPERATION.BUILD],
    targets: optionValues(args, ['-f', '--file']),
  })
}

/** 分析 Gradle：测试/构建/发布分开归类。 */
function classifyGradle({ args }: AdapterInput): AdapterOutcome {
  const tasks = args.filter((arg) => !isOption(arg) && !arg.startsWith('-P') && !arg.startsWith('-D'))
  const publish = tasks.some((task) => /publish/i.test(task))
  const testing = tasks.some((task) => /(^|:)(test|check)$/i.test(task))
  return result({
    subcommand: tasks.join(' '),
    operations: [publish ? OPERATION.GIT_REMOTE_WRITE : testing ? OPERATION.TEST : OPERATION.BUILD],
    requiresNetwork: publish,
    targets: optionValues(args, ['-p', '--project-dir']),
  })
}

/** 分析独立的静态检查工具。 */
function classifyLinter({ args }: AdapterInput): AdapterOutcome {
  return result({
    subcommand: null,
    operations: [OPERATION.TEST],
    targets: positionalValues(args, LINTER_VALUE_OPTIONS).slice(0, 16),
  })
}

/** 分析独立的格式化工具。 */
function classifyFormatter({ args }: AdapterInput): AdapterOutcome {
  return result({
    subcommand: 'format',
    operations: [OPERATION.BUILD],
    targets: positionalValues(args, FORMATTER_VALUE_OPTIONS).slice(0, 16),
  })
}

/** 分析 `ruff`：check 是测试，format/fix 会写文件。 */
function classifyRuff({ args }: AdapterInput): AdapterOutcome {
  const positionals = positionalValues(args, [
    ...LINTER_VALUE_OPTIONS,
    ...FORMATTER_VALUE_OPTIONS,
  ])
  const subcommand = (positionals[0] ?? '').toLowerCase()
  const formatting = subcommand === 'format' || subcommand === 'fix'
  return result({
    subcommand: subcommand || 'check',
    operations: [formatting ? OPERATION.BUILD : OPERATION.TEST],
    targets: positionals.slice(1, 17),
  })
}

/** 分析 `vcpkg` 子命令。 */
function classifyVcpkg({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  if (subcommand === 'install') return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
  if (subcommand === 'list' || subcommand === 'search') return result({ subcommand, operations: [OPERATION.GIT_READ] })
  return result({ subcommand, operations: [OPERATION.UNKNOWN] })
}

/** 分析 `conan` 子命令。 */
function classifyConan({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  if (subcommand === 'install' || subcommand === 'create') {
    return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
  }
  return result({ subcommand, operations: [OPERATION.UNKNOWN] })
}

/** 分析 `nuget` 子命令。 */
function classifyNuget({ args }: AdapterInput): AdapterOutcome {
  const subcommand = (args.find((arg) => !isOption(arg)) ?? '').toLowerCase()
  if (subcommand === 'restore') return result({ subcommand, operations: [OPERATION.DEPENDENCY_RESTORE], requiresNetwork: true })
  if (subcommand === 'install') return result({ subcommand, operations: [OPERATION.DEPENDENCY_INSTALL], requiresNetwork: true })
  return result({ subcommand, operations: [OPERATION.UNKNOWN] })
}

/**
 * `ccache` / `sccache` 会包装另一个编译器：拆出内部程序再交给对应的适配器。
 */
function classifyWrapper({ args, options }: AdapterInput): AdapterOutcome {
  const inner = normaliseExecutable(args[0])
  if (!inner) return result({ subcommand: 'wrapper', operations: [OPERATION.UNKNOWN] })
  const adapter: AdapterFn | undefined = ADAPTERS[inner]
  const innerArgs = args.slice(1)
  const innerResult: Partial<AdapterOutcome> = adapter
    ? adapter({ program: inner, args: innerArgs, options })
    : { operations: [BUILD_PROGRAMS.has(inner) ? OPERATION.BUILD : OPERATION.UNKNOWN], targets: [] }
  return result({
    subcommand: `wrapper ${inner}`,
    operations: innerResult.operations ?? [OPERATION.UNKNOWN],
    targets: innerResult.targets ?? [],
    requiresNetwork: innerResult.requiresNetwork === true,
  })
}

/** 分析全局安装器：只有装到系统范围这一种语义。 */
function classifyGlobalInstaller({ program }: AdapterInput): AdapterOutcome {
  return result({ subcommand: program, operations: [OPERATION.GLOBAL_INSTALL], requiresNetwork: true })
}

/* ------------------------------------------------------------------ */
/* 文件工具分析                                                       */
/* ------------------------------------------------------------------ */

/**
 * 分析一次宿主文件工具调用。
 *
 * @param toolName 宿主工具名
 * @param args 工具参数
 * @param options 工作区根目录与可选的注入函数
 */
export function analyseFsCall(toolName: string, args: Record<string, unknown>, options: AnalyseOptions): Analysis {
  const kind = fileToolKind(toolName)
  const rawTargets: string[] = []
  const warnings: string[] = []
  let parseOk = true
  let patchDeletes = false
  let patchMoves = false

  const single = firstString(args, ['path', 'file_path', 'filePath', 'target', 'file', 'filename'])
  if (single) rawTargets.push(single)
  for (const key of ['paths', 'files', 'targets']) {
    const value = args?.[key]
    if (Array.isArray(value)) {
      for (const entry of value) if (typeof entry === 'string') rawTargets.push(entry)
    }
  }
  if (toolName.toLowerCase() === 'apply_patch') {
    const patched = parsePatchTargets(args)
    rawTargets.push(...patched.targets)
    patchDeletes = patched.hasDelete
    patchMoves = patched.hasMove
    if (!patched.ok) {
      parseOk = false
      warnings.push('无法从补丁文本里完整列出全部补丁目标。')
    }
  }
  if (rawTargets.length === 0) {
    // 没有显式根目录的搜索同样会读取工作区。
    const searchRoot = firstString(args, ['cwd', 'root', 'base'])
    if (searchRoot) rawTargets.push(searchRoot)
  }

  // 补丁可以列出极多目标；限制同步物理路径检查的数量，超限按不可完整分析处理。
  const MAX_PATCH_TARGETS = 64
  if (rawTargets.length > MAX_PATCH_TARGETS) {
    rawTargets.splice(MAX_PATCH_TARGETS)
    parseOk = false
    warnings.push(`补丁目标超过 ${MAX_PATCH_TARGETS} 个，仅检查前 ${MAX_PATCH_TARGETS} 个。`)
  }

  const resolved = resolveTargets(dedupe(rawTargets), options)
  const operations = operationsForFileTool(kind, toolName, { patchDeletes, patchMoves })

  return aggregate({
    toolKind: kind,
    units: [
      baseUnit({
        executable: null,
        operations,
        targets: resolved.targets,
        rejectedPaths: resolved.rejected,
        pathsWithinWorkspace: resolved.within,
        parseOk,
        warnings,
      }),
    ],
    parseOk,
    parseErrors: parseOk ? [] : ['patch-targets'],
    warnings,
    compound: false,
    dynamic: false,
    modifiesEnvironment: false,
    invokesShell: false,
    executable: null,
    subcommand: null,
  })
}

/**
 * 把宿主工具名映射成粗分类。
 *
 * @param toolName 宿主工具名
 */
function fileToolKind(toolName: string): ToolKind {
  switch (toolName.toLowerCase()) {
    case 'read':
    case 'read_image':
      return TOOL_KIND.FS_READ
    case 'glob':
    case 'grep':
      return TOOL_KIND.FS_SEARCH
    case 'write':
    case 'edit':
    case 'apply_patch':
    case 'str_replace_editor':
    case 'multi_edit':
      return TOOL_KIND.FS_WRITE
    default:
      return TOOL_KIND.UNKNOWN
  }
}

/**
 * 决定一次文件工具调用对应哪些操作。
 *
 * @param kind 工具粗分类
 * @param toolName 宿主工具名
 * @param patch 补丁里发现的删除/移动标记
 */
function operationsForFileTool(kind: ToolKind, toolName: string, patch: PatchFlags = {}): Operation[] {
  const name = toolName.toLowerCase()
  if (name === 'apply_patch') {
    const operations: Operation[] = [OPERATION.FS_WRITE]
    if (patch.patchDeletes) operations.push(OPERATION.FS_DELETE)
    if (patch.patchMoves) operations.push(OPERATION.FS_MOVE)
    return operations
  }
  if (name.startsWith('str_replace') || name === 'multi_edit') return [OPERATION.FS_WRITE]
  switch (kind) {
    case TOOL_KIND.FS_READ:
      return [OPERATION.FS_READ]
    case TOOL_KIND.FS_SEARCH:
      return [OPERATION.FS_SEARCH]
    case TOOL_KIND.FS_WRITE:
      return [OPERATION.FS_WRITE]
    default:
      return [OPERATION.UNKNOWN]
  }
}

/**
 * 从统一补丁文本里取出被改动的路径。
 *
 * @param args 工具参数
 */
function parsePatchTargets(args: Record<string, unknown>): PatchTargets {
  const text = [args?.patch, args?.input, args?.diff, args?.content]
    .find((value) => typeof value === 'string' && value.length > 0)
  if (typeof text !== 'string') return { ok: false, targets: [], hasDelete: false, hasMove: false }
  const targets: string[] = []
  let ok = true
  let hasDelete = false
  let hasMove = false
  for (const line of text.split(/\r?\n/)) {
    const match = /^\*\*\* (Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/.exec(line)
    if (match) {
      if (match[1] === 'Delete File') hasDelete = true
      if (match[1] === 'Move to') hasMove = true
      targets.push(match[2])
      continue
    }
    const unified = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+?)\s*$/.exec(line)
    if (unified && unified[1] !== '/dev/null') targets.push(unified[1])
  }
  if (targets.length === 0) ok = false
  return { ok, targets, hasDelete, hasMove }
}

/**
 * 按给定的键顺序找出第一个非空字符串。
 *
 * @param args 工具参数
 * @param keys 依次尝试的键
 */
function firstString(args: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 通用助手                                                           */
/* ------------------------------------------------------------------ */

/**
 * 把原始目标字符串解析成绝对路径，并判断它们是否都在工作区内。
 *
 * @param rawTargets 原始目标字符串
 * @param options 本次分析的选项（含 `-C` 给出的基准目录）
 */
function resolveTargets(rawTargets: string[], options: ScopedOptions): { targets: string[]; rejected: string[]; within: boolean } {
  const targets: string[] = []
  const rejected: string[] = []
  let within = true
  // 工作区自身可能就是一个 junction；包含关系必须按物理路径比较，否则工作区里
  // 指向外部的 junction 会把“越界写入”伪装成“工作区内写入”。
  const physicalRoot = options.workspaceRoot === '' ? '' : physicalPathSync(options.workspaceRoot).physical
  for (const raw of rawTargets) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (isOption(raw)) continue
    const resolved = resolveTarget(options.baseDir ?? options.workspaceRoot, raw)
    // `resolveTarget` 把 ADS、尾随点/空格、设备路径与盘符相对路径都判成 reason；
    // 这些输入永远不会被“清洗”成另一个安全目标，因此必须作为硬拒绝事实保留下来。
    // `outside-workspace` 是正常的越界事实，不是路径别名，由引擎按读写方向处理。
    if (resolved.reason !== null && resolved.reason !== undefined && resolved.reason !== 'outside-workspace') {
      rejected.push(raw)
    }
    if (resolved.absolute) {
      targets.push(resolved.absolute)
      if (physicalRoot !== '') {
        const physical = physicalPathSync(resolved.absolute).physical
        if (physical !== '' && !isWithin(physicalRoot, physical)) within = false
      }
    }
    if (!resolved.withinWorkspace) within = false
  }
  return { targets: dedupe(targets), rejected: dedupe(rejected), within }
}

/**
 * 把逐语句单元汇总成一份 `Analysis`。
 *
 * @param values 汇总字段与逐语句单元
 */
function aggregate(values: AggregateInput): AggregatedAnalysis {
  const { units, ...extra } = values
  const safeUnits: Unit[] = units.length > 0 ? units : [baseUnit({ parseOk: false, operations: [OPERATION.UNKNOWN] })]

  const operations = dedupe(safeUnits.flatMap((unit) => unit.operations ?? []))
  const analysis: AggregatedAnalysis = {
    toolKind: extra.toolKind ?? TOOL_KIND.UNKNOWN,
    executable: extra.executable ?? safeUnits[0]?.executable ?? null,
    subcommand: extra.subcommand ?? safeUnits[0]?.subcommand ?? null,
    operations: operations.length > 0 ? operations : [OPERATION.UNKNOWN],
    targets: dedupe(safeUnits.flatMap((unit) => unit.targets ?? [])),
    rejectedPaths: dedupe(safeUnits.flatMap((unit) => unit.rejectedPaths ?? [])),
    pathsWithinWorkspace: safeUnits.every((unit) => unit.pathsWithinWorkspace !== false),
    parseOk: extra.parseOk !== false && safeUnits.every((unit) => unit.parseOk !== false),
    parseErrors: extra.parseErrors ?? [],
    warnings: dedupe([...(extra.warnings ?? []), ...safeUnits.flatMap((unit) => unit.warnings ?? [])]),
    compound: extra.compound === true || safeUnits.length > 1,
    dynamic: extra.dynamic === true,
    requiresNetwork: extra.requiresNetwork === true || safeUnits.some((unit) => unit.requiresNetwork === true),
    modifiesEnvironment: extra.modifiesEnvironment === true,
    invokesShell: extra.invokesShell === true,
    confidence: safeUnits.every((unit) => unit.parseOk !== false) ? 'high' : 'low',
    units: safeUnits,
  }
  return analysis
}

/**
 * 把一个适配器的输出整理成统一的结构。
 *
 * @param values 适配器识别到的字段
 */
function result(values: OutcomeInput): AdapterOutcome {
  return {
    subcommand: values.subcommand ?? null,
    operations: values.operations ?? [OPERATION.UNKNOWN],
    targets: values.targets ?? [],
    requiresNetwork: values.requiresNetwork === true,
    warnings: values.warnings ?? [],
  }
}

/**
 * 判断一个参数是不是选项；`-` 本身与负数不算选项。
 *
 * @param arg 单个参数
 */
function isOption(arg: string): boolean {
  return typeof arg === 'string' && arg.startsWith('-') && arg !== '-' && !/^-\d/.test(arg)
}

/** `git` 里会吃掉下一个词作为取值的选项。 */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])

/**
 * 取出 `git` 的位置参数，跳过选项以及取值型选项后面的那个值。
 *
 * 否则 `git -C <dir> status` 会把目录当成子命令，整条命令就退化成 unknown。
 */
function gitPositionals(args: string[]): string[] {
  const positionals: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (isOption(arg)) {
      if (GIT_VALUE_OPTIONS.has(arg.toLowerCase())) index += 1
      continue
    }
    positionals.push(arg)
  }
  return positionals
}

/**
 * 找出第一个不是选项的词。
 *
 * @param args 参数列表
 */
function firstBareWord(args: string[]): string | null {
  const found = args.find((arg) => !isOption(arg))
  return found ? found.toLowerCase() : null
}

/**
 * 判断参数里是否出现了给出的任一旗标。
 *
 * @param args 参数列表
 * @param names 旗标名，大小写不敏感
 */
function hasFlag(args: string[], names: string[]): boolean {
  const wanted = names.map((name) => name.toLowerCase())
  const shortNames = wanted.filter((name) => name.length === 2 && name.startsWith('-'))
  const longNames = wanted.filter((name) => !shortNames.includes(name))
  for (const arg of args) {
    if (!isOption(arg)) continue
    const flag = arg.split('=', 1)[0].toLowerCase()
    if (longNames.includes(flag)) return true
    if (shortNames.includes(flag)) return true
    // `-fdx`、`-Dx` 这类合并写的短旗标。
    if (!flag.startsWith('--') && flag.length > 2 && shortNames.some((name) => flag.includes(name.slice(1)))) {
      return true
    }
  }
  return false
}

/**
 * 收集第一个出现的选项名后面的值。
 *
 * @param args 参数列表
 * @param names 选项名，大小写不敏感
 */
function optionValues(args: string[], names: string[]): string[] {
  const wanted = names.map((name) => name.toLowerCase())
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const [flag, inline] = arg.split('=', 2)
    if (!wanted.includes(flag.toLowerCase())) continue
    if (inline !== undefined) {
      values.push(inline)
      continue
    }
    const next = args[index + 1]
    if (next !== undefined && !isOption(next)) values.push(next)
  }
  return values
}

/**
 * 只取选项的第一个值，没有时返回 `null`。
 *
 * @param args 参数列表
 * @param names 选项名，大小写不敏感
 */
function optionValue(args: string[], names: string[]): string | null {
  return optionValues(args, names)[0] ?? null
}

/**
 * 去掉 `null`/`undefined` 并去重，保持首次出现的顺序。
 *
 * @param values 待处理的值
 */
function dedupe<T>(values: Array<T | null | undefined>): T[] {
  const unique = new Set<T>()
  for (const value of values) {
    if (value === null || value === undefined) continue
    unique.add(value)
  }
  return [...unique]
}

/**
 * 默认的目录判断：读不到就当作不是目录。
 *
 * @param path 待判断的路径
 */
export function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 默认的存在性判断：读不到就当作不存在。
 *
 * @param path 待判断的路径
 */
export function defaultExists(path: string): boolean {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}
