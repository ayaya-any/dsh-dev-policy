/**
 * 审计日志与脱敏的单元测试。
 *
 * 覆盖 README/设计里对审计的硬承诺：只写白名单字段、消息脱敏、按大小轮转、按天保留。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createAuditLog, looksSecret, redact, shortHash } from '../../src/audit/log.js'

test('redact 去除常见机密并截断', () => {
  const redacted = redact('token=supersecret password: hunter2 https://user:pass@example.com/x')
  assert.equal(redacted.includes('supersecret'), false)
  assert.equal(redacted.includes('hunter2'), false)
  assert.equal(redacted.includes('user:pass'), false)
  assert.match(redacted, /\[redacted\]/)

  const long = redact('x'.repeat(500), 10)
  assert.equal(long.length, 11, '截断后追加一个省略号')
  assert.equal(long.endsWith('…'), true)
})

test('looksSecret 与 redact 共用同一套模式', () => {
  assert.equal(looksSecret('bearer=abcdefghijklmnop'), true)
  assert.equal(looksSecret('token: abcdefghijklmnop'), true)
  assert.equal(looksSecret('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), true)
  assert.equal(looksSecret('AKIAABCDEFGHIJKLMNOP'), true)
  assert.equal(looksSecret('sk-abcdefghijklmnopqrst'), true)
  assert.equal(looksSecret('git status --short'), false)
  assert.equal(looksSecret(''), false)
})

test('shortHash 稳定且固定为 12 个十六进制字符', () => {
  assert.equal(shortHash('call-1'), shortHash('call-1'))
  assert.match(shortHash('call-1'), /^[0-9a-f]{12}$/)
})

test('审计记录只保留白名单字段并脱敏消息', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audit-fields-'))
  try {
    const log = createAuditLog({ directory: dir })
    log.record({
      sessionId: 's1',
      callId: 'c1',
      tool: 'dev_exec',
      command: 'RAW COMMAND SHOULD NEVER BE WRITTEN',
      environment: { TOKEN: 'secret' },
      message: 'token=supersecret',
      ruleIds: ['r1', 'r2'],
      unknownField: 'drop me',
    })
    await log.flush()

    const names = await readdir(dir)
    assert.equal(names.length, 1)
    const line = (await readFile(join(dir, names[0]), 'utf8')).trim()
    const entry = JSON.parse(line)
    assert.equal(entry.sessionId, 's1')
    assert.equal(entry.callId, 'c1')
    assert.equal(entry.tool, 'dev_exec')
    assert.deepEqual(entry.ruleIds, ['r1', 'r2'])
    assert.equal('command' in entry, false, '命令原文不写审计')
    assert.equal('environment' in entry, false, '环境变量不写审计')
    assert.equal('unknownField' in entry, false)
    assert.equal(entry.message.includes('supersecret'), false)
    assert.equal(entry.message.includes('[redacted]'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('审计日志按大小轮转', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audit-rotate-'))
  try {
    const log = createAuditLog({ directory: dir, maxFileBytes: 160 })
    log.record({ sessionId: 's1', callId: 'c1', tool: 'dev_exec', message: 'a'.repeat(80) })
    log.record({ sessionId: 's1', callId: 'c2', tool: 'dev_exec', message: 'b'.repeat(80) })
    await log.flush()

    const names = (await readdir(dir)).sort()
    assert.equal(names.length, 2, `应轮转成两个文件：${names.join(', ')}`)
    assert.ok(names.some((name) => name.startsWith('audit-') && !/audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('审计日志按保留天数清理旧文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audit-retention-'))
  try {
    const old = join(dir, 'audit-2020-01-01.jsonl')
    await writeFile(old, '{}\n', 'utf8')
    const log = createAuditLog({
      directory: dir,
      retentionDays: 1,
      clock: { now: () => new Date('2026-01-02T00:00:00.000Z') },
    })
    log.record({ sessionId: 's1', callId: 'c1', tool: 'dev_exec' })
    await log.flush()

    const names = await readdir(dir)
    assert.equal(names.includes('audit-2020-01-01.jsonl'), false)
    assert.ok(names.some((name) => name.startsWith('audit-2026-01-02')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('审计关闭时不创建文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audit-disabled-'))
  try {
    const log = createAuditLog({ directory: dir, enabled: false })
    log.record({ sessionId: 's1', callId: 'c1' })
    await log.flush()
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
