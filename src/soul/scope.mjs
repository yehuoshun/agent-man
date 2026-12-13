import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, readJsonl } from '../store/index.mjs'
import { dir } from './store.mjs'

const SCOPES = new Set(['self', 'private', 'relationships', 'affect', 'shared', 'inbox', 'runtime'])
const FILES = Object.freeze({
  memory: 'memory.jsonl',
  rules: 'rules.jsonl',
  self: 'self.md',
  baseline: 'baseline.json',
})

// 路径生成与读写都要求显式 owner：当前灵魂指针不是读取授权。
export function scopePath(home, owner, scope, ...parts) {
  if (!SCOPES.has(scope)) throw new TypeError(`未知灵魂 scope：${String(scope)}`)
  const safeOwner = path.basename(dir(home, owner))
  const root = scope === 'self' ? path.join(home, 'soul', safeOwner) : path.join(home, 'soul', safeOwner, scope)
  for (const part of parts) safePart(part)
  return path.join(root, ...parts)
}

export function privateFile(home, owner, kind, at) {
  if (kind === 'memory' || kind === 'rules') return scopePath(home, owner, 'private', FILES[kind])
  if (kind === 'events') return scopePath(home, owner, 'private', 'events', dated(at, 'day'))
  if (kind === 'notes' || kind === 'plans') {
    return scopePath(home, owner, 'private', `${kind}-${dated(at, 'month')}`)
  }
  throw new TypeError(`未知私有记录类型：${String(kind)}`)
}

// 同 owner 新文件存在就不读旧文件；读操作绝不创建新文件或目录。
export function readablePrivate(home, owner, kind, at) {
  const current = privateFile(home, owner, kind, at)
  if (fs.existsSync(current) || owner !== 'default') {
    return { path: current, legacy: false, owner, scope: 'private' }
  }
  let legacy = current
  if (kind === 'memory' || kind === 'rules') legacy = path.join(home, FILES[kind])
  if (kind === 'events') legacy = path.join(home, 'events', dated(at, 'day'))
  if (kind === 'notes' || kind === 'plans') legacy = path.join(home, 'state', `${kind}-${dated(at, 'month')}`)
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
  const current = scopePath(home, owner, 'self')
  if (fs.existsSync(current) || owner !== 'default') {
    return { path: current, legacy: false, owner, scope: 'self' }
  }
  return { path: path.join(home, 'self.md'), legacy: true, owner, scope: 'self' }
}

export function auditFile(home, owner, scope, ...parts) {
  return { owner, scope, path: scopePath(home, owner, scope, ...parts) }
}

function safePart(value) {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..' || /[/\\]/.test(value)) {
    throw new TypeError(`灵魂路径段不安全：${String(value)}`)
  }
}

function dated(at, unit) {
  if (!Number.isFinite(at)) throw new TypeError('scope 分片时间必须是 epoch ms 数字')
  const date = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  const month = `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
  return unit === 'month' ? `${month}.jsonl` : `${month}-${pad(date.getDate())}.jsonl`
}
