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

/** 只自动信任原生程序。脚本、相对路径及无法完整解析的 PATH 一律交人工。 */
export function resolveExecutableIdentity(command: string, trustedRoots: readonly string[] = [], workspaceRoot = ''): ExecutableIdentity {
  const unknown: ExecutableIdentity = { command, path: null, trusted: false, fingerprint: null }
  const shape = describePath(command)
  if (shape.rejected) return unknown
  let candidate: string | null = null
  const extensions = path.extname(command) ? [''] : ['', '.ps1', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
  const findFile = (base: string): string | null => {
    for (const extension of extensions) {
      const proposed = base + extension
      try { if (statSync(proposed).isFile()) return proposed } catch { /* 缺失的候选继续查找。 */ }
    }
    return null
  }
  const relativePath = !shape.absolute && /[\\/:]/.test(command)
  if (shape.absolute) {
    candidate = findFile(command)
  } else if (relativePath) {
    // 相对入口仍需人工，但也记录真实文件，防止人工批准后替换程序。
    if (!describePath(workspaceRoot).absolute) return unknown
    candidate = findFile(path.resolve(workspaceRoot, command))
  } else {
    for (const entry of (process.env.PATH ?? '').split(';')) {
      const directory = entry.replace(/^"|"$/g, '')
      // 相对和空 PATH 项依赖进程 cwd，与会话工作区未必相同，不能跳过后继续猜。
      const directoryShape = describePath(directory)
      if (directoryShape.rejected || !directoryShape.absolute) return unknown
      candidate = findFile(path.join(directory, command))
      if (candidate) break
    }
  }
  if (!candidate) return unknown
  try {
    const physical = realpathSync.native(candidate)
    const stats = statSync(physical)
    if (!stats.isFile()) return unknown
    const fingerprint = JSON.stringify([physical.toLowerCase(), stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs])
    const systemRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432,
      ...(process.env.SystemRoot ? [path.join(process.env.SystemRoot, 'System32'), path.join(process.env.SystemRoot, 'SysWOW64')] : [])]
    const native = /\.(exe|com)$/i.test(candidate) && /\.(exe|com)$/i.test(physical)
      && normaliseExecutable(command) === normaliseExecutable(physical)
    const trusted = !relativePath && native && [...trustedRoots, ...systemRoots].some((root) => {
      if (typeof root !== 'string' || !describePath(root).absolute) return false
      try { return isWithin(realpathSync.native(root), physical) } catch { return false }
    })
    return { command, path: physical, trusted, fingerprint }
  } catch {
    return unknown
  }
}
