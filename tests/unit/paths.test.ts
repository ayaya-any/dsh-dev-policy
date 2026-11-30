/**
 * `src/security/paths.ts` 的单元测试。
 *
 * 在包根目录下运行：
 *   node --test dist/tests/unit/paths.test.js
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  describePath,
  expandPlaceholders,
  isAbsolutePath,
  isProtectedPath,
  isWithin,
  matchPattern,
  normalisePath,
  physicalPath,
  physicalPathSync,
  resolveTarget,
} from '../../src/security/paths.js'

test('normalisePath unifies separators, collapses dot segments and keeps drive case', () => {
  assert.equal(normalisePath('C:/Users/Dev/../Dev/src'), 'C:\\Users\\Dev\\src')
  assert.equal(normalisePath('C:\\a//b\\.\\c\\'), 'C:\\a\\b\\c')
  assert.equal(normalisePath('C:foo'), 'C:\\foo')
  assert.equal(normalisePath('C:'), 'C:\\')
  assert.equal(normalisePath('c:\\Mixed\\Case'), 'c:\\Mixed\\Case')
  assert.equal(normalisePath('C:\\a\\..\\..\\..'), 'C:\\')
  assert.equal(normalisePath('\\\\server\\share\\\\dir\\..\\keep'), '\\\\server\\share\\keep')
  assert.equal(normalisePath('//server/share/./x'), '\\\\server\\share\\x')
  assert.equal(normalisePath('\\\\?\\C:\\temp\\..\\x'), '\\\\?\\C:\\x')
  assert.equal(normalisePath('a\\b\\..\\..\\..\\c'), '..\\c')
  assert.equal(normalisePath('.'), '.')
  assert.equal(normalisePath('/tmp/x'), '\\tmp\\x')
  assert.equal(normalisePath(''), '')
  assert.equal(normalisePath(null), '')
  assert.equal(normalisePath(42), '')
})

test('isAbsolutePath distinguishes absolute, UNC, device, drive-relative and relative', () => {
  assert.equal(isAbsolutePath('C:\\x'), true)
  assert.equal(isAbsolutePath('C:/x'), true)
  assert.equal(isAbsolutePath('C:foo'), false)
  assert.equal(isAbsolutePath('C:'), false)
  assert.equal(isAbsolutePath('\\x'), false)
  assert.equal(isAbsolutePath('\\\\server\\share'), true)
  assert.equal(isAbsolutePath('\\\\?\\C:\\x'), true)
  assert.equal(isAbsolutePath('relative\\path'), false)
  assert.equal(isAbsolutePath(''), false)
  assert.equal(isAbsolutePath(null), false)
})

test('isWithin compares components case-insensitively', () => {
  assert.equal(isWithin('C:\\a', 'C:\\a\\b'), true)
  assert.equal(isWithin('C:\\a\\b', 'C:\\a'), false)
  assert.equal(isWithin('C:\\a', 'C:\\ab'), false)
  assert.equal(isWithin('C:\\a', 'C:\\a'), true)
  assert.equal(isWithin('c:\\A', 'C:\\a\\B'), true)
  assert.equal(isWithin('C:\\', 'C:\\anything'), true)
  assert.equal(isWithin('C:\\a', 'D:\\a\\b'), false)
  assert.equal(isWithin('C:\\a\\b', 'C:\\a\\b\\c\\d'), true)
  assert.equal(isWithin('\\\\server\\share', '\\\\server\\share\\dir'), true)
  assert.equal(isWithin('\\\\server\\share', '\\\\server\\other\\dir'), false)
  assert.equal(isWithin('C:\\a', 'C:\\a\\..\\ab'), false)
  assert.equal(isWithin('C:\\a\\b', 'C:\\a\\b\\'), true)
  assert.equal(isWithin('C:\\a', 'C:\\a\\b\\..'), true)
  assert.equal(isWithin('C:\\a', 'C:\\a b'), false)
  assert.equal(isWithin(null, 'C:\\x'), false)
  assert.equal(isWithin('C:\\a', 42), false)
})

test('describePath classifies forms and rejects device, ADS, illegal and spoofing paths', () => {
  const absolute = describePath('C:\\ws\\src\\app.js')
  assert.equal(absolute.input, 'C:\\ws\\src\\app.js')
  assert.equal(absolute.kind, 'absolute')
  assert.equal(absolute.absolute, true)
  assert.equal(absolute.rejected, false)
  assert.equal(absolute.reason, null)

  const unc = describePath('\\\\server\\share\\dir')
  assert.equal(unc.kind, 'unc')
  assert.equal(unc.absolute, true)
  assert.equal(unc.rejected, false)

  const driveRelative = describePath('C:temp\\x')
  assert.equal(driveRelative.kind, 'drive-relative')
  assert.equal(driveRelative.absolute, false)
  assert.equal(driveRelative.rejected, false)

  // 盘符后的冒号不是备用数据流。
  assert.equal(describePath('C:\\file.txt').rejected, false)
  assert.equal(describePath('C:\\dir\\file.txt').kind, 'absolute')
  assert.equal(describePath('C:file.txt').kind, 'drive-relative')

  const device = describePath('\\\\?\\C:\\ws\\x')
  assert.equal(device.kind, 'device')
  assert.equal(device.rejected, true)
  assert.equal(device.reason, 'device-path')
  assert.equal(describePath('\\\\.\\pipe\\name').kind, 'device')
  assert.equal(describePath('\\\\??\\C:\\x').kind, 'device')

  const stream = describePath('C:\\ws\\file.txt:stream')
  assert.equal(stream.kind, 'ads')
  assert.equal(stream.rejected, true)
  assert.equal(stream.reason, 'alternate-data-stream')

  const illegal = describePath('C:\\ws\\bad<name>.txt')
  assert.equal(illegal.kind, 'invalid')
  assert.equal(illegal.rejected, true)
  assert.equal(illegal.reason, 'illegal-character')
  assert.equal(describePath('C:\\ws\\star*name').reason, 'illegal-character')

  const trailingDot = describePath('C:\\ws\\secret.')
  assert.equal(trailingDot.kind, 'absolute')
  assert.equal(trailingDot.rejected, true)
  assert.equal(trailingDot.reason, 'trailing-dot-or-space')
  assert.equal(describePath('C:\\ws\\secret ').reason, 'trailing-dot-or-space')
  assert.equal(describePath('C:\\ws\\sub.\\x').reason, 'trailing-dot-or-space')

  const empty = describePath('')
  assert.equal(empty.kind, 'empty')
  assert.equal(empty.rejected, false)

  assert.equal(describePath('src\\app.js').kind, 'relative')
  assert.equal(describePath('\\rooted').kind, 'relative')

  const notAString = describePath(null)
  assert.equal(notAString.rejected, true)
  assert.equal(notAString.reason, 'not-a-string')

  const incompleteUnc = describePath('\\\\server')
  assert.equal(incompleteUnc.kind, 'invalid')
  assert.equal(incompleteUnc.reason, 'incomplete-unc-prefix')
})

test('resolveTarget resolves relative candidates and detects escapes', () => {
  const root = 'C:\\ws'

  const inside = resolveTarget(root, 'src\\app.js')
  assert.equal(inside.absolute, 'C:\\ws\\src\\app.js')
  assert.equal(inside.withinWorkspace, true)
  assert.equal(inside.reason, null)

  const collapsed = resolveTarget(root, 'src\\nested\\..\\deep\\file.txt')
  assert.equal(collapsed.absolute, 'C:\\ws\\src\\deep\\file.txt')
  assert.equal(collapsed.withinWorkspace, true)

  assert.equal(resolveTarget(root, 'C:\\ws\\lib\\x.js').withinWorkspace, true)
  assert.equal(resolveTarget(root, 'C:\\ws').withinWorkspace, true)

  const escape = resolveTarget(root, '..\\evil.txt')
  assert.equal(escape.absolute, 'C:\\evil.txt')
  assert.equal(escape.withinWorkspace, false)
  assert.equal(escape.reason, 'outside-workspace')

  const absoluteEscape = resolveTarget(root, 'C:\\other\\x')
  assert.equal(absoluteEscape.absolute, 'C:\\other\\x')
  assert.equal(absoluteEscape.reason, 'outside-workspace')

  assert.equal(resolveTarget(root, 'D:\\other\\x').withinWorkspace, false)
  assert.equal(resolveTarget('C:\\WS', 'c:\\ws\\inside\\x').withinWorkspace, true)

  const driveRelative = resolveTarget(root, 'C:temp\\x')
  assert.equal(driveRelative.withinWorkspace, false)
  assert.equal(driveRelative.reason, 'drive-relative-path')

  assert.equal(resolveTarget(root, '\\\\?\\C:\\ws\\x').reason, 'device-path')
  assert.equal(resolveTarget(root, 'sub\\file.txt:stream').reason, 'alternate-data-stream')
  assert.equal(resolveTarget(root, 'sub\\bad<name>').reason, 'illegal-character')
  assert.equal(resolveTarget(root, 'sub\\trailing. ').reason, 'trailing-dot-or-space')

  const empty = resolveTarget(root, '')
  assert.equal(empty.withinWorkspace, false)
  assert.equal(empty.reason, 'empty-path')

  assert.equal(resolveTarget('', 'x').reason, 'missing-workspace-root')
  assert.equal(resolveTarget('ws', 'x').reason, 'workspace-root-not-absolute')

  const rootRelative = resolveTarget(root, '\\x')
  assert.equal(rootRelative.absolute, 'C:\\x')
  assert.equal(rootRelative.withinWorkspace, false)
})

test('expandPlaceholders replaces known names only', () => {
  assert.equal(expandPlaceholders('${WORKSPACE}/src', { WORKSPACE: 'C:\\ws' }), 'C:\\ws/src')
  assert.equal(expandPlaceholders('${A}-${B}-${A}', { A: '1', B: '2' }), '1-2-1')
  assert.equal(expandPlaceholders('${UNKNOWN}/x', { OTHER: 'y' }), '${UNKNOWN}/x')
  assert.equal(
    expandPlaceholders('${ProgramFiles(x86)}\\App', { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }),
    'C:\\Program Files (x86)\\App',
  )
  assert.equal(expandPlaceholders('plain text', {}), 'plain text')
  assert.equal(expandPlaceholders('${COUNT}', { COUNT: 3 }), '3')
  assert.equal(expandPlaceholders('${A}', { A: null }), '${A}')
  assert.equal(expandPlaceholders('${A}', null), '${A}')
  assert.equal(expandPlaceholders(null, {}), '')
})

test('matchPattern supports *, ** and ? case-insensitively', () => {
  assert.equal(matchPattern('C:\\ws\\src\\a.js', 'C:\\ws\\src\\*'), true)
  assert.equal(matchPattern('C:\\ws\\src\\deep\\a.js', 'C:\\ws\\src\\*'), false)
  assert.equal(matchPattern('C:\\ws\\src\\deep\\a.js', 'C:\\ws\\src\\**'), true)
  assert.equal(matchPattern('C:\\ws\\src\\deep\\a.js', '**\\a.js'), true)
  assert.equal(matchPattern('C:\\ws\\a.js', 'C:\\ws\\**\\a.js'), true)
  assert.equal(matchPattern('C:\\WS\\SRC\\A.JS', 'c:\\ws\\src\\a.js'), true)
  assert.equal(matchPattern('C:/ws/src/a.js', 'C:\\ws\\src\\*.js'), true)
  assert.equal(matchPattern('C:\\ws\\a.js', 'C:\\ws\\?.js'), true)
  assert.equal(matchPattern('C:\\ws\\ab.js', 'C:\\ws\\?.js'), false)
  assert.equal(matchPattern('C:\\ws\\notes.ssh.txt', '**\\.ssh\\**'), false)
  assert.equal(matchPattern('C:\\ws\\.ssh\\id_rsa', '**\\.ssh\\**'), true)
  assert.equal(matchPattern('C:\\ws\\.ssh', '**\\.ssh'), true)
  assert.equal(matchPattern('C:\\ws\\src', '.dsh-work\\**'), false)
  assert.equal(matchPattern('C:\\ws\\Program Files (x86)\\app.exe', 'C:\\ws\\Program Files (x86)\\**'), true)
  assert.equal(matchPattern(null, '*'), false)
  assert.equal(matchPattern('x', ''), false)
})

test('isProtectedPath protects credentials, DSH home, system paths and repo config', () => {
  const options = {
    workspaceRoot: 'C:\\ws',
    userProfile: 'C:\\Users\\dev',
    dshHome: 'C:\\Users\\dev\\.dsh',
  }

  const ssh = isProtectedPath('C:\\Users\\dev\\.ssh\\id_rsa', options)
  assert.equal(ssh.protected, true)
  assert.equal(ssh.category, 'credentials')
  assert.ok(ssh.matchedBy !== null && ssh.matchedBy.includes('.ssh'))

  // 受保护的目录按组件在任何位置命中，包括相对目标与项目工作区内部。
  assert.equal(isProtectedPath('x\\.ssh\\id_rsa', options).protected, true)
  assert.equal(isProtectedPath('C:\\ws\\.ssh\\id_rsa', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.aws\\credentials', options).category, 'credentials')
  assert.equal(isProtectedPath('C:\\Users\\dev\\.azure\\accessTokens.json', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.config\\gcloud\\credentials.db', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.gnupg\\private-keys-v1.d\\key', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.npmrc', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.pypirc', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.netrc', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.git-credentials', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.docker\\config.json', options).protected, true)
  assert.equal(isProtectedPath('C:\\Users\\dev\\.kube\\config', options).protected, true)

  // 仓库配置与钩子。
  const gitConfig = isProtectedPath('C:\\ws\\.git\\config', options)
  assert.equal(gitConfig.protected, true)
  assert.equal(gitConfig.category, 'repository-config')
  assert.equal(isProtectedPath('C:\\ws\\.git\\hooks\\pre-commit', options).category, 'repository-config')
  assert.equal(isProtectedPath('C:\\ws\\.GIT\\Config', options).category, 'repository-config')

  // Windows 系统根目录。
  assert.equal(isProtectedPath('C:\\Windows\\System32\\cmd.exe', options).category, 'system')
  assert.equal(isProtectedPath('C:\\Program Files\\App\\app.exe', options).category, 'system')
  assert.equal(isProtectedPath('C:\\ProgramData\\state.bin', options).category, 'system')

  // DSH 主目录内部：显式覆盖值，以及由用户目录推导出的默认值。
  assert.equal(isProtectedPath('C:\\Users\\dev\\.dsh\\profiles\\dev\\config.json', options).category, 'dsh-home')
  assert.equal(
    isProtectedPath('C:\\Users\\dev\\.dsh\\sessions\\abc.json', { userProfile: 'C:\\Users\\dev' }).category,
    'dsh-home',
  )

  // 普通工作区文件不受保护……
  assert.equal(isProtectedPath('C:\\Users\\dev\\notes.ssh.txt', options).protected, false)
  assert.equal(isProtectedPath('C:\\ws\\notes.ssh.txt', options).protected, false)
  assert.equal(isProtectedPath('C:\\ws\\notes.npmrc.txt', options).protected, false)
  assert.equal(isProtectedPath('C:\\ws\\.ssh-backup\\key', options).protected, false)
  assert.equal(isProtectedPath('C:\\ws\\src\\index.js', options).protected, false)
  // ……并且 `..` 会在匹配之前折叠掉，因此无法伪装成同级目录。
  assert.equal(isProtectedPath('C:\\ws\\x\\.ssh\\..\\notes.txt', options).protected, false)
})

test('isProtectedPath supports extra patterns and literal paths', () => {
  const options = {
    workspaceRoot: 'C:\\ws',
    userProfile: 'C:\\Users\\dev',
    dshHome: 'C:\\Users\\dev\\.dsh',
    extraPatterns: ['${WORKSPACE}/secrets/**', 'C:\\ws\\private', '.env'],
  }

  const secret = isProtectedPath('C:\\ws\\secrets\\key.pem', options)
  assert.equal(secret.protected, true)
  assert.equal(secret.category, 'custom')
  assert.ok(secret.matchedBy !== null && secret.matchedBy.includes('secrets'))

  assert.equal(isProtectedPath('secrets\\key.pem', options).protected, true)
  assert.equal(isProtectedPath('C:\\ws\\private\\note.txt', options).protected, true)
  assert.equal(isProtectedPath('C:\\ws\\private-other\\note.txt', options).protected, false)
  assert.equal(isProtectedPath('C:\\other\\secrets\\key.pem', options).protected, false)

  // 相对模式锚定在工作区根目录，因此裸 `.env` 只保护根目录下的那个文件；要在任意深度
  // 命中必须写成 `**`。
  assert.equal(isProtectedPath('C:\\ws\\.env', options).protected, true)
  assert.equal(isProtectedPath('C:\\ws\\src\\.env', options).protected, false)
  assert.equal(isProtectedPath('.env', options).protected, true)
  assert.equal(isProtectedPath('C:\\other\\.env', options).protected, false)

  const anywhere = { ...options, extraPatterns: ['**\\.env'] }
  assert.equal(isProtectedPath('C:\\ws\\src\\.env', anywhere).protected, true)
  assert.equal(isProtectedPath('C:\\other\\.env', anywhere).protected, true)
  assert.equal(isProtectedPath('C:\\ws\\.dsh-work\\build\\out.dll').protected, false)

  // 恶意的选项形状会被忽略，而不是抛异常。
  assert.equal(isProtectedPath(null).protected, false)
  assert.equal(isProtectedPath('C:\\ws\\x', null).protected, false)
  assert.equal(
    // 运行时防御：故意传入非数组的 `extraPatterns`。
    isProtectedPath('C:\\ws\\x', { extraPatterns: 'not-an-array' as unknown as string[] }).protected,
    false,
  )
})

test('physicalPath resolves a real directory junction', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-paths-'))
  try {
    const target = join(base, 'target')
    const marker = join(target, 'marker.txt')
    await mkdir(target)
    await writeFile(marker, 'hi', 'utf8')

    const normal = await physicalPath(marker)
    assert.equal(normal.exists, true)
    assert.equal(normal.linkKind, 'none')
    assert.equal(normal.error, null)
    assert.equal(normalisePath(normal.physical).toLowerCase(), normalisePath(marker).toLowerCase())

    const junction = join(base, 'junction')
    let junctionCreated = false
    try {
      await symlink(target, junction, 'junction')
      junctionCreated = true
    } catch (error) {
      t.diagnostic(`无法创建 junction：${(error as NodeJS.ErrnoException).code}`)
    }

    if (junctionCreated) {
      const linked = await physicalPath(junction)
      assert.equal(linked.exists, true)
      // Node 的 lstat 在 Windows 上把 junction 报告为目录；实现按 realpath 与父目录比较区分，
      // 因此这里必须看到 'junction'，物理目标仍须精确核对。
      assert.equal(linked.linkKind, 'junction')
      assert.equal(linked.error, null)
      assert.equal(normalisePath(linked.physical).toLowerCase(), normalisePath(target).toLowerCase())

      const throughLink = await physicalPath(join(junction, 'marker.txt'))
      assert.equal(throughLink.exists, true)
      assert.equal(throughLink.linkKind, 'none')
      assert.equal(normalisePath(throughLink.physical).toLowerCase(), normalisePath(marker).toLowerCase())

      // 决策链是同步的，必须使用同一个物理解析结果。
      const syncThroughLink = physicalPathSync(join(junction, 'marker.txt'))
      assert.equal(syncThroughLink.error, null)
      assert.equal(normalisePath(syncThroughLink.physical).toLowerCase(), normalisePath(marker).toLowerCase())

      const missingTail = await physicalPath(join(junction, 'missing', 'file.txt'))
      assert.equal(missingTail.exists, false)
      assert.equal(missingTail.linkKind, 'unknown')
      assert.equal(
        normalisePath(missingTail.physical).toLowerCase(),
        normalisePath(join(target, 'missing', 'file.txt')).toLowerCase(),
      )
    } else {
      // 创建 junction 并不保证成功（权限、非 NTFS 临时目录），因此跳过 linkKind 断言，
      // 而不是伪造它。
      assert.ok(true, '无法创建 junction；跳过 linkKind 断言')
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('isProtectedPath follows a junction into a credential directory', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-paths-protected-link-'))
  let link = ''
  try {
    const home = join(base, 'home')
    const ssh = join(home, '.ssh')
    const workspace = join(base, 'ws')
    await mkdir(ssh, { recursive: true })
    await mkdir(workspace)
    link = join(workspace, 'ssh-link')
    let created = false
    try {
      await symlink(ssh, link, 'junction')
      created = true
    } catch {
      // 受限环境无法创建 junction 时跳过，不伪造通过。
    }
    if (created) {
      const verdict = isProtectedPath(join(link, 'id_rsa'), {
        userProfile: home,
        workspaceRoot: workspace,
      })
      assert.equal(verdict.protected, true)
      assert.equal(verdict.category, 'credentials')
    } else {
      assert.ok(true, '无法创建 junction；跳过链接受保护路径断言')
    }
  } finally {
    if (link !== '') {
      await rm(link, { recursive: true, force: true }).catch(() => {})
    }
    await rm(base, { recursive: true, force: true })
  }
})

test('physicalPath never throws on missing or hostile input', async () => {
  const missing = await physicalPath(`C:\\dsh-missing-${Date.now()}\\x.txt`)
  assert.equal(missing.exists, false)
  assert.equal(missing.linkKind, 'unknown')
  assert.equal(missing.error, null)
  assert.equal(typeof missing.physical, 'string')

  const empty = await physicalPath('')
  assert.equal(empty.exists, false)
  assert.equal(empty.linkKind, 'unknown')
  assert.equal(empty.error, 'empty-path')

  const notAString = await physicalPath(null)
  assert.equal(notAString.error, 'empty-path')
  assert.equal(typeof notAString.physical, 'string')
})

test('pure helpers never throw on hostile input', () => {
  const hostile: unknown[] = [null, undefined, 0, 42, {}, [], true, Symbol('x')]
  for (const value of hostile) {
    assert.equal(typeof normalisePath(value), 'string')
    assert.equal(typeof isAbsolutePath(value), 'boolean')
    assert.equal(typeof isWithin(value, value), 'boolean')
    assert.equal(typeof describePath(value).kind, 'string')
    assert.equal(typeof describePath(value).rejected, 'boolean')
    assert.equal(typeof resolveTarget(value, value).withinWorkspace, 'boolean')
    assert.equal(typeof expandPlaceholders(value, value), 'string')
    assert.equal(typeof matchPattern(value, value), 'boolean')
    assert.equal(typeof isProtectedPath(value).protected, 'boolean')
  }
})
