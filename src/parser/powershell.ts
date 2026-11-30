/**
 * PowerShell 命令文本的保守静态分析器。
 *
 * dsh-dev-policy 必须在工具调用真正执行之前就做出判定，但本 Bundle 无法在每次调用时
 * 都托管一个真正的 `System.Management.Automation.Language.Parser` 实例。因此本模块
 * 实现的是一个刻意保守的小型分词器与语句切分器，而不是完整的解析器：
 *
 *   - 只有当命令恰好是一条简单语句、被完整分词、程序名是普通程序名，并且不含分析器
 *     无法完全理解的构造时，才把命令报告为干净（`parseOk: true`）；
 *   - 落在这个狭窄范围之外的每一种构造，都通过 `parseErrors` 中机器可读的错误码报告
 *     （必要时还会通过 `compound`、`dynamic`、`invokesShell` 或 `modifiesEnvironment`
 *     体现出来）；
 *   - 语句只按顶层分隔符（`;`、换行）、管道（`|`）与链式操作符（`&&`、`||`）切分。
 *     任何表达式都不会被求值，任何值都不会被猜测。
 *
 * 本模块是纯函数且确定性的：没有 I/O，没有定时器，不启动子进程，没有可变的模块状态。
 * 它从不执行、展开或解析任何东西。
 *
 * 本模块依赖（并且刻意不去越过）的 PowerShell 事实：
 *   - 转义字符是反引号而不是反斜杠；反斜杠只是普通字面字符（Windows 路径在引号内
 *     不需要转义）；
 *   - 单引号字符串是字面量；双引号字符串会插值 `$` 变量与 `$(...)` 子表达式；
 *   - `'` 与 `"` 在各自的字符串类型内部靠双写来转义；
 *   - here-string（`@"`、`@'`）与 `--%` 停止解析标记一律拒绝，不去解释；
 *   - PowerShell 的别名不会被解析：`program` 就是字面 token。
 *
 * @module parser/powershell
 */

/**
 * 机器可读的解析错误码。
 *
 * 这些字符串是插件内部契约的一部分：测试、策略兜底与诊断信息都会逐字比较它们。
 */
export const PARSE_ERROR = Object.freeze({
  /** 命令文本为空，或不含任何可执行内容。 */
  EMPTY: 'empty',
  /** 首个 token 不是像样的程序名。 */
  INVALID_PROGRAM: 'invalid-program',
  /** 某个引号字符串始终没有闭合（或末尾的反引号表示续行）。 */
  UNBALANCED_QUOTE: 'unbalanced-quote',
  /** 双写双引号：字符串边界存在歧义，拒绝猜测。 */
  QUOTE_ESCAPE: 'quote-escape',
  /** `;` 或换行分隔出了不止一条语句。 */
  SEPARATOR: 'separator',
  /** 存在管道（`|`）。 */
  PIPE: 'pipe',
  /** 存在输入/输出重定向。 */
  REDIRECT: 'redirect',
  /** 存在 PowerShell 7 的链式操作符（`&&` / `||`）。 */
  CHAIN: 'chain',
  /** 存在调用运算符 `&`。 */
  CALL_OPERATOR: 'call-operator',
  /** 存在点源（`.`）。 */
  DOT_SOURCE: 'dot-source',
  /** 存在变量引用（`$x`、`$env:X` 等）。 */
  VARIABLE: 'variable',
  /** 存在子表达式（`$(...)`）。 */
  SUBEXPRESSION: 'subexpression',
  /** 存在脚本块（`{ ... }`）。 */
  SCRIPT_BLOCK: 'script-block',
  /** 存在数组表达式（`@(...)`）。 */
  ARRAY_EXPRESSION: 'array-expression',
  /** 存在哈希表字面量（`@{...}`）。 */
  HASHTABLE: 'hashtable',
  /** 存在 here-string（`@"` / `@'`），并被拒绝。 */
  HERE_STRING: 'here-string',
  /** 存在反引号续行。 */
  LINE_CONTINUATION: 'line-continuation',
  /** 存在反引号转义（续行以外的）。 */
  BACKTICK: 'backtick',
  /** 存在括号分组。 */
  PARENTHESIS: 'parenthesis',
  /** 存在非命令表达式（类型字面量、成员访问、逗号）。 */
  EXPRESSION: 'expression',
  /** 使用了 PowerShell 表达式运算符（`-join`、`-replace`、`-f` 等）。 */
  OPERATOR: 'operator',
  /** 存在 `--%` 停止解析标记，并被拒绝。 */
  STOP_PARSING: 'stop-parsing',
  /** 命令会重新进入 shell 或解释器层。 */
  SHELL_INVOCATION: 'shell-invocation',
} as const)

/** 解析错误码的联合类型：取值就是 `PARSE_ERROR` 中的错误码字符串。 */
export type ParseErrorCode = (typeof PARSE_ERROR)[keyof typeof PARSE_ERROR]

/** 使命令成为复合命令的错误码。 */
const COMPOUND_CODES: readonly ParseErrorCode[] = Object.freeze([
  PARSE_ERROR.SEPARATOR,
  PARSE_ERROR.PIPE,
  PARSE_ERROR.REDIRECT,
  PARSE_ERROR.CHAIN,
])

/** 使命令成为动态命令（即无法静态分析）的错误码。 */
const DYNAMIC_CODES: readonly ParseErrorCode[] = Object.freeze([
  PARSE_ERROR.QUOTE_ESCAPE,
  PARSE_ERROR.CALL_OPERATOR,
  PARSE_ERROR.DOT_SOURCE,
  PARSE_ERROR.VARIABLE,
  PARSE_ERROR.SUBEXPRESSION,
  PARSE_ERROR.SCRIPT_BLOCK,
  PARSE_ERROR.ARRAY_EXPRESSION,
  PARSE_ERROR.HASHTABLE,
  PARSE_ERROR.HERE_STRING,
  PARSE_ERROR.LINE_CONTINUATION,
  PARSE_ERROR.BACKTICK,
  PARSE_ERROR.PARENTHESIS,
  PARSE_ERROR.EXPRESSION,
  PARSE_ERROR.OPERATOR,
])

/**
 * PowerShell 视为表达式运算符的裸 token。它们仍保留在 `args` 中（因此适配器依然能
 * 看到字面 token），但出现它们意味着某个参数是由表达式而不是字面词拼出来的。
 */
const OPERATOR_TOKENS: readonly string[] = Object.freeze([
  '-join',
  '-split',
  '-replace',
  '-f',
  '-match',
  '-notmatch',
  '-like',
  '-notlike',
  '-contains',
  '-notcontains',
  '-in',
  '-notin',
  '-eq',
  '-ne',
  '-gt',
  '-ge',
  '-lt',
  '-le',
  '-is',
  '-isnot',
  '-as',
  '-and',
  '-or',
  '-not',
  '-xor',
  '-band',
  '-bor',
  '-bxor',
  '-shl',
  '-shr',
])

/**
 * 会重新进入 shell 或解释器层的程序与 cmdlet。调用其中任何一个，都意味着分析器再也
 * 看不到真正会执行什么。
 */
const SHELL_PROGRAMS: ReadonlySet<string> = new Set<string>([
  'powershell',
  'powershell_ise',
  'pwsh',
  'pwsh-preview',
  'cmd',
  'bash',
  'sh',
  'dash',
  'zsh',
  'ksh',
  'fish',
  'wsl',
  'invoke-expression',
  'iex',
  'invoke-command',
  'icm',
  'start-job',
  'sajb',
  'start-process',
  'saps',
  'start',
])

/**
 * 插件与宿主管理的环境变量。对这些变量的未授权写入是硬策略边界。
 * `DSH_*` 按前缀匹配。
 */
export const MANAGED_ENVIRONMENT_NAMES: readonly string[] = Object.freeze([
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'CARGO_HOME',
  'CARGO_TARGET_DIR',
  'RUSTUP_HOME',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_STORE_DIR',
  'PIP_CACHE_DIR',
  'UV_CACHE_DIR',
  'VCPKG_DOWNLOADS',
  'CONAN_HOME',
  'NUGET_PACKAGES',
  'CCACHE_DIR',
  'SCCACHE_DIR',
  'VIRTUAL_ENV',
])

/** 能写入环境提供程序（`Env:` 驱动器）的 cmdlet。 */
const ENVIRONMENT_WRITE_CMDLETS: readonly string[] = Object.freeze([
  'Set-Item',
  'New-Item',
  'Remove-Item',
  'Clear-Item',
  'Copy-Item',
  'Move-Item',
  'Rename-Item',
  'Set-ItemProperty',
  'Remove-ItemProperty',
  'Set-Content',
  'Add-Content',
  'Clear-Content',
])

/**
 * 内部扫描器产出的一枚 token。
 */
interface ScannedToken {
  /** token 的值：已去掉引号、已解码转义。 */
  value: string
  /** 被扫描文本中的原始片段。 */
  raw: string
  /** 在被扫描文本中的起始偏移。 */
  start: number
  /** 在被扫描文本中的结束偏移（不含）。 */
  end: number
}

/**
 * 一条被隔离出来的语句：两个顶层分隔符之间的 token。
 */
interface ScannedSegment {
  raw: string
  tokens: ScannedToken[]
}

/** 扫描时遇到的顶层分隔符种类。 */
type SeparatorKind = 'semicolon' | 'newline' | 'pipe' | 'chain'

/** 一次扫描的结果。 */
interface ScanResult {
  segments: ScannedSegment[]
  /** 遇到的分隔符种类：`'semicolon'`、`'newline'`、`'pipe'`、`'chain'`。 */
  separators: SeparatorKind[]
  codes: ParseErrorCode[]
  complete: boolean
}

/**
 * 从输入文本中隔离出的一条简单命令。
 */
export interface Statement {
  /** 去掉引号后的首个 token，不做路径归一化。 */
  program: string | null
  /** 去掉引号后的其余 token。 */
  args: string[]
  /** 原始语句文本。 */
  raw: string
}

/**
 * {@link analyseShellCommand} 的结果。
 */
export interface ShellAnalysis {
  /** 只有恰好是一条被完全理解的静态命令时才为 true。 */
  parseOk: boolean
  /** 语句不止一条，或存在管道、重定向、链式调用。 */
  compound: boolean
  /** 存在变量、子表达式、脚本块或表达式。 */
  dynamic: boolean
  /** 每一条能被隔离出的简单命令对应一个元素。 */
  statements: Statement[]
  /** 机器可读的错误码，见 {@link PARSE_ERROR}。 */
  parseErrors: string[]
  /** 人类可读的警告，可安全地展示给用户。 */
  warnings: string[]
  /** 检测到对受管理变量或持久环境变量的写入。 */
  modifiesEnvironment: boolean
  /** 命令会重新进入 shell 或解释器层。 */
  invokesShell: boolean
}

/** {@link tokenize} 的结果。 */
export interface TokenizeResult {
  tokens: string[]
  complete: boolean
  errors: string[]
}

/** {@link detectManagedEnvironmentWrite} 的结果。 */
export interface ManagedEnvironmentWrite {
  /** 对受管理变量或持久环境变量的写入时为 true。 */
  value: boolean
  /** 被写入的每一个环境变量名，保持作者原本的拼写。 */
  names: string[]
}

/** {@link summariseRisk} 的风险等级。 */
export type RiskLevel = 'none' | 'medium' | 'high'

/** {@link summariseRisk} 的结果。 */
export interface RiskSummary {
  level: RiskLevel
  reasons: string[]
}

/** 由 token 列表切分出的简单命令。 */
export interface SimpleCommand {
  program: string | null
  args: string[]
}

/**
 * 追加一个错误码，保持首次出现的顺序，且不重复。
 */
function addCode(codes: ParseErrorCode[], code: ParseErrorCode): void {
  if (!codes.includes(code)) codes.push(code)
}

/**
 * 解码 PowerShell 反引号转义后面的那个字符。
 */
function decodeBacktickEscape(character: string): string {
  switch (character) {
    case '0':
      return '\0'
    case 'a':
      return '\u0007'
    case 'b':
      return '\b'
    case 'e':
      return '\u001b'
    case 'f':
      return '\f'
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case 'v':
      return '\v'
    default:
      return character
  }
}

/**
 * 把一段命令文本扫描为被隔离的语句段与构造错误码。
 *
 * 这里是唯一遍历文本的地方。它从不抛异常，也从不试图恢复它不理解的构造：这些构造会被
 * 报告为错误码；如果文本的其余部分将变得不可读，扫描就停止。
 */
function scanCommand(text: string): ScanResult {
  let tokens: ScannedToken[] = []
  const segments: ScannedSegment[] = []
  const codes: ParseErrorCode[] = []
  const separators: SeparatorKind[] = []
  let complete = true
  let tokenBuffer = ''
  let tokenStart = -1
  let quote: 'single' | 'double' | null = null
  let segmentStart = 0
  let parenDepth = 0
  let braceDepth = 0
  let subexpressionDepth = 0

  const startToken = (index: number): void => {
    if (tokenStart < 0) tokenStart = index
  }

  const flushToken = (endIndex: number): void => {
    if (tokenStart < 0) return
    tokens.push({ value: tokenBuffer, raw: text.slice(tokenStart, endIndex), start: tokenStart, end: endIndex })
    tokenBuffer = ''
    tokenStart = -1
  }

  const finishSegment = (endIndex: number): void => {
    flushToken(endIndex)
    if (tokens.length > 0) {
      segments.push({ raw: text.slice(segmentStart, endIndex).trim(), tokens })
    }
    tokens = []
  }

  let index = 0
  while (index < text.length) {
    const character = text[index]

    if (quote === 'single') {
      if (character === "'") {
        if (text[index + 1] === "'") {
          tokenBuffer += "'"
          index += 2
          continue
        }
        quote = null
        index += 1
        continue
      }
      tokenBuffer += character
      index += 1
      continue
    }

    if (quote === 'double') {
      if (character === '`') {
        const next: string | undefined = text[index + 1]
        if (next === undefined) {
          addCode(codes, PARSE_ERROR.LINE_CONTINUATION)
          complete = false
          index += 1
          continue
        }
        if (next === '\r' || next === '\n') {
          addCode(codes, PARSE_ERROR.LINE_CONTINUATION)
          if (next === '\r' && text[index + 2] === '\n') index += 3
          else index += 2
          continue
        }
        addCode(codes, PARSE_ERROR.BACKTICK)
        tokenBuffer += decodeBacktickEscape(next)
        index += 2
        continue
      }
      if (character === '$') {
        addCode(codes, text[index + 1] === '(' ? PARSE_ERROR.SUBEXPRESSION : PARSE_ERROR.VARIABLE)
        tokenBuffer += character
        index += 1
        continue
      }
      if (character === '"') {
        if (text[index + 1] === '"') {
          addCode(codes, PARSE_ERROR.QUOTE_ESCAPE)
          tokenBuffer += '"'
          index += 2
          continue
        }
        quote = null
        index += 1
        continue
      }
      tokenBuffer += character
      index += 1
      continue
    }

    if (character === ' ' || character === '\t' || character === '\f' || character === '\v' || character === '\u00a0') {
      flushToken(index)
      index += 1
      continue
    }

    if (character === '\r' || character === '\n') {
      finishSegment(index)
      addCode(codes, PARSE_ERROR.SEPARATOR)
      separators.push('newline')
      index += character === '\r' && text[index + 1] === '\n' ? 2 : 1
      segmentStart = index
      continue
    }

    if (character === '`') {
      const next: string | undefined = text[index + 1]
      if (next === undefined) {
        addCode(codes, PARSE_ERROR.LINE_CONTINUATION)
        complete = false
        index += 1
        continue
      }
      if (next === '\r' || next === '\n') {
        addCode(codes, PARSE_ERROR.LINE_CONTINUATION)
        flushToken(index)
        index += next === '\r' && text[index + 2] === '\n' ? 3 : 2
        continue
      }
      addCode(codes, PARSE_ERROR.BACKTICK)
      startToken(index)
      tokenBuffer += decodeBacktickEscape(next)
      index += 2
      continue
    }

    if (character === "'") {
      startToken(index)
      quote = 'single'
      index += 1
      continue
    }

    if (character === '"') {
      startToken(index)
      quote = 'double'
      index += 1
      continue
    }

    if (character === '$') {
      startToken(index)
      if (text[index + 1] === '(') {
        addCode(codes, PARSE_ERROR.SUBEXPRESSION)
        subexpressionDepth += 1
        tokenBuffer += '$('
        index += 2
        continue
      }
      addCode(codes, PARSE_ERROR.VARIABLE)
      tokenBuffer += character
      index += 1
      continue
    }

    if (character === '@') {
      const next: string | undefined = text[index + 1]
      if (next === '"' || next === "'") {
        addCode(codes, PARSE_ERROR.HERE_STRING)
        complete = false
        break
      }
      if (next === '(') {
        addCode(codes, PARSE_ERROR.ARRAY_EXPRESSION)
        startToken(index)
        parenDepth += 1
        tokenBuffer += '@('
        index += 2
        continue
      }
      if (next === '{') {
        addCode(codes, PARSE_ERROR.HASHTABLE)
        startToken(index)
        braceDepth += 1
        tokenBuffer += '@{'
        index += 2
        continue
      }
      if (tokenStart < 0 && next !== undefined && /[A-Za-z_]/.test(next)) {
        // splatting（`@arguments`）：等同于一次类变量展开。
        addCode(codes, PARSE_ERROR.VARIABLE)
        startToken(index)
        tokenBuffer += '@'
        index += 1
        continue
      }
      startToken(index)
      tokenBuffer += character
      index += 1
      continue
    }

    if (character === '{') {
      addCode(codes, PARSE_ERROR.SCRIPT_BLOCK)
      flushToken(index)
      braceDepth += 1
      index += 1
      continue
    }

    if (character === '}') {
      flushToken(index)
      if (braceDepth > 0) braceDepth -= 1
      else addCode(codes, PARSE_ERROR.SCRIPT_BLOCK)
      index += 1
      continue
    }

    if (character === '(') {
      addCode(codes, PARSE_ERROR.PARENTHESIS)
      flushToken(index)
      parenDepth += 1
      index += 1
      continue
    }

    if (character === ')') {
      flushToken(index)
      if (subexpressionDepth > 0) subexpressionDepth -= 1
      else if (parenDepth > 0) parenDepth -= 1
      else addCode(codes, PARSE_ERROR.PARENTHESIS)
      index += 1
      continue
    }

    if (character === '[' || character === ']') {
      // 类型字面量、通配符或成员访问：绝不会是普通字面量参数。
      addCode(codes, PARSE_ERROR.EXPRESSION)
      startToken(index)
      tokenBuffer += character
      index += 1
      continue
    }

    if (character === ',') {
      // PowerShell 在参数模式下会把逗号分隔的列表构造为数组。
      addCode(codes, PARSE_ERROR.EXPRESSION)
      flushToken(index)
      index += 1
      continue
    }

    if (character === '&') {
      if (text[index + 1] === '&') {
        finishSegment(index)
        addCode(codes, PARSE_ERROR.CHAIN)
        separators.push('chain')
        index += 2
        segmentStart = index
        continue
      }
      addCode(codes, PARSE_ERROR.CALL_OPERATOR)
      flushToken(index)
      tokens.push({ value: '&', raw: '&', start: index, end: index + 1 })
      index += 1
      continue
    }

    if (character === '|') {
      finishSegment(index)
      if (text[index + 1] === '|') {
        addCode(codes, PARSE_ERROR.CHAIN)
        separators.push('chain')
        index += 2
      } else {
        addCode(codes, PARSE_ERROR.PIPE)
        separators.push('pipe')
        index += 1
      }
      segmentStart = index
      continue
    }

    if (character === ';') {
      finishSegment(index)
      addCode(codes, PARSE_ERROR.SEPARATOR)
      separators.push('semicolon')
      index += 1
      segmentStart = index
      continue
    }

    if (character === '>') {
      addCode(codes, PARSE_ERROR.REDIRECT)
      if (tokenStart >= 0 && /^[0-9*]+$/u.test(tokenBuffer)) {
        // `2>`、`3>>`、`*>`：开头的字符是输出句柄，不是一个词。
        tokenBuffer = ''
        tokenStart = -1
      }
      flushToken(index)
      let next = index + 1
      if (text[next] === '>') next += 1
      if (text[next] === '&') {
        let digitsEnd = next + 1
        while (digitsEnd < text.length && /[0-9]/u.test(text[digitsEnd])) digitsEnd += 1
        if (digitsEnd > next + 1) next = digitsEnd
      }
      index = next
      continue
    }

    if (character === '<') {
      addCode(codes, PARSE_ERROR.REDIRECT)
      if (tokenStart >= 0 && /^[0-9]+$/u.test(tokenBuffer)) {
        tokenBuffer = ''
        tokenStart = -1
      }
      flushToken(index)
      index += 1
      continue
    }

    if (character === '#') {
      if (tokenStart < 0) {
        // 注释：跳到行尾，换行符（如果有）仍然计入。
        while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1
        continue
      }
      tokenBuffer += character
      index += 1
      continue
    }

    if (character === '-' && tokenStart < 0 && text.startsWith('--%', index)) {
      const after: string | undefined = text[index + 3]
      if (after === undefined || /\s/u.test(after)) {
        addCode(codes, PARSE_ERROR.STOP_PARSING)
        complete = false
        break
      }
    }

    startToken(index)
    tokenBuffer += character
    index += 1
  }

  if (quote !== null) {
    complete = false
    addCode(codes, PARSE_ERROR.UNBALANCED_QUOTE)
    // 这个不完整的 token 不可信：丢掉它，保留它之前的 token。
    tokenBuffer = ''
    tokenStart = -1
  }
  finishSegment(text.length)

  return { segments, separators, codes, complete }
}

/**
 * 清理一个候选环境变量名，或返回 null。
 */
function normaliseEnvironmentName(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null
  const name = candidate.trim().replace(/^["']|["']$/gu, '')
  if (!name || !/^[A-Za-z_][A-Za-z0-9_()]*$/u.test(name)) return null
  return name
}

/**
 * 报告某个环境变量名是否由插件/宿主管理。
 *
 * 对受管理变量的写入是硬策略边界；比较不区分大小写，且 `DSH_*` 按前缀匹配。
 */
export function isManagedEnvironmentName(name: unknown): boolean {
  const normalised = normaliseEnvironmentName(name)
  if (normalised === null) return false
  const upper = normalised.toUpperCase()
  if (upper.startsWith('DSH_')) return true
  return MANAGED_ENVIRONMENT_NAMES.includes(upper)
}

/**
 * 把引号字符串的内容替换为空格，使文本级检测不会把字符串数据误当成代码。引号字符本身
 * 保留。
 */
function maskQuotedStrings(text: string): string {
  let masked = ''
  let quote: 'single' | 'double' | null = null
  let index = 0
  while (index < text.length) {
    const character = text[index]
    if (quote === 'single') {
      if (character === "'") {
        if (text[index + 1] === "'") {
          masked += '  '
          index += 2
          continue
        }
        quote = null
        masked += character
        index += 1
        continue
      }
      masked += ' '
      index += 1
      continue
    }
    if (quote === 'double') {
      if (character === '`') {
        masked += '  '
        index += 2
        continue
      }
      if (character === '"') {
        if (text[index + 1] === '"') {
          masked += '  '
          index += 2
          continue
        }
        quote = null
        masked += character
        index += 1
        continue
      }
      masked += ' '
      index += 1
      continue
    }
    if (character === "'") {
      quote = 'single'
      masked += character
      index += 1
      continue
    }
    if (character === '"') {
      quote = 'double'
      masked += character
      index += 1
      continue
    }
    masked += character
    index += 1
  }
  return masked
}

/**
 * 检测对环境变量的写入。
 *
 * 通用赋值形式 `$env:NAME = ...` 对所有名字都识别，因此 `names` 会列出文本写到的每一个
 * 变量。只有当写入目标是受管理变量（见 {@link MANAGED_ENVIRONMENT_NAMES} 与 `DSH_*`），
 * 或使用了生命周期超出子进程的机制（`setx`、
 * `[Environment]::SetEnvironmentVariable`）时，`value` 才为 true，因为策略正是把这类
 * 写入当作硬边界。
 *
 * 检测是文本级的且保守：引号字符串中出现的相同文本会被忽略，但任何看起来像写入的东西
 * 都会被报告。
 */
export function detectManagedEnvironmentWrite(text: unknown): ManagedEnvironmentWrite {
  const source = typeof text === 'string' ? text : ''
  const masked = maskQuotedStrings(source)
  const names: string[] = []
  let value = false

  const record = (candidate: unknown): void => {
    const name = normaliseEnvironmentName(candidate)
    if (name === null) return
    const upper = name.toUpperCase()
    if (!names.some((existing) => existing.toUpperCase() === upper)) names.push(name)
    if (isManagedEnvironmentName(name)) value = true
  }

  // `$env:NAME = ...`、`${env:NAME} += ...`，包括索引赋值。
  const assignmentPattern = /\$(?:\{env:([^}]+)\}|env:([A-Za-z_][A-Za-z0-9_()]*))(?:\s*\[[^\]]*\])?\s*(?:[-+*/%])?=(?!=)/giu
  for (const match of masked.matchAll(assignmentPattern)) {
    record(match[1] ?? match[2])
  }

  // `[Environment]::SetEnvironmentVariable('NAME', ...)`：持久写入。
  if (/\[(?:System\.)?Environment\]\s*::\s*SetEnvironmentVariable\s*\(/iu.test(masked)) {
    value = true
    const callPattern = /\[(?:System\.)?Environment\]\s*::\s*SetEnvironmentVariable\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^,)\s]+))/giu
    for (const match of source.matchAll(callPattern)) {
      record(match[1] ?? match[2] ?? match[3])
    }
  }

  // `setx NAME value [...]`：对用户/机器环境变量的持久写入。
  const setxPattern = /(?:^|[\s;|&(])setx(?:\.exe)?(?=\s|$)/giu
  for (const match of masked.matchAll(setxPattern)) {
    value = true
    const matchIndex = typeof match.index === 'number' ? match.index : 0
    const rest = source.slice(matchIndex + match[0].length)
    const argument = rest.match(/^\s+(?:[-/]\S+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/iu)
    if (argument) record(argument[1] ?? argument[2] ?? argument[3])
  }

  // `Set-Item Env:NAME`、`Remove-Item -Path Env:NAME` 等 provider 写入。
  // provider 路径必须是裸的 `Env:NAME`：`$env:NAME` 是读取，不是写入，前面加了
  // 负向后行断言把它排除掉，否则 `Set-Content -Path $env:TEMP\x` 这类命令会被
  // 误判成写入受管变量。
  const cmdletPattern = new RegExp(
    `\\b(?:${ENVIRONMENT_WRITE_CMDLETS.join('|')})\\b[^\\r\\n;|]{0,200}?(?<![$@{A-Za-z0-9_])Env:([A-Za-z_][A-Za-z0-9_]*)`,
    'giu',
  )
  for (const match of masked.matchAll(cmdletPattern)) {
    record(match[1])
  }

  return { value, names }
}

/**
 * 把一条语句切分成 token。
 *
 * token 值会去掉引号，单引号内容保持字面；含 `$`（或 `$(`）的双引号字符串会报告
 * `variable` / `subexpression`，因为它的值不是静态的。引号未闭合时报告
 * `unbalanced-quote` 与 `complete: false`，并且丢弃那个不完整的 token。
 *
 * 输入预期是一条语句。若其中含有分隔符、管道或重定向，则返回尽力而为的 token 拼接
 * 结果，并在 `errors` 中报告对应错误码；需要关心语句边界时请使用
 * {@link analyseShellCommand}。
 */
export function tokenize(text: unknown): TokenizeResult {
  const source = typeof text === 'string' ? text : ''
  const scan = scanCommand(source)
  const tokens: string[] = []
  for (const segment of scan.segments) {
    for (const token of segment.tokens) tokens.push(token.value)
  }
  return { tokens, complete: scan.complete, errors: scan.codes.slice() }
}

/**
 * 把 token 列表切分成一条简单命令。
 *
 * 前导的调用运算符（`&`）或点源（`.`）意味着被调用的程序不是命令中的静态部分：此时
 * `program` 为 null，其余 token 作为 `args` 返回，而不是去猜第一个参数就是程序。分词
 * 阶段已经去掉引号，因此像 `C:\Program Files\x.exe` 这样的 Windows 路径会作为一个
 * 字面参数保留下来。
 */
export function splitSimpleCommand(tokens: unknown): SimpleCommand {
  if (!Array.isArray(tokens) || tokens.length === 0) return { program: null, args: [] }
  const values: string[] = tokens.map((token: unknown) => (typeof token === 'string' ? token : ''))
  const first = values[0]
  if (first === '&' || first === '.') return { program: null, args: values.slice(1) }
  if (first.trim() === '') return { program: null, args: values.slice(1) }
  return { program: first, args: values.slice(1) }
}

/**
 * 返回第一个不是选项的 token 的下标。
 *
 * 单独的 `-` 被当作操作数（标准输入的名字）。`--` 结束选项解析，因此它后面还有 token
 * 时返回后者的下标。这里不知道哪些选项会带值：把它们的名字作为 `valueOptions` 传入，
 * 让它们的值 token 也被跳过，例如
 * `firstNonOptionIndex(['-C', 'repo', 'status'], ['-C'])` 得到 2。
 *
 * `valueOptions` 的匹配区分大小写：许多 Windows 命令行工具（例如 `git -c` 与
 * `git -C`）区分选项大小写。
 */
export function firstNonOptionIndex(tokens: unknown, valueOptions: string | string[] = []): number {
  if (!Array.isArray(tokens)) return -1
  const names: string[] = Array.isArray(valueOptions) ? valueOptions : typeof valueOptions === 'string' ? [valueOptions] : []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (typeof token !== 'string') return index
    if (token === '--') return index + 1 < tokens.length ? index + 1 : -1
    if (token.length > 1 && token.startsWith('-')) {
      if (names.includes(token)) index += 1
      continue
    }
    return index
  }
  return -1
}

/**
 * 读取第一个匹配选项的值。
 *
 * 支持 `--name value`、`--name=value`、`-C value` 以及紧附在选项后面的短选项值，例如
 * `-S.`、`-Bbuild`（仅限单字母选项名）。匹配刻意区分大小写：`git -c` 与 `git -C`
 * 是不同的选项。选项名需要包含前导短横线。
 */
export function optionValue(tokens: unknown, names: string | string[]): string | null {
  if (!Array.isArray(tokens)) return null
  const wanted: string[] = Array.isArray(names) ? names : typeof names === 'string' ? [names] : []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (typeof token !== 'string') continue
    for (const name of wanted) {
      if (typeof name !== 'string' || name.length === 0) continue
      if (token === name) {
        const next = tokens[index + 1]
        return typeof next === 'string' ? next : null
      }
      if (token.startsWith(`${name}=`)) return token.slice(name.length + 1)
      if (name.length === 2 && token.startsWith(name) && token.length > name.length) {
        const attached = token.slice(name.length)
        if (attached.length > 0 && !attached.startsWith('=')) return attached
      }
    }
  }
  return null
}

/**
 * 不区分大小写地判断某个标志是否存在，同时理解 `--flag=value` 形式。
 *
 * 只识别整 token 匹配：短标志捆绑（`-rf`）与 `--no-` 前缀刻意不做解释。标志名需要
 * 包含前导短横线。
 */
export function hasFlag(args: unknown, names: string | string[]): boolean {
  if (!Array.isArray(args)) return false
  const wanted: string[] = (Array.isArray(names) ? names : typeof names === 'string' ? [names] : [])
    .filter((name) => typeof name === 'string' && name.length > 0)
    .map((name) => name.toLowerCase())
  if (wanted.length === 0) return false
  for (const arg of args) {
    if (typeof arg !== 'string') continue
    const lower = arg.toLowerCase()
    for (const name of wanted) {
      if (lower === name) return true
      if (lower.startsWith(`${name}=`)) return true
    }
  }
  return false
}

/**
 * 这个程序 token（按字面书写）是否会重新进入 shell 或解释器层？
 *
 * 判断只基于字面 token，不做别名、函数或路径解析。`.ps1` 脚本路径算作会重新进入，
 * 因为其内容是对分析器不可见的 PowerShell 代码。普通的 `.cmd` / `.bat` 包装器不视为
 * shell：Windows 包管理器正是用它们暴露可执行文件，其身份由策略层另行解析。
 */
function classifyShellProgram(program: string): boolean {
  const normalised = program.trim().toLowerCase()
  if (normalised === '') return false
  const base = normalised.split(/[\\/]/u).pop() ?? normalised
  if (SHELL_PROGRAMS.has(base)) return true
  if (SHELL_PROGRAMS.has(base.replace(/\.(?:exe|com)$/u, ''))) return true
  if (base.endsWith('.ps1')) return true
  return false
}

/**
 * 为错误码提供人类可读的警告。刻意保持通用：警告从不嵌入原始命令文本，只使用分析器
 * 自己的词汇。
 */
function warningForCode(code: ParseErrorCode): string {
  switch (code) {
    case PARSE_ERROR.EMPTY:
      return '命令没有可执行内容'
    case PARSE_ERROR.INVALID_PROGRAM:
      return '命令没有以普通程序名开头'
    case PARSE_ERROR.UNBALANCED_QUOTE:
      return '命令包含未闭合的引号字符串'
    case PARSE_ERROR.QUOTE_ESCAPE:
      return '命令使用了双写双引号，字符串边界存在歧义'
    case PARSE_ERROR.SEPARATOR:
      return '命令包含由分号或换行分隔的多条语句'
    case PARSE_ERROR.PIPE:
      return '命令包含管道 `|`，每个管道阶段都必须单独判定'
    case PARSE_ERROR.REDIRECT:
      return '命令重定向了输入或输出，重定向目标未参与分析'
    case PARSE_ERROR.CHAIN:
      return '命令用 `&&` 或 `||` 串联了多条语句'
    case PARSE_ERROR.CALL_OPERATOR:
      return '命令使用了调用运算符 `&`，无法静态确定被调用的程序'
    case PARSE_ERROR.DOT_SOURCE:
      return '命令以点源方式加载脚本，分析器不会检查脚本内容'
    case PARSE_ERROR.VARIABLE:
      return '命令使用了变量或字符串插值，参数不是字面量'
    case PARSE_ERROR.SUBEXPRESSION:
      return '命令使用了子表达式 `$(...)`，无法静态分析'
    case PARSE_ERROR.SCRIPT_BLOCK:
      return '命令包含脚本块，无法静态分析'
    case PARSE_ERROR.ARRAY_EXPRESSION:
      return '命令包含数组表达式 `@(...)`，无法静态分析'
    case PARSE_ERROR.HASHTABLE:
      return '命令包含哈希表字面量，无法静态分析'
    case PARSE_ERROR.HERE_STRING:
      return '命令包含 here-string，分析器拒绝解释它'
    case PARSE_ERROR.LINE_CONTINUATION:
      return '命令使用了反引号续行，语句边界不明确'
    case PARSE_ERROR.BACKTICK:
      return '命令使用了反引号转义，token 的值无法按普通字面量读取'
    case PARSE_ERROR.PARENTHESIS:
      return '命令包含括号表达式，无法静态分析'
    case PARSE_ERROR.EXPRESSION:
      return '命令包含表达式、类型字面量或非字面量参数列表'
    case PARSE_ERROR.OPERATOR:
      return '命令使用了 PowerShell 表达式运算符（`-join`、`-replace`、`-f` 等），参数不是普通字面量'
    case PARSE_ERROR.STOP_PARSING:
      return '命令使用了 `--%` 停止解析标记，其后的内容被原样传递且不受分析'
    case PARSE_ERROR.SHELL_INVOCATION:
      return '命令会重新进入 shell 或解释器层，无法静态分析'
    default:
      return '命令包含分析器无法理解的构造'
  }
}

/**
 * 保守地分析命令文本。
 *
 * `command` 是原始命令文本，通常就是会被交给 shell 的那个字符串。`options` 保留给
 * 将来使用，当前被忽略。
 */
export function analyseShellCommand(command: unknown, options: object = {}): ShellAnalysis {
  const text = typeof command === 'string' ? command.trim() : ''
  const result: ShellAnalysis = {
    parseOk: false,
    compound: false,
    dynamic: false,
    statements: [],
    parseErrors: [],
    warnings: [],
    modifiesEnvironment: false,
    invokesShell: false,
  }

  if (text === '') {
    result.parseErrors.push(PARSE_ERROR.EMPTY)
    result.warnings.push(warningForCode(PARSE_ERROR.EMPTY))
    return result
  }

  const scan = scanCommand(text)
  const codes: ParseErrorCode[] = scan.codes.slice()
  const statements: Statement[] = []
  let invokesShell = false

  for (const segment of scan.segments) {
    const values: string[] = segment.tokens.map((token) => token.value)
    const split = splitSimpleCommand(values)
    const first = values[0]
    let program: string | null = split.program

    if (first === '&' || first === '.') {
      addCode(codes, first === '&' ? PARSE_ERROR.CALL_OPERATOR : PARSE_ERROR.DOT_SOURCE)
      // 调用运算符/点源的目标如果是 shell 或 `.ps1` 脚本，就与直接执行
      // `cmd /c ...` / `.\build.ps1` 等价，必须同样进入 shell 再入硬边界。
      const target = values[1]
      if (typeof target === 'string' && classifyShellProgram(target)) invokesShell = true
    } else if (program === null) {
      addCode(codes, PARSE_ERROR.INVALID_PROGRAM)
    } else if (
      program !== program.trim() ||
      program.startsWith('-') ||
      /[\\/]$/u.test(program) ||
      /[\u0000-\u001f\u007f]/u.test(program)
    ) {
      // 带多余空白的名字、形如选项的名字、目录路径与控制字符都不是程序名。
      program = null
      addCode(codes, PARSE_ERROR.INVALID_PROGRAM)
    } else if (
      program.startsWith('$') ||
      program.startsWith('@') ||
      program.startsWith('[') ||
      program.includes('::')
    ) {
      // 变量、splat、数组/哈希表或类型表达式不是程序。扫描器通常已经报告过对应的
      // 错误码；这里再补一次，好让被拒绝的程序总是带有机器可读的理由，即使扫描器把
      // 相关字符当成了字面字符。
      if (program.includes('$(')) addCode(codes, PARSE_ERROR.SUBEXPRESSION)
      else if (program.startsWith('$')) addCode(codes, PARSE_ERROR.VARIABLE)
      else if (program.startsWith('@(')) addCode(codes, PARSE_ERROR.ARRAY_EXPRESSION)
      else if (program.startsWith('@{')) addCode(codes, PARSE_ERROR.HASHTABLE)
      else if (/^@[A-Za-z_]/u.test(program)) addCode(codes, PARSE_ERROR.VARIABLE)
      else addCode(codes, PARSE_ERROR.EXPRESSION)
      program = null
    } else if (/[*?]/u.test(program)) {
      // 带通配符的程序名无法静态解析。
      program = null
      addCode(codes, PARSE_ERROR.EXPRESSION)
    } else if (classifyShellProgram(program)) {
      invokesShell = true
      addCode(codes, PARSE_ERROR.SHELL_INVOCATION)
    }

    statements.push({ program, args: split.args, raw: segment.raw })
  }

  // 表达式运算符仍保留在 args 中，但当运算符后面跟着好几个裸词时，把命令标记为动态：
  // 这说明该参数是由表达式而不是字面 token 拼出来的。
  for (const statement of statements) {
    const values: string[] = statement.program === null ? statement.args : [statement.program, ...statement.args]
    for (let index = 1; index < values.length; index += 1) {
      if (!OPERATOR_TOKENS.includes(values[index].toLowerCase())) continue
      const bareWordsAfter = values.slice(index + 1).filter((value) => !value.startsWith('-'))
      if (bareWordsAfter.length >= 2) {
        addCode(codes, PARSE_ERROR.OPERATOR)
        break
      }
    }
  }

  if (statements.length === 0) addCode(codes, PARSE_ERROR.EMPTY)

  const compound = scan.separators.length > 0 || codes.some((code) => COMPOUND_CODES.includes(code))
  const dynamic = codes.some((code) => DYNAMIC_CODES.includes(code))
  const environment = detectManagedEnvironmentWrite(text)

  result.compound = compound
  result.dynamic = dynamic
  result.statements = statements
  result.parseErrors = codes
  result.invokesShell = invokesShell
  result.modifiesEnvironment = environment.value
  result.warnings = codes.map((code) => warningForCode(code))
  if (environment.value) {
    const written = environment.names.length > 0 ? `（${environment.names.join('、')}）` : ''
    result.warnings.push(`该命令写入了受管理的环境变量${written}`)
  }
  result.parseOk =
    scan.complete &&
    codes.length === 0 &&
    statements.length === 1 &&
    statements[0].program !== null &&
    !result.compound &&
    !result.dynamic &&
    !result.invokesShell

  return result
}

/**
 * 为展示目的汇总一次分析结果的风险。
 *
 * 这只是展示辅助函数：它不含任何策略，其 `level` 永远不是判定结果。无法作为一条静态
 * 命令解析出来的结果一律为 `high`。
 */
export function summariseRisk(result: unknown): RiskSummary {
  const analysis: Record<string, unknown> =
    result !== null && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const parseOk = analysis.parseOk === true
  const compound = analysis.compound === true
  const dynamic = analysis.dynamic === true
  const invokesShell = analysis.invokesShell === true
  const modifiesEnvironment = analysis.modifiesEnvironment === true
  const parseErrors: string[] = Array.isArray(analysis.parseErrors)
    ? analysis.parseErrors.filter((code: unknown): code is string => typeof code === 'string')
    : []

  const reasons: string[] = []
  if (!parseOk) {
    reasons.push(
      parseErrors.length > 0
        ? `无法确认它是一条静态命令（${parseErrors.join('、')}）`
        : '无法确认它是一条静态命令',
    )
  }
  if (invokesShell) reasons.push('会重新进入 shell 或解释器层')
  if (modifiesEnvironment) reasons.push('会修改受管理的环境变量')
  if (compound) reasons.push('是复合命令：包含多条语句、管道（pipe）、重定向或链式调用')
  if (dynamic) reasons.push('是动态命令：包含变量、子表达式、脚本块或表达式')

  let level: RiskLevel = 'none'
  if (!parseOk || invokesShell || modifiesEnvironment) level = 'high'
  else if (compound || dynamic) level = 'medium'

  return { level, reasons }
}
