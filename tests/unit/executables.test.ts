/**
 * 程序身份解析的单元测试：原生程序与可信包管理器垫片。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveExecutableIdentity } from '../../src/security/executables.js'
import { bindExecutable } from '../../src/executor/dev-exec.js'
import type { Analysis } from '../../src/core/contracts.js'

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

test('可信目录中的 Maven/Gradle 批处理垫片可信，任意脚本仍不可信', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-executable-build-shim-'))
  const previousPath = process.env.PATH
  try {
    writeFileSync(join(directory, 'mvn.cmd'), '@echo off\r\n')
    process.env.PATH = directory
    const mvn = resolveExecutableIdentity('mvn', [directory], WORKSPACE)
    assert.equal(mvn.trusted, true)
    assert.ok(mvn.path !== null && mvn.path.toLowerCase().endsWith('mvn.cmd'))

    writeFileSync(join(directory, 'custom.cmd'), '@echo off\r\n')
    assert.equal(resolveExecutableIdentity('custom', [directory], WORKSPACE).trusted, false)
  } finally {
    process.env.PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  }
})

test('默认信任用户级 .cargo/bin 中的原生工具', () => {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-executable-profile-'))
  const bin = join(profile, '.cargo', 'bin')
  const previousPath = process.env.PATH
  const previousProfile = process.env.USERPROFILE
  try {
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'cargo.exe'), '')
    process.env.USERPROFILE = profile
    process.env.PATH = bin
    const identity = resolveExecutableIdentity('cargo', [], WORKSPACE)
    assert.equal(identity.trusted, true)
    assert.ok(identity.path !== null && identity.path.toLowerCase().endsWith('cargo.exe'))

    // 用户名下的非工具链程序不能借同一目录获得信任。
    writeFileSync(join(bin, 'git.exe'), '')
    assert.equal(resolveExecutableIdentity('git', [], WORKSPACE).trusted, false)
  } finally {
    process.env.PATH = previousPath
    process.env.USERPROFILE = previousProfile
    rmSync(profile, { recursive: true, force: true })
  }
})

test('绑定程序时保留 rustup 代理的命令名与 argv[0]', () => {
  const analysis = (command: string, path: string): Analysis => ({
    parseOk: true,
    compound: false,
    dynamic: false,
    executables: [{ command, path, trusted: true, fingerprint: null }],
  }) as Analysis

  assert.equal(bindExecutable('cargo build', analysis('cargo', 'C:\\Users\\admin\\.cargo\\bin\\rustup.exe')), 'cargo build')
  assert.equal(
    bindExecutable('git status', analysis('git', 'C:\\Program Files\\Git\\cmd\\git.exe')),
    "& 'C:\\Program Files\\Git\\cmd\\git.exe' 'status'",
  )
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
