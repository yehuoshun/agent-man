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

// 命名灵魂的 affect 状态另起一份 `affect/baseline.json`（design §17.2 那张表）：根布局只有一份
// 全仓状态文件（由 store 侧的 metaFile 给），命名灵魂各自记自己的基线与峰值，混进别人那一份
// 就等于把两个灵魂的情绪搅在一起。文件名走 FILES 表，不许在这里再写一次字面量。
export function affectMetaFile(input) {
  const ctx = contextOf(input)
  return ctx.owner === null
    ? metaFile(ctx.home)
    : scopePath(ctx.home, ctx.owner, 'affect', FILES.baseline)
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
      const name = path.basename(file)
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

// 按 id 找一条私有记录时要翻的全部分片：memory / rules 本来就是一个文件，其余按日、按月分片
// （§17.2）。为什么要有这个函数：id 全局唯一，原件住在哪一片由它自己的 `at` 决定，按"某一次
// 操作的时刻"只读一片会漏——那是把时钟当成索引。分片规则只有 scope 这一处知道，别让调用方
// 自己拼。
export function privateRecordShards(input, kind) {
  if (kind === 'memory' || kind === 'rules') {
    const one = readablePrivateData(input, kind, 0)
    return [{ path: one.path, legacy: one.legacy === true }]
  }
  return privateDataShards(input, kind)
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

// 全仓审计要看哪些主体：`default` 一个（§17.8：根旧布局就是它的私有账），加上 `soul/` 下
// 每个命名灵魂。与 `state/soul.current` 无关：boss 是文件级审计者（§17.1.4），审计范围由
// 文件系统摆了什么决定，不由"当前选了谁"决定——当前灵魂是读写绑定的缺省，不是读取授权（§17.2 末段）。
// `default` 排在最前且只出现一次：它是隐式的（没有 `soul/default` 目录也照样有私有账），
// 若把它交给调用方各自去补，谁补谁就得负责去重，早晚有一处漏——重复一趟的后果是同一笔账
// 在时间线上出现两次（id 都相同），读者会以为真的记了两遍。
export function auditSubjects(input) {
  const { home } = contextOf(input)
  let entries = []
  try {
    entries = fs.readdirSync(path.join(home, 'soul'), { withFileTypes: true })
  } catch (e) {
    if (e && e.code === 'ENOENT') return ['default']
    throw e
  }
  // 码位序（用 < / > 比）：localeCompare 受 ICU 版本与语言环境影响，同一份目录换个机器、
  // 换个 locale 就可能排出两种次序，审计的先后不该由环境决定。
  const named = entries.filter((one) => one.isDirectory()).map((one) => one.name)
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  return ['default', ...named.filter((one) => one !== 'default')]
}

// 摘要账 / 开口账的分片清单：根旧布局 + 每个灵魂的私有分片，每片只列一次。
// 为什么必须遍历灵魂：命名灵魂的账落在 `soul/<owner>/private/`，只读根目录会让 boss 的审计
// 对着真实存在的文件谎报"还没有摘要账本"——审计看不见的账等于没有账（§17.1.4、§17.9-1）。
// 这里只取 home：传进来的 ctx.owner 一律忽略，审计不因"当前绑定了谁"而改变口径。
export function auditShards(input, kind) {
  if (kind !== 'judge' && kind !== 'trace') throw new TypeError(`未知状态账类型：${String(kind)}`)
  const { home } = contextOf(input)
  const shards = []
  const root = path.join(home, 'state')
  // 根旧布局算 default 的私有账（§17.8 那张表：旧的 memory/rules/events/state-notes/plans
  // 一律读成 default:private，读出来带 legacy:true）。这里的根分片同理：owner 记 'default'，
  // legacy 标"这份账来自旧根路径"——审计要能说清每一行的出身，才谈得上文件级对账。
  for (const name of stateNames(root, kind)) {
    // 同 owner 新文件存在就不读旧文件（§17.8）：`soul/default/private` 已经有这个月，根那份
    // 就是它的前身，再列一遍等于同一笔账读两遍。
    if (fs.existsSync(path.join(scopePath(home, 'default', 'private'), name))) continue
    shards.push({ file: path.join(root, name), owner: 'default', scope: 'private', legacy: true })
  }
  for (const owner of auditSubjects(home)) {
    const own = scopePath(home, owner, 'private')
    for (const name of stateNames(own, kind)) {
      shards.push({ file: path.join(own, name), owner, scope: 'private', legacy: false })
    }
  }
  // 为什么不用 stateDataShards：它只交路径，不交"这片算不算 legacy"，审计就没法在每条上说清
  // 这份账是旧根路径还是新分片；而且它对 owner='default' 会补根里同名的分片（§17.8 的回落），
  // 与上面那段同 owner 遮蔽重复一遍。这里按磁盘上的真实摆放逐片取，遮蔽只做一处。
  return shards.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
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
