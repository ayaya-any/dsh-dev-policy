/**
 * 一个小而严格的 YAML 子集解析器。
 *
 * dsh-dev-policy 需要读取自己的 YAML 配置文件，因此不能依赖任何 npm 包：从本地目录
 * 安装的 Bundle 会被链接进 profile，无法假定宿主提供依赖树。这个解析器只实现配置
 * schema 允许的子集，其余结构一律按行报错，而不是猜测：
 *
 *   - 按缩进嵌套的块映射与块序列
 *   - 单引号、双引号标量以及普通标量
 *   - 由标量组成的流式序列 `[a, b]` 与流式映射 `{a: b}`
 *   - `true` / `false` / `null` / `~`、整数与浮点数
 *   - `#` 注释、`---` 文档起始行、空行
 *
 * 有意拒绝（每一条都会悄悄改变配置语义）：
 * 锚点与别名（`&`、`*`）、标签（`!!`、`!`）、块标量（`|`、`>`）、
 * 多文档文件、用于缩进的制表符、同一映射内的重复键，以及复杂的映射键。
 */

/** `parseYaml` 的选项。 */
interface ParseOptions {
  /** 来源文件，仅用于报错。 */
  source?: string
}

/** `YamlParseError` 的位置信息。 */
interface ErrorLocation {
  line?: number
  column?: number
  source?: string
}

/** 去掉注释与空行之后的一行有效内容。 */
interface Line {
  indent: number
  text: string
  line: number
}

/** 解析过程中的可变游标。 */
interface ParseState {
  lines: Line[]
  index: number
  source: string | undefined
}

/** 带行列位置的解析错误。 */
export class YamlParseError extends Error {
  // 用 `declare` 只声明类型：属性仍由构造函数按原顺序赋值，运行时形态保持不变。
  declare line: number | undefined
  declare column: number | undefined
  declare source: string | undefined

  constructor(message: string, where: ErrorLocation = {}) {
    const location = where.line === undefined
      ? ''
      : `（第 ${where.line} 行${where.column === undefined ? '' : `，第 ${where.column} 列`}）`
    super(`${message}${location}`)
    this.name = 'YamlParseError'
    this.line = where.line
    this.column = where.column
    this.source = where.source
  }
}

/**
 * 解析受支持子集内的一份 YAML 文档。
 *
 * 返回值是映射、序列或标量；空文档返回 `null`。
 */
export function parseYaml(text: string, options: ParseOptions = {}): unknown {
  const source = options.source
  const lines = toLines(text, source)
  if (lines.length === 0) return null
  const state: ParseState = { lines, index: 0, source }
  const first = lines[0]
  const value = parseBlock(state, first.indent)
  if (state.index < lines.length) {
    const leftover = lines[state.index]
    throw new YamlParseError(`缩进 ${leftover.indent} 处出现意外内容`, {
      line: leftover.line,
      source,
    })
  }
  return value
}

/**
 * 把文档切分成有效行，并在解析开始前拒绝子集之外的写法。
 */
function toLines(text: string, source: string | undefined): Line[] {
  const raw = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const lines: Line[] = []
  let started = false
  for (let i = 0; i < raw.length; i += 1) {
    const rawLine = raw[i]
    const lineNumber = i + 1
    if (rawLine.trim() === '') continue
    if (/^---(\s|$)/.test(rawLine)) {
      if (started) {
        throw new YamlParseError('不支持多文档 YAML', { line: lineNumber, source })
      }
      started = true
      continue
    }
    if (/^\.\.\.(\s|$)/.test(rawLine)) break
    const indentMatch = /^[ ]*/.exec(rawLine)?.[0] ?? ''
    const indent = indentMatch.length
    if (rawLine[indent] === '\t' || /^[ ]*\t/.test(rawLine)) {
      throw new YamlParseError('缩进不允许使用制表符', { line: lineNumber, source })
    }
    const content = stripComment(rawLine.slice(indent), lineNumber, source)
    if (content === '') continue
    lines.push({ indent, text: content, line: lineNumber })
  }
  return lines
}

/**
 * 去掉行尾的 `#` 注释，并正确处理引号。
 */
function stripComment(text: string, lineNumber: number, source: string | undefined): string {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote === "'") {
      if (char === "'") {
        if (text[i + 1] === "'") {
          i += 1
          continue
        }
        quote = ''
      }
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        i += 1
        continue
      }
      if (char === '"') quote = ''
      continue
    }
    if (char === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd()
    }
    if (char === "'" || char === '"') {
      // 引号只有在值 token 的开头才会开启引号标量；普通标量里的撇号
      // （例如 `description: user's config`）保持字面量，与 YAML 的行为一致。
      const before = text.slice(0, i)
      if (/^\s*$/.test(before) || /(^|\s)[-:\[{,]\s*$/.test(before)) quote = char
    }
  }
  if (quote !== '') {
    throw new YamlParseError('引号标量未闭合', { line: lineNumber, source })
  }
  return text.trimEnd()
}

/**
 * 按当前缩进解析一个块（映射或序列）。
 */
function parseBlock(state: ParseState, indent: number): unknown {
  const line = state.lines[state.index]
  if (!line || line.indent < indent) return null
  const level = line.indent
  if (isSequenceItem(line.text)) return parseSequence(state, level)
  return parseMapping(state, level)
}

/**
 * 判断一行内容是否以序列项开头。
 */
function isSequenceItem(text: string): boolean {
  return text === '-' || text.startsWith('- ')
}

/**
 * 解析一个块序列。
 */
function parseSequence(state: ParseState, indent: number): unknown[] {
  const items: unknown[] = []
  while (state.index < state.lines.length) {
    const line = state.lines[state.index]
    if (line.indent !== indent || !isSequenceItem(line.text)) break
    const rest = line.text.slice(1).trim()
    state.index += 1
    if (rest === '') {
      const next = state.lines[state.index]
      items.push(next && next.indent > indent ? parseBlock(state, next.indent) : null)
      continue
    }
    const split = findKeySeparator(rest)
    if (split !== null && !isQuotedScalar(rest)) {
      // 序列项在连字符这一行就开启了一个映射：把剩余内容按“缩进超过连字符”
      // 重新读成映射的第一个键。
      const inlineIndent = indent + (line.text.length - rest.length)
      state.lines.splice(state.index, 0, { indent: inlineIndent, text: rest, line: line.line })
      items.push(parseMapping(state, inlineIndent))
      continue
    }
    items.push(parseScalar(rest, line.line, state.source))
    const next = state.lines[state.index]
    if (next && next.indent > indent) {
      throw new YamlParseError('标量序列项不能包含嵌套内容', {
        line: next.line,
        source: state.source,
      })
    }
  }
  return items
}

/**
 * 解析一个块映射。
 */
function parseMapping(state: ParseState, indent: number): Record<string, unknown> {
  const mapping: Record<string, unknown> = {}
  while (state.index < state.lines.length) {
    const line = state.lines[state.index]
    if (line.indent !== indent) {
      if (line.indent > indent) {
        throw new YamlParseError('意外的缩进', { line: line.line, source: state.source })
      }
      break
    }
    if (isSequenceItem(line.text)) {
      throw new YamlParseError('映射中不能混入序列项', {
        line: line.line,
        source: state.source,
      })
    }
    const split = findKeySeparator(line.text)
    if (split === null) {
      throw new YamlParseError('应为 `key: value`', { line: line.line, source: state.source })
    }
    const key = parseKey(line.text.slice(0, split), line.line, state.source)
    if (Object.prototype.hasOwnProperty.call(mapping, key)) {
      throw new YamlParseError(`重复的键 \`${key}\``, { line: line.line, source: state.source })
    }
    const rest = line.text.slice(split + 1).trim()
    state.index += 1
    if (rest === '') {
      const next = state.lines[state.index]
      // 键下面的块序列可以从键自身的缩进开始。
      const nested = next
        && (next.indent > indent || (next.indent === indent && isSequenceItem(next.text)))
      mapping[key] = nested ? parseBlock(state, next.indent) : null
      continue
    }
    mapping[key] = parseScalar(rest, line.line, state.source)
  }
  return mapping
}

/**
 * 定位分隔映射键与值的 `:`，忽略引号内的冒号以及 `D:/x` 这样的 Windows 盘符。
 */
function findKeySeparator(text: string): number | null {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote !== '') {
      if (quote === "'" && char === "'") {
        if (text[i + 1] === "'") {
          i += 1
          continue
        }
        quote = ''
        continue
      }
      if (quote === '"') {
        if (char === '\\') {
          i += 1
          continue
        }
        if (char === '"') quote = ''
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === '[' || char === '{' || char === ']' || char === '}') return null
    if (char === ':') {
      const next: string | undefined = text[i + 1]
      if (next === undefined || next === ' ' || next === '\t') return i
    }
  }
  return null
}

/**
 * 判断整段内容是否是被引号完整包住的标量。
 */
function isQuotedScalar(text: string): boolean {
  return (text.startsWith("'") && text.endsWith("'") && text.length > 1)
    || (text.startsWith('"') && text.endsWith('"') && text.length > 1)
}

/**
 * 解析映射键：键先按标量解析，再统一成字符串。
 */
function parseKey(text: string, line: number, source: string | undefined): string {
  const trimmed = text.trim()
  if (trimmed === '') throw new YamlParseError('映射键为空', { line, source })
  if (trimmed.startsWith('?') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    throw new YamlParseError('不支持复杂的映射键', { line, source })
  }
  const value = parseScalar(trimmed, line, source)
  if (typeof value !== 'string') return String(value)
  return value
}

/**
 * 解析一个标量：引号字符串、流式集合、布尔、空值、数字或普通标量。
 */
function parseScalar(text: string, line: number, source: string | undefined): unknown {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const first = trimmed[0]
  if (first === '&' || first === '*') {
    throw new YamlParseError('不支持锚点与别名', { line, source })
  }
  if (first === '!') {
    throw new YamlParseError('不支持标签', { line, source })
  }
  if (first === '|' || first === '>') {
    throw new YamlParseError('不支持的块标量', { line, source })
  }
  if (first === '%' || first === '@' || first === '`') {
    throw new YamlParseError(`不支持的普通标量起始字符 \`${first}\``, { line, source })
  }
  if (first === "'" || first === '"') return parseQuoted(trimmed, line, source)
  if (first === '[') return parseFlowSequence(trimmed, line, source)
  if (first === '{') return parseFlowMapping(trimmed, line, source)
  if (trimmed === '~' || /^null$/i.test(trimmed)) return null
  if (/^(true|false)$/i.test(trimmed)) return /^true$/i.test(trimmed)
  if (/^[-+]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(trimmed) && /[.eE]/.test(trimmed)) {
    return Number.parseFloat(trimmed)
  }
  return trimmed
}

/**
 * 解析单引号或双引号标量，并处理双引号内的转义。
 */
function parseQuoted(text: string, line: number, source: string | undefined): string {
  const quote = text[0]
  if (text.length < 2 || !text.endsWith(quote)) {
    throw new YamlParseError('引号标量未闭合', { line, source })
  }
  const body = text.slice(1, -1)
  if (quote === "'") {
    return body.replace(/''/g, "'")
  }
  let out = ''
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = body[i + 1]
    i += 1
    switch (next) {
      case 'n': out += '\n'; break
      case 't': out += '\t'; break
      case 'r': out += '\r'; break
      case '0': out += '\0'; break
      case '\\': out += '\\'; break
      case '"': out += '"'; break
      case '/': out += '/'; break
      case 'u': {
        const hex = body.slice(i + 1, i + 5)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new YamlParseError('无效的 \\u 转义', { line, source })
        }
        out += String.fromCharCode(Number.parseInt(hex, 16))
        i += 4
        break
      }
      default:
        throw new YamlParseError(`不支持的转义 \`\\${next ?? ''}\``, { line, source })
    }
  }
  return out
}

/**
 * 解析流式序列 `[a, b]`。
 */
function parseFlowSequence(text: string, line: number, source: string | undefined): unknown[] {
  if (!text.endsWith(']')) throw new YamlParseError('流式序列未闭合', { line, source })
  const body = text.slice(1, -1).trim()
  if (body === '') return []
  return splitFlow(body, line, source).map((part) => parseScalar(part, line, source))
}

/**
 * 解析流式映射 `{a: b}`。
 */
function parseFlowMapping(text: string, line: number, source: string | undefined): Record<string, unknown> {
  if (!text.endsWith('}')) throw new YamlParseError('流式映射未闭合', { line, source })
  const body = text.slice(1, -1).trim()
  const mapping: Record<string, unknown> = {}
  if (body === '') return mapping
  for (const part of splitFlow(body, line, source)) {
    const split = findKeySeparator(part)
    if (split === null) throw new YamlParseError('流式映射中应为 `key: value`', { line, source })
    const key = parseKey(part.slice(0, split), line, source)
    if (Object.prototype.hasOwnProperty.call(mapping, key)) {
      throw new YamlParseError(`重复的键 \`${key}\``, { line, source })
    }
    mapping[key] = parseScalar(part.slice(split + 1).trim(), line, source)
  }
  return mapping
}

/**
 * 按逗号切分流式集合的内容，忽略引号内与嵌套集合内的逗号。
 */
function splitFlow(body: string, line: number, source: string | undefined): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ''
  let current = ''
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]
    if (quote !== '') {
      current += char
      if (quote === "'" && char === "'") {
        if (body[i + 1] === "'") {
          current += body[i + 1]
          i += 1
          continue
        }
        quote = ''
        continue
      }
      if (quote === '"') {
        if (char === '\\') {
          current += body[i + 1] ?? ''
          i += 1
          continue
        }
        if (char === '"') quote = ''
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    if (char === ']' || char === '}') depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (quote !== '') throw new YamlParseError('引号标量未闭合', { line, source })
  if (depth !== 0) throw new YamlParseError('流式集合括号不配平', { line, source })
  parts.push(current.trim())
  if (parts.some((part) => part === '')) {
    throw new YamlParseError('流式集合中存在空项', { line, source })
  }
  return parts
}
