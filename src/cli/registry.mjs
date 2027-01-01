import fs from 'node:fs'
import path from 'node:path'

import * as affect from '../affect/index.mjs'
import * as audit from '../audit/index.mjs'
import { AFFECT_STIM_PER_HOUR, DEFAULT_WINDOW_DAYS, config, dayKey, parseWhen, rel }
  from '../core/index.mjs'
import * as digest from '../digest/index.mjs'
import * as intent from '../intent/index.mjs'
import * as memory from '../memory/index.mjs'
import * as mind from '../mind/index.mjs'
import * as parts from '../parts/index.mjs'
import * as soulCards from '../soul/index.mjs'
import * as runtime from '../runtime/index.mjs'
import { home } from '../store/index.mjs'
import { item as record, list as records, renderDigest, renderScreen } from '../view/index.mjs'

// 天→毫秒只是单位换算，不是 §10 的常数：30 天窗口的 30 来自 core。
const DAY_MS = 24 * 60 * 60 * 1000

// 命令表只有一张（design §6）：命令名 → 处理函数。handler 只做三件事——取参、调门面、排屏。
// 该不该说话、分数怎么算、记忆怎么改，都在各领域门面里；registry 一旦开始判断业务，
// CLI 就成了第二份真源（AGENTS 四）。
// config / soul / doctor 自带渲染，原样递 ctx；新接的命令统一过 guard()：门面抛出来的
// 用法错与数据错变成一行 "! " + 退出码 2，绝不吐栈，也绝不吞掉。
export const TABLE = new Map([
  ['doctor', guard(doctor)],
  ['config', (ctx) => config.run(ctx)],

  // 灵魂的二级命令也进表：不走表的话，`--json` 会被当成名字，裸 `soul` 又没有归属（§6 无动作 = ls）。
  ['soul', guard(soulLs)],
  ['soul ls', guard(soulLs)],
  ['soul use', guard(soulUse)],
  ['soul show', guard(soulShow)],
  ['soul check', guard(soulCheck)],
  ['soul import', guard(soulImport)],

  ['share add', guard(shareAdd)],
  ['share rm', guard(shareRm)],
  ['share ls', guard(shareLs)],
  ['mail send', guard(mailSend)],
  ['mail inbox', guard(mailInbox)],
  ['mail read', guard(mailRead)],
  ['runtime intent', guard(runtimeIntent)],
  ['runtime kill', guard(runtimeIntent)],
  ['runtime resume', guard(runtimeIntent)],
  ['runtime status', guard(runtimeStatus)],
  ['conversation start', guard(conversationStart)],
  ['conversation current', guard(conversationCurrent)],
  ['conversation end', guard(conversationEnd)],

  // 情景层：只记发生过的事，不改结论。
  ['event', guard(eventLs)],
  ['event add', guard(eventAdd)],
  ['event ls', guard(eventLs)],
  ['event find', guard(eventFind)],

  // 语义层：结论要有证据；改结论只写新版本，旧行永不改写。
  ['memory', guard(memoryLs)],
  ['memory add', guard(memoryAdd)],
  ['memory ls', guard(memoryLs)],
  ['memory find', guard(memoryFind)],
  ['memory show', guard(memoryShow)],
  ['memory revise', guard(memoryRevise)],

  // 前瞻层：便条等着被递出，日程等着被打勾。
  ['note', guard(noteLs)],
  ['note add', guard(noteAdd)],
  ['note ls', guard(noteLs)],
  ['note take', guard(noteTake)],
  ['note drop', guard(noteDrop)],
  ['plan', guard(planLs)],
  ['plan add', guard(planAdd)],
  ['plan done', guard(planDone)],
  ['plan drop', guard(planDrop)],
  ['plan ls', guard(planLs)],

  // 规矩与自我块也住语义层（design §7）：规矩只追加，替代靠新条点名 supersedes；
  // 自我块是一份纯文本，写就是整份覆盖——所以 set 收整份，没有按块替换。
  ['rule', guard(ruleLs)],
  ['rule add', guard(ruleAdd)],
  ['rule ls', guard(ruleLs)],
  ['self', guard(selfShow)],
  ['self show', guard(selfShow)],
  ['self set', guard(selfSet)],
  ['self append', guard(selfAppend)],

  // 处境与摘要。处境屏 = mind 的快照 + view 的排版；cue 只判不说，判决与账本在 mind 里。
  ['context', guard(contextShow)],
  ['context show', guard(contextShow)],
  ['context digest', guard(contextDigest)],
  ['context sense', guard(contextSense)],
  ['context cue', guard(contextCue)],

  // 审计：只看，不改；exit 1 表示数据不合格，不是命令打错了。
  ['audit', guard(auditTrace)],
  ['audit trace', guard(auditTrace)],
  ['audit timeline', guard(auditTimeline)],
  ['audit orphan', guard(auditOrphan)],

  // 情绪：存的永远是刺激，不是台词；show 只印数字、标签、刺激条数（design §14.6）。
  ['affect', guard(affectShow)],
  ['affect show', guard(affectShow)],
  ['affect set', guard(affectSet)],
  ['affect clear', guard(affectClear)],
  ['affect why', guard(affectWhy)],
  ['affect stim', guard(affectStim)],

  // 别名（design §6）：名字短一点，走的是同一个 handler——不为别名再抄一遍参数解析。
  ['log', guard(eventAdd)],
  ['remember', guard(memoryAdd)],
  ['leave', guard(noteAdd)],
  ['digest', guard(contextDigest)],
  ['cue', guard(contextCue)],
  ['find', guard(eventFind)],
  ['show', guard(memoryShow)],
  ['look', guard(contextShow)],
])

// 最长匹配：先把前两个词当命令名试一次，再退到一个词（"memory add" 与 "memory" 都在表里）。
// 遇到 `--json` 这类值就停：参数不该被当成第二段命令名。
// 返回的 args 是"命令名之后"的部分，handler 因此不必知道自己是两词命令还是别名。
export function resolve(argv) {
  const args = Array.isArray(argv) ? argv : []
  const words = []
  for (const one of args) {
    if (typeof one !== 'string' || one.startsWith('--') || words.length === 2) break
    words.push(one)
  }
  for (const n of [2, 1]) {
    if (words.length < n) continue
    const name = words.slice(0, n).join(' ')
    const handler = TABLE.get(name)
    if (handler) return { name, handler, args: args.slice(n) }
  }
  return null
}

// 其它名字 = PATH 上的零件（design §6 / §8）：直通时 stdio 继承、退出码原样透传。
// 找不到就明说，并说清零件该长什么样——"没有这个命令"之后必须还有一句话。
export async function plugin(name, args, ctx) {
  const found = parts.scan(ctx.env).find((one) => one.name === name)
  if (!found) {
    ctx.err(`! 没有这个命令，也没找到 agent-man-${name}\n`)
    ctx.err(`! 零件是 PATH 上的可执行文件 agent-man-${name}；内置命令见 agent-man --help\n`)
    return 2
  }
  try {
    return parts.passthrough(found, args, ctx.env)
  } catch (e) {
    ctx.err(`! ${e && e.message ? e.message : e}\n`)
    return 2
  }
}

// doctor 分两半：七项只读自检住 src/audit/doctor.mjs（它绝不写盘），渲染与退出码在这里。
// 不合格是"这份数据还不能用"，不是"命令打错了"——所以退 1，不退 2（design §6）。
export function doctor(ctx) {
  // 读命令都认 --json（§6）：以前这里根本不解析 argv，`doctor --json` 既不生效也不报错，
  // 是唯一一条"给了开关却当没给"的命令。
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man doctor [--json]')
  const dir = homeOf(ctx)  // 全仓：doctor 扫整个数据目录，不按灵魂切
  const result = audit.doctor({ home: dir, ctx })
  const bad = result.checks.filter((one) => !one.ok).length

  if (on(flags, 'json')) {
    jsonOut(ctx, { ok: result.ok, home: dir, bad, checks: result.checks })
  } else {
    ctx.out('agent-man doctor\n')
    ctx.out(`  数据目录   ${dir}\n`)
    for (const one of result.checks) {
      ctx.out(`  ${one.ok ? 'ok' : '!!'} ${one.name}  ${one.detail}\n`)
    }
  }

  if (!result.ok) {
    ctx.err(`! ${bad} 项不合格：按上面的提示改，或把 AGENT_MAN_HOME 指到别处\n`)
    return 1
  }
  if (!on(flags, 'json')) ctx.out('  一切就绪\n')
  return 0
}

// ── 下面全是 CLI 侧的小工具：取参、说"! "、把记录排成行。 ─────────────────────

// 门面抛错一律是"用法或数据不合格"：一行 "! " + 2，说清怎么改，比栈有用。
function guard(handler) {
  return async function guarded(ctx) {
    try {
      return await handler(ctx)
    } catch (e) {
      ctx.err(`! ${e && e.message ? e.message : String(e)}\n`)
      return 2
    }
  }
}

// 零件反调的护栏（design §8）：capture() 给子进程盖了哨兵（core/config.mjs 的 PART_CALL_ENV=1），
// 可写入路径一直没看它——实测零件里 `rule add` 退 0、规矩真落盘了。哨兵因此由写入路径自己认：
// 零件只能写情景层（`event add --src tool:<名字>`），结论 / 规矩 / 自我块都是本体的判断。
// 环境变量只从门（main.mjs）递进来，这里只读 ctx.env，不自己摸进程环境。
function inPartCall(ctx) {
  return ctx.env?.[config.PART_CALL_ENV] === '1'
}

// "不许"之后必须还有一句"那怎么办"，否则零件作者只能猜。
function noPartWrites(ctx) {
  if (!inPartCall(ctx)) return
  throw new Error('零件只能写情景层（event add --src tool:<名字>），不许写结论/规矩/自我块' +
    `——${ctx.name ?? '这条命令'} 不接零件调用`)
}

// 命令行只有两种形状：`--名字 值` 和 `--开关`。不认识的名字当场报——
// 悄悄忽略一个 --jsno，等于让人以为自己拿到了 JSON。
function split(argv, { names = [], bools = [] } = {}) {
  const flags = new Map()
  const words = []
  const list = Array.isArray(argv) ? argv : []
  for (let i = 0; i < list.length; i += 1) {
    const one = list[i]
    if (typeof one !== 'string') throw new Error('命令行参数里混进了非字符串')
    if (!one.startsWith('--')) {
      words.push(one)
      continue
    }
    const body = one.slice(2)
    const cut = body.indexOf('=')
    const name = cut < 0 ? body : body.slice(0, cut)
    const inline = cut < 0 ? null : body.slice(cut + 1)
    if (bools.includes(name)) {
      flags.set(name, inline === null ? true : inline !== 'false')
      continue
    }
    if (!names.includes(name)) {
      const known = [...bools, ...names].map((key) => `--${key}`).join(' / ')
      throw new Error(`不认识的开关：--${name}（这里认得的只有 ${known}）`)
    }
    if (inline !== null) {
      flags.set(name, inline)
      continue
    }
    const next = list[i + 1]
    if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
      throw new Error(`--${name} 后面缺值（写法：--${name} 值）`)
    }
    flags.set(name, next)
    i += 1
  }
  return { words, flags }
}

function arg(flags, name) {
  return flags.has(name) ? flags.get(name) : undefined
}

function on(flags, name) {
  const value = arg(flags, name)
  return value === true || value === 'true'
}

// 资源名后面跟了不认得的东西（`memory bogus`）：说清有哪些动作，别把打错的子命令当成 ls。
function noWords(words, usage) {
  if (words.length > 0) throw new Error(`不认识的用法：「${words.join(' ')}」——${usage}`)
}

// 时间只在入口解释一次（design §5）：parseWhen 归一成 ms，之后全链路只认数字；
// 认不出就退 2 并给出能用的写法，不猜、不补。
function instant(ctx, text, what) {
  if (text === undefined) return undefined
  if (typeof text === 'number' && Number.isFinite(text)) return text
  const ms = parseWhen(String(text), ctx.now)
  if (ms === null || !Number.isFinite(ms)) {
    throw new Error(`--${what} 认不出时间：「${text}」（可用 2026-11-20 / 2026-11-20 09:00 / 3d / 12h；相对时间最长 100 年，36500d）`)
  }
  return ms
}

const SPAN = /^\d+\s*(d|h|m)$/

// `--since 3d` 在 parseWhen 里指向"三天后"；窗口两头要的是同一段跨度的过去，镜像回来。
// 写死日期（2026-11-01）本身就是过去的某一刻，不镜像。
function bound(ctx, text, what) {
  if (text === undefined) return undefined
  const ms = instant(ctx, text, what)
  return SPAN.test(String(text)) ? ctx.now - (ms - ctx.now) : ms
}

// `--min-gap 6h` 要的是一段时长，不是某一刻：parseWhen 的 span 从 0 起算正好是毫秒数。
// 只认 6h / 90m / 2d 这种写法——日期混进来会变成一个几十年的间隔，那种"门槛"没人想表达。
function gapOf(text) {
  if (text === undefined) return undefined
  const raw = String(text).trim()
  if (!SPAN.test(raw)) throw new Error(`--min-gap 要给一段时长：「${text}」（可用 6h / 90m / 2d）`)
  const ms = parseWhen(raw, 0)
  if (!Number.isFinite(ms) || ms < 0) throw new Error(`--min-gap 认不出时长：「${text}」（最长 100 年，36500d）`)
  return ms
}

function impOf(text) {
  if (text === undefined) return 0
  const n = Number(text)
  if (!Number.isInteger(n)) throw new Error(`--imp 要给整数 0-3：「${text}」`)
  return n
}

function cuesOf(text) {
  if (text === undefined) return []
  return String(text).split(',').map((one) => one.trim()).filter(Boolean)
}

// 一串 id（`--supersedes r-1,r-2`）：逗号或空格都认，空串等于没给。
function idsOf(text) {
  if (text === undefined) return []
  return String(text).split(/[\s,]+/).map((one) => one.trim()).filter(Boolean)
}

function srcOf(text) {
  if (text === undefined) return { origin: 'user' }
  const one = String(text).trim()
  if (one === 'user' || one === 'self') return { origin: one }
  if (one.startsWith('tool:')) {
    const ref = one.slice(5).trim()
    if (!ref) throw new Error('--src tool: 后面要给零件名字（例如 --src tool:weather）')
    return { origin: 'tool', ref }
  }
  throw new Error(`--src 只认 user / tool:名字 / self：「${one}」`)
}

function numberOr(text, what) {
  const n = Number(text)
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${what} 要给不小于 0 的数字：「${text}」`)
  return n
}

// --budget 与 config digest.budget 共用同一份 SCHEMA 上下界（design §6）：0 不是"什么都不要"，
// 预算 0 时 digest.run 仍写 trace 并结欠账，收下它等于静默；范围取 SCHEMA 不复制字面量。
function digestBudgetOf(text) {
  const { min, max } = config.SCHEMA['digest.budget']
  const n = Number(text)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`--budget 要给 ${min}..${max} 之间的整数（同 digest.budget 配置范围）：「${text}」`)
  }
  return n
}

function limitOf(flags) {
  const text = arg(flags, 'limit')
  if (text === undefined) return undefined
  const n = Number(text)
  if (!Number.isInteger(n) || n < 0) throw new Error(`--limit 要给不小于 0 的整数：「${text}」`)
  return n
}

// 截了多少就说多少：被截掉的那几条不该因为屏幕装不下就从世界上消失（AGENTS 二·2）。
function cutBy(items, limit) {
  if (limit === undefined || items.length <= limit) return { items, cut: 0 }
  return { items: items.slice(0, limit), cut: items.length - limit }
}

// 家目录只有一个来源（AGENT_MAN_HOME → ~/.agent-man）：每个 handler 都重写一遍只会分叉。
function homeOf(ctx) {
  return home(ctx.env)
}

// 领域门面的统一入参：一次普通读写恰好绑定一个 owner（design §17.1）。
// 全仓视角的命令（doctor / audit / soul 卡操作 / 零件账本）仍然传 homeOf(ctx)——那是"整个数据目录"，
// 不是某个灵魂的视图；把它们也塞进 owner 只会让审计漏看别人的文件。
function domainOf(ctx) {
  return { home: homeOf(ctx), owner: ctx.owner ?? null, actor: ctx.actor ?? 'boss' }
}

function runtimeOf(ctx) {
  const got = domainOf(ctx)
  if (got.owner === null) got.owner = 'default'
  return got
}

// 署名只来自绑定：有 owner 就署它；boss 没有绑定灵魂时署 boss 本人（design §17.3：boss 来信 from=boss）。
// 这里不能拿 runtimeOf 的 'default' 顶替：那是旧单灵魂的家目录名，不是一封信的寄信人。
function senderOf(where) {
  return where.owner === 'default' ? 'boss' : where.owner
}

// --json 的出口也只有一个：一行、不缩进、别的什么都不许混进 stdout（design §6）。
function jsonOut(ctx, value) {
  ctx.out(`${JSON.stringify(value)}\n`)
}

// 坏行不删、也不装作没发生：数出来，用 "! " 说一句（design §3）。
function noisy(ctx, count, what = '记录') {
  if (count > 0) ctx.err(`! 跳过 ${count} 行读不懂的${what}（坏行没删，只是没算进来）\n`)
}

// 配置只从 core/config 的 load() 拿，且只在真要用的命令里读：坏配置当场退 2，
// 不悄悄退回默认值继续跑（design §15）。
function cfgOf(ctx) {
  const dir = homeOf(ctx)  // 全仓：配置按数据目录读一次，与是谁无关
  return config.load({ env: ctx.env, homeDir: dir, now: ctx.now, warn: (one) => ctx.err(`! ${one}\n`) })
}

// 领域记录 → 渲染行（view/records 只认 id / when / text / key / trigger）。
// 时间串在这儿算好再交出去：view 不碰钟，"时间只解释一次"才有唯一落点。
function rowsOf(ctx, items, kind, build) {
  const shaped = items.map((one) => build(one, ctx))
  return records(shaped, kind)
}

// ── 多灵魂入口：署名只来自已绑定 owner/actor，正文绝不解释成命令。 ─────────────
// 这里的 current 只读绑定文件本身：不是“挑最近一个灵魂”，也不产生新会话。
function readCurrentConversation(file) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw e
  }
  const all = JSON.parse(text)
  if (!Array.isArray(all)) throw new Error(`对话绑定损坏：${file}`)
  const active = all.filter((one) => one.endedAt === null)
  return active.length === 1 ? active[0] : null
}

async function shareAdd(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['id', 'type', 'to', 'at'], bools: ['json', 'authorized'] })
  noWords(words, 'agent-man share add --id <原记录> --type event|memory|rule|note|plan|self|relationship|affect --to <灵魂>[,…]')
  const where = runtimeOf(ctx)
  const to = idsOf(arg(flags, 'to'))
  if (!arg(flags, 'id') || !arg(flags, 'type') || to.length === 0) {
    throw new Error('用法：agent-man share add --id <原记录> --type <类型> --to <灵魂>[,…]')
  }
  const got = await soulCards.share(homeOf(ctx), {
    id: arg(flags, 'id'), type: arg(flags, 'type'), to, from: where.owner, by: where.actor,
    authorized: on(flags, 'authorized'), at: instant(ctx, arg(flags, 'at'), 'at') ?? ctx.now,
  })
  jsonOut(ctx, got)
  return 0
}

function shareRm(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['id', 'type', 'to'], bools: ['json'] })
  noWords(words, 'agent-man share rm --id <分享id> --type <类型> --to <灵魂>')
  const where = runtimeOf(ctx)
  if (!arg(flags, 'id') || !arg(flags, 'type') || idsOf(arg(flags, 'to')).length !== 1) {
    throw new Error('用法：agent-man share rm --id <分享id> --type <类型> --to <一个灵魂>')
  }
  const got = soulCards.revoke(homeOf(ctx), {
    id: arg(flags, 'id'), type: arg(flags, 'type'), to: idsOf(arg(flags, 'to')),
    for: idsOf(arg(flags, 'to'))[0], from: where.owner, by: where.actor, at: ctx.now,
  })
  jsonOut(ctx, got)
  return 0
}

function shareLs(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['for'], bools: ['json'] })
  noWords(words, 'agent-man share ls [--for <接收者；仅 boss 可指定>]')
  const where = runtimeOf(ctx)
  const recipient = arg(flags, 'for') ?? where.owner
  if (recipient !== where.owner && where.actor !== 'boss') throw new Error('普通灵魂只能列自己的 shared')
  const got = soulCards.listShared(homeOf(ctx), { for: recipient, by: where.actor })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else for (const one of got.items) {
    ctx.out(`${one.id}  from=${one.from} by=${one.by} type=${one.type}  ${one.text ?? ''}\n`)
  }
  return 0
}

async function mailSend(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['to', 'replyTo', 'conversationId'], bools: ['json'] })
  const text = words.join(' ').trim()
  if (!text || !arg(flags, 'to')) {
    throw new Error('用法：agent-man mail send "<正文>" --to <一个灵魂> [--replyTo <原信id> --conversationId <会话>]')
  }
  const to = idsOf(arg(flags, 'to'))
  if (to.length !== 1) throw new Error('来信只能有一个明确收信人：--to <灵魂>')
  const where = runtimeOf(ctx)
  const got = await runtime.send(homeOf(ctx), {
    from: senderOf(where), to: to[0], text, replyTo: arg(flags, 'replyTo'),
    conversationId: arg(flags, 'conversationId'), at: ctx.now,
  })
  jsonOut(ctx, got)
  return 0
}

function mailInbox(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['to', 'limit'], bools: ['json'] })
  noWords(words, 'agent-man mail inbox [--to <自己；boss 可点名>] [--limit N] [--json]')
  const where = runtimeOf(ctx)
  const to = arg(flags, 'to') ?? where.owner
  if (to !== where.owner && where.actor !== 'boss') throw new Error('普通灵魂只能读自己的 inbox')
  const got = runtime.inbox(homeOf(ctx), { for: to, by: where.actor, now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else for (const one of got.items) ctx.out(`${one.id}  from=${one.from}  ${one.text}\n`)
  return 0
}

async function mailRead(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const id = words.join(' ').trim()
  if (!id) throw new Error('用法：agent-man mail read <来信id>')
  const where = runtimeOf(ctx)
  const visible = runtime.inbox(homeOf(ctx), { for: where.owner, by: where.actor }).items
    .find((one) => one.id === id)
  if (!visible) throw new Error(`当前 owner 的 inbox 没有来信 ${id}`)
  const got = await runtime.markRead(homeOf(ctx), {
    for: where.owner, by: where.owner, id, at: ctx.now,
  })
  jsonOut(ctx, { ...visible, receipt: got })
  return 0
}

async function runtimeIntent(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['why', 'to'], bools: ['json'] })
  noWords(words, 'agent-man runtime intent|kill|resume <kill|pause|stop|resume> --why "<理由>"')
  const action = ctx.name === 'runtime kill' ? 'kill' : ctx.name === 'runtime resume' ? 'resume' : words[0]
  if (ctx.name === 'runtime intent' && words.length !== 1) {
    throw new Error('用法：agent-man runtime intent <kill|pause|stop|resume> --why "<理由>"')
  }
  const where = runtimeOf(ctx)
  const at = ctx.now
  const fn = action === 'kill' ? runtime.kill : action === 'resume' ? runtime.resume : runtime.intend
  if ((action === 'kill' || action === 'resume') && where.actor !== 'boss') {
    throw new Error(`${action} 只能由 boss 执行；普通灵魂用 runtime intent <pause|stop> --why "<理由>"`)
  }
  const got = await fn(domainOf(ctx), {
    soul: where.owner, intent: action === 'kill' || action === 'resume' ? undefined : action,
    why: arg(flags, 'why'), by: where.actor, at,
  })
  jsonOut(ctx, got)
  return 0
}

function runtimeStatus(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man runtime status')
  const where = runtimeOf(ctx)
  jsonOut(ctx, runtime.adjudicate(runtime.readIntents(homeOf(ctx), where.owner, ctx.now).items, {
    soul: where.owner, now: ctx.now,
  }))
  return 0
}

async function conversationStart(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['to'], bools: ['json'] })
  const text = words.join(' ').trim()
  if (!text || !arg(flags, 'to')) throw new Error('用法：agent-man conversation start "<正文>" --to <一个灵魂>')
  const to = idsOf(arg(flags, 'to'))
  if (to.length !== 1) throw new Error('新对话只能有一个收信人：--to <灵魂>')
  const where = runtimeOf(ctx)
  jsonOut(ctx, await runtime.send(homeOf(ctx), {
    from: senderOf(where), to: to[0], text, at: ctx.now,
  }))
  return 0
}

function conversationCurrent(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man conversation current [--json]')
  const where = runtimeOf(ctx)
  const root = path.join(homeOf(ctx), 'soul', where.owner, 'runtime', 'conversations.json')
  const got = readCurrentConversation(root)
  jsonOut(ctx, got)
  return 0
}

async function conversationEnd(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['why'], bools: ['json'] })
  const id = words.join(' ').trim()
  if (!id) throw new Error('用法：agent-man conversation end <conversationId> [--why "<理由>"]')
  const where = runtimeOf(ctx)
  const got = runtime.getConversation(homeOf(ctx), id)
  if (!got) throw new Error(`找不到对话 ${id}`)
  if (got.owner !== where.owner && where.actor !== 'boss') throw new Error('不能结束别人的对话')
  const out = await runtime.closeConversation(homeOf(ctx), id, {
    at: ctx.now, why: arg(flags, 'why') ?? `结束对话 ${id}`,
  })
  jsonOut(ctx, out)
  return 0
}

// ── 情景层：event ──────────────────────────────────────────────────────────

async function eventAdd(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['imp', 'cue', 'src', 'at'], bools: ['json'] })
  const text = words.join(' ').trim()
  if (!text) {
    throw new Error('用法：agent-man event add "<发生了什么>" [--imp 0-3] [--cue 她,加班] ' +
      '[--src user|tool:名字|self]')
  }
  const dir = domainOf(ctx)
  const entry = {
    text,
    imp: impOf(arg(flags, 'imp')),
    cues: cuesOf(arg(flags, 'cue')),
    src: srcOf(arg(flags, 'src')),
    at: instant(ctx, arg(flags, 'at'), 'at') ?? ctx.now,
  }
  // 零件那一路唯一能落盘的东西就是情景层，而且必须署自己的名字：不署名的"发生过的事"
  // 与人的话混在一起，日后就再也分不出谁看到的（design §8）。
  if (inPartCall(ctx) && entry.src.origin !== 'tool') {
    throw new Error('零件只能写情景层（event add --src tool:<名字>）：记情景要署上零件自己的名字')
  }
  const got = await memory.eventAdd(entry, { ...dir, now: ctx.now, dayStart: cfgOf(ctx).clock.dayStart })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    const cues = entry.cues.length > 0 ? `，cue ${entry.cues.join('、')}` : ''
    ctx.out(`已记下 ${got.id}（imp ${entry.imp}${cues}）\n`)
  }
  // 欠账是"该巩固了"的唯一计数器（§14.9）：情景已经落盘，这一笔没记上也不许让写入失败，
  // 但也不能悄悄丢掉——门槛到不了，cue 就只会按空闲时间说话。
  const owed = await bumpDebt(dir, got, entry)
  if (owed) ctx.err(`! 欠账没记上：${owed}\n`)
  return 0
}

// 记账：imp 累进 unconsolidated，件数累进 unreflected。失败只回一句 why，不抛。
async function bumpDebt(dir, got, entry) {
  try {
    const bumped = await mind.debt.bump(dir, {
      at: Number.isFinite(got.at) ? got.at : entry.at,
      imp: Number.isFinite(got.record?.imp) ? got.record.imp : entry.imp,
    })
    return bumped.saved ? null : bumped.why
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

// 事件只按窗口读（design §6）：默认 30 天，--all 才连更早的一起看。
function eventsOf(ctx, flags, query) {
  const all = on(flags, 'all')
  const since = bound(ctx, arg(flags, 'since'), 'since')
  const from = since ?? (all ? undefined : ctx.now - DEFAULT_WINDOW_DAYS * DAY_MS)
  const got = memory.events(domainOf(ctx), { from, to: bound(ctx, arg(flags, 'until'), 'until') })
  // 新的事先说；同一毫秒保留文件里的先后（不另编序号）。
  let items = got.items.slice().reverse()
  if (query) {
    const needle = query.toLowerCase()
    items = items.filter((one) => String(one.text).toLowerCase().includes(needle))
  }
  const cut = cutBy(items, limitOf(flags))
  return { items: cut.items, cut: cut.cut, bad: got.bad }
}

function eventLs(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['since', 'until', 'limit'],
    bools: ['all', 'json'],
  })
  noWords(words, 'agent-man event ls [--since …] [--until …] [--all] [--limit N]')
  return sayEvents(ctx, flags, eventsOf(ctx, flags, ''))
}

function eventFind(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['since', 'until', 'limit'],
    bools: ['all', 'json'],
  })
  const query = words.join(' ').trim()
  if (!query) {
    throw new Error('用法：agent-man event find "<要找的词>" [--since …] [--until …] [--all] [--limit N]')
  }
  return sayEvents(ctx, flags, eventsOf(ctx, flags, query))
}

function sayEvents(ctx, flags, got) {
  if (on(flags, 'json')) jsonOut(ctx, got.items)
  else ctx.out(`${rowsOf(ctx, got.items, 'event', (one, c) => ({
    id: one.id,
    when: rel(one.at, c.now),
    text: one.text,
  }))}\n`)
  if (got.cut > 0) {
    ctx.err(`! 只列了最近 ${got.items.length} 条，还有 ${got.cut} 条没列` +
      '（--limit 调大，或 --all 看全部）\n')
  }
  noisy(ctx, got.bad, '事件')
  return 0
}

// ── 语义层：memory ─────────────────────────────────────────────────────────

async function memoryAdd(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, { names: ['key', 'from', 'imp', 'at'], bools: ['json'] })
  const fact = words.join(' ').trim()
  if (!fact) {
    throw new Error('用法：agent-man memory add "<事实>" --key <槽位> --from <事件id,…> [--imp 0-3]')
  }
  const key = arg(flags, 'key')
  if (key === undefined || String(key).trim() === '') {
    throw new Error('memory add 要给 --key：这条结论占哪个槽位（例如 --key 她·习惯）')
  }
  const got = await memory.add({
    key: String(key),
    fact,
    imp: impOf(arg(flags, 'imp')),
    evidence: evidenceOf(arg(flags, 'from')),
    at: instant(ctx, arg(flags, 'at'), 'at') ?? ctx.now,
  }, { ...domainOf(ctx), now: ctx.now, dayStart: cfgOf(ctx).clock.dayStart })

  if (on(flags, 'json')) jsonOut(ctx, got)
  else if (got.status === 'same') ctx.out(`没变：${got.id} 已经是这条（同槽位同 imp）\n`)
  else {
    const replaced = got.replaced && got.replaced.length > 0 ? `（取代 ${got.replaced.join('、')}）` : ''
    ctx.out(`已记下 ${got.id}${replaced}\n`)
  }
  noisy(ctx, got.skipped ?? 0)
  return 0
}

// --from 是"证据从哪来"：事件 id 列表。日期区间（design 写了 `日期..日期`）门面还不吃，
// 拿到区间就明说，别把 `2026-11-01..2026-11-03` 当 id 混进证据里。
function evidenceOf(text) {
  if (text === undefined) {
    throw new Error('memory add 要给 --from：证据是哪些事件（--from e-20261114-01,e-20261114-02）')
  }
  const raw = String(text).trim()
  if (raw.includes('..')) {
    throw new Error('证据要写事件 id（--from 区间这一版不支持）：先 event ls 找 id')
  }
  const ids = raw.split(/[\s,]+/).filter(Boolean)
  if (ids.length === 0) throw new Error('--from 是空的：证据至少要有一条事件 id')
  return { ids }
}

function memoryLs(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['since', 'until', 'key'],
    bools: ['all', 'live', 'json'],
  })
  noWords(words, 'agent-man memory ls [--since …] [--until …] [--all] [--live] [--key 槽位] [--json]')
  const got = memory.ls({
    all: on(flags, 'all'),
    live: on(flags, 'live') ? true : undefined,
    since: bound(ctx, arg(flags, 'since'), 'since'),
    until: bound(ctx, arg(flags, 'until'), 'until'),
    key: arg(flags, 'key'),
  }, { ...domainOf(ctx), now: ctx.now })
  return sayMemory(ctx, flags, got)
}

function memoryFind(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['since', 'until', 'key'],
    bools: ['all', 'live', 'json'],
  })
  const query = words.join(' ').trim()
  if (!query) throw new Error('用法：agent-man memory find "<要找的词>" [--all] [--key 槽位]')
  const got = memory.find(query, {
    all: on(flags, 'all'),
    live: on(flags, 'live') ? true : undefined,
    since: bound(ctx, arg(flags, 'since'), 'since'),
    until: bound(ctx, arg(flags, 'until'), 'until'),
    key: arg(flags, 'key'),
  }, { ...domainOf(ctx), now: ctx.now })
  return sayMemory(ctx, flags, got)
}

function sayMemory(ctx, flags, got) {
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    ctx.out(`${rowsOf(ctx, got.items, 'memory', (one, c) => ({
      id: one.id,
      when: rel(one.at, c.now),
      text: one.fact,
      key: one.key,
    }))}\n`)
  }
  noisy(ctx, got.skipped)
  return 0
}

// show 要能回答"凭什么这么说"：结论一行，证据在不在、版本被谁取代，都摆出来。
function memoryShow(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const wanted = words.join(' ').trim()
  if (!wanted) throw new Error('用法：agent-man memory show <id|槽位>')
  const got = memory.show(wanted, { ...domainOf(ctx), now: ctx.now })
  if (!got.record) {
    // 查不到就是查不到：两种输出同一个退出码（§6 查不到退 1）。
    // --json 以前在判空之前就 return 0，脚本据此以为拿到了结论。
    if (on(flags, 'json')) ctx.out(`${JSON.stringify(got)}\n`)
    else ctx.err(`! 没有这条结论：「${wanted}」（agent-man memory ls 看现在有哪些）\n`)
    noisy(ctx, got.skipped)
    return 1
  }
  if (on(flags, 'json')) {
    ctx.out(`${JSON.stringify(got)}\n`)
    noisy(ctx, got.skipped)
    return 0
  }
  const one = got.record
  ctx.out(`${record({ id: one.id, when: rel(one.at, ctx.now), text: one.fact, key: one.key }, 'memory')}\n`)
  for (const ev of got.evidence) ctx.out(`  证据  ${ev.id}  ${ev.found ? '在' : '找不到'}\n`)
  for (const ver of got.chain) {
    const end = ver.live
      ? '现在有效'
      : `到 ${dayKey(ver.to)} 为止${ver.by ? `（被 ${ver.by} 取代）` : ''}`
    ctx.out(`  版本  ${ver.id}  ${dayKey(ver.at)} 起  ${end}\n`)
  }
  noisy(ctx, got.skipped)
  return 0
}

async function memoryRevise(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, { names: ['imp', 'from'], bools: ['json'] })
  const [id, ...rest] = words
  const fact = rest.join(' ').trim()
  if (arg(flags, 'from') !== undefined) {
    throw new Error('--from 这一版没接：memory revise 只认新说法与 --imp（证据跟着记忆走，不重写）')
  }
  if (!id || !fact) {
    throw new Error('用法：agent-man memory revise <id> "<新事实>" [--imp 0-3]')
  }
  const patch = { fact }
  if (arg(flags, 'imp') !== undefined) patch.imp = impOf(arg(flags, 'imp'))
  const got = await memory.revise(id, patch, {
    ...domainOf(ctx),
    now: ctx.now,
    dayStart: cfgOf(ctx).clock.dayStart,
  })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else ctx.out(`已改：${got.id} 换成新的说法（旧版本 ${got.from} 留着，没被抹掉）\n`)
  noisy(ctx, got.skipped ?? 0)
  return 0
}

// ── 前瞻层：note / plan ────────────────────────────────────────────────────

async function noteAdd(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, {
    names: ['trigger', 'ttl', 'at'],
    bools: ['json'],
  })
  const text = words.join(' ').trim()
  if (!text) {
    throw new Error('用法：agent-man note add "<要留的话>" --trigger "<什么时候>" [--ttl 7d]')
  }
  // --trigger 是必填（design §6 与帮助里都这么写）：便条的意思就是"等到那时候再说"，
  // 缺了它的便条等于一句话躺在那里永不出现——以前会写空 trigger 落盘，等于静默失效。
  const trigger = arg(flags, 'trigger')
  if (!trigger || !String(trigger).trim()) {
    throw new Error(
      'note add 要给 --trigger "<什么时候>"：便条的意思就是「等到那时候再说」，' +
      '缺了它只会静静躺着不出现（写法：--trigger "下次她提加班的时候"）',
    )
  }
  const one = await intent.notes.add(domainOf(ctx), {
    text,
    trigger,
    ttl: arg(flags, 'ttl'),
    at: instant(ctx, arg(flags, 'at'), 'at') ?? ctx.now,
    dayStart: cfgOf(ctx).clock.dayStart,
  })
  if (on(flags, 'json')) jsonOut(ctx, one)
  else ctx.out(`已留下 ${one.id}（等：${one.trigger}）\n`)
  return 0
}

function noteLs(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man note ls')
  const got = intent.notes.list(domainOf(ctx), { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    ctx.out(`${rowsOf(ctx, got.items, 'note', (one, c) => ({
      id: one.id,
      when: rel(one.at, c.now),
      text: one.text,
      trigger: one.trigger,
    }))}\n`)
  }
  if (got.expired > 0) {
    ctx.err(`! ${got.expired} 条便条过了 ttl，不再列出（ttl 到了就作废：design §2）\n`)
  }
  noisy(ctx, got.bad, '便条')
  return 0
}

function noteTake(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const id = words.join(' ').trim()
  if (!id) throw new Error('用法：agent-man note take <id>')
  const one = intent.notes.take(domainOf(ctx), id, { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, one)
  else {
    ctx.out(`已递出 ${record({ id: one.id, when: rel(one.at, ctx.now), text: one.text,
      trigger: one.trigger }, 'note')}\n`)
  }
  return 0
}

// 不要了：与 take 一样只是追加一条 op、ls 里立刻消失；账本上记的词不同，
// 因为"递出去过"和"压根没用上"将来回看不是一件事（design §4）。
function noteDrop(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const id = words.join(' ').trim()
  if (!id) throw new Error('用法：agent-man note drop <id>')
  const one = intent.notes.drop(domainOf(ctx), id, { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, one)
  else {
    ctx.out(`已丢掉 ${record({ id: one.id, when: rel(one.at, ctx.now), text: one.text,
      trigger: one.trigger }, 'note')}\n`)
  }
  return 0
}

async function planAdd(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, { names: ['at'], bools: ['json'] })
  const text = words.join(' ').trim()
  if (!text) throw new Error('用法：agent-man plan add "<要做的事>" --at "<什么时候>"')
  const due = instant(ctx, arg(flags, 'at'), 'at')
  if (due === undefined) throw new Error('plan add 要给 --at：什么时候到期（plan add "体检" --at 明天 9:00）')
  const one = await intent.plans.add(domainOf(ctx), {
    text,
    due,
    at: ctx.now,
    dayStart: cfgOf(ctx).clock.dayStart,
  })
  if (on(flags, 'json')) jsonOut(ctx, one)
  else ctx.out(`已记下 ${one.id}（${rel(one.due, ctx.now)}到期）\n`)
  return 0
}

function planLs(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man plan ls')
  const got = intent.plans.list(domainOf(ctx), { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    ctx.out(`${rowsOf(ctx, got.items, 'plan', (one, c) => ({
      id: one.id,
      when: `${rel(one.due, c.now)}${one.late ? ' · 已晚' : ''}`,
      text: one.text,
    }))}\n`)
  }
  if (got.later > 0) {
    ctx.err(`! 还有 ${got.later} 条日程排在 ${DEFAULT_WINDOW_DAYS} 天以后（没丢，plan ls 一直在）\n`)
  }
  noisy(ctx, got.bad, '日程')
  return 0
}

function planDone(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const id = words.join(' ').trim()
  if (!id) throw new Error('用法：agent-man plan done <id>')
  const one = intent.plans.done(domainOf(ctx), id, { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, one)
  else ctx.out(`已打勾 ${record({ id: one.id, when: rel(one.due, ctx.now), text: one.text }, 'plan')}\n`)
  return 0
}

// 不做了：与 done 一样把这条日程从 ls 里收掉，账本上记的是 drop 不是 done。
function planDrop(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const id = words.join(' ').trim()
  if (!id) throw new Error('用法：agent-man plan drop <id>')
  const one = intent.plans.drop(domainOf(ctx), id, { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, one)
  else ctx.out(`已丢掉 ${record({ id: one.id, when: rel(one.due, ctx.now), text: one.text }, 'plan')}\n`)
  return 0
}

// ── 规矩与自我块（design §4/§6） ───────────────────────────────────────────

// 规矩：正文与理由都必填；要替代谁就点名 supersedes，旧行逐字不动、只是不再生效。
async function ruleAdd(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, {
    names: ['why', 'supersedes'],
    bools: ['json'],
  })
  const text = words.join(' ').trim()
  if (!text) {
    throw new Error('用法：agent-man rule add "<规矩>" --why "<为什么>" [--supersedes r-…]')
  }
  const got = await memory.addRule(domainOf(ctx), {
    text,
    why: arg(flags, 'why'),
    supersedes: idsOf(arg(flags, 'supersedes')),
    at: ctx.now,
    dayStart: cfgOf(ctx).clock.dayStart,
  })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    ctx.out(`已立规矩 ${got.id}（现在 ${got.live}/${got.limit} 条在生效）\n`)
    if (got.superseded.length > 0) {
      ctx.err(`! 旧的 ${got.superseded.join('、')} 已被取代（旧行没删，只是不再生效）\n`)
    }
  }
  noisy(ctx, got.skipped ?? 0)
  return 0
}

function ruleLs(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['all', 'json'] })
  noWords(words, 'agent-man rule ls [--all] [--json]')
  const got = memory.listRules(domainOf(ctx), { all: on(flags, 'all'), now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    ctx.out(`${rowsOf(ctx, got.items, 'rule', (one, c) => ({
      id: one.id,
      when: rel(one.at, c.now),
      // 复述次数只在真被复述过时补一句：0 次是常态，天天印一个 0 会把行读成噪声。
      text: one.seen > 0 ? `${one.text}（复述过 ${one.seen} 次）` : one.text,
    }))}\n`)
  }
  if (got.over > 0) {
    ctx.err(`! 同时生效 ${got.live} 条，超过上限 ${got.limit}：先点名替代一条\n`)
  }
  noisy(ctx, got.skipped)
  return 0
}

// 自我块：一份纯文本，不分块也不做版本（design §4），所以 set 收的是整份文本。
function selfShow(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man self show [--json]（裸 self 等同此命令）')
  const got = memory.readSelf(domainOf(ctx))
  if (on(flags, 'json')) jsonOut(ctx, got)
  else if (got.text.trim() === '') {
    ctx.out('（还没写过自我块：agent-man self append "<一句话>" 记下此刻，self set "<整份>" 整份覆盖）\n')
  } else ctx.out(got.text.endsWith('\n') ? got.text : `${got.text}\n`)
  if (got.over) ctx.err(`! 自我块 ${tenth(got.cost)}/${got.limit}，超预算了：注入时放不下（design §10）\n`)
  return 0
}

async function selfSet(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, { names: ['id'], bools: ['json'] })
  if (arg(flags, 'id') !== undefined) {
    throw new Error('--id 这一版没接：自我块是整份覆盖（setSelf），没有按块替换（design §4：不分块）')
  }
  const text = words.join(' ').trim()
  if (!text) throw new Error('用法：agent-man self set "<整份文本>"（整份覆盖，旧文本不保留）')
  const got = await memory.setSelf(domainOf(ctx), text, { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else ctx.out(`已覆盖自我块（${tenth(got.cost)}/${got.limit} cost，原来 ${tenth(got.was)}）\n`)
  return 0
}

async function selfAppend(ctx) {
  noPartWrites(ctx)
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const text = words.join(' ').trim()
  if (!text) throw new Error('用法：agent-man self append "<一段话>"（段首自动补今天的日期）')
  const when = { now: ctx.now, dayStart: cfgOf(ctx).clock.dayStart }
  const got = await memory.appendSelf(domainOf(ctx), text, when)
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    const head = got.header ? `（新起 ${got.header.replace(/^## /, '')} 这一段）` : '（接在今天这段后面）'
    ctx.out(`已记进自我块${head}：${tenth(got.cost)}/${got.limit} cost\n`)
  }
  return 0
}

// ── 处境与摘要 ─────────────────────────────────────────────────────────────

// 零件护栏（design §8）：两种情况下一个零件都不问，等价于 PATH 上没有零件。
// 1) 环境里带着零件哨兵（core/config.mjs 的 PART_CALL_ENV）=1：这次调用是某个零件发起的
//    （capture 给子进程盖的）。零件回问本体时若再 sense 一遍，就成「零件在零件里」，
//    一路套娃到超时；
// 2) parts.inject=false：配置层面整体关掉零件——这个键本该在这儿生效，不能只有宿主那一侧认。
// 说明只走 stderr：`--json` 的 stdout 必须仍然恰好一行合法 JSON。
async function senseParts(ctx, cfg, budget) {
  if (cfg.parts.inject === false || inPartCall(ctx)) {
    ctx.err(inPartCall(ctx)
      ? `! 零件在零件里：这次不问零件（${config.PART_CALL_ENV}=1，防无限套娃）\n`
      : '! 零件注入已关（parts.inject=false）：这次不问零件\n')
    // 传 parts: [] 而不是干脆不调用：sense 的账目形状（lines/used/budget/warnings/dropped/failures）
    // 是下游唯一的输入形状，空零件也走同一条路，宁可多一次空转也不让两个出口分叉。
    return parts.sense(ctx.env, { budget, parts: [] })
  }
  // `parts.*` 的四个数与账本在这儿才真生效：以前只递了 `{budget}`，于是
  // `config set parts.timeout 200` 形同虚设（实测照样跑四秒），连续失败也攒不出冷却（没有账本）。
  // 接法与 dsh 的 askParts 同款；不给 deadline——命令行这一屏没人赶时间，串行问到底
  // （deadline 是"首步注入赶在人开口之前"那件事，不是这一屏的）。
  return parts.sense(ctx.env, {
    budget,
    timeout: cfg.parts.timeout,
    timeoutMax: cfg.parts.timeoutMax,
    stdoutMax: cfg.parts.stdoutMax,
    failLimit: cfg.parts.failLimit,
    ledger: parts.openLedger(homeOf(ctx)),  // 全仓：零件账本是数据目录级，不分灵魂
    now: ctx.now,
  })
}

// 处境屏（design §6：裸 `agent-man` 就是它）。mind 算"此刻站在哪一段日子里"，view 排成一屏，
// 这里只接线——不在这里挑哪条上屏，也不在这里算分数。
async function contextShow(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man context show [--json]（裸 agent-man 等同此命令）')
  const cfg = cfgOf(ctx)
  // 零件先问一遍再排屏（design §8 的聚合模式）：它们答的话是这一屏最后那一段的料。
  // 预算用处境那一份——建议行最终也要跟日程、便条抢同一个额度，先按小份抓回来
  // 就不会出现"零件答得很响，屏上却一条都装不下"的浪费。
  const got = await senseParts(ctx, cfg, cfg.inject.situation)
  // 灵魂卡的三个旋钮也递下去（§14.9）：建议段出不出、什么时候出，由卡的 drive 定，
  // 不是由命令行这层猜。warm / sharp 只改措辞，situation 不看它们。
  const where = domainOf(ctx)
  const scene = mind.situation(where, { now: ctx.now, parts: got, knobs: soulCards.knobsOf(where.home) })
  if (on(flags, 'json')) jsonOut(ctx, scene)
  else ctx.out(`${renderScreen(scene)}\n`)
  // 零件自己的坏消息由这一层说清：哪个没答上来、哪个被挤掉——
  // 它们不在 scene.dropped 里，因为那是"屏上装不下"，这是"根本没拿到"。
  // 每条都自带 why（deadline / cooldown / empty / budget），照它说：
  // 早先一律写成"抓取预算已经用完"，把冷却、超时、没话说全说成了预算的事。
  for (const one of got.warnings) ctx.err(one.startsWith('! ') ? `${one}\n` : `! ${one}\n`)
  for (const one of got.dropped) ctx.err(`! 零件 ${one.why}\n`)
  for (const one of got.failures) ctx.err(`! 零件 ${one.name} 没出声：${one.why}\n`)
  screenNotes(ctx, scene)
  return 0
}

// 屏外的话：坏行、装不下、配置不对——凡是不在正文里的，一律走 stderr 的 "! "（design §6）。
function screenNotes(ctx, scene) {
  for (const one of scene.warnings ?? []) {
    ctx.err(one.startsWith('! ') ? `${one}\n` : `! ${one}\n`)
  }
  for (const one of scene.dropped ?? []) ctx.err(`! ${one.section} ${one.why}\n`)
  if (scene.over) ctx.err(`! 一屏放不下：用了 ${tenth(scene.used)}/${scene.budget}\n`)
  const bad = scene.bad ?? {}
  noisy(ctx, Object.values(bad).reduce((sum, n) => sum + (Number(n) || 0), 0))
}

// 开口门（design §6/§14.5）：只判不说，台词由宿主决定。
// 说与不说都留账（§14.13）——但 `--peek` 是纯预览：不记账、也不推进"上次开口"，
// 否则看一眼就把唯一一次机会用掉了。`--why` 是"人明确要求此刻就说"，不是替判决编理由。
async function contextCue(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['min-gap', 'why'],
    bools: ['json', 'peek'],
  })
  noWords(words, 'agent-man context cue [--min-gap 6h] [--peek] [--why "<理由>"] [--json]')
  const dir = domainOf(ctx)
  const said = arg(flags, 'why')
  const verdict = mind.gate.judge(dir, {
    now: ctx.now,
    minGap: gapOf(arg(flags, 'min-gap')),
    force: said !== undefined,
  })
  if (on(flags, 'json')) {
    ctx.out(`${JSON.stringify(verdict)}\n`)
  } else if (verdict.say) {
    ctx.out(`可以说：${verdict.why}\n`)
  } else {
    ctx.err(`! 这会儿不说：${verdict.why}\n`)
  }
  if (said !== undefined) {
    ctx.err(`! 人要求此刻就说（--why「${said}」）：静默与最小间隔都没拦\n`)
  }
  const bad = verdict.bad ?? {}
  noisy(ctx, Object.values(bad).reduce((sum, n) => sum + (Number(n) || 0), 0))
  if (on(flags, 'peek')) {
    ctx.err('! peek：这次不记账，也没推进"上次开口"\n')
  } else {
    await mind.gate.commit(dir, verdict)
  }
  return verdict.say ? 0 : 1
}

async function contextDigest(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['budget', 'out'],
    bools: ['json', 'dry-run', 'due'],
  })
  noWords(words, 'agent-man context digest [--budget 1200] [--due] [--out 文件] [--json] [--dry-run]')
  const dry = on(flags, 'dry-run')
  if (on(flags, 'due')) {
    // design §6 有这个开关，digest.build 还不收"只算到期项"：收下却不生效比报错更害人。
    throw new Error('--due 这一版还没接：digest.build 现在每次都算全部候选，不收到期过滤')
  }
  const got = await digest.run({
    home: domainOf(ctx),
    now: ctx.now,
    budget: arg(flags, 'budget') === undefined ? undefined : digestBudgetOf(arg(flags, 'budget')),
    out: arg(flags, 'out'),
    write: !dry,
    render: renderDigest,
    say: on(flags, 'json') ? () => {} : (line) => ctx.out(line),
    warn: (line) => ctx.err(line),
  })
  if (on(flags, 'json')) {
    ctx.out(`${JSON.stringify({
      text: got.text,
      wrote: Boolean(got.wrote),
      out: got.out ?? null,
      warnings: got.warnings,
    })}\n`)
    return 0
  }
  if (got.out) ctx.out(`${dry ? '（dry-run，没写）' : '已写到'} ${got.out}\n`)
  return 0
}

// 零件汇总（design §8 的 aggregate 模式）：正文一行一个零件，其余的话都走 stderr。
async function contextSense(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['budget'], bools: ['json'] })
  noWords(words, 'agent-man context sense [--budget N] [--json]')
  const cfg = cfgOf(ctx)
  const budget = arg(flags, 'budget') === undefined
    ? cfg.inject.situation
    : numberOr(arg(flags, 'budget'), 'budget')
  const got = await senseParts(ctx, cfg, budget)
  if (on(flags, 'json')) {
    ctx.out(`${JSON.stringify(got)}\n`)
  } else {
    for (const one of got.lines) {
      ctx.out(`${one.section ? `${one.section}: ` : ''}${one.text}\n`)
    }
    if (got.lines.length === 0) ctx.out('（没有可用的零件：PATH 上放 agent-man-<名字> 就能接进来）\n')
  }
  for (const one of got.warnings) ctx.err(one.startsWith('! ') ? `${one}\n` : `! ${one}\n`)
  // 理由照零件那条记录自己的说（冷却 / 期限 / 没话说 / 预算四种都不一样）。
  for (const one of got.dropped) ctx.err(`! 零件 ${one.why}\n`)
  for (const one of got.failures) ctx.err(`! 零件 ${one.name} 没出声：${one.why}\n`)
  return 0
}

// ── 审计 ───────────────────────────────────────────────────────────────────

// 审计行里"这是谁的记录"：owner 拼在 id 前（`alice/e-…`），不另起一列。view 的行固定是
// `id  时间  正文` 三列，多一列就得改渲染；§17.1.4 只要求看得出 owner，不要求新格式。
// 审计交上来的每一行都带 owner（根旧布局读成 default:private，§17.8），所以这里不判空。
function refOf(one) {
  return `${one.owner}/${one.id}`
}

// trace 记的是"每次摘要怎么裁的"：预算、装下几条、丢了谁、为什么（design §5）。
function auditTrace(ctx) {
  const { words, flags } = split(ctx.rest, { names: ['limit'], bools: ['json'] })
  noWords(words, 'agent-man audit trace [--limit N]')
  const got = audit.trace({ home: homeOf(ctx), now: ctx.now, limit: limitOf(flags) })  // 全仓：boss 文件审计
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    for (const one of got.items) {
      const reasons = one.dropped.map((two) => two.reason).filter(Boolean)
      const tail = reasons.length > 0 ? `（${[...new Set(reasons)].join('、')}）` : ''
      // 摘要账是按灵魂分开落的（soul/<owner>/private/）：哪一笔属于谁必须写在行首，
      // 否则全仓一起列的时候两条账会混成一条线索。根旧布局读作 default，照样带标签。
      const tag = `[${one.owner}] `
      ctx.out(`${tag}${dayKey(one.at)} ${rel(one.at, ctx.now)}  用了 ${tenth(one.used)}/${one.budget}` +
        ` · 装下 ${one.kept.length} 条 · 丢 ${one.dropped.length} 条${tail}\n`)
      ctx.out(`  ${one.header}\n`)
    }
    if (got.items.length === 0) {
      ctx.out('（还没有摘要账本：agent-man context digest 会记第一条）\n')
    }
  }
  if (got.items.length < got.total) {
    ctx.err(`! 只列了最近 ${got.items.length} 条，账本一共 ${got.total} 条（--limit 调大看更多）\n`)
  }
  noisy(ctx, got.skipped)
  return 0
}

// timeline 答的是"最近发生了什么"：五类一起按时间排，窗口也一起生效（design §6）。
function auditTimeline(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['limit'],
    bools: ['all', 'json'],
  })
  noWords(words, 'agent-man audit timeline [--limit N] [--all]')
  const got = audit.timeline({
    home: homeOf(ctx),  // 全仓：时间线是全数据目录的账
    now: ctx.now,
    limit: limitOf(flags),
    all: on(flags, 'all'),
  })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else if (got.items.length === 0) {
    ctx.out(`（${got.all ? '' : `最近 ${DEFAULT_WINDOW_DAYS} 天`}什么都没发生；--all 看全部）\n`)
  } else {
    for (const one of got.items) {
      // 时间线现在横跨根旧布局与每个灵魂，id 位带上 owner 才看不出"两条记录是一个人的两遍"。
      ctx.out(`${record({ id: refOf(one), when: rel(one.at, ctx.now), text: one.text }, one.kind)}\n`)
    }
  }
  if (got.limit !== null && got.items.length < got.total) {
    ctx.err(`! 只列了最近 ${got.items.length} 条，一共 ${got.total} 条（--limit 调大，或 --all 看全部）\n`)
  }
  noisy(ctx, got.skipped)
  return 0
}

// 孤立结论 = 证据找不到了：那是数据不合格（退 1），不是命令打错。
function auditOrphan(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man audit orphan')
  const got = audit.orphan({ home: homeOf(ctx) })  // 全仓：孤儿扫描不分灵魂
  if (on(flags, 'json')) jsonOut(ctx, got)
  else if (got.items.length === 0) ctx.out('ok 没有孤立结论：每条结论的证据都还在\n')
  else {
    ctx.out(`${rowsOf(ctx, got.items, 'memory', (one, c) => ({
      id: refOf(one),
      when: rel(one.at, c.now),
      text: one.fact,
      key: one.key,
    }))}\n`)
    for (const one of got.items) {
      if (one.missing.length > 0) ctx.out(`  ${refOf(one)} 缺证据：${one.missing.join('、')}\n`)
    }
  }
  noisy(ctx, got.skipped)
  if (got.items.length > 0) {
    ctx.err('! 有孤立的结论：证据找不到就不该再当真（memory revise 补证据，或让它自然失效）\n')
    return 1
  }
  return 0
}

// ── 情绪 ───────────────────────────────────────────────────────────────────

// 设计只许印数字、标签、刺激条数（§14.6）：情绪上屏一旦自由发挥，就变成了替她写感受。
const AXIS_LABEL = {
  愉悦: 'v', 精力: 'e', 信任: 't', 尊重: 'r', v: 'v', e: 'e', t: 't', r: 'r',
}

function axisOf(text) {
  const one = AXIS_LABEL[String(text).trim()]
  if (!one) {
    throw new Error(`不认识的轴：「${text}」（只认 愉悦 / 精力 / 信任 / 尊重，或 v / e / t / r）`)
  }
  return one
}

// 标签能不能露，只由配置与 --no-mood 决定；judgement 不看这个开关（design §14.6）。
function moodVisible(ctx, flags) {
  if (on(flags, 'no-mood')) return false
  return cfgOf(ctx).affect.visible !== false
}

// 刺激的四轴增量（design §14.7）：weight 是 `{v,e,t,r}` 的对象，直接拼进模板就是
// `[object Object]`——四个数各带符号写出来，人一眼能看出这次刺激往哪边推了多少。
function weightLine(weight) {
  const one = weight ?? {}
  return ['v', 'e', 't', 'r'].map((axis) => `${axis}${sign(one[axis])}`).join(' ')
}

// 情绪行（§14.6 / §14.8 / §14.9）：数字 + 标签 + 条数，行尾带一句原因。
// 隐藏只有一个口径（decisions.md）：看不见就是整行不出现——只藏标签、留下裸数字，
// 等于让人对着一串没有解释的数猜；判定值不受影响，只是不上屏。
// 原因来自 affect.reasonOf()：持久情绪（厌恶/厌弃/轻蔑/失望）优先，其次最近那条刺激。
function affectLine(snapshot, visible) {
  if (!visible) return ''
  const numbers = `v=${Math.round(snapshot.v)} e=${Math.round(snapshot.e)} ` +
    `t=${Math.round(snapshot.t)} r=${Math.round(snapshot.r)}`
  const count = `${snapshot.transient.length} 条刺激`
  const reason = affect.reasonOf(snapshot.persistent, snapshot.transient)
  const tail = reason === '' ? '' : ` · ${reason}`
  return `${numbers} · ${snapshot.mood} · ${count}${tail}`
}

// 情绪行跟着别的句子一起印：有就隔两空格接上，没有就只留前半句（不留空尾巴）。
function withMood(head, line) {
  return line === '' ? `${head}\n` : `${head}  ${line}\n`
}

function affectShow(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json', 'no-mood'] })
  noWords(words, 'agent-man affect show [--json] [--no-mood]')
  const snapshot = affect.snapshot(domainOf(ctx), { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, snapshot)
  else {
    const line = affectLine(snapshot, moodVisible(ctx, flags))
    if (line !== '') ctx.out(`${line}\n`)
  }
  noisy(ctx, snapshot.skipped, '情绪日志')
  return 0
}

async function affectSet(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['for', 'until', 'why', 'at'],
    bools: ['json'],
  })
  const [label, value] = words
  if (label === undefined || value === undefined || words.length > 2) {
    throw new Error('用法：agent-man affect set <愉悦|精力|信任|尊重> <数值> --why "<为什么>" [--for 2h]')
  }
  const got = await affect.set(domainOf(ctx), {
    axis: axisOf(label),
    value: Number(value),
    why: arg(flags, 'why'),
    until: instant(ctx, arg(flags, 'until') ?? arg(flags, 'for'), 'for'),
    at: ctx.now,
  })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    // item 是**刺激/覆盖本身**，没有 id（情绪只追加日志，不按条发号）：原来写 `got.item.id`
    // 就打出"已记下 undefined"。说清改了哪个轴、改到多少、覆盖到什么时候为止，才是这一屏的话。
    const one = got.item ?? {}
    const until = Number.isFinite(one.until) ? `，到 ${rel(one.until, ctx.now)} 为止` : ''
    ctx.out(withMood(`已记下手动覆盖 ${one.axis}=${Math.round(Number(one.value) || 0)}${until}`,
      affectLine(got.snapshot, moodVisible(ctx, flags))))
  }
  landed(ctx, got)
  return 0
}

async function affectClear(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man affect clear')
  const got = await affect.clear(domainOf(ctx), { at: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    ctx.out(withMood('已撤掉手动覆盖', affectLine(got.snapshot, moodVisible(ctx, flags))))
  }
  landed(ctx, got)
  return 0
}

// why 才说理由：算术过程、峰值、标签为什么换，都在这里（design §14.11 / §14.14）。
function affectWhy(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json', 'no-mood'] })
  noWords(words, 'agent-man affect why [--json] [--no-mood]')
  const snapshot = affect.snapshot(domainOf(ctx), { now: ctx.now })
  if (on(flags, 'json')) jsonOut(ctx, snapshot)
  else {
    const line = affectLine(snapshot, moodVisible(ctx, flags))
    if (line !== '') ctx.out(`${line}\n`)
    for (const one of snapshot.why) ctx.out(`  ${one}\n`)
    if (snapshot.by === 'manual' && Number.isFinite(snapshot.until)) {
      ctx.out(`  手动覆盖到 ${rel(snapshot.until, ctx.now)}（agent-man affect clear 撤掉）\n`)
    }
  }
  noisy(ctx, snapshot.skipped, '情绪日志')
  return 0
}

async function affectStim(ctx) {
  const { words, flags } = split(ctx.rest, {
    names: ['why', 'imp', 'at'],
    bools: ['json', 'neg'],
  })
  const [kind, ...rest] = words
  if (!kind) throw new Error(`用法：agent-man affect stim <kind> --why "…"（kind 只认 ${affect.KINDS.join(' / ')}）`)
  if (rest.length > 0) throw new Error(`不认识的用法：「${rest.join(' ')}」（stim 只收一个 kind）`)
  if (arg(flags, 'imp') !== undefined) {
    // 权重由 kind 定（§14.7）：收下 --imp 却不改权重，等于让人以为调过了。
    throw new Error('刺激的权重由 kind 定，--imp 不收（见 design §14.7）')
  }
  const got = await affect.stim(domainOf(ctx), {
    kind,
    why: arg(flags, 'why'),
    neg: on(flags, 'neg'),
    at: instant(ctx, arg(flags, 'at'), 'at') ?? ctx.now,
  })
  if (on(flags, 'json')) jsonOut(ctx, got)
  else {
    // 一句人话：刺激的 kind、它对四轴的增量、以及记完之后的快照（`got.weight` 是对象，
    // 拼进模板就是 [object Object]；`got.item` 也没有 id）。
    ctx.out(withMood(`已记下刺激 ${got.item.kind}（${weightLine(got.weight)}）`,
      affectLine(got.snapshot, moodVisible(ctx, flags))))
  }
  if (got.ignored > 0) {
    // 数字取 counts（计入权重的条数），不拿布尔值当计数：ignored 只说"这条超额了"。
    ctx.err(`! 同类刺激这一小时已计入 ${got.counts} 条（上限 ${AFFECT_STIM_PER_HOUR}），`
      + '这条超额未计，日志里仍留痕\n')
  }
  landed(ctx, got)
  return 0
}

// ── 灵魂（design §13） ─────────────────────────────────────────────────────

// 灵魂：ls / use / show / check / import。卡怎么解析、怎么装进预算都在 src/soul，
// 这里只把结果排成屏。二级路由跟别的资源同一套：命令名由 resolve() 认、参数由 split() 取，
// 于是 `--json` 在每个子命令上都认（以前 soul show 不写名字时把 `--json` 当成了名字），
// 「裸 soul」按 §6 就是 ls。
// 退出码：说不清就是 2；"卡不成立"也是 2（那不是成功，只是有话说）。
function soulLs(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  noWords(words, 'agent-man soul ls [--json]（裸 agent-man soul 等同此命令）')
  const dir = homeOf(ctx)
  const items = soulCards.list(dir)
  const now = soulCards.current(dir)
  if (on(flags, 'json')) {
    jsonOut(ctx, { items, current: now })
    return 0
  }
  if (items.length === 0) {
    ctx.out('（还没有灵魂卡：agent-man soul import <卡文件.json>）\n')
    return 0
  }
  for (const one of items) {
    ctx.out(`${one.name === now.name ? '*' : ' '} ${one.name}  ${one.size} B\n`)
  }
  const note = now.by === 'builtin' ? '（内置，没有卡）' : ''
  ctx.out(`当前：${now.name}${note}\n`)
  return 0
}

async function soulUse(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const name = words.join(' ').trim()
  if (!name) throw new Error('用法：agent-man soul use <名字>')
  if (!soulCards.list(homeOf(ctx)).some((one) => one.name === name)) {
    throw new Error(`找不到灵魂卡：${name}（先用 agent-man soul import <卡文件> 导入）`)
  }
  if (ctx.owner !== null && ctx.owner !== undefined) {
    throw new Error(`已绑定 owner 时不能用 soul use 改写全局指针；身份由 ${config.SOUL_ENV} 显式绑定`)
  }
  // 无 owner 的 boss 操作只改变下一次新对话的默认收信人，不重写现有绑定。
  const rec = await soulCards.use(homeOf(ctx), name, { at: ctx.now, by: 'cli' })
  if (on(flags, 'json')) jsonOut(ctx, rec)
  else ctx.out(`已切到 ${rec.name}（记忆与事件一个字节没动）\n`)
  return 0
}

// 名字缺省就取当前那张；一张卡都没导入过时 pickName 会把人引到 import，
// 而不是打"没有这个灵魂：default"。
function soulShow(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const dir = homeOf(ctx)
  const wanted = pickName(ctx, dir, words.join(' ').trim() || undefined)
  if (wanted === null) return 2
  const view = soulCards.build(dir, { name: wanted })
  if (on(flags, 'json')) {
    // 一行 JSON：与其余读命令同一条规矩（stdout 只放结果，缩进留给屏幕）。
    jsonOut(ctx, view)
    return 0
  }
  const k = view.knobs
  ctx.out(`灵魂：${wanted}  旋钮 warm ${sign(k.warm)} / drive ${sign(k.drive)} / sharp ${sign(k.sharp)}\n`)
  // 哪几个旋钮真的接上了行为（§14.9 / decisions.md）：不说清，改卡的人会以为三个都在生效。
  ctx.out('  已接：drive（建议段出不出）｜未接：warm、sharp（只影响措辞，这一版不动行为）\n')
  ctx.out(`注入 ${tenth(view.used)}/${tenth(view.cost)}：\n`)
  // 推断的段加 ~、人补的段加 *（§13.1）：末行会报"~ N 处推断"，上面就得看得见是哪几段。
  view.lines.forEach((line, i) => {
    const mark = view.marks?.[i] ?? ''
    ctx.out(`  ${mark === '' ? line : `${mark} ${line}`}\n`)
  })
  if (view.dropped.length > 0) {
    ctx.out(`装不下 ${view.dropped.length} 段（槽位与总预算 ${view.cost}）：\n`)
    for (const one of view.dropped) ctx.out(`  ${one.file} ${one.section}\n`)
  }
  if (view.inferred.length > 0) {
    ctx.out(`~ ${view.inferred.length} 处推断：改前先跟人确认（docs/soul-card.md 的规矩）\n`)
  }
  return 0
}

function soulCheck(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const dir = homeOf(ctx)
  const wanted = pickName(ctx, dir, words.join(' ').trim() || undefined)
  if (wanted === null) return 2
  const result = soulCards.check(dir, wanted)
  const asJson = on(flags, 'json')
  if (asJson) jsonOut(ctx, result)
  for (const one of result.errors) ctx.err(`! ${one}\n`)
  for (const one of result.warnings) ctx.err(one.startsWith('! ') ? `${one}\n` : `! ${one}\n`)
  if (result.inferred.length > 0 && !asJson) {
    ctx.out(`~ ${result.inferred.length} 处推断待确认（soul show 里带 ~ 的段）\n`)
  }
  if (!result.ok) {
    ctx.err(`! 这张卡还不成立（${result.errors.length} 处）：按上面的提示改\n`)
    return 2
  }
  if (!asJson) ctx.out(`ok ${wanted}\n`)
  return 0
}

async function soulImport(ctx) {
  const { words, flags } = split(ctx.rest, { bools: ['json'] })
  const file = words.join(' ').trim()
  if (!file) throw new Error('用法：agent-man soul import <卡文件.json（角色卡规范 V2 或 V1）>')
  const result = await soulCards.importCard(homeOf(ctx), file)
  if (on(flags, 'json')) {
    jsonOut(ctx, result)
    return 0
  }
  ctx.out(`已导入 ${result.name}（${result.files.length} 个文件，往事 ${result.lore} 条）\n`)
  if (result.source) ctx.out(`来源：${result.source}\n`)
  ctx.out(`下一步：agent-man soul check ${result.name}\n`)
  return 0
}

// 写了却没落盘（磁盘满、权限、坏扇区）：这正是"静默丢弃"要防的事，必须说出口。
// 但 `saved:false` 加空理由的意思恰恰相反——快照没变，这次本来就不用写盘。
// 那不是失败：既不报警，更不能留一行「! 没落盘：」后面空着（读的人会以为坏了）。
function landed(ctx, got) {
  const saved = got && got.saved
  if (!saved || saved.saved !== false) return
  if (!saved.why) return
  ctx.err(`! 没落盘：${saved.why}\n`)
}

function sign(value) {
  const n = Number.isFinite(value) ? value : 0
  return n > 0 ? `+${n}` : String(n)
}

// 预算按一位小数上屏：`cost()` 是浮点累加，156.08000000000004 这种尾巴只该留在账本里。
function tenth(value) {
  return Math.round((Number.isFinite(value) ? value : 0) * 10) / 10
}

// 没说名字就取当前那张。当前是内置 default 时别拿"没有这个灵魂：default"糊人——
// 那句话像是卡被人删了，实际是"你还没导入过"。但"卡就在盘上、只是没选"要说成 use，
// 否则人照着 import 去导，导完还是这一句。
function pickName(ctx, dir, name) {
  if (name) return name
  const now = soulCards.current(dir)
  if (now.by !== 'builtin') return now.name
  const items = soulCards.list(dir)
  if (items.length === 0) {
    ctx.err('! 还没有灵魂卡：agent-man soul import <卡文件.json>\n')
  } else {
    const names = items.map((one) => one.name).join(' / ')
    ctx.err(`! 还没选中灵魂卡：agent-man soul use <名字>（盘上有：${names}）\n`)
  }
  return null
}
