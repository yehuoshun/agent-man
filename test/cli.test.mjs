import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { set as affectSet } from '../src/affect/index.mjs'
import { AFFECT_STIM_PER_HOUR, RULE_LIMIT } from '../src/core/index.mjs'
import { main, TABLE, resolve } from '../src/cli/index.mjs'
import { plans } from '../src/intent/index.mjs'
import * as memory from '../src/memory/index.mjs'
import { appendJsonl, ensure, eventsFile, metaFile, readJsonl, stateFile } from '../src/store/index.mjs'

// CLI 层的用例只认命令行的进出：main(argv, { env, out, err, now }) + 记录器，
// 不 spawn 子进程（design §11）。时间传死，PATH 清空——零件直通不在这里碰真系统。
const HOMES = []

function box() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  HOMES.push(dir)
  const now = new Date(2026, 10, 14, 10, 0, 0).getTime()
  return { dir, now, env: { AGENT_MAN_HOME: dir, PATH: '' } }
}

// 假零件：这里要真跑一次才证明"零件答话真的拐进了那一屏"（design §8 的聚合模式），
// 所以这个用例是全仓唯一 spawn 子进程的 CLI 用例。正文用 ASCII——Windows 的 cmd 按
// 代码页转码，塞中文进去断言的就不是产品行为了。
function fakePart() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-part-'))
  HOMES.push(dir)
  const body = '{"name":"fake","desc":"fake part","section":"env","timeout_ms":1000,"side_effects":false}'
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'agent-man-fake.cmd'), [
      '@echo off',
      'if "%~1"=="--describe" (',
      `  echo ${body}`,
      ') else (',
      '  echo rain outside',
      ')',
      '',
    ].join('\r\n'))
  } else {
    const file = path.join(dir, 'agent-man-fake')
    const script = [
      '#!/bin/sh',
      'if [ "$1" = "--describe" ]; then',
      `  echo '${body}'`,
      'else',
      '  echo "rain outside"',
      'fi',
      '',
    ].join('\n')
    fs.writeFileSync(file, script)
    fs.chmodSync(file, 0o755)
  }
  return dir
}

// 慢零件：只在 --describe 上磨蹭。用来证明 `parts.timeout` 真的递到了零件那一层
// （只递 {budget} 的时候，这一屏会陪它把几百毫秒到几秒全等完）。
// 磨蹭要写绝对路径：这一屏把 PATH 换成了零件目录，ping / sleep 得自己找得到自己。
function slowPart() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-slow-'))
  HOMES.push(dir)
  const body = '{"name":"slow","desc":"slow part","section":"env","timeout_ms":5000,"side_effects":false}'
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'agent-man-slow.cmd'), [
      '@echo off',
      '"%SystemRoot%\\System32\\ping.exe" -n 6 127.0.0.1 >nul',
      `echo ${body}`,
      '',
    ].join('\r\n'))
  } else {
    const file = path.join(dir, 'agent-man-slow')
    fs.writeFileSync(file, ['#!/bin/sh', '/bin/sleep 5', `echo '${body}'`, ''].join('\n'))
    fs.chmodSync(file, 0o755)
  }
  return dir
}

// 盘上有没有出现过这几个字：护栏要证明的是"一个字节都没落下"，不是"退了个 2"。
function grepHome(dir, needle) {
  const hit = []
  const walk = (at) => {
    for (const one of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, one.name)
      if (one.isDirectory()) walk(file)
      else if (fs.readFileSync(file, 'utf8').includes(needle)) hit.push(file)
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return hit
}

// 换掉 PATH 让零件只有一个：cmd 垫片另外还要 ComSpec / SystemRoot 才起得来。
function usePart(one, dir) {
  one.env.PATH = dir
  if (process.env.ComSpec) one.env.ComSpec = process.env.ComSpec
  if (process.env.SystemRoot) one.env.SystemRoot = process.env.SystemRoot
}

async function cli(boxOne, argv, extraEnv = {}) {
  const out = []
  const err = []
  const code = await main(argv, {
    env: { ...boxOne.env, ...extraEnv },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    now: () => boxOne.now,
  })
  return { code, out: out.join(''), err: err.join('') }
}

function seed(boxOne, entries) {
  ensure(boxOne.dir)
  for (const one of entries) {
    appendJsonl(eventsFile(boxOne.dir, one.at), { ...one, src: { origin: 'user' } })
  }
}

test('不带参数就是处境屏：与 context show 打同一屏，退出码 0', async () => {
  const one = box()
  const bare = await cli(one, [])
  const named = await cli(one, ['context', 'show'])
  assert.equal(bare.code, 0)
  assert.equal(bare.err, '')
  assert.match(bare.out, /^agent-man · 2026-11-14 10:00/)
  assert.match(bare.out, /上次开口：还没开过口/)
  assert.equal(bare.out, named.out)
})

test('既不认识的命令也不是零件：退出码 2，并点出零件该叫什么名字', async () => {
  const one = box()
  const got = await cli(one, ['weather', '北京'])
  assert.equal(got.code, 2)
  assert.equal(got.out, '')
  assert.match(got.err, /没有这个命令，也没找到 agent-man-weather/)
})

test('--help 列出的每一项都能被命令表解析到（帮里不许有打不通的用法）', async () => {
  const one = box()
  const got = await cli(one, ['--help'])
  assert.equal(got.code, 0)
  assert.match(got.out, /agent-man audit/)
  assert.match(got.out, /退出码/)
  assert.match(got.out, /agent-man rule\s+add/)
  assert.match(got.out, /agent-man self\s+show/)
  assert.match(got.out, /agent-man context cue/)
  assert.equal(got.err, '')

  const seen = new Set()
  for (const line of got.out.split('\n')) {
    const hit = /^ {2}agent-man\s+(.+)$/.exec(line)
    if (!hit) continue
    const words = []
    for (const word of hit[1].trim().split(/\s+/)) {
      if (!/^[a-z][a-z0-9-]*$/.test(word)) break
      words.push(word)
      if (words.length === 2) break
    }
    if (words.length === 0) continue
    seen.add(words.join(' '))
    // 参数缺了可以退 2（用法错），但"没有这个命令"或"不认识的用法"说明帮助写错了。
    const tried = await cli(box(), words)
    assert.doesNotMatch(tried.err, /没有这个命令|不认识的用法/, `帮助里的 ${words.join(' ')} 打不通`)
  }
  assert.ok(seen.size >= 12, `帮助只解析出 ${seen.size} 条命令`)
})

test('--help 不漏项：8 个别名、裸资源=ls、读命令的开关、还没接的开关都写着', async () => {
  const one = box()
  const got = await cli(one, ['--help'])
  assert.equal(got.code, 0)

  // 别名短一点，但用户看帮助得知道有这一条。
  for (const name of ['log', 'remember', 'leave', 'digest', 'cue', 'find', 'show', 'look']) {
    assert.match(got.out, new RegExp(`${name}=`), `帮助里漏了别名 ${name}`)
  }
  // 裸资源 = ls：这条规矩不写，用户只能靠猜。
  assert.match(got.out, /资源不带动作就是 ls/)
  // 每个读命令真认的开关，帮助里都得有。
  for (const flag of ['--all', '--live', '--key', '--no-mood', '--dry-run', '--at']) {
    assert.ok(got.out.includes(flag), `帮助里漏了 ${flag}`)
  }
  // affect set 是两个位置参数，写成单参数会把人教错。
  assert.match(got.out, /affect set <轴> <数值>/)
  // §16 里明确退 2 的开关，帮助也得交代一声，不能让人试了才知道。
  for (const dead of ['--due', '--imp', '--from 日期..日期', '--id']) {
    assert.ok(got.out.includes(dead), `§16 里明确退 2 的 ${dead} 没写进"还没接"`)
  }
})

// 帮助是手写的（main.mjs USAGE），命令表是代码里的 registry；两边没有互锁就会悄悄漂移：
// 帮助写了打不通的用法，或者新注册的命令永远不出现在 --help 里。这条用例把两边钉在一起。
// 帮助的紧凑写法是「资源 子命令 | 另一子命令 · 另一组」；<> / [] 里的 | 是取值不是分隔符；
// 别名写成 a=b c。
function splitTop(text, sep) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '<' || ch === '[') depth++
    else if (ch === '>' || ch === ']') depth = Math.max(0, depth - 1)
    if (ch === sep && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out
}

function helpEntries(text) {
  const WORD = /^[a-z][a-z0-9-]*$/
  const commands = new Set()
  const resources = new Set()
  const aliases = new Map()
  for (const raw of text.split('\n')) {
    for (const m of raw.matchAll(/([a-z][a-z0-9-]*)=([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)?)/g)) {
      aliases.set(m[1], m[2])
    }
    const hit = /^ {2}agent-man\s+(.*)$/.exec(raw)
    if (!hit || hit[1].startsWith('<')) continue
    let res = null
    for (const g of splitTop(hit[1], '·')) {
      let body = g.trim()
      if (body.startsWith('agent-man ')) body = body.slice(10)
      for (const [i, seg] of splitTop(body, '|').entries()) {
        let part = seg.trim()
        if (part.startsWith('agent-man ')) part = part.slice(10).trim()
        const words = part.split(/\s+/).map((one) => one.replace(/^\[+/, ''))
        const w = words[0] ?? ''
        if (!WORD.test(w)) continue
        if (res === null) {
          res = w
          resources.add(res)
          const next = words[1] ?? ''
          if (WORD.test(next)) commands.add(`${res} ${next}`)
          else commands.add(res)
        } else if (i === 0 && w === res) {
          const next = words[1] ?? ''
          if (WORD.test(next)) commands.add(`${res} ${next}`)
        } else {
          commands.add(`${res} ${w}`)
        }
      }
    }
  }
  return { commands, resources, aliases }
}

test('--help 与 registry 双向互锁：帮助里的命令都解析得到，registry 里的每条都在帮助里', async () => {
  const got = await cli(box(), ['--help'])
  assert.equal(got.code, 0)
  const { commands, resources, aliases } = helpEntries(got.out)
  assert.ok(commands.size >= 40, `帮助只解析出 ${commands.size} 条命令`)

  // 方向一：帮助里写出的每条命令（含 | 展开出来的子命令）与每个别名，都得在命令表里找到。
  for (const name of [...commands, ...aliases.keys()]) {
    assert.ok(resolve(name.split(' ')), `帮助里的 ${name} 解析不到命令`)
  }
  for (const [alias, target] of aliases) {
    assert.ok(resolve(target.split(' ')), `别名 ${alias} 指向的 ${target} 解析不到命令`)
  }
  // 方向二：命令表里注册的每一条都必须出现在帮助里——两词命令逐条在 commands，
  // 单词资源看资源行，别名看别名表。
  for (const name of TABLE.keys()) {
    const shown = name.includes(' ') ? commands.has(name) : (resources.has(name) || aliases.has(name))
    assert.ok(shown, `registry 里的 ${name} 没在 --help 里出现`)
  }
})

test('帮助里的别名不是摆设：8 个都真能跑，一个也不许只剩一行说明', async () => {
  const one = box()
  const cases = [
    ['log', ['她说明天早出门'], 0],
    ['leave', ['记得喝水', '--trigger', '下次见面'], 0],
    ['digest', ['--dry-run'], 0],
    ['find', ['她', '--all'], 0],
    ['look', ['--json'], 0],
    ['cue', ['--peek'], null],
    ['show', ['m-20260101-01', '--json'], 1],
    ['remember', ['她习惯晚睡', '--key', 'habit'], null],
  ]
  for (const [name, argv, want] of cases) {
    const got = await cli(one, [name, ...argv])
    assert.doesNotMatch(got.err, /没有这个命令|不认识的用法/, `别名 ${name} 打不通：${got.err}`)
    if (want !== null) assert.equal(got.code, want, `别名 ${name} 的退出码不对：${got.err}`)
  }
})

test('event ls：窗口内的按时间倒序一行一条，窗口外的不出现', async () => {
  const one = box()
  seed(one, [
    { id: 'e-1', at: one.now - 3 * 60 * 60 * 1000, text: '她在改简历' },
    { id: 'e-2', at: one.now - 60 * 60 * 1000, text: '她说今晚加班' },
    { id: 'e-3', at: one.now - 40 * 24 * 60 * 60 * 1000, text: '很久以前的事' },
  ])
  const got = await cli(one, ['event', 'ls'])
  assert.equal(got.code, 0)
  const rows = got.out.trim().split('\n')
  assert.equal(rows.length, 2)
  assert.match(rows[0], /e-2 .*她说今晚加班/)
  assert.match(rows[1], /e-1 .*她在改简历/)
  assert.doesNotMatch(got.out, /很久以前的事/)
})

test('event ls --all：连 30 天窗口外的一起列出来', async () => {
  const one = box()
  seed(one, [
    { id: 'e-1', at: one.now - 60 * 60 * 1000, text: '今天的事' },
    { id: 'e-2', at: one.now - 40 * 24 * 60 * 60 * 1000, text: '很久以前的事' },
  ])
  const got = await cli(one, ['event', 'ls', '--all'])
  assert.equal(got.code, 0)
  assert.match(got.out, /很久以前的事/)
  assert.match(got.out, /今天的事/)
})

test('event ls --limit 截断时用 "! " 说清还有几条没列', async () => {
  const one = box()
  seed(one, [
    { id: 'e-1', at: one.now - 3000, text: '一' },
    { id: 'e-2', at: one.now - 2000, text: '二' },
    { id: 'e-3', at: one.now - 1000, text: '三' },
  ])
  const got = await cli(one, ['event', 'ls', '--limit', '1'])
  assert.equal(got.code, 0)
  assert.equal(got.out.trim().split('\n').length, 1)
  assert.match(got.out, /e-3/)
  assert.match(got.err, /^! 只列了最近 1 条，还有 2 条没列/)
})

test('日界 04:00：凌晨 01:00 的事件落在前一天的分片，--since 00:30 仍查得到', async () => {
  const one = box()
  // 日界是 §15.2 的默认 04:00，这里用 env 显式钉住，不依赖默认值。
  one.env.AGENT_MAN_CLOCK_DAY_START = '04:00'
  const added = await cli(one, ['event', 'add', '凌晨一点的事', '--at', '2026-11-14 01:00'])
  assert.equal(added.code, 0)
  // 分片按日界归前一天：01:00 早于 04:00，住在 2026-11-13.jsonl 里（§3/§15）。
  assert.equal(fs.existsSync(path.join(one.dir, 'events', '2026-11-13.jsonl')), true)
  assert.equal(fs.existsSync(path.join(one.dir, 'events', '2026-11-14.jsonl')), false)
  // 读的一侧不做日界粗筛：跨日界的 --since 一样查得到（曾因按 from 预筛分片查不到，见 pending 8）。
  const got = await cli(one, ['event', 'ls', '--since', '2026-11-14 00:30'])
  assert.equal(got.code, 0)
  assert.match(got.out, /凌晨一点的事/)
  const earlier = await cli(one, ['event', 'ls', '--since', '2026-11-14 01:01'])
  assert.doesNotMatch(earlier.out, /凌晨一点的事/)
})

test('event find 只在正文里找词：找到就列，找不到写「（空）」而不是空屏', async () => {
  const one = box()
  seed(one, [
    { id: 'e-1', at: one.now - 1000, text: '她说今晚加班' },
    { id: 'e-2', at: one.now - 2000, text: '她在改简历' },
  ])
  const hit = await cli(one, ['event', 'find', '加班'])
  assert.equal(hit.code, 0)
  assert.match(hit.out, /e-1/)
  assert.doesNotMatch(hit.out, /改简历/)
  const miss = await cli(one, ['event', 'find', '考试'])
  assert.equal(miss.code, 0)
  assert.equal(miss.out.trim(), '（空）')
})

test('event ls --json：stdout 只有一行 JSON，坏行只走 stderr', async () => {
  const one = box()
  seed(one, [{ id: 'e-1', at: one.now - 1000, text: '她说今晚加班' }])
  fs.appendFileSync(eventsFile(one.dir, one.now), 'not json\n', 'utf8')
  const got = await cli(one, ['event', 'ls', '--json'])
  assert.equal(got.code, 0)
  const parsed = JSON.parse(got.out)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].text, '她说今晚加班')
  assert.match(got.err, /^! 跳过 1 行读不懂的事件/)
})

test('memory add 拿事件当证据：记下后 memory ls 能看见', async () => {
  const one = box()
  seed(one, [{ id: 'e-1', at: one.now - 60 * 60 * 1000, text: '她说今晚加班' }])
  const added = await cli(one, ['memory', 'add', '她加班到十点', '--key', '她·作息', '--from', 'e-1'])
  assert.equal(added.code, 0)
  assert.match(added.out, /已记下 m-/)
  const listed = await cli(one, ['memory', 'ls'])
  assert.equal(listed.code, 0)
  assert.match(listed.out, /她加班到十点 \[她·作息\]/)
})

test('memory add 的证据对不上真事件：退出码 2，并说清先 event add', async () => {
  const one = box()
  const got = await cli(one, ['memory', 'add', '她加班到十点', '--key', '她·作息', '--from', 'e-ghost'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 证据解析不到任何真实事件/)
})

test('memory show 摆出证据在不在；查不到的 id 退出码 1 而不是 0', async () => {
  const one = box()
  seed(one, [{ id: 'e-1', at: one.now - 60 * 60 * 1000, text: '她说今晚加班' }])
  await cli(one, ['memory', 'add', '她加班到十点', '--key', '她·作息', '--from', 'e-1'])
  const got = await cli(one, ['memory', 'show', '她·作息'])
  assert.equal(got.code, 0)
  assert.match(got.out, /她加班到十点 \[她·作息\]/)
  assert.match(got.out, /证据 {2}e-1 {2}在/)
  const miss = await cli(one, ['memory', 'show', 'm-19700101-01'])
  assert.equal(miss.code, 1)
  assert.match(miss.err, /^! 没有这条结论/)
})

test('note add 与 note ls：触发条件写在行里，ttl 与 id 都记下来', async () => {
  const one = box()
  const added = await cli(one, ['note', 'add', '记得带伞', '--trigger', '她出门前', '--ttl', '7d'])
  assert.equal(added.code, 0)
  assert.match(added.out, /已留下 n-/)
  const listed = await cli(one, ['note', 'ls'])
  assert.equal(listed.code, 0)
  assert.match(listed.out, /记得带伞（等：她出门前）/)
})

test('note add 缺 --trigger：退出码 2，一个字都不落盘（没有触发条件的便条等于没写）', async () => {
  const one = box()
  const got = await cli(one, ['note', 'add', '记得带伞'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! note add 要给 --trigger/)
  assert.equal(got.out, '')
  assert.deepEqual(grepHome(one.dir, '记得带伞'), [])
  // 空白也不算写：`--trigger "   "` 照样是"没有触发条件"。
  const blank = await cli(one, ['note', 'add', '记得带伞', '--trigger', '   '])
  assert.equal(blank.code, 2)
  assert.deepEqual(grepHome(one.dir, '记得带伞'), [], '缺触发条件还是落了盘')
})

test('note take 递出一次就关闭：第二次退出码 2 而不是再递一遍', async () => {
  const one = box()
  const added = await cli(one, ['note', 'add', '记得带伞', '--trigger', '出门', '--json'])
  const id = JSON.parse(added.out).id
  const first = await cli(one, ['note', 'take', id])
  assert.equal(first.code, 0)
  assert.match(first.out, /已递出/)
  const again = await cli(one, ['note', 'take', id])
  assert.equal(again.code, 2)
  assert.match(again.err, /^! 这条便条已经关闭过/)
})

test('plan add 缺 --at：退出码 2，并说清日程一定要到期时间', async () => {
  const one = box()
  const got = await cli(one, ['plan', 'add', '去体检'])
  assert.equal(got.code, 2)
  assert.match(got.err, /plan add 要给 --at/)
})

test('相对时间超 100 年：退出码 2，说清范围，且不写盘', async () => {
  const one = box()
  const added = await cli(one, ['plan', 'add', '去体检', '--at', '999999d'])
  assert.equal(added.code, 2)
  assert.match(added.err, /最长 100 年/)
  assert.match(added.err, /36500d/)
  assert.doesNotMatch((await cli(one, ['plan', 'ls'])).out, /去体检/, '退 2 的日程不许写盘')
  // 四个入口共用同一个上限：--since 也一样是退 2 + 说清范围。
  const since = await cli(one, ['event', 'ls', '--since', '999999d'])
  assert.equal(since.code, 2)
  assert.match(since.err, /最长 100 年/)
})

test('plan add 认得「明天 9:00」，plan done 打勾后重复打勾退出码 2', async () => {
  const one = box()
  const added = await cli(one, ['plan', 'add', '去体检', '--at', '明天 9:00', '--json'])
  assert.equal(added.code, 0)
  const made = JSON.parse(added.out)
  assert.equal(made.due, new Date(2026, 10, 15, 9, 0, 0).getTime())
  const done = await cli(one, ['plan', 'done', made.id])
  assert.equal(done.code, 0)
  assert.match(done.out, /已打勾/)
  const again = await cli(one, ['plan', 'done', made.id])
  assert.equal(again.code, 2)
  assert.match(again.err, /已经 done 过/)
})

test('note drop 与 plan drop：丢掉后 ls 里不见，第二次退出码 2 且说清是 drop 收的口', async () => {
  const one = box()
  const note = JSON.parse((await cli(one, ['note', 'add', '周末买电池', '--trigger', '出门', '--json'])).out)
  const droppedNote = await cli(one, ['note', 'drop', note.id])
  assert.equal(droppedNote.code, 0)
  assert.match(droppedNote.out, /已丢掉/)
  assert.doesNotMatch((await cli(one, ['note', 'ls'])).out, /周末买电池/, '丢掉的便条不许再上屏')
  const noteAgain = await cli(one, ['note', 'drop', note.id])
  assert.equal(noteAgain.code, 2)
  assert.match(noteAgain.err, /已经关闭过/, '第二次放弃要退 2，不是默默当成功')

  const plan = JSON.parse((await cli(one, ['plan', 'add', '去体检', '--at', '明天 9:00', '--json'])).out)
  const droppedPlan = await cli(one, ['plan', 'drop', plan.id])
  assert.equal(droppedPlan.code, 0)
  assert.match(droppedPlan.out, /已丢掉/)
  assert.doesNotMatch((await cli(one, ['plan', 'ls'])).out, /去体检/, '丢掉的日子不许再上屏')
  const planAgain = await cli(one, ['plan', 'drop', plan.id])
  assert.equal(planAgain.code, 2)
  assert.match(planAgain.err, /已经 drop 过/, '第二次放弃要退 2')
})

test('plan ls 把过点的排在前面并标「已晚」', async () => {
  const one = box()
  await cli(one, ['plan', 'add', '交房租', '--at', '2026-11-13 09:00'])
  await cli(one, ['plan', 'add', '去体检', '--at', '2026-11-20 09:00'])
  const got = await cli(one, ['plan', 'ls'])
  assert.equal(got.code, 0)
  const rows = got.out.trim().split('\n')
  assert.match(rows[0], /交房租/)
  assert.match(rows[0], /已晚/)
  assert.match(rows[1], /去体检/)
  assert.doesNotMatch(rows[1], /已晚/)
})

test('context digest --dry-run：只在 stdout 出一份摘要，stderr 说清没落盘', async () => {
  const one = box()
  seed(one, [{ id: 'e-1', at: one.now - 60 * 60 * 1000, text: '她说今晚加班' }])
  const got = await cli(one, ['context', 'digest', '--dry-run'])
  assert.equal(got.code, 0)
  assert.match(got.out, /—— 用了/)
  assert.match(got.err, /dry-run：只算不落/)
  const stateDir = path.join(one.dir, 'state')
  const traces = fs.existsSync(stateDir) ? fs.readdirSync(stateDir).filter((f) => f.startsWith('trace-')) : []
  assert.deepEqual(traces, [], 'dry-run 写了账本')
})

test('context digest --json：正文与警告一起交出来，stdout 只有一行 JSON', async () => {
  const one = box()
  const got = await cli(one, ['context', 'digest', '--dry-run', '--json'])
  assert.equal(got.code, 0)
  const parsed = JSON.parse(got.out)
  assert.equal(typeof parsed.text, 'string')
  assert.ok(parsed.warnings.length > 0)
})

test('context digest --budget 与 digest.budget 同范围（200..100000 整数）：越界退 2，边界能过', async () => {
  const one = box()
  for (const bad of ['0', '199', '100001', '200.5']) {
    const got = await cli(one, ['context', 'digest', '--budget', bad, '--dry-run'])
    assert.equal(got.code, 2, `--budget ${bad} 应退 2`)
    assert.match(got.err, /200\.\.100000/, `--budget ${bad} 要说清范围`)
  }
  const dryRunZero = await cli(one, ['context', 'digest', '--budget', '0', '--dry-run'])
  assert.equal(dryRunZero.code, 2, '--dry-run 也要先校验 --budget')
  const low = await cli(one, ['context', 'digest', '--budget', '200', '--dry-run'])
  assert.equal(low.code, 0)
  const high = await cli(one, ['context', 'digest', '--budget', '100000', '--dry-run'])
  assert.equal(high.code, 0)
})

test('context sense 在 PATH 上没有零件时写「没有可用的零件」，不假装有声', async () => {
  const one = box()
  const got = await cli(one, ['context', 'sense'])
  assert.equal(got.code, 0)
  assert.match(got.out, /（没有可用的零件/)
})

test('context show 把零件答话摆成最后那一段：情绪够了才摆', async () => {
  const one = box()
  one.env.PATH = fakePart()
  if (process.env.ComSpec) one.env.ComSpec = process.env.ComSpec
  if (process.env.SystemRoot) one.env.SystemRoot = process.env.SystemRoot
  // AFFECT_BASE 是 v=50 e=60：先确认这个处境下不主动提。
  const quietOne = await cli(one, ['context', 'show'])
  assert.equal(quietOne.code, 0)
  assert.equal(quietOne.out.includes('建议'), false)
  assert.match(quietOne.err, /! 建议 丢：此刻 v=50 e=60/)

  await affectSet(one.dir, { axis: 'v', value: 90, why: '用例：高兴', at: one.now - 60 * 60 * 1000 })
  await affectSet(one.dir, { axis: 'e', value: 90, why: '用例：有劲', at: one.now - 60 * 60 * 1000 })
  const eager = await cli(one, ['context', 'show'])
  assert.equal(eager.code, 0)
  assert.match(eager.out, /\n\n建议\n  · rain outside（fake）\n$/)
})

test('audit timeline 在空目录上也有话说：窗口内什么都没发生', async () => {
  const one = box()
  const got = await cli(one, ['audit', 'timeline'])
  assert.equal(got.code, 0)
  assert.match(got.out, /什么都没发生/)
})

test('audit orphan 发现证据不见了：退出码 1，并点出缺哪几条证据', async () => {
  const one = box()
  seed(one, [{ id: 'e-1', at: one.now - 60 * 60 * 1000, text: '她说今晚加班' }])
  const made = await memory.add({
    key: '她·作息',
    fact: '她加班到十点',
    evidence: { ids: ['e-1'] },
    at: one.now - 60 * 60 * 1000,
  }, { home: one.dir, now: one.now })
  appendJsonl(path.join(one.dir, 'memory.jsonl'), {
    ...made.record,
    id: 'm-19700101-97',
    evidence: { ids: ['e-ghost'] },
  })
  const got = await cli(one, ['audit', 'orphan'])
  assert.equal(got.code, 1)
  assert.match(got.out, /缺证据：e-ghost/)
  assert.match(got.err, /^! 有孤立的结论/)
})

test('affect show 只印数字、标签与刺激条数', async () => {
  const one = box()
  const got = await cli(one, ['affect', 'show'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^v=\d+ e=\d+ t=\d+ r=\d+ · \S+ · \d+ 条刺激/)
})

test('affect set 缺 --why：退出码 2，改了什么为什么改都要写清', async () => {
  const one = box()
  const got = await cli(one, ['affect', 'set', '愉悦', '60'])
  assert.equal(got.code, 2)
  assert.match(got.err, /override 必须带 why/)
})

test('affect set 之后 affect why 把理由摆出来，值落在快照里', async () => {
  const one = box()
  const set = await cli(one, ['affect', 'set', '愉悦', '60', '--why', '她夸了我一句', '--for', '2h'])
  assert.equal(set.code, 0)
  const shown = await cli(one, ['affect', 'show', '--json'])
  assert.equal(JSON.parse(shown.out).v, 60)
  const why = await cli(one, ['affect', 'why'])
  assert.equal(why.code, 0)
  assert.match(why.out, /她夸了我一句|愉悦/)
})

test('affect stim 不认得 kind：退出码 2，并列出认得的写法', async () => {
  const one = box()
  const got = await cli(one, ['affect', 'stim', '莫名其妙', '--why', '说不清'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 未知的刺激 kind/)
})

test('打错的开关不会被悄悄忽略：--jsno 当场退出码 2', async () => {
  const one = box()
  const got = await cli(one, ['audit', 'trace', '--jsno'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 不认识的开关：--jsno/)
})

test('别名走同一条路：remember 缺参数时给的是 memory add 的用法', async () => {
  const one = box()
  const got = await cli(one, ['remember'])
  assert.equal(got.code, 2)
  assert.match(got.err, /用法：agent-man memory add/)
})

test('resource 后面跟了不认识的动作用退出码 2，不退回成 ls', async () => {
  const one = box()
  const got = await cli(one, ['memory', 'bogus'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 不认识的用法：「bogus」/)
})

test('doctor 的渲染与退出码没被这次接线动过', async () => {
  const one = box()
  const got = await cli(one, ['doctor'])
  assert.match(got.out, /^agent-man doctor\n {2}数据目录 {3}/)
  assert.ok(got.code === 0 || got.code === 1)
})

test('doctor --json 是一行 JSON：不再有"给了开关却当没给"的命令', async () => {
  const one = box()
  const got = await cli(one, ['doctor', '--json'])
  assert.ok(got.code === 0 || got.code === 1)
  const rows = got.out.trimEnd().split('\n')
  assert.equal(rows.length, 1, `doctor --json 打了 ${rows.length} 行`)
  const doc = JSON.parse(rows[0])
  assert.equal(doc.home, one.dir)
  assert.ok(Array.isArray(doc.checks))
  assert.equal(typeof doc.ok, 'boolean')
  // 读数也得守规矩：不认识的开关照样退 2，不许装作没看见。
  const bad = await cli(one, ['doctor', '--jsno'])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /^! 不认识的开关：--jsno/)
})

test('event add 真写进当天的分片，并把欠账记上（写过就要读得回来）', async () => {
  const one = box()
  const got = await cli(one, ['event', 'add', '她说明天要早出门', '--imp', '2', '--cue', '她,出门'])
  assert.equal(got.code, 0)
  assert.equal(got.err, '')
  assert.match(got.out, /^已记下 e-\d{8}-\d{2}（imp 2，cue 她、出门）/)
  const rows = readJsonl(eventsFile(one.dir, one.now)).items
  const hit = rows.filter((row) => row.text === '她说明天要早出门')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].imp, 2)
  assert.deepEqual(hit[0].cues, ['她', '出门'])
  const meta = JSON.parse(fs.readFileSync(metaFile(one.dir), 'utf8'))
  assert.deepEqual(meta.debt, { unconsolidated: 2, unreflected: 1 })
})

test('event add --json 只回一行，id 以 e- 开头', async () => {
  const one = box()
  const got = await cli(one, ['event', 'add', '她说周末想去看展', '--json'])
  assert.equal(got.code, 0)
  const rows = got.out.trim().split('\n')
  assert.equal(rows.length, 1)
  assert.match(JSON.parse(rows[0]).id, /^e-\d{8}-\d{2}/)
})

test('event add 的 --src 写错：退出码 2，并列出三种写法', async () => {
  const one = box()
  const got = await cli(one, ['event', 'add', '她说要早睡', '--src', 'tool'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! --src 只认 user \/ tool:名字 \/ self/)
})

test('event add 空文本：退出码 2，给一行写法，且一个字都不落盘', async () => {
  const one = box()
  const got = await cli(one, ['event', 'add', '   '])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 用法：agent-man event add/)
  assert.equal(fs.existsSync(eventsFile(one.dir, one.now)), false)
})

test('context show --json 只给一个对象，clock 是钉死的那一刻', async () => {
  const one = box()
  const got = await cli(one, ['context', 'show', '--json'])
  assert.equal(got.code, 0)
  const rows = got.out.trim().split('\n')
  assert.equal(rows.length, 1)
  const scene = JSON.parse(rows[0])
  assert.equal(scene.clock, '2026-11-14 10:00')
  assert.equal(scene.quiet, false)
})

test('别名 look 与裸 agent-man 打的是同一屏（处境屏只有一条路）', async () => {
  const one = box()
  const look = await cli(one, ['look'])
  const bare = await cli(one, [])
  assert.equal(look.code, 0)
  assert.equal(look.out, bare.out)
})

test('context cue 没事由时退出码 1，但"没说出口"也要留在账本里', async () => {
  const one = box()
  const got = await cli(one, ['context', 'cue'])
  assert.equal(got.code, 1)
  assert.equal(got.out, '')
  assert.match(got.err, /^! 这会儿不说：没什么新事，也还没到开口的时候/)
  const ledger = readJsonl(stateFile(one.dir, 'judge', one.now)).items
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0].said, false)
  assert.equal(ledger[0].at, one.now)
})

test('context cue 有话可说：退出码 0，判决与"上次开口"一起落地', async () => {
  const one = box()
  await plans.add(one.dir, { text: '交房租', due: one.now - 24 * 60 * 60 * 1000 })
  const got = await cli(one, ['context', 'cue'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^可以说：1 条日程过点，还没开过口/)
  const ledger = readJsonl(stateFile(one.dir, 'judge', one.now)).items
  assert.equal(ledger[0].said, true)
  const meta = JSON.parse(fs.readFileSync(metaFile(one.dir), 'utf8'))
  assert.equal(meta.lastCueAt, one.now)
})

test('context cue --peek 只看不记：账本里不多一行，水位也不动', async () => {
  const one = box()
  await plans.add(one.dir, { text: '交房租', due: one.now - 24 * 60 * 60 * 1000 })
  const got = await cli(one, ['context', 'cue', '--peek'])
  assert.equal(got.code, 0)
  assert.match(got.err, /peek：这次不记账/)
  assert.equal(fs.existsSync(stateFile(one.dir, 'judge', one.now)), false)
})

test('context cue --why 是"人要求此刻就说"：静默与间隔都不拦', async () => {
  const one = box()
  const got = await cli(one, ['context', 'cue', '--why', '她按了那个键'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^可以说：人要求此刻就说（静默与间隔都不拦）/)
  assert.match(got.err, /人要求此刻就说（--why「她按了那个键」）/)
})

test('rule add 缺 --why：退出码 2，说清没有理由的规矩不许立', async () => {
  const one = box()
  const got = await cli(one, ['rule', 'add', '晚上十点后不主动找她'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! why 必须是非空字符串/)
})

test('rule add 之后 rule ls 只有一行一条，带 ! 前缀（规矩排在记录里）', async () => {
  const one = box()
  const made = await cli(one, ['rule', 'add', '晚上十点后不主动找她', '--why', '她说过要早睡'])
  assert.equal(made.code, 0)
  assert.match(made.out, /^已立规矩 r-\d{8}-\d{2}（现在 1\/20 条在生效）/)
  const got = await cli(one, ['rule', 'ls'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^r-\d{8}-\d{2} {2}刚刚 {2}! 晚上十点后不主动找她\n$/)
})

test('rule add --supersedes：旧的当场不再生效，但行还在（--all 看得见）', async () => {
  const one = box()
  const first = await cli(one, ['rule', 'add', '晚上十点后不主动找她', '--why', '她说过要早睡'])
  const id = /r-\d{8}-\d{2}/.exec(first.out)[0]
  const second = await cli(one, ['rule', 'add', '晚上九点后不主动找她', '--why', '她改口了',
    '--supersedes', id])
  assert.equal(second.code, 0)
  assert.match(second.err, new RegExp(`旧的 ${id} 已被取代`))
  const live = await cli(one, ['rule', 'ls'])
  assert.match(live.out, /晚上九点后不主动找她/)
  assert.doesNotMatch(live.out, /晚上十点后不主动找她/)
  const all = await cli(one, ['rule', 'ls', '--all'])
  assert.match(all.out, /晚上十点后不主动找她/)
  assert.match(all.out, /晚上九点后不主动找她/)
})

test(`规矩满 RULE_LIMIT=${RULE_LIMIT} 条后第 ${RULE_LIMIT + 1} 条：退出码 2、指路 supersedes、库里仍是 ${RULE_LIMIT} 条`, async () => {
  const one = box()
  const ids = []
  for (let i = 0; i < RULE_LIMIT; i += 1) {
    const made = await cli(one, ['rule', 'add', `第 ${i + 1} 条规矩`, '--why', '凑满上限'])
    assert.equal(made.code, 0, `第 ${i + 1} 条应当能立：${made.err}`)
    ids.push(/r-\d{8}-\d{2}/.exec(made.out)[0])
  }
  const over = await cli(one, ['rule', 'add', '挤不上来的第 21 条', '--why', '它不该立'])
  assert.equal(over.code, 2)
  assert.match(over.err, new RegExp(`上限是 ${RULE_LIMIT} 条`))
  assert.match(over.err, /supersedes/)
  // 被拒的那条不许落盘：活条仍是 RULE_LIMIT 条，可见里也没有它。
  const listed = await cli(one, ['rule', 'ls', '--json'])
  assert.equal(listed.code, 0)
  const got = JSON.parse(listed.out)
  assert.equal(got.live, RULE_LIMIT)
  assert.equal(got.items.length, RULE_LIMIT)
  assert.ok(!got.items.some((rec) => rec.text === '挤不上来的第 21 条'))
  // 点名替代一条就能写进去，活条仍是 RULE_LIMIT：上限是写入口的事，不是删旧条。
  const replaced = await cli(one, ['rule', 'add', '取代第一条的新规矩', '--why', '第一条不再成立',
    '--supersedes', ids[0]])
  assert.equal(replaced.code, 0, replaced.err)
  const after = JSON.parse((await cli(one, ['rule', 'ls', '--json'])).out)
  assert.equal(after.live, RULE_LIMIT)
  assert.ok(!after.items.some((rec) => rec.id === ids[0]))
  assert.ok(after.items.some((rec) => rec.text === '取代第一条的新规矩'))
})

test('rule ls 一条都没有时写「（空）」而不是什么都不说', async () => {
  const one = box()
  const got = await cli(one, ['rule'])
  assert.equal(got.code, 0)
  assert.equal(got.out, '（空）\n')
})

test('self append 起今天这一段，self show 原样打出来', async () => {
  const one = box()
  const added = await cli(one, ['self', 'append', '今天把线接完了'])
  assert.equal(added.code, 0)
  assert.match(added.out, /^已记进自我块（新起 2026-11-14 这一段）/)
  const got = await cli(one, ['self', 'show'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^## 2026-11-14\n/)
  assert.match(got.out, /今天把线接完了/)
})

test('self set 是整份覆盖：原来那段不在了（旧文本不保留）', async () => {
  const one = box()
  await cli(one, ['self', 'append', '今天把线接完了'])
  const got = await cli(one, ['self', 'set', '新的我'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^已覆盖自我块（/)
  const shown = await cli(one, ['self', 'show'])
  assert.equal(shown.out.trim(), '新的我')
})

test('self set 超上限：退出码 2，说清是整份覆盖、别指望截断', async () => {
  const one = box()
  const got = await cli(one, ['self', 'set', '字'.repeat(700)])
  assert.equal(got.code, 2)
  assert.match(got.err, /自我块上限是 600/)
  assert.match(got.err, /整份覆盖/)
})

test('self show 空着也给人一句"怎么开始"，不装作有内容', async () => {
  const one = box()
  const got = await cli(one, ['self', 'show'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^（还没写过自我块：agent-man self append/)
})

test('context digest --due 退 2：门面不收的开关不装作生效', async () => {
  const one = box()
  const got = await cli(one, ['context', 'digest', '--due'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! --due 这一版还没接/)
})

test('affect stim --imp 退 2：刺激的权重由 kind 定，不能让人以为调过了', async () => {
  const one = box()
  const got = await cli(one, ['affect', 'stim', '被夸', '--why', '她夸我', '--imp', '2'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 刺激的权重由 kind 定，--imp 不收/)
})

test('memory revise --from 退 2：证据跟着记忆走，不重写', async () => {
  const one = box()
  const got = await cli(one, ['memory', 'revise', 'm-1', '新的说法', '--from', 'e-1'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! --from 这一版没接/)
})

test('memory add 的 --from 不认日期区间：退 2，并指去 event id', async () => {
  const one = box()
  const got = await cli(one, ['memory', 'add', '她在找工作', '--key', '工作',
    '--from', '2026-11-01..2026-11-03'])
  assert.equal(got.code, 2)
  assert.match(got.err, /证据要写事件 id（--from 区间这一版不支持）/)
})


test('CLI 写入口的日界读配置：凌晨两点记的事落在前一天', async () => {
  const one = box()
  // 配置里的日界是 04:00（默认值），此刻是 02:00 —— 该算前一天。
  fs.writeFileSync(path.join(one.dir, 'config.json'), JSON.stringify({ clock: { dayStart: '04:00' } }))
  one.now = new Date(2026, 10, 14, 2, 0, 0).getTime()
  const got = await cli(one, ['event', 'add', '凌晨两点的事'])
  assert.equal(got.code, 0)
  assert.match(got.out, /e-20261113-01/, '号里的日期没按配置的日界算')
})

// 屏上不许出现 undefined 与 [object Object]：这两个词一出现就是模板取错了字段，
// 人看到的不是"记下了什么"，而是实现细节漏出来的样子（design §6 的一句人话）。
test('affect stim 的屏显写清 kind 与四轴增量，不出现 undefined 与 [object Object]', async () => {
  const one = box()
  const got = await cli(one, ['affect', 'stim', 'user.praise', '--why', '他说做得好'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^已记下刺激 user\.praise（v\+8 e\+2 t\+3 r\+1） {2}v=\d+/)
  assert.doesNotMatch(got.out, /undefined|\[object Object\]/)
})

test('affect set 的屏显写清改了哪个轴、改到多少，不出现 undefined', async () => {
  const one = box()
  const got = await cli(one, ['affect', 'set', '愉悦', '90', '--why', '她说这话时笑了'])
  assert.equal(got.code, 0)
  assert.match(got.out, /^已记下手动覆盖 v=90 {2}v=90 /)
  assert.doesNotMatch(got.out, /undefined|\[object Object\]/)
})

// 零件反调的护栏（design §8）：capture() 给子进程盖了哨兵，写入路径必须认它——
// 否则零件能把结论、规矩、自我块真写进本体（实测零件里 `rule add` 退 0 还落了盘）。
const PART_CALL = { AGENT_MAN_PART_CALL: '1' }

test('不需要写盘时不报警：saved:false 的空理由不是失败，真没落盘才说，且把理由写出来', async () => {
  const one = box()
  // 空目录上 clear：峰与标签都没变，这次本来就不用写盘。屏上一句警告都不该有。
  const quiet = await cli(one, ['affect', 'clear'])
  assert.equal(quiet.code, 0)
  assert.equal(quiet.err, '', `不用写盘却报了警：${quiet.err}`)

  // 状态文件读不懂：这时候确实没落盘，理由要原样说出来，不能留「! 没落盘：」后面空着。
  ensure(path.join(one.dir, 'state'))
  fs.writeFileSync(metaFile(one.dir), '{这不是 JSON\n')
  const loud = await cli(one, ['affect', 'clear'])
  assert.equal(loud.code, 0)
  assert.match(loud.err, /! 没落盘：状态文件读不懂/)
  assert.doesNotMatch(loud.err, /没落盘：\s*$/)
})

test('零件带着哨兵反调：写结论/规矩/自我块一律退 2，说清它只能写情景层，且一个字都没落盘', async () => {
  const one = box()
  const tries = [
    ['memory add', ['memory', 'add', '零件想下的结论甲', '--key', 'k1', '--why', '它觉得自己懂了']],
    ['rule add', ['rule', 'add', '零件想立的规矩乙', '--why', '它觉得自己该管']],
    ['self append', ['self', 'append', '零件想写的自我块丙']],
    ['note add', ['note', 'add', '零件想留的念丁', '--trigger', '下次问它']],
    ['plan add', ['plan', 'add', '零件想排的日程戊', '--at', '明天 9:00']],
  ]
  for (const [name, argv] of tries) {
    const got = await cli(one, argv, PART_CALL)
    assert.equal(got.code, 2, `${name} 该退 2，实际 ${got.code}：${got.out}${got.err}`)
    assert.match(got.err, /零件只能写情景层（event add --src tool:<名字>），不许写结论\/规矩\/自我块/)
    assert.equal(got.out, '', `${name} 不该往 stdout 上说话`)
  }
  for (const word of ['结论甲', '规矩乙', '自我块丙', '念丁', '日程戊']) {
    assert.deepEqual(grepHome(one.dir, word), [], `「${word}」落在盘上了：护栏只挡住了一半`)
  }
})

test('零件带着哨兵记情景是放行的，但必须署 tool:<名字>：不许冒充人的话', async () => {
  const one = box()
  const ok = await cli(one, ['event', 'add', '零件看见外面下雨了', '--src', 'tool:fake'], PART_CALL)
  assert.equal(ok.code, 0, `零件记情景该成功：${ok.err}`)
  const rows = readJsonl(eventsFile(one.dir, one.now)).items
  assert.equal(rows.length, 1)
  assert.equal(rows[0].src.ref, 'fake')
  const bad = await cli(one, ['event', 'add', '零件假装是用户说的'], PART_CALL)
  assert.equal(bad.code, 2)
  assert.match(bad.err, /记情景要署上零件自己的名字/)
  assert.equal(readJsonl(eventsFile(one.dir, one.now)).items.length, 1, '被拦下的那条不许落盘')
})

// 零件配置要真接上（design §8 / §16）：`parts.*` 的四个数与账本都得递进 sense，
// 否则 `config set parts.timeout 200` 形同虚设，连续失败也攒不出冷却。
test('config set parts.timeout 生效：慢零件的 --describe 按 200ms 判超时，不陪它跑完', async () => {
  const one = box()
  usePart(one, slowPart())
  fs.writeFileSync(path.join(one.dir, 'config.json'), '{"version":1,"parts":{"timeout":200}}\n')
  const at = Date.now()
  const got = await cli(one, ['context', 'sense'])
  const spent = Date.now() - at
  assert.equal(got.code, 0)
  assert.match(got.err, /! 零件 slow 没出声：slow 的 --describe 超时（超过 200ms 没有回话）/)
  assert.ok(spent < 3000, `200ms 的超时不该等这么久：实测 ${spent}ms`)
})

test('冷却账本当回事：meta.json 里记着连续失败，第 N 次连问都不问', async () => {
  const one = box()
  usePart(one, fakePart())
  ensure(one.dir)
  fs.writeFileSync(metaFile(one.dir),
    `${JSON.stringify({ parts: { fake: { fail: 3, until: one.now + 60000 } } })}\n`)
  const at = Date.now()
  const got = await cli(one, ['context', 'sense', '--json'])
  const spent = Date.now() - at
  assert.equal(got.code, 0)
  const rows = JSON.parse(got.out)
  assert.deepEqual(rows.lines, [])
  assert.equal(rows.dropped[0].reason, 'cooldown')
  // 有截止时刻就报还有多久：别把冷却说成「下一次会话」那种看起来没有尽头的东西
  assert.match(rows.dropped[0].why, /^fake 连续失败 3 次，这次不问（冷却 1 分钟，到点自动再试一次）$/)
  assert.ok(spent < 2000, `冷却中的零件不该再 spawn：实测 ${spent}ms`)
})

// 没上屏的理由要照那条记录自己的 why 说：冷却、到期限、没话说、预算不够是四件事，
// 一律写成"抓取预算已经用完"就是拿一句固定话糊住四种毛病（design §6 不静默、§8）。
test('零件没上屏的理由照它自己的 why 说：冷却不是"预算用完"，而且只说一遍', async () => {
  const one = box()
  usePart(one, fakePart())
  ensure(one.dir)
  fs.writeFileSync(metaFile(one.dir),
    `${JSON.stringify({ parts: { fake: { fail: 3, until: one.now + 60000 } } })}\n`)
  const got = await cli(one, ['context', 'show'])
  assert.equal(got.code, 0)
  assert.match(got.err, /^! 零件 fake 连续失败 3 次，这次不问（冷却 1 分钟，到点自动再试一次）$/m)
  assert.doesNotMatch(got.err, /抓取预算/)
  const said = got.err.split('\n').filter((line) => line.includes('fake'))
  assert.equal(said.length, 1, `同一件事说了 ${said.length} 遍：${got.err}`)
})

// 查不到就是查不到：退出码不许因为换了个输出格式就变成"成功"（§6 查不到退 1）。
test('memory show 查不到时退 1：--json 与人类分支同一个退出码', async () => {
  const one = box()
  const human = await cli(one, ['memory', 'show', 'm-20260101-01'])
  assert.equal(human.code, 1)
  const json = await cli(one, ['memory', 'show', 'm-20260101-01', '--json'])
  assert.equal(json.code, 1, `--json 分支退 ${json.code}，与人类分支不一致`)
  assert.equal(JSON.parse(json.out).record, null)
})

// 灵魂的二级命令跟别的资源同一套：裸 soul 就是 ls，`--json` 在每个子命令上都认（§6）。
// 卡怎么解析归 src/soul，这里只锁"命令面"这一层：名字、开关、退出码。
const SOUL_CARD = {
  'name.md': '小满。自称"我"。\n',
  'identity.md': '我是小满，做运维出身，现在替你盯代码和线上。\n',
  'soul.md': '句子短。先结论，再一句理由。\n',
  'dialogue.md': '<START>\n你: 这个报错怎么修\n我: 把日志第 12 行贴全。\n'
    + '<START>\n你: 你上次说的方案跑不通\n我: 跑不通的是哪一步。\n',
  'card.json': '{"name":"小满","knobs":{"warm":-1,"drive":0,"sharp":1},"source":"手写示例"}\n',
}

function writeSoulCard(one, name) {
  const abs = path.join(one.dir, 'soul', name)
  fs.mkdirSync(abs, { recursive: true })
  for (const [file, body] of Object.entries(SOUL_CARD)) fs.writeFileSync(path.join(abs, file), body)
}

test('裸 soul 就是 soul ls：资源无动作时按 ls 走，不许退用法错', async () => {
  const one = box()
  const bare = await cli(one, ['soul'])
  const ls = await cli(one, ['soul', 'ls'])
  assert.equal(bare.code, 0, `裸 soul 退了 ${bare.code}：${bare.err}`)
  assert.equal(bare.out, ls.out, '裸 soul 与 soul ls 必须是同一屏')
  assert.match(bare.out, /还没有灵魂卡/)
})

test('soul show 不把 --json 当名字：不写名字与写了名字都认这个开关', async () => {
  const one = box()
  writeSoulCard(one, '小满')
  assert.equal((await cli(one, ['soul', 'use', '小满'])).code, 0)
  const anonymous = await cli(one, ['soul', 'show', '--json'])
  assert.equal(anonymous.code, 0, `soul show --json 退了 ${anonymous.code}：${anonymous.err}`)
  const view = JSON.parse(anonymous.out)
  assert.ok(view.lines.length > 0, 'JSON 里该带上装进去的段')
  assert.equal(anonymous.out.trim().split('\n').length, 1, '读命令的 --json 恰好一行')
  const named = await cli(one, ['soul', 'show', '小满', '--json'])
  assert.equal(named.code, 0)
  assert.equal(named.out, anonymous.out)
  const human = await cli(one, ['soul', 'show'])
  assert.match(human.out, /^灵魂：小满 {2}旋钮 warm -1 \/ drive 0 \/ sharp \+1/)
})

test('soul show 没写名字又没选卡：说清去 use 哪一张，不再说"还没有灵魂卡"', async () => {
  const one = box()
  writeSoulCard(one, '小满')
  const got = await cli(one, ['soul', 'show'])
  assert.equal(got.code, 2)
  assert.match(got.err, /还没选中灵魂卡：agent-man soul use <名字>（盘上有：小满）/)
  assert.doesNotMatch(got.err, /还没有灵魂卡/)
})

test('soul ls --json 与 soul check --json 都是一行 JSON，不是人类文本', async () => {
  const one = box()
  writeSoulCard(one, '小满')
  assert.equal((await cli(one, ['soul', 'use', '小满'])).code, 0)
  const ls = await cli(one, ['soul', 'ls', '--json'])
  assert.equal(ls.code, 0)
  const doc = JSON.parse(ls.out)
  assert.equal(doc.current.name, '小满')
  assert.equal(doc.items[0].name, '小满')
  const check = await cli(one, ['soul', 'check', '--json'])
  assert.equal(check.code, 0, `soul check --json 退了 ${check.code}：${check.err}`)
  assert.equal(JSON.parse(check.out).ok, true)
})

// 裸 agent-man 是处境屏（§6 唯一一条默认命令）：只给开关也算"没给命令"，
// 开关照常往那条命令上递，于是 `agent-man --json` 就是 `context show --json`。
test('agent-man --json 等价于 context show --json：退 0 且恰好一行 JSON', async () => {
  const one = box()
  const bare = await cli(one, ['--json'])
  const full = await cli(one, ['context', 'show', '--json'])
  assert.equal(bare.code, 0, `agent-man --json 退了 ${bare.code}：${bare.err}`)
  assert.equal(bare.out, full.out, '两条路必须是同一屏')
  assert.equal(bare.out.trim().split('\n').length, 1)
})

test('只给开关时打错的开关照样退 2：理由交给命令自己说，不装作没看见', async () => {
  const one = box()
  const got = await cli(one, ['--jsno'])
  assert.equal(got.code, 2)
  assert.match(got.err, /^! 不认识的开关：--jsno/)
})

// 用例跑完把临时数据目录删掉：一次全量会开出上百个，留在系统临时目录里就是垃圾（AGENTS 六）。
test.after(() => {
  for (const dir of HOMES) fs.rmSync(dir, { recursive: true, force: true })
})

test('灵魂卡 drive ≤ −1 一律不主动：建议段整段不出，账上写清是 drive 拦的', async () => {
  const one = box()
  one.env.PATH = fakePart()
  if (process.env.ComSpec) one.env.ComSpec = process.env.ComSpec
  if (process.env.SystemRoot) one.env.SystemRoot = process.env.SystemRoot
  const abs = path.join(one.dir, 'soul', '冷面')
  fs.mkdirSync(abs, { recursive: true })
  const files = {
    ...SOUL_CARD,
    'card.json': '{"name":"冷面","knobs":{"warm":0,"drive":-2,"sharp":0},"source":"用例"}\n',
  }
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(abs, file), body)
  assert.equal((await cli(one, ['soul', 'use', '冷面'])).code, 0)
  // 情绪抬到满格：除了 drive 没有别的门拦着。
  await affectSet(one.dir, { axis: 'v', value: 90, why: '用例：高兴', at: one.now - 60 * 60 * 1000 })
  await affectSet(one.dir, { axis: 'e', value: 90, why: '用例：有劲', at: one.now - 60 * 60 * 1000 })
  const quietOne = await cli(one, ['context', 'show'])
  assert.equal(quietOne.code, 0)
  assert.equal(quietOne.out.includes('建议'), false, 'drive ≤ −1 时建议段整段不出')
  assert.match(quietOne.err, /! 建议 丢：这张卡的 drive=-2，一律不主动/)
})

test('灵魂卡 drive ≥ +1 只看愉悦：v 过 50 就允许建议段，不必精力也满格', async () => {
  const one = box()
  one.env.PATH = fakePart()
  if (process.env.ComSpec) one.env.ComSpec = process.env.ComSpec
  if (process.env.SystemRoot) one.env.SystemRoot = process.env.SystemRoot
  const abs = path.join(one.dir, 'soul', '话多')
  fs.mkdirSync(abs, { recursive: true })
  const files = {
    ...SOUL_CARD,
    'card.json': '{"name":"话多","knobs":{"warm":0,"drive":2,"sharp":0},"source":"用例"}\n',
  }
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(abs, file), body)
  assert.equal((await cli(one, ['soul', 'use', '话多'])).code, 0)
  // 基线 e=60 < 76：drive=0 时这一屏是不出建议的（上面那条用例钉着），drive=+2 时才出。
  const eager = await cli(one, ['context', 'show'])
  assert.equal(eager.code, 0)
  assert.match(eager.out, /\n\n建议\n  · rain outside（fake）\n$/)
})

test('情绪行的隐藏只有一个口径：--no-mood 与 affect.visible=false 都让整行不出现', async () => {
  const one = box()
  const shown = await cli(one, ['affect', 'show'])
  assert.match(shown.out, /^v=\d+ e=\d+ t=\d+ r=\d+ · \S+ · \d+ 条刺激/)
  const flag = await cli(one, ['affect', 'show', '--no-mood'])
  assert.equal(flag.code, 0)
  assert.equal(flag.out.trim(), '', '--no-mood 是整行不出现，不是只藏标签')
  assert.equal((await cli(one, ['config', 'set', 'affect.visible', 'false'])).code, 0)
  const hidden = await cli(one, ['affect', 'show'])
  assert.equal(hidden.code, 0)
  assert.equal(hidden.out.trim(), '', 'affect.visible=false 也是整行不出现')
  // 判定不变：隐藏只影响渲染，四轴与标签照旧算。
  const numbers = JSON.parse((await cli(one, ['affect', 'show', '--json'])).out)
  assert.deepEqual([Math.round(numbers.v), Math.round(numbers.e)], [50, 60])
  assert.equal(numbers.mood, '平淡')
})

test('affect stim 第 4 次超额：说清已计入几条，不把布尔当数字打印', async () => {
  const one = box()
  for (let i = 0; i < AFFECT_STIM_PER_HOUR; i += 1) {
    const ok = await cli(one, ['affect', 'stim', 'task.fail', '--why', `用例：第 ${i + 1} 次`])
    assert.equal(ok.code, 0, ok.err)
    assert.doesNotMatch(ok.err, /条同类刺激超额未计/)
  }
  const over = await cli(one, ['affect', 'stim', 'task.fail', '--why', '用例：第 4 次'])
  assert.equal(over.code, 0)
  assert.match(over.err, new RegExp(`! 同类刺激这一小时已计入 ${AFFECT_STIM_PER_HOUR} 条`))
  assert.doesNotMatch(over.err, /true 条/, 'ignored 是布尔，不是计数')
})

test('soul show 把推断的段标 ~、人工补过的段标 *，与末行的「~ N 处推断」对得上', async () => {
  const one = box()
  const abs = path.join(one.dir, 'soul', '带标记')
  fs.mkdirSync(abs, { recursive: true })
  const files = {
    ...SOUL_CARD,
    'soul.md': '句子短。 <!-- inferred -->\n不铺垫、不总结。\n',
    'card.json': '{"name":"带标记","knobs":{"warm":0,"drive":0,"sharp":0},"source":"用例",'
      + '"provenance":{"sections":{"soul.第 2 段":"manual"}}}\n',
  }
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(abs, file), body)
  assert.equal((await cli(one, ['soul', 'use', '带标记'])).code, 0)
  const got = await cli(one, ['soul', 'show'])
  assert.equal(got.code, 0, got.err)
  assert.match(got.out, /\n {2}~ \[说话\] 句子短。/)
  assert.match(got.out, /\n {2}\* 不铺垫、不总结。/)
  assert.match(got.out, /\n~ 1 处推断/)
})

test('处境屏的 at 就是钉死的 now：换成对象入参也不许把 now 丢掉', async () => {
  const one = box()
  const got = await cli(one, ['context', 'show', '--json'])
  assert.equal(got.code, 0, got.err)
  assert.equal(JSON.parse(got.out).at, one.now, 'situation 收了对象当第一参数时，第二个位置的 now 也不许被吞')
})

test('命名灵魂写命令不建根 events：私有账落在 soul/<名字>/private 下', async () => {
  const one = box()
  const wrote = await cli(one, ['event', 'add', 'alice 的一句', '--imp', '2'], { AGENT_MAN_SOUL: 'alice' })
  assert.equal(wrote.code, 0, wrote.err)
  assert.equal(fs.existsSync(path.join(one.dir, 'events')), false, '绑定了灵魂就不该再写旧根 events')
  assert.equal(fs.existsSync(path.join(one.dir, 'soul', 'alice', 'private', 'events')), true)
  const bare = await cli(one, ['event', 'add', '没绑灵魂的一句'])
  assert.equal(bare.code, 0, bare.err)
  assert.equal(fs.existsSync(path.join(one.dir, 'events')), true, '没绑灵魂才回落旧根布局')
})

test('一个灵魂的私有账另一个灵魂读不到：bob 看不见 alice 刚写的那句', async () => {
  const one = box()
  const wrote = await cli(one, ['event', 'add', 'alice 只对她说', '--imp', '3'], { AGENT_MAN_SOUL: 'alice' })
  assert.equal(wrote.code, 0, wrote.err)
  const mine = await cli(one, ['event', 'ls'], { AGENT_MAN_SOUL: 'alice' })
  assert.equal(mine.code, 0, mine.err)
  assert.match(mine.out, /alice 只对她说/)
  const others = await cli(one, ['event', 'ls'], { AGENT_MAN_SOUL: 'bob' })
  assert.equal(others.code, 0, others.err)
  assert.match(others.out, /（空）/)
  assert.match((await cli(one, ['memory', 'ls'], { AGENT_MAN_SOUL: 'bob' })).out, /（空）/)
  assert.match((await cli(one, ['rule', 'ls'], { AGENT_MAN_SOUL: 'bob' })).out, /（空）/)
})
