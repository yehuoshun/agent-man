import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, metaFile, readJsonl } from '../store/index.mjs'
import { dayKey, monthKey } from '../core/index.mjs'
import { dir } from './store.mjs'

const SCOPES = new Set(['self', 'private', 'relationships', 'affect', 'shared', 'inbox', 'runtime'])
const FILES = Object.freeze({
  memory: 'memory.jsonl',
  rules: 'rules.jsonl',
  self: 'self.md',
  baseline: 'baseline.json',
})

// 领域门面统一接收 root home 或 { home, owner }。裸字符串是旧调用，保留旧根路径；
// 显式 { home, owner } 才进入新布局；旧 { home } 与字符串一样保留根路径。
// 缺省 owner 只有显式传 owner: undefined 时才解析为 default。
export function contextOf(input) {
  if (typeof input === 'string') {
    if (input.trim() === '') throw new TypeError('数据目录 home 不能为空')
    return { home: input.trim(), owner: null }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('运行上下文必须是 home 字符串或 { home, owner }')
  }
  const home = typeof input.home === 'string' ? input.home.trim() : ''
  if (home === '') throw new TypeError('运行上下文需要非空 home')
  const owner = input.owner === null
    ? null
    : Object.prototype.hasOwnProperty.call(input, 'owner')
      ? path.basename(dir(home, input.owner ?? 'default'))
      : null
  return { ...input, home, owner }
}

export function privateDataFile(input, kind, at, options = {}) {
  const ctx = contextOf(input)
  if (ctx.owner !== null) return privateFile(ctx.home, ctx.owner, kind, at, options)
  return legacyPrivateFile(ctx.home, kind, at, options)
}

export function readablePrivateData(input, kind, at, options = {}) {
  const ctx = contextOf(input)
  if (ctx.owner === null) {
    return { path: legacyPrivateFile(ctx.home, kind, at, options), legacy: false, owner: null }
  }
  return readablePrivate(ctx.home, ctx.owner, kind, at, options)
}

export function privateDataShards(input, kind) {
  const ctx = contextOf(input)
  if (ctx.owner === null) return listLegacyShards(ctx.home, kind).map((path) => ({ path, legacy: false }))
  const currentRoot = shardRoot(ctx.home, ctx.owner, kind)
  const names = shardNames(currentRoot, kind)
  const result = names.map((name) => ({ path: path.join(currentRoot, name), legacy: false }))
  if (ctx.owner === 'default') {
    const present = new Set(names)
    for (const one of listLegacyShards(ctx.home, kind)) {
      if (!present.has(path.basename(one))) result.push({ path: one, legacy: true })
    }
  }
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export function affectDataFile(input, at) {
  const ctx = contextOf(input)
  if (ctx.owner !== null) return scopePath(ctx.home, ctx.owner, 'affect', `affect-${monthKey(at)}.jsonl`)
  return path.join(ctx.home, 'state', `affect-${monthKey(at)}.jsonl`)
}

export function affectMetaFile(input) {
  const ctx = contextOf(input)
  return ctx.owner === null
    ? metaFile(ctx.home)
    : scopePath(ctx.home, ctx.owner, 'affect', 'state.json')
}

export function privateMetaFile(input) {
  const ctx = contextOf(input)
  return ctx.owner === null
    ? metaFile(ctx.home)
    : scopePath(ctx.home, ctx.owner, 'private', 'state.json')
}

export function stateDataFile(input, kind, at) {
  if (kind !== 'judge' && kind !== 'trace') throw new TypeError(`未知状态账类型：${String(kind)}`)
  const ctx = contextOf(input)
  return ctx.owner === null
    ? path.join(ctx.home, 'state', `${kind}-${monthKey(at)}.jsonl`)
    : scopePath(ctx.home, ctx.owner, 'private', `${kind}-${monthKey(at)}.jsonl`)
}

export function stateDataShards(input, kind) {
  const ctx = contextOf(input)
  if (ctx.owner === null) return legacyStateShards(ctx.home, kind)
  const root = scopePath(ctx.home, ctx.owner, 'private')
  const names = stateNames(root, kind)
  const result = names.map((name) => path.join(root, name))
  if (ctx.owner === 'default') {
    const present = new Set(names)
    for (const file of legacyStateShards(ctx.home, kind)) {
      if (!present.has(path.basename(file))) result.push(file)
    }
  }
  return result.sort()
}

export function readableAffectData(input, at) {
  const ctx = contextOf(input)
  const current = affectDataFile(ctx, at)
  if (ctx.owner !== 'default' || fs.existsSync(current)) return current
  return path.join(ctx.home, 'state', `affect-${monthKey(at)}.jsonl`)
}

export function affectDataShards(input) {
  const ctx = contextOf(input)
  if (ctx.owner === null) return legacyAffectShards(ctx.home)
  const root = scopePath(ctx.home, ctx.owner, 'affect')
  const names = affectNames(root)
  const result = names.map((name) => path.join(root, name))
  if (ctx.owner === 'default') {
    const present = new Set(names)
    for (const file of legacyAffectShards(ctx.home)) {
      const name = path.basename(file).replace(/^affect-/, '')
      if (!present.has(name)) result.push(file)
    }
  }
  return result.sort()
}

// 路径生成与读写都要求显式 owner：当前灵魂指针不是读取授权。
export function scopePath(home, owner, scope, ...parts) {
  if (!SCOPES.has(scope)) throw new TypeError(`未知灵魂 scope：${String(scope)}`)
  const safeOwner = path.basename(dir(home, owner))
  const root = scope === 'self' ? path.join(home, 'soul', safeOwner) : path.join(home, 'soul', safeOwner, scope)
  for (const part of parts) safePart(part)
  return path.join(root, ...parts)
}

export function privateFile(home, owner, kind, at, { dayStart = 0 } = {}) {
  if (kind === 'memory' || kind === 'rules') return scopePath(home, owner, 'private', FILES[kind])
  if (kind === 'events') return scopePath(home, owner, 'private', 'events', `${dayKey(at, { dayStart })}.jsonl`)
  if (kind === 'notes' || kind === 'plans') {
    return scopePath(home, owner, 'private', `${kind}-${monthKey(at)}.jsonl`)
  }
  throw new TypeError(`未知私有记录类型：${String(kind)}`)
}

// 同 owner 新文件存在就不读旧文件；读操作绝不创建新文件或目录。
export function readablePrivate(home, owner, kind, at, options = {}) {
  const current = privateFile(home, owner, kind, at, options)
  if (fs.existsSync(current) || owner !== 'default') {
    return { path: current, legacy: false, owner, scope: 'private' }
  }
  let legacy = current
  if (kind === 'memory' || kind === 'rules') legacy = path.join(home, FILES[kind])
  if (kind === 'events') legacy = path.join(home, 'events', `${dayKey(at, options)}.jsonl`)
  if (kind === 'notes' || kind === 'plans') legacy = path.join(home, 'state', `${kind}-${monthKey(at)}.jsonl`)
  return { path: legacy, legacy: legacy !== current, owner, scope: 'private' }
}

export function readPrivate(home, owner, kind, at) {
  const source = readablePrivate(home, owner, kind, at)
  const got = readJsonl(source.path)
  return { ...source, items: got.items, bad: got.bad }
}

export function appendPrivate(home, owner, kind, record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('私有记录必须是对象')
  if (record.owner !== owner) throw new TypeError('私有记录 owner 必须等于路径所属灵魂')
  const file = privateFile(home, owner, kind, record.at)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  appendJsonl(file, record)
  return { owner, scope: 'private', path: file, record }
}

export function readableSelf(home, owner) {
  const current = scopePath(home, owner, 'self', 'self.md')
  if (fs.existsSync(current) || owner !== 'default') {
    return { path: current, legacy: false, owner, scope: 'self' }
  }
  return { path: path.join(home, 'self.md'), legacy: true, owner, scope: 'self' }
}

export function auditFile(home, owner, scope, ...parts) {
  return { owner, scope, path: scopePath(home, owner, scope, ...parts) }
}

function legacyPrivateFile(home, kind, at, { dayStart = 0 } = {}) {
  if (kind === 'memory' || kind === 'rules') return path.join(home, FILES[kind])
  if (kind === 'events') return path.join(home, 'events', `${dayKey(at, { dayStart })}.jsonl`)
  if (kind === 'notes' || kind === 'plans') {
    return path.join(home, 'state', `${kind}-${monthKey(at)}.jsonl`)
  }
  throw new TypeError(`未知私有记录类型：${String(kind)}`)
}

function shardRoot(home, owner, kind) {
  if (kind === 'events') return scopePath(home, owner, 'private', 'events')
  if (kind === 'notes' || kind === 'plans') return scopePath(home, owner, 'private')
  throw new TypeError(`未知私有分片类型：${String(kind)}`)
}

function listLegacyShards(home, kind) {
  const root = kind === 'events' ? path.join(home, 'events') : path.join(home, 'state')
  return shardNames(root, kind).map((name) => path.join(root, name))
}

function shardNames(root, kind) {
  let names = []
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const pattern = kind === 'events' ? /^\d{4}-\d{2}-\d{2}\.jsonl$/
    : new RegExp(`^${kind}-\\d{4}-\\d{2}\\.jsonl$`)
  return names.filter((one) => one.isFile() && pattern.test(one.name)).map((one) => one.name)
}

function affectNames(root) {
  let names = []
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  return names.filter((one) => one.isFile() && /^affect-\d{4}-\d{2}\.jsonl$/.test(one.name))
    .map((one) => one.name)
}

function legacyAffectShards(home) {
  const root = path.join(home, 'state')
  let names = []
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  return names.filter((one) => one.isFile() && /^affect-\d{4}-\d{2}\.jsonl$/.test(one.name))
    .map((one) => path.join(root, one.name))
}

function legacyStateShards(home, kind) {
  return stateNames(path.join(home, 'state'), kind)
    .map((name) => path.join(home, 'state', name))
}

function stateNames(root, kind) {
  let names = []
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const pattern = new RegExp(`^${kind}-\\d{4}-\\d{2}\\.jsonl$`)
  return names.filter((one) => one.isFile() && pattern.test(one.name)).map((one) => one.name)
}

function safePart(value) {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..' || /[/\\]/.test(value)) {
    throw new TypeError(`灵魂路径段不安全：${String(value)}`)
  }
}
