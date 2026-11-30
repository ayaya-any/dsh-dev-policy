/** 程序身份只从文件系统确认；不运行 PowerShell、可执行文件或项目脚本。 */
import { realpathSync, statSync } from 'node:fs'
import { win32 as path } from 'node:path'
import { describePath, isWithin } from './paths.js'
import { normaliseExecutable } from '../core/contracts.js'

export interface ExecutableIdentity {
  command: string
  path: string | null
  trusted: boolean
  fingerprint: string | null
}

/** 可信安装目录下、同目录带有可信 node.exe 的包管理器启动垫片。 */
const PACKAGE_MANAGER_SHIMS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn'])

/** 可信安装目录中的构建工具启动垫片（Maven/Gradle 的 .cmd/.bat）。 */
const BUILD_TOOL_SHIMS: ReadonlySet<string> = new Set(['mvn', 'gradle'])

/** rustup 暴露的工具代理；真实文件是 rustup.exe，命令名与文件名不同。 */
const RUSTUP_PROXIES: ReadonlySet<string> = new Set([
  'cargo', 'rustc', 'rustdoc', 'rustup', 'rustfmt', 'cargo-clippy', 'cargo-fmt', 'clippy-driver',
  'rust-gdb', 'rust-lldb', 'rls', 'rust-analyzer',
])

/** 默认信任的用户级工具链目录（可由 tools.trustedRoots 追加，但不可删除）。 */
function defaultToolRoots(): string[] {
  const profile = process.env.USERPROFILE ?? ''
  if (profile === '') return []
  const local = process.env.LOCALAPPDATA ?? ''
  const roaming = process.env.APPDATA ?? ''
  return [
    path.join(profile, '.cargo', 'bin'),
    path.join(profile, '.rustup', 'toolchains'),
    path.join(profile, 'go', 'bin'),
    path.join(profile, '.local', 'bin'),
    path.join(profile, '.dotnet', 'tools'),
    path.join(profile, '.pyenv', 'pyenv-win', 'shims'),
    ...(local === '' ? [] : [
      path.join(local, 'Programs', 'Python'),
      path.join(local, 'Programs', 'Go', 'bin'),
      path.join(local, 'Programs', 'CMake', 'bin'),
    ]),
    ...(roaming === '' ? [] : [path.join(roaming, 'Python')]),
  ]
}

/**
 * 用户级工具链目录只对这些工具名授予信任。
 *
 * 不能把用户目录里的任意 `git.exe`/`ssh.exe` 也当成可信程序；否则 PATH 遮蔽
 * 就能借一个用户可写目录绕过程序身份检查。
 */
const USER_TOOL_PROGRAMS: ReadonlySet<string> = new Set([
  'cargo', 'rustc', 'rustdoc', 'rustup', 'rustfmt', 'cargo-clippy', 'cargo-fmt',
  'clippy-driver', 'rust-analyzer',
  'go', 'gofmt', 'goimports', 'golangci-lint', 'staticcheck',
  'python', 'python3', 'py', 'pip', 'pip3', 'pytest', 'ruff', 'black', 'isort',
  'autopep8', 'yapf', 'flake8', 'mypy', 'pylint', 'pyright', 'poetry', 'pipenv', 'uv',
  'cmake', 'ctest', 'cpack', 'ninja', 'make', 'gmake',
  'mvn', 'gradle',
])

/** 判断路径是否在任一可信根目录内；无法解析的根目录跳过。 */
function withinRoots(roots: readonly string[], target: string): boolean {
  for (const root of roots) {
    if (typeof root !== 'string' || !describePath(root).absolute) continue
    try {
      if (isWithin(realpathSync.native(root), target)) return true
    } catch {
      // 不可解析的根目录不能授予信任。
    }
  }
  return false
}

/** 收集一个文件的身份事实。 */
function fileFacts(target: string): unknown[] | null {
  try {
    const stats = statSync(target)
    if (!stats.isFile()) return null
    return [target.toLowerCase(), stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs]
  } catch {
    return null
  }
}

/**
 * 解析一个包管理器启动垫片。
 *
 * Windows 的 npm/pnpm/yarn 通常是 `.ps1`/`.cmd` 垫片，本身不是原生程序；但 Node
 * 安装器把它们和 `node.exe` 一起放在受信任的安装目录中。只有垫片与同目录的 node.exe
 * 都位于可信根目录时才把垫片视为可信；任何其它脚本仍然需要人工确认。
 */
function packageManagerShim(
  command: string,
  candidate: string,
  physical: string,
  roots: readonly string[],
): unknown[] | null {
  const base = normaliseExecutable(command)
  if (base === null || !PACKAGE_MANAGER_SHIMS.has(base)) return null
  if (!/\.(cmd|bat|ps1)$/i.test(candidate) && !/\.(cmd|bat|ps1)$/i.test(physical)) return null
  if (!withinRoots(roots, physical)) return null

  const nodePath = path.join(path.dirname(physical), 'node.exe')
  let nodePhysical: string
  try {
    nodePhysical = realpathSync.native(nodePath)
  } catch {
    return null
  }
  if (!withinRoots(roots, nodePhysical)) return null
  const nodeFacts = fileFacts(nodePhysical)
  if (nodeFacts === null) return null
  return nodeFacts
}

/**
 * 可信安装目录中的 Maven/Gradle 批处理启动器。
 *
 * 它们本身是 `.cmd`/`.bat`，无法当作原生程序；只有在可信安装根目录内才信任。
 * 工作区里的 `mvnw`/`gradlew` 不在此范围内，仍然需要人工确认。
 */
function buildToolShim(command: string, physical: string, roots: readonly string[]): boolean {
  const base = normaliseExecutable(command)
  if (base === null || !BUILD_TOOL_SHIMS.has(base)) return false
  if (!/\.(cmd|bat|ps1)$/i.test(physical)) return false
  return withinRoots(roots, physical)
}

/** 只自动信任原生程序、rustup 代理与可信安装目录中的包管理器垫片。 */
export function resolveExecutableIdentity(command: string, trustedRoots: readonly string[] = [], workspaceRoot = ''): ExecutableIdentity {
  const unknown: ExecutableIdentity = { command, path: null, trusted: false, fingerprint: null }
  const shape = describePath(command)
  if (shape.rejected) return unknown

  const pathExtensions: string[] = path.extname(command)
    ? ['']
    : ['', '.ps1', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
  // 裸程序名走 PATH 时，PowerShell 按 PATHEXT/`.ps1` 解析；不能把无扩展名的
  // Unix 兼容脚本当成 Windows 上实际执行的程序。
  const commandExtensions: string[] = path.extname(command)
    ? ['']
    : ['.ps1', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
  const findFile = (base: string, extensions: readonly string[]): string | null => {
    for (const extension of extensions) {
      const proposed = base + extension
      try { if (statSync(proposed).isFile()) return proposed } catch { /* 缺失的候选继续查找。 */ }
    }
    return null
  }

  let candidate: string | null = null
  const relativePath = !shape.absolute && /[\\/:]/.test(command)
  if (shape.absolute) {
    candidate = findFile(command, pathExtensions)
  } else if (relativePath) {
    // 相对入口仍需人工，但也记录真实文件，防止人工批准后替换程序。
    if (!describePath(workspaceRoot).absolute) return unknown
    candidate = findFile(path.resolve(workspaceRoot, command), pathExtensions)
  } else {
    for (const entry of (process.env.PATH ?? '').split(';')) {
      const directory = entry.replace(/^"|"$/g, '')
      // 相对和空 PATH 项依赖进程 cwd，与会话工作区未必相同，不能跳过后继续猜。
      const directoryShape = describePath(directory)
      if (directoryShape.rejected || !directoryShape.absolute) return unknown
      candidate = findFile(path.join(directory, command), commandExtensions)
      if (candidate) break
    }
  }
  if (!candidate) return unknown
  try {
    const physical = realpathSync.native(candidate)
    const systemRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432,
      ...(process.env.SystemRoot ? [path.join(process.env.SystemRoot, 'System32'), path.join(process.env.SystemRoot, 'SysWOW64')] : [])]
      .filter((root): root is string => typeof root === 'string' && root !== '')
    const trustedInstallRoots = [...trustedRoots, ...systemRoots]
    const userToolRoots = defaultToolRoots()
    const roots = [...trustedInstallRoots, ...userToolRoots]
    const base = normaliseExecutable(command)
    const shimFacts = packageManagerShim(command, candidate, physical, roots)
    const stats = statSync(physical)
    if (!stats.isFile()) return unknown
    const native = /\.(exe|com)$/i.test(candidate) && /\.(exe|com)$/i.test(physical)
      && base === normaliseExecutable(physical)
    const nativeTrusted = native && withinRoots(trustedInstallRoots, physical)
    const userToolTrusted = native && base !== null
      && USER_TOOL_PROGRAMS.has(base)
      && withinRoots(userToolRoots, physical)
    const rustupProxy = base !== null
      && RUSTUP_PROXIES.has(base)
      && /^rustup\.exe$/i.test(path.basename(physical))
      && withinRoots(roots, physical)
    // 垫片必须同时命中 trusted root 与同目录 node.exe；packageManagerShim 已经验证。
    const shimTrusted = shimFacts !== null
    const buildShimTrusted = buildToolShim(command, physical, roots)
    const trusted = !relativePath
      && (nativeTrusted || userToolTrusted || rustupProxy || shimTrusted || buildShimTrusted)
    const fingerprint = JSON.stringify([
      physical.toLowerCase(), stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs,
      ...(shimFacts ?? []),
    ])
    return { command, path: physical, trusted, fingerprint }
  } catch {
    return unknown
  }
}
