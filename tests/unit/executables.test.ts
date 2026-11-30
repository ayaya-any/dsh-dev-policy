/**
 * 程序身份解析的单元测试：原生程序与可信包管理器垫片。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveExecutableIdentity } from '../../src/security/executables.js'

const WORKSPACE = process.cwd()

test('可信安装目录中的 npm/pnpm/yarn 垫片在 node.exe 同级时可信', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-executable-shim-'))
  const previousPath = process.env.PATH
  try {
    writeFileSync(join(directory, 'node.exe'), '')
    writeFileSync(join(directory, 'npm.cmd'), '@echo off\r\n')
    process.env.PATH = directory

    const trusted = resolveExecutableIdentity('npm', [directory], WORKSPACE)
    assert.equal(trusted.trusted, true)
    assert.ok(trusted.path !== null && trusted.path.toLowerCase().endsWith('npm.cmd'))

    const untrusted = resolveExecutableIdentity('npm', [], WORKSPACE)
    assert.equal(untrusted.trusted, false)

    writeFileSync(join(directory, 'evil.cmd'), '@echo off\r\n')
    assert.equal(resolveExecutableIdentity('evil', [directory], WORKSPACE).trusted, false)
  } finally {
    process.env.PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  }
})

test('垫片缺少同级 node.exe 时不可信', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-executable-shim-no-node-'))
  const previousPath = process.env.PATH
  try {
    writeFileSync(join(directory, 'npm.cmd'), '@echo off\r\n')
    process.env.PATH = directory
    assert.equal(resolveExecutableIdentity('npm', [directory], WORKSPACE).trusted, false)
  } finally {
    process.env.PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  }
})

test('原生 node.exe 在可信目录中可信，普通脚本路径仍需人工', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-executable-native-'))
  const previousPath = process.env.PATH
  try {
    writeFileSync(join(directory, 'node.exe'), '')
    process.env.PATH = directory
    assert.equal(resolveExecutableIdentity('node', [directory], WORKSPACE).trusted, true)
    assert.equal(resolveExecutableIdentity('node.exe', [directory], WORKSPACE).trusted, true)
  } finally {
    process.env.PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  }
})
