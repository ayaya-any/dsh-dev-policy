/**
 * 保守 PowerShell 命令分析器的单元测试。
 *
 * 运行方式：node --test dist/tests/unit/powershell.test.js
 *
 * 断言刻意锁死机器可读的错误码：调用方与策略兜底会逐字比较它们。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  analyseShellCommand,
  detectManagedEnvironmentWrite,
  firstNonOptionIndex,
  hasFlag,
  isManagedEnvironmentName,
  MANAGED_ENVIRONMENT_NAMES,
  optionValue,
  PARSE_ERROR,
  splitSimpleCommand,
  summariseRisk,
  tokenize,
} from '../../src/parser/powershell.js'

/* -------------------------------------------------------------------------- */
/* 应当通过的命令                                                             */
/* -------------------------------------------------------------------------- */

test('accepts single literal Windows dev commands', () => {
  const positives = [
    { command: 'git status', program: 'git', args: ['status'] },
    { command: 'git diff --cached', program: 'git', args: ['diff', '--cached'] },
    { command: 'cargo check --all-targets', program: 'cargo', args: ['check', '--all-targets'] },
    { command: 'npm run build', program: 'npm', args: ['run', 'build'] },
    { command: 'cmake --build .dsh-work/build', program: 'cmake', args: ['--build', '.dsh-work/build'] },
  ]
  for (const positive of positives) {
    const result = analyseShellCommand(positive.command)
    assert.equal(result.parseOk, true, `${positive.command} 应当干净地解析`)
    assert.equal(result.compound, false)
    assert.equal(result.dynamic, false)
    assert.equal(result.invokesShell, false)
    assert.equal(result.modifiesEnvironment, false)
    assert.deepEqual(result.parseErrors, [])
    assert.deepEqual(result.warnings, [])
    assert.equal(result.statements.length, 1)
    assert.equal(result.statements[0].program, positive.program)
    assert.deepEqual(result.statements[0].args, positive.args)
    assert.equal(result.statements[0].raw, positive.command)
  }
})

test('result objects expose exactly the documented keys', () => {
  const analysis = analyseShellCommand('git status')
  assert.deepEqual(Object.keys(analysis).sort(), [
    'compound',
    'dynamic',
    'invokesShell',
    'modifiesEnvironment',
    'parseErrors',
    'parseOk',
    'statements',
    'warnings',
  ])
  const tokenized = tokenize('git status')
  assert.deepEqual(Object.keys(tokenized).sort(), ['complete', 'errors', 'tokens'])
})

test('quoted literals and literal arguments survive tokenisation', () => {
  const spacedPath = analyseShellCommand('"C:\\Program Files\\Git\\bin\\git.exe" status')
  assert.equal(spacedPath.parseOk, true)
  assert.equal(spacedPath.statements[0].program, 'C:\\Program Files\\Git\\bin\\git.exe')
  assert.deepEqual(spacedPath.statements[0].args, ['status'])

  const quotedArgument = analyseShellCommand('git add "src/a b.ts"')
  assert.equal(quotedArgument.parseOk, true)
  assert.deepEqual(quotedArgument.statements[0].args, ['add', 'src/a b.ts'])

  const literalDollar = analyseShellCommand("git commit -m 'cost $5'")
  assert.equal(literalDollar.parseOk, true)
  assert.deepEqual(literalDollar.statements[0].args, ['commit', '-m', 'cost $5'])

  const formatArgument = analyseShellCommand('git log --pretty=format:%h')
  assert.equal(formatArgument.parseOk, true)

  const repeatedWhitespace = analyseShellCommand('git   status')
  assert.equal(repeatedWhitespace.parseOk, true)
  assert.equal(repeatedWhitespace.statements[0].raw, 'git   status')

  const trailingNewline = analyseShellCommand('git status\n')
  assert.equal(trailingNewline.parseOk, true)
})

test('separators inside quotes are not statement separators', () => {
  const quotedSemicolon = analyseShellCommand('git commit -m "a;b"')
  assert.equal(quotedSemicolon.parseOk, true)
  assert.deepEqual(quotedSemicolon.parseErrors, [])
  assert.deepEqual(quotedSemicolon.statements[0].args, ['commit', '-m', 'a;b'])

  const quotedPipe = analyseShellCommand('echo "a|b"')
  assert.equal(quotedPipe.parseOk, true)
  assert.equal(quotedPipe.compound, false)

  const multilineString = analyseShellCommand('git commit -m "line1\nline2"')
  assert.equal(multilineString.parseOk, true)
  assert.equal(multilineString.compound, false)
})

test('a dot argument is not dot-sourcing', () => {
  const result = analyseShellCommand('cmake -S . -B build')
  assert.equal(result.parseOk, true)
  assert.deepEqual(result.parseErrors, [])
  assert.deepEqual(result.statements[0].args, ['-S', '.', '-B', 'build'])
})

/* -------------------------------------------------------------------------- */
/* 分词器                                                                     */
/* -------------------------------------------------------------------------- */

test('tokenize splits literal words and preserves Windows backslashes', () => {
  assert.deepEqual(tokenize('git diff --cached'), {
    tokens: ['git', 'diff', '--cached'],
    complete: true,
    errors: [],
  })
  assert.deepEqual(tokenize('a\tb'), { tokens: ['a', 'b'], complete: true, errors: [] })
  assert.deepEqual(tokenize('"C:\\Program Files\\Git\\bin\\git.exe" status'), {
    tokens: ['C:\\Program Files\\Git\\bin\\git.exe', 'status'],
    complete: true,
    errors: [],
  })
})

test('tokenize honours single-quoted literals and double-quoted interpolation', () => {
  const single = tokenize("'literal $x'")
  assert.deepEqual(single.tokens, ['literal $x'])
  assert.equal(single.complete, true)
  assert.deepEqual(single.errors, [])

  const doubled = tokenize("'It''s'")
  assert.deepEqual(doubled.tokens, ["It's"])
  assert.equal(doubled.complete, true)

  const interpolated = tokenize('"interpolated $x"')
  assert.deepEqual(interpolated.tokens, ['interpolated $x'])
  assert.equal(interpolated.complete, true)
  assert.deepEqual(interpolated.errors, [PARSE_ERROR.VARIABLE])
})

test('tokenize refuses unterminated quotes and partial tokens', () => {
  const unterminatedDouble = tokenize('"unterminated')
  assert.deepEqual(unterminatedDouble.tokens, [])
  assert.equal(unterminatedDouble.complete, false)
  assert.deepEqual(unterminatedDouble.errors, [PARSE_ERROR.UNBALANCED_QUOTE])

  const unterminatedAfterWord = tokenize('git "unterminated')
  assert.deepEqual(unterminatedAfterWord.tokens, ['git'])
  assert.equal(unterminatedAfterWord.complete, false)
  assert.deepEqual(unterminatedAfterWord.errors, [PARSE_ERROR.UNBALANCED_QUOTE])

  const unterminatedSingle = tokenize("git 'oops")
  assert.deepEqual(unterminatedSingle.tokens, ['git'])
  assert.equal(unterminatedSingle.complete, false)
  assert.deepEqual(unterminatedSingle.errors, [PARSE_ERROR.UNBALANCED_QUOTE])
})

test('tokenize reports constructs instead of hiding them', () => {
  assert.deepEqual(tokenize('Write-Output $(Get-Date)').errors, [PARSE_ERROR.SUBEXPRESSION])
  assert.deepEqual(tokenize('git log > out.txt').errors, [PARSE_ERROR.REDIRECT])
  assert.deepEqual(tokenize('git log --newline\nnext').errors, [PARSE_ERROR.SEPARATOR])
})

/* -------------------------------------------------------------------------- */
/* 复合结构                                                                   */
/* -------------------------------------------------------------------------- */

test('semicolons and newlines are compound and isolate statements', () => {
  for (const command of ['git status; git diff', 'git status\ngit diff', 'git status\r\ngit diff']) {
    const result = analyseShellCommand(command)
    assert.equal(result.parseOk, false, `${JSON.stringify(command)} 不得干净地解析`)
    assert.equal(result.compound, true)
    assert.deepEqual(result.parseErrors, [PARSE_ERROR.SEPARATOR])
    assert.deepEqual(result.statements, [
      { program: 'git', args: ['status'], raw: 'git status' },
      { program: 'git', args: ['diff'], raw: 'git diff' },
    ])
  }

  const trailingSeparator = analyseShellCommand('git status;')
  assert.equal(trailingSeparator.compound, true)
  assert.equal(trailingSeparator.parseOk, false)
  assert.deepEqual(trailingSeparator.parseErrors, [PARSE_ERROR.SEPARATOR])
})

test('pipelines are compound and each stage is isolated', () => {
  const result = analyseShellCommand('git log | Select-String foo')
  assert.equal(result.parseOk, false)
  assert.equal(result.compound, true)
  assert.deepEqual(result.parseErrors, [PARSE_ERROR.PIPE])
  assert.deepEqual(result.statements, [
    { program: 'git', args: ['log'], raw: 'git log' },
    { program: 'Select-String', args: ['foo'], raw: 'Select-String foo' },
  ])
})

test('every redirection form is compound and reports redirect', () => {
  const redirections = [
    'git log > out.txt',
    'git log >> out.txt',
    'git log < in.txt',
    'git log 2> err.txt',
    'git log 2>> err.txt',
    'git log 2>&1',
    'git log *> all.txt',
    'git log 1> out.txt',
  ]
  for (const command of redirections) {
    const result = analyseShellCommand(command)
    assert.equal(result.parseOk, false, `${command} 不得干净地解析`)
    assert.equal(result.compound, true, `${command} 必须是复合命令`)
    assert.deepEqual(result.parseErrors, [PARSE_ERROR.REDIRECT], `${command} 的错误码`)
  }

  const twoInputOneAll = analyseShellCommand('git log 2>&1')
  assert.deepEqual(twoInputOneAll.statements[0].args, ['log'])
})

test('&& and || chains are compound', () => {
  for (const command of ['git status && git diff', 'git status || git diff']) {
    const result = analyseShellCommand(command)
    assert.equal(result.parseOk, false)
    assert.equal(result.compound, true)
    assert.deepEqual(result.parseErrors, [PARSE_ERROR.CHAIN])
    assert.equal(result.statements.length, 2)
  }
})

/* -------------------------------------------------------------------------- */
/* 动态结构                                                                   */
/* -------------------------------------------------------------------------- */

test('the call operator and dot-sourcing are dynamic and hide the program', () => {
  const call = analyseShellCommand('& git status')
  assert.equal(call.parseOk, false)
  assert.equal(call.dynamic, true)
  assert.deepEqual(call.parseErrors, [PARSE_ERROR.CALL_OPERATOR])
  assert.equal(call.statements[0].program, null)
  assert.deepEqual(call.statements[0].args, ['git', 'status'])

  const windowsPathCall = analyseShellCommand("& 'C:\\Program Files\\x.exe' --flag")
  assert.equal(windowsPathCall.parseOk, false)
  assert.equal(windowsPathCall.dynamic, true)
  assert.deepEqual(windowsPathCall.parseErrors, [PARSE_ERROR.CALL_OPERATOR])
  assert.equal(windowsPathCall.statements[0].program, null)
  assert.deepEqual(windowsPathCall.statements[0].args, ['C:\\Program Files\\x.exe', '--flag'])

  const dotSourced = analyseShellCommand('. .\\build.ps1')
  assert.equal(dotSourced.parseOk, false)
  assert.equal(dotSourced.dynamic, true)
  assert.deepEqual(dotSourced.parseErrors, [PARSE_ERROR.DOT_SOURCE])
  assert.equal(dotSourced.statements[0].program, null)
  assert.deepEqual(dotSourced.statements[0].args, ['.\\build.ps1'])
})

test('call operator and dot-source into a shell or .ps1 script are shell re-entry', () => {
  assert.equal(analyseShellCommand('& git status').invokesShell, false)
  assert.equal(analyseShellCommand("& 'C:\\Windows\\System32\\cmd.exe' /c echo hi").invokesShell, true)
  assert.equal(analyseShellCommand('. .\\build.ps1').invokesShell, true)
})

test('variables and subexpressions are dynamic', () => {
  const variable = analyseShellCommand('Write-Output $x')
  assert.equal(variable.parseOk, false)
  assert.equal(variable.dynamic, true)
  assert.deepEqual(variable.parseErrors, [PARSE_ERROR.VARIABLE])

  const environment = analyseShellCommand('Write-Output $env:PATH')
  assert.deepEqual(environment.parseErrors, [PARSE_ERROR.VARIABLE])
  assert.equal(environment.parseOk, false)

  const subexpression = analyseShellCommand('Write-Output $(Get-Date)')
  assert.equal(subexpression.dynamic, true)
  assert.deepEqual(subexpression.parseErrors, [PARSE_ERROR.SUBEXPRESSION])
  assert.equal(subexpression.parseOk, false)

  const splat = analyseShellCommand('git status @args')
  assert.deepEqual(splat.parseErrors, [PARSE_ERROR.VARIABLE])
  assert.equal(splat.parseOk, false)

  const interpolated = analyseShellCommand('git commit -m "version $tag"')
  assert.deepEqual(interpolated.parseErrors, [PARSE_ERROR.VARIABLE])
  assert.equal(interpolated.parseOk, false)
})

test('script blocks, array expressions and hashtable literals are dynamic', () => {
  const scriptBlock = analyseShellCommand('Where-Object { $_.Name }')
  assert.equal(scriptBlock.dynamic, true)
  assert.equal(scriptBlock.parseOk, false)
  assert.deepEqual(scriptBlock.parseErrors, [PARSE_ERROR.SCRIPT_BLOCK, PARSE_ERROR.VARIABLE])

  const arrayExpression = analyseShellCommand('Write-Output @(1)')
  assert.equal(arrayExpression.dynamic, true)
  assert.deepEqual(arrayExpression.parseErrors, [PARSE_ERROR.ARRAY_EXPRESSION])

  const hashtable = analyseShellCommand('Write-Output @{a=1}')
  assert.equal(hashtable.dynamic, true)
  assert.deepEqual(hashtable.parseErrors, [PARSE_ERROR.HASHTABLE])

  const doubledQuotes = analyseShellCommand('git commit -m "say ""hi"""')
  assert.equal(doubledQuotes.dynamic, true)
  assert.deepEqual(doubledQuotes.parseErrors, [PARSE_ERROR.QUOTE_ESCAPE])
})

test('grouping parentheses are dynamic', () => {
  const result = analyseShellCommand('(git status)')
  assert.equal(result.parseOk, false)
  assert.equal(result.dynamic, true)
  assert.deepEqual(result.parseErrors, [PARSE_ERROR.PARENTHESIS])
})

test('here-strings, backtick escapes and stop-parsing are refused', () => {
  const hereString = analyseShellCommand('Write-Output @"\nhello\n"@')
  assert.equal(hereString.parseOk, false)
  assert.deepEqual(hereString.parseErrors, [PARSE_ERROR.HERE_STRING])

  const hereStringLiteral = analyseShellCommand("Write-Output @'\nhello\n'@")
  assert.equal(hereStringLiteral.parseOk, false)
  assert.deepEqual(hereStringLiteral.parseErrors, [PARSE_ERROR.HERE_STRING])

  const continuation = analyseShellCommand('git status `\n--short')
  assert.equal(continuation.parseOk, false)
  assert.equal(continuation.dynamic, true)
  assert.deepEqual(continuation.parseErrors, [PARSE_ERROR.LINE_CONTINUATION])

  const backtickEscape = analyseShellCommand('Write-Output a`tb')
  assert.equal(backtickEscape.parseOk, false)
  assert.equal(backtickEscape.dynamic, true)
  assert.deepEqual(backtickEscape.parseErrors, [PARSE_ERROR.BACKTICK])

  const stopParsing = analyseShellCommand('git status --% --oneline')
  assert.equal(stopParsing.parseOk, false)
  assert.deepEqual(stopParsing.parseErrors, [PARSE_ERROR.STOP_PARSING])
})

test('expression operators are kept as args but marked dynamic', () => {
  const formatOperator = analyseShellCommand('Write-Output a -f b c')
  assert.equal(formatOperator.parseOk, false)
  assert.equal(formatOperator.dynamic, true)
  assert.deepEqual(formatOperator.parseErrors, [PARSE_ERROR.OPERATOR])
  assert.deepEqual(formatOperator.statements[0].args, ['a', '-f', 'b', 'c'])

  const forcePush = analyseShellCommand('git push -f origin main')
  assert.deepEqual(forcePush.parseErrors, [PARSE_ERROR.OPERATOR])
  assert.equal(forcePush.parseOk, false)
})

/* -------------------------------------------------------------------------- */
/* shell 再入                                                                 */
/* -------------------------------------------------------------------------- */

test('shell and interpreter invocation is reported and never clean', () => {
  const invocations = [
    'iex "git push"',
    'Invoke-Expression "git push"',
    'Invoke-Command -ScriptBlock { git push }',
    'Start-Job { git push }',
    'Start-Process powershell -ArgumentList "-Command","git push"',
    'cmd /c dir',
    'powershell -Command "git status"',
    'pwsh -EncodedCommand ZQBjAGgAbwA=',
    'pwsh',
    'build.ps1',
  ]
  for (const command of invocations) {
    const result = analyseShellCommand(command)
    assert.equal(result.invokesShell, true, `${command} 必须重新进入 shell`)
    assert.equal(result.parseOk, false, `${command} 不得干净地解析`)
    assert.ok(result.parseErrors.includes(PARSE_ERROR.SHELL_INVOCATION), `${command} 的错误码`)
  }

  assert.deepEqual(analyseShellCommand('iex "git push"').parseErrors, [PARSE_ERROR.SHELL_INVOCATION])
  assert.deepEqual(analyseShellCommand('cmd /c dir').parseErrors, [PARSE_ERROR.SHELL_INVOCATION])
  assert.deepEqual(analyseShellCommand('powershell -Command "git status"').parseErrors, [
    PARSE_ERROR.SHELL_INVOCATION,
  ])
  assert.equal(analyseShellCommand('git status').invokesShell, false)
})

/* -------------------------------------------------------------------------- */
/* 非法输入                                                                   */
/* -------------------------------------------------------------------------- */

test('empty and invalid programs are refused', () => {
  for (const command of ['', '   ', '\n\t ', '# just a comment']) {
    const result = analyseShellCommand(command)
    assert.equal(result.parseOk, false, `${JSON.stringify(command)} 不得解析`)
    assert.deepEqual(result.parseErrors, [PARSE_ERROR.EMPTY])
    assert.deepEqual(result.statements, [])
  }

  const nonString = analyseShellCommand(null)
  assert.equal(nonString.parseOk, false)
  assert.deepEqual(nonString.parseErrors, [PARSE_ERROR.EMPTY])

  const quotedWhitespace = analyseShellCommand('"   " foo')
  assert.equal(quotedWhitespace.parseOk, false)
  assert.deepEqual(quotedWhitespace.parseErrors, [PARSE_ERROR.INVALID_PROGRAM])
  assert.equal(quotedWhitespace.statements[0].program, null)

  const emptyQuotes = analyseShellCommand('""')
  assert.equal(emptyQuotes.parseOk, false)
  assert.deepEqual(emptyQuotes.parseErrors, [PARSE_ERROR.INVALID_PROGRAM])

  const optionLikeProgram = analyseShellCommand('-h')
  assert.equal(optionLikeProgram.parseOk, false)
  assert.deepEqual(optionLikeProgram.parseErrors, [PARSE_ERROR.INVALID_PROGRAM])

  const directoryProgram = analyseShellCommand("'C:\\Tools\\' status")
  assert.equal(directoryProgram.parseOk, false)
  assert.deepEqual(directoryProgram.parseErrors, [PARSE_ERROR.INVALID_PROGRAM])

  const paddedProgram = analyseShellCommand('"  git  " status')
  assert.equal(paddedProgram.parseOk, false)
  assert.deepEqual(paddedProgram.parseErrors, [PARSE_ERROR.INVALID_PROGRAM])

  const controlCharacterProgram = analyseShellCommand('\u0000')
  assert.equal(controlCharacterProgram.parseOk, false)
  assert.deepEqual(controlCharacterProgram.parseErrors, [PARSE_ERROR.INVALID_PROGRAM])
})

test('analysis never throws and parseOk never hides a problem', () => {
  const inputs = [
    '',
    '   ',
    '&&',
    '|',
    '||',
    '(',
    ')',
    '`',
    '"',
    "'",
    '@"',
    '@',
    '@wrong',
    ';',
    '>',
    '>>',
    '2>&1',
    '$',
    '${',
    '${env:}',
    '\u0000',
    '\uFEFFgit status',
    'git\r',
    'git\n',
    '::',
    '[',
    ']',
    '{',
    '}',
    'git status |',
    '| git status',
    '&',
    '.',
    'git --%',
  ]
  for (const input of inputs) {
    const result = analyseShellCommand(input)
    assert.equal(typeof result.parseOk, 'boolean', `${JSON.stringify(input)} 的 parseOk`)
    assert.deepEqual(Object.keys(result).sort(), [
      'compound',
      'dynamic',
      'invokesShell',
      'modifiesEnvironment',
      'parseErrors',
      'parseOk',
      'statements',
      'warnings',
    ])
    assert.equal(Array.isArray(result.statements), true)
    assert.equal(Array.isArray(result.parseErrors), true)
    assert.equal(Array.isArray(result.warnings), true)
    if (result.parseOk) {
      assert.deepEqual(result.parseErrors, [], `${JSON.stringify(input)} 的干净结果`)
      assert.equal(result.compound, false)
      assert.equal(result.dynamic, false)
      assert.equal(result.invokesShell, false)
      assert.equal(result.statements.length, 1)
      assert.notEqual(result.statements[0].program, null)
    } else {
      assert.equal(
        result.parseErrors.length > 0,
        true,
        `被拒绝的输入 ${JSON.stringify(input)} 必须给出理由`,
      )
    }
  }
})

test('unterminated quoting is refused', () => {
  const result = analyseShellCommand('git commit -m "unterminated')
  assert.equal(result.parseOk, false)
  assert.equal(result.parseErrors.includes(PARSE_ERROR.UNBALANCED_QUOTE), true)
  assert.deepEqual(result.statements[0].args, ['commit', '-m'])
})

/* -------------------------------------------------------------------------- */
/* 受管环境变量写入                                                           */
/* -------------------------------------------------------------------------- */

test('detectManagedEnvironmentWrite reports managed writes', () => {
  assert.deepEqual(detectManagedEnvironmentWrite('$env:PATH = "C:\\tools"'), { value: true, names: ['PATH'] })
  assert.deepEqual(detectManagedEnvironmentWrite("$env:CARGO_HOME = 'd'"), {
    value: true,
    names: ['CARGO_HOME'],
  })
  assert.deepEqual(detectManagedEnvironmentWrite('$env:DSH_HOME = "x"'), { value: true, names: ['DSH_HOME'] })
  assert.deepEqual(detectManagedEnvironmentWrite('$env:TEMP = "x"'), { value: true, names: ['TEMP'] })
  assert.deepEqual(detectManagedEnvironmentWrite('$env:TMP = "x"'), { value: true, names: ['TMP'] })
  assert.deepEqual(detectManagedEnvironmentWrite('$env:PATH += ";C:\\tools"'), { value: true, names: ['PATH'] })
  assert.deepEqual(detectManagedEnvironmentWrite('$env:FOO = "x"'), { value: false, names: ['FOO'] })
  assert.deepEqual(detectManagedEnvironmentWrite('Get-ChildItem $env:PATH'), { value: false, names: [] })
})

test('detectManagedEnvironmentWrite reports persistent mechanisms', () => {
  assert.deepEqual(detectManagedEnvironmentWrite('setx CARGO_HOME C:\\cargo'), {
    value: true,
    names: ['CARGO_HOME'],
  })
  assert.deepEqual(detectManagedEnvironmentWrite('setx /M PATH "C:\\x"'), { value: true, names: ['PATH'] })
  assert.deepEqual(detectManagedEnvironmentWrite('[Environment]::SetEnvironmentVariable("PATH","x","User")'), {
    value: true,
    names: ['PATH'],
  })
  assert.deepEqual(detectManagedEnvironmentWrite('[System.Environment]::SetEnvironmentVariable("FOO","x")'), {
    value: true,
    names: ['FOO'],
  })
  assert.deepEqual(detectManagedEnvironmentWrite('Set-Item -Path Env:PATH -Value "x"'), {
    value: true,
    names: ['PATH'],
  })
  assert.deepEqual(detectManagedEnvironmentWrite('Write-Output "setx PATH x"'), { value: false, names: [] })
  assert.deepEqual(detectManagedEnvironmentWrite(undefined), { value: false, names: [] })
})

test('managed environment names are recognised case-insensitively', () => {
  assert.equal(isManagedEnvironmentName('PATH'), true)
  assert.equal(isManagedEnvironmentName('path'), true)
  assert.equal(isManagedEnvironmentName('CARGO_HOME'), true)
  assert.equal(isManagedEnvironmentName('DSH_ANYTHING'), true)
  assert.equal(isManagedEnvironmentName('FOO'), false)
  assert.equal(isManagedEnvironmentName(null), false)
  assert.equal(MANAGED_ENVIRONMENT_NAMES.includes('TEMP'), true)
  assert.equal(Object.isFrozen(MANAGED_ENVIRONMENT_NAMES), true)
})

test('analyseShellCommand lifts the managed environment flag', () => {
  const assignment = analyseShellCommand('$env:PATH = "C:\\tools"')
  assert.equal(assignment.modifiesEnvironment, true)
  assert.equal(assignment.parseOk, false)
  assert.equal(assignment.dynamic, true)

  const setx = analyseShellCommand('setx CARGO_HOME C:\\cargo')
  assert.equal(setx.modifiesEnvironment, true)
  assert.equal(setx.parseOk, true)

  const harmless = analyseShellCommand('git status')
  assert.equal(harmless.modifiesEnvironment, false)
})

/* -------------------------------------------------------------------------- */
/* 辅助函数                                                                   */
/* -------------------------------------------------------------------------- */

test('splitSimpleCommand removes quotes and refuses to guess operators', () => {
  assert.deepEqual(splitSimpleCommand([]), { program: null, args: [] })
  assert.deepEqual(splitSimpleCommand(['git', 'status']), { program: 'git', args: ['status'] })
  assert.deepEqual(splitSimpleCommand(['&', 'C:\\Program Files\\x.exe']), {
    program: null,
    args: ['C:\\Program Files\\x.exe'],
  })
  assert.deepEqual(splitSimpleCommand(['.', '.\\x.ps1']), { program: null, args: ['.\\x.ps1'] })
  assert.deepEqual(splitSimpleCommand(['', 'foo']), { program: null, args: ['foo'] })
})

test('firstNonOptionIndex skips options and option values', () => {
  assert.equal(firstNonOptionIndex(['-C', 'repo', 'status'], ['-C']), 2)
  assert.equal(firstNonOptionIndex(['-C', 'repo', 'status']), 1)
  assert.equal(firstNonOptionIndex(['--no-pager', 'status']), 1)
  assert.equal(firstNonOptionIndex(['--version']), -1)
  assert.equal(firstNonOptionIndex(['--', 'status']), 1)
  assert.equal(firstNonOptionIndex(['-']), 0)
  assert.equal(firstNonOptionIndex([]), -1)
  assert.equal(firstNonOptionIndex(['-S', '.', '-B', 'build'], ['-S', '-B']), -1)
  assert.equal(firstNonOptionIndex(['-S', '.', '-B', 'build', '--target', 'x'], ['-S', '-B']), 5)
})

test('optionValue supports long, separated and attached values', () => {
  assert.equal(optionValue(['-C', 'repo', 'status'], '-C'), 'repo')
  assert.equal(optionValue(['--prefix=/x'], ['--prefix']), '/x')
  assert.equal(optionValue(['--prefix', '/x'], '--prefix'), '/x')
  assert.equal(optionValue(['-S.', '-Bbuild'], ['-S']), '.')
  assert.equal(optionValue(['-S.', '-Bbuild'], ['-B']), 'build')
  assert.equal(optionValue(['-C'], '-C'), null)
  assert.equal(optionValue(['--prefix'], '--prefix'), null)
  assert.equal(optionValue(['-c', 'x'], '-C'), null)
  assert.equal(optionValue(['--other', 'x'], '--prefix'), null)
  assert.equal(optionValue([], '--prefix'), null)
})

test('hasFlag is case-insensitive and understands --flag=value', () => {
  assert.equal(hasFlag(['--cached'], '--cached'), true)
  assert.equal(hasFlag(['--cached'], '--CACHED'), true)
  assert.equal(hasFlag(['--color=always'], '--color'), true)
  assert.equal(hasFlag(['-s'], '-S'), true)
  assert.equal(hasFlag(['--cached'], '--color'), false)
  assert.equal(hasFlag([], '--cached'), false)
  assert.equal(hasFlag(['--cached'], ['--other', '--cached']), true)
})

/* -------------------------------------------------------------------------- */
/* 风险摘要与常量                                                             */
/* -------------------------------------------------------------------------- */

test('summariseRisk levels and reasons', () => {
  const clean = summariseRisk(analyseShellCommand('git status'))
  assert.equal(clean.level, 'none')
  assert.deepEqual(clean.reasons, [])

  const compound = summariseRisk(analyseShellCommand('git log | more'))
  assert.equal(compound.level, 'high')
  assert.equal(compound.reasons.length >= 1, true)
  // 文案已改成中文，但原因里仍然内嵌机器可读的错误码，因此按错误码断言。
  assert.equal(compound.reasons.some((reason) => reason.includes('pipe')), true)

  const mediumCompound = summariseRisk({ parseOk: true, compound: true, dynamic: false })
  assert.equal(mediumCompound.level, 'medium')
  assert.equal(mediumCompound.reasons.length, 1)

  const mediumDynamic = summariseRisk({ parseOk: true, compound: false, dynamic: true })
  assert.equal(mediumDynamic.level, 'medium')

  const shell = summariseRisk({ parseOk: true, invokesShell: true })
  assert.equal(shell.level, 'high')
  // 中文说明里保留了 `shell` 这个标识符。
  assert.equal(shell.reasons.some((reason) => reason.includes('shell')), true)

  const environment = summariseRisk({ parseOk: true, modifiesEnvironment: true })
  assert.equal(environment.level, 'high')

  const missing = summariseRisk(null)
  assert.equal(missing.level, 'high')
  assert.equal(missing.reasons.length, 1)
})

test('parse error codes are stable', () => {
  assert.equal(PARSE_ERROR.EMPTY, 'empty')
  assert.equal(PARSE_ERROR.INVALID_PROGRAM, 'invalid-program')
  assert.equal(PARSE_ERROR.UNBALANCED_QUOTE, 'unbalanced-quote')
  assert.equal(PARSE_ERROR.QUOTE_ESCAPE, 'quote-escape')
  assert.equal(PARSE_ERROR.SEPARATOR, 'separator')
  assert.equal(PARSE_ERROR.PIPE, 'pipe')
  assert.equal(PARSE_ERROR.REDIRECT, 'redirect')
  assert.equal(PARSE_ERROR.CHAIN, 'chain')
  assert.equal(PARSE_ERROR.CALL_OPERATOR, 'call-operator')
  assert.equal(PARSE_ERROR.DOT_SOURCE, 'dot-source')
  assert.equal(PARSE_ERROR.VARIABLE, 'variable')
  assert.equal(PARSE_ERROR.SUBEXPRESSION, 'subexpression')
  assert.equal(PARSE_ERROR.SCRIPT_BLOCK, 'script-block')
  assert.equal(PARSE_ERROR.ARRAY_EXPRESSION, 'array-expression')
  assert.equal(PARSE_ERROR.HASHTABLE, 'hashtable')
  assert.equal(PARSE_ERROR.HERE_STRING, 'here-string')
  assert.equal(PARSE_ERROR.LINE_CONTINUATION, 'line-continuation')
  assert.equal(PARSE_ERROR.BACKTICK, 'backtick')
  assert.equal(PARSE_ERROR.PARENTHESIS, 'parenthesis')
  assert.equal(PARSE_ERROR.EXPRESSION, 'expression')
  assert.equal(PARSE_ERROR.OPERATOR, 'operator')
  assert.equal(PARSE_ERROR.STOP_PARSING, 'stop-parsing')
  assert.equal(PARSE_ERROR.SHELL_INVOCATION, 'shell-invocation')
  assert.equal(Object.isFrozen(PARSE_ERROR), true)
})
