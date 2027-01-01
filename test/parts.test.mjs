import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PART_COOLDOWN } from '../src/core/index.mjs'
import {
  scan, describe, capture, passthrough, sense, bump, blocked, openLedger, records,
} from '../src/parts/index.mjs'

const WIN = process.platform === 'win32'
const HOMES = []
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  HOMES.push(dir)
  return dir
}

// 造一个零件。Windows 上 PATH 里的零件只有 .exe/.cmd/.bat/无后缀，.exe 造不出来，所以用 .cmd；
// 其它平台用无后缀 + x 位（有后缀的 scan 不认，没 x 位的它也跳过）。
// 正文只放 ASCII：cmd.exe 按自己的代码页读批处理文件，写进去的汉字会被换掉，
// 要造汉字就在 JS 里用码点拼。
function makePart(dir, name, js, { mode = 0o755 } = {}) {
  if (WIN) {
    const file = path.join(dir, `agent-man-${name}.cmd`)
    fs.writeFileSync(file, `@node -e "${js}"\r\n`, 'utf8')
    return file
  }
  const file = path.join(dir, `agent-man-${name}`)
  fs.writeFileSync(file, `#!/usr/bin/env node\n${js}\n`, 'utf8')
  fs.chmodSync(file, mode)
  return file
}

// 零件给 --describe 的自报体。.cmd 那层用双引号包着整段 JS，所以对象里只能写单引号。
const says = (src) => `console.log(JSON.stringify(${src}))`

const winOnly = (why) => (WIN ? {} : { skip: why })
const posixOnly = (why) => (WIN ? { skip: why } : {})

// ---------------------------------------------------------------- 扫描

test('Windows 上 PATH 里的 agent-man-<名字>.cmd 算零件，同名 .exe 更靠前', winOnly('POSIX 不认 .cmd'), () => {
  const dir = tmp()
  const cmd = path.join(dir, 'agent-man-weather.cmd')
  const exe = path.join(dir, 'agent-man-weather.exe')
  fs.writeFileSync(cmd, '@node -e "process.exit(0)"\r\n', 'utf8')
  fs.writeFileSync(exe, '', 'utf8')
  assert.deepEqual(scan({ PATH: dir }), [{ name: 'weather', file: exe }])
  fs.unlinkSync(exe)
  assert.deepEqual(scan({ PATH: dir }), [{ name: 'weather', file: cmd }])
})

test('POSIX 上没 x 位的同名文件不算零件，补上 x 位才出现', posixOnly('Windows 没有可执行位'), () => {
  const dir = tmp()
  const file = makePart(dir, 'weather', 'process.exit(0)', { mode: 0o644 })
  assert.deepEqual(scan({ PATH: dir }), [])
  fs.chmodSync(file, 0o755)
  assert.deepEqual(scan({ PATH: dir }), [{ name: 'weather', file }])
})

test('扫描认 PATH 与 Path 两种拼法，按名字排序，同名只留靠前的目录', () => {
  const a = tmp()
  const b = tmp()
  const zulu = makePart(a, 'zulu', 'process.exit(0)')
  const alpha = makePart(b, 'alpha', 'process.exit(0)')
  makePart(b, 'zulu', 'process.exit(0)') // 重名：靠后的目录不该赢
  fs.mkdirSync(path.join(a, 'agent-man-notafile')) // 同名目录不算零件
  assert.deepEqual(scan({ Path: [a, b].join(path.delimiter) }), [
    { name: 'alpha', file: alpha },
    { name: 'zulu', file: zulu },
  ])
})

// ---------------------------------------------------------------- describe

test('describe 只在 --describe 给出五个字段齐全的 JSON 时 ok', async () => {
  const dir = tmp()
  const fields = "{name:'weather',desc:'glance',section:'env',timeout_ms:3000,side_effects:false}"
  const file = makePart(dir, 'weather', says(fields))
  const d = await describe({ name: 'weather', file })
  assert.equal(d.ok, true)
  assert.deepEqual(
    [d.name, d.desc, d.section, d.timeout_ms, d.side_effects],
    ['weather', 'glance', 'env', 3000, false],
  )
})

test('describe 拿到不是 JSON 的输出时返回 ok:false 而不是抛', async () => {
  const dir = tmp()
  const file = makePart(dir, 'broken', "console.log('not json')")
  const d = await describe({ name: 'broken', file })
  assert.equal(d.ok, false)
  assert.match(d.why, /不是 JSON/)
})

test('describe 碰上被截断的 --describe 说"截断"，不把责任推给零件的格式', async () => {
  const dir = tmp()
  const js = says("{name:'big',desc:'x'.repeat(9000),section:'s',timeout_ms:1000,side_effects:[]}")
  const d = await describe({ name: 'big', file: makePart(dir, 'big', js) })
  assert.equal(d.ok, false)
  assert.match(d.why, /截断/)
  assert.doesNotMatch(d.why, /不是 JSON/)
})

test('describe 缺字段时返回 ok:false 并说缺哪个', async () => {
  const dir = tmp()
  const file = makePart(dir, 'half', says("{name:'half',desc:'x',section:'y'}"))
  const d = await describe({ name: 'half', file })
  assert.equal(d.ok, false)
  assert.match(d.why, /timeout_ms/)
})

test('describe 把零件自己报的 timeout_ms 夹在 30 秒上限内，原值留档', async () => {
  const dir = tmp()
  const fields = "{name:'endless',desc:'x',section:'y',timeout_ms:999999,side_effects:true}"
  const d = await describe({ name: 'endless', file: makePart(dir, 'endless', says(fields)) })
  assert.deepEqual([d.ok, d.timeout_ms, d.declared_timeout_ms], [true, 30000, 999999])
})

test('describe 碰上一个起不来的零件也返回 ok:false', async () => {
  const d = await describe({ name: 'ghost', file: path.join(tmp(), 'agent-man-ghost') })
  assert.equal(d.ok, false)
})

test('describe 碰上不回话的零件报超时，说的是实际生效的期限', async () => {
  const dir = tmp()
  const file = makePart(dir, 'silent', 'setTimeout(() => {}, 5000)')
  const d = await describe({ name: 'silent', file }, { timeout: 300 })
  assert.equal(d.ok, false)
  assert.match(d.why, /超时/)
  assert.match(d.why, /300ms/) // 请求多少就是多少，没被 5 秒默认值盖掉
})

test('describe 碰上崩掉的零件把退出码和 stderr 首行带出来', async () => {
  const dir = tmp()
  const js = `console.error('boom: no args'); process.exit(3)`
  const d = await describe({ name: 'dud', file: makePart(dir, 'dud', js) })
  assert.equal(d.ok, false)
  assert.match(d.why, /退出码 3/)
  assert.match(d.why, /boom: no args/)
})

// ---------------------------------------------------------------- capture

test('capture 超过 timeout 就杀掉零件，返回 status:timeout', async () => {
  const dir = tmp()
  const file = makePart(dir, 'slow', 'setTimeout(() => {}, 5000)')
  const t0 = Date.now()
  const r = await capture({ name: 'slow', file }, { timeout: 300 })
  const waited = Date.now() - t0
  assert.equal(r.status, 'timeout')
  assert.equal(r.code, null) // 没有退出码这回事，不编一个出来
  assert.ok(waited < 3000, `超时没有硬杀：等了 ${waited}ms`)
})

test('零件按契约退 75 记 timeout、退 69 记 missing，都不许折成 crash', async () => {
  // §8 的四个退出码是零件与骨架之间唯一的暗号：yuQue 与 gateway 真的会退 75/69，
  // classify() 把它们折成 crash 的话，屏上的话（「超时」/「没装好」）与冷却的账都会说错。
  const dir = tmp()
  const late = makePart(dir, 'late', 'process.exit(75)')
  const noDep = makePart(dir, 'nodep', 'process.exit(69)')
  const r75 = await capture({ name: 'late', file: late }, { timeout: 2000 })
  assert.deepEqual([r75.status, r75.code], ['timeout', 75])
  const r69 = await capture({ name: 'nodep', file: noDep }, { timeout: 2000 })
  assert.deepEqual([r69.status, r69.code], ['missing', 69])
})

test('骨架把零件退的 75/69 各记各的话：超时说超时、缺失说起不来，进 failures 不进 dropped', async () => {
  // 从"零件退 75"到"骨架记 timeout 而不是 crash"的最后一环：sense 拿真 capture 问真零件。
  // describe 用假的（契约码该由 capture 这一问来定，别让 --describe 先把话抢走）；
  // env 给真环境——.cmd 那层要 ComSpec 才起得来，这也是两台机器都跑得过的写法。
  const dir = tmp()
  const parts = [
    { name: 'late', file: makePart(dir, 'late', 'process.exit(75)') },
    { name: 'nodep', file: makePart(dir, 'nodep', 'process.exit(69)') },
  ]
  const got = await sense(process.env, {
    parts,
    timeout: 2000,
    deps: { describe: async () => ({ ok: true }) },
  })
  const said = Object.fromEntries(got.failures.map((one) => [one.name, one.why]))
  assert.match(said.late, /超时（超过 \d+ms）/)
  assert.match(said.nodep, /起不来/)
  // 75/69 是契约码，各有各的名字：谁的话里都不许出现"崩了"。
  assert.doesNotMatch(`${said.late} ${said.nodep}`, /崩/)
  // 两种失败都进 failures（攒冷却的账），不许混进 dropped——"我们没等"才走那一栏。
  assert.deepEqual(got.dropped.filter((one) => one.name === 'late' || one.name === 'nodep'), [])
})

test('超时在 Windows 上连 cmd.exe 的孙子进程一起杀', winOnly('POSIX 上 .cmd 不是可执行文件'), async () => {
  const dir = tmp()
  const marker = path.join(dir, 'alive.txt').split(path.sep).join('/')
  const js = `setTimeout(() => { require('fs').appendFileSync('${marker}', 'x') }, 1200)`
  const r = await capture({ name: 'escapee', file: makePart(dir, 'escapee', js) }, { timeout: 300 })
  assert.equal(r.status, 'timeout')
  await new Promise((res) => setTimeout(res, 1400)) // 等到它本该写文件的时刻
  assert.equal(fs.existsSync(marker), false, '孙子进程活到了 1.2 秒：只杀了 cmd.exe')
})

test('超时杀树不靠 PATH：PATH 清空后照样按时收手', winOnly('POSIX 走 child.kill'), async () => {
  const dir = tmp()
  // PATH 里只有空目录：cmd.exe 靠 ComSpec 的绝对路径照旧起得来，PATH 里没有 taskkill。
  const empty = path.join(dir, 'empty-path')
  fs.mkdirSync(empty)
  const file = path.join(dir, 'agent-man-hang.cmd')
  // 零件自己也得用绝对路径，否则 cmd.exe 也找不到 node。
  fs.writeFileSync(file, `@${process.execPath} -e "setTimeout(() => {}, 1500)"\r\n`, 'utf8')
  const env = { ...process.env, PATH: empty, Path: empty, ComSpec: process.env.ComSpec }
  const t0 = Date.now()
  const r = await capture({ name: 'hang', file }, { timeout: 300, env })
  assert.equal(r.status, 'timeout')
  assert.ok(Date.now() - t0 < 3000, `PATH 里没有 taskkill 就卡住了：等了 ${Date.now() - t0}ms`)
})

test('capture 的截断落在 UTF-8 边界上，不切出半个汉字', async () => {
  const dir = tmp()
  // 汉 = U+6C49；用码点拼，免得 .cmd 里的汉字被 cmd 的代码页换掉
  const js = 'process.stdout.write(String.fromCharCode(0x6c49).repeat(4000))'
  const r = await capture({ name: 'flood', file: makePart(dir, 'flood', js) }, { limit: 8192 })
  assert.equal(r.status, 'ok')
  assert.equal(r.truncated, true)
  assert.ok(Buffer.byteLength(r.out) <= 8192, `超出上限：${Buffer.byteLength(r.out)}`)
  // 8192 字节装得下 2730 个汉字（8190 字节），第 2731 个只有 2 字节——整字丢掉
  assert.equal(r.out, String.fromCharCode(0x6c49).repeat(2730))
})

test('capture 把 64/75/69 分别折成 usage/timeout/missing，其它非零码才是 crash', async () => {
  const dir = tmp()
  const exits = (code) =>
    capture({ name: `x${code}`, file: makePart(dir, `x${code}`, `process.exit(${code})`) })
  const u = await exits(64)
  assert.deepEqual([u.status, u.code], ['usage', 64]) // 参数错不能算"零件崩了"
  const a = await exits(75)
  assert.deepEqual([a.status, a.code], ['timeout', 75])
  const b = await exits(69)
  assert.deepEqual([b.status, b.code], ['missing', 69])
  const c = await exits(3)
  assert.deepEqual([c.status, c.code], ['crash', 3])
  const d = await exits(0)
  assert.deepEqual([d.status, d.code], ['ok', 0])
})

test('零件根本没起来判 missing，不冤枉成「崩了」；cmd.exe 的报错也要读成人话', winOnly('POSIX 上没有 cmd.exe 这一层'), async () => {
  const dir = tmp()
  const file = path.join(dir, 'agent-man-nostart.cmd')
  // .cmd 里那行解释器根本不存在：死的是 cmd.exe，退出码一律 1——
  // 光看退出码，这与"零件跑起来以后自己崩了"一模一样。
  fs.writeFileSync(file, '@agent-man-no-such-exe-xyz --describe\r\n', 'utf8')
  const r = await capture({ name: 'nostart', file })
  assert.equal(r.code, 1)
  assert.equal(r.status, 'missing', '它压根没跑起来，不是跑起来以后崩了')
  assert.match(r.why, /起不来/)
  // cmd.exe 用系统 OEM 代码页写报错，中文机器上是 GBK，按 UTF-8 读只会是一串 U+FFFD：
  // 得退回 GBK 再解一次；英文 runner 吐的是 ASCII，本来就能直接读。
  // 报错措辞随系统语言变，中文「不是内部或外部命令」和英文 is not recognized ... 都得认。
  assert.match(r.err, /不是内部或外部命令|is not recognized as an internal or external command/i)
  assert.equal(r.err.includes('\ufffd'), false, 'stderr 还是乱码：GBK 没解出来')
})

test('capture 把调用方要的超时夹在 30 秒上限内，不许零件把调用方拴住', async () => {
  const dir = tmp()
  const file = makePart(dir, 'quick', 'process.exit(0)')
  const r = await capture({ name: 'quick', file }, { timeout: 10 * 60 * 1000 })
  assert.deepEqual([r.status, r.timeout], ['ok', 30000])
})

test('capture 拿到 0 / NaN / 负的超时退回默认 5 秒，不当成"立刻超时"', async () => {
  const dir = tmp()
  const file = makePart(dir, 'quick2', 'process.exit(0)')
  for (const given of [0, NaN, -1, undefined]) {
    const r = await capture({ name: 'quick2', file }, { timeout: given })
    assert.equal(r.timeout, 5000, `timeout=${String(given)} 没退回默认值`)
  }
})

test('参数里有 %名字% 时拒收，算调用方的参数错(usage)，不算零件缺了', winOnly('cmd 展开只发生在 Windows'), async () => {
  const dir = tmp()
  const file = makePart(dir, 'echoit', 'console.log(process.argv.slice(2).join())')
  const r = await capture({ name: 'echoit', file }, { args: ['%PATH%'] })
  assert.deepEqual([r.status, r.why], ['usage', '不安全的参数'])
  assert.throws(() => passthrough({ name: 'echoit', file }, ['%PATH%']), /不安全的展开/)
})

test('子串与替换语法也拦：%PATH:~0,5% 与 %COMSPEC:cmd=zzz% 一样会被 cmd 换掉', winOnly('cmd 展开只发生在 Windows'), async () => {
  const dir = tmp()
  const file = makePart(dir, 'echoit2', 'console.log(process.argv.slice(2).join())')
  for (const arg of ['%PATH:~0,5%', '%COMSPEC:cmd=zzz%', '%OS:Windows=xyz%']) {
    const r = await capture({ name: 'echoit2', file }, { args: [arg] })
    assert.deepEqual([r.status, r.why], ['usage', '不安全的参数'], `${arg} 没被拦下`)
  }
})

test('单个 % 不算展开：50% off 50% 这类参数不误拦', winOnly('cmd 展开只发生在 Windows'), async () => {
  const dir = tmp()
  const file = makePart(dir, 'echoit3', `console.log('ok')`)
  for (const arg of ['50%', '50% off 50%', '100%%', '%NOPE']) {
    const r = await capture({ name: 'echoit3', file }, { args: [arg] })
    assert.equal(r.status, 'ok', `${arg} 被误拦：${r.why ?? ''}`)
  }
})

test('capture 碰上一个不存在的文件返回 missing，不抛', async () => {
  const r = await capture({ name: 'ghost', file: path.join(tmp(), 'agent-man-ghost') }, {})
  assert.equal(r.status, 'missing')
})

test('passthrough 把零件的退出码原样交回', () => {
  const dir = tmp()
  const file = makePart(dir, 'seven', 'process.exit(7)')
  assert.equal(passthrough({ name: 'seven', file }, []), 7)
})

// ---------------------------------------------------------------- 失败计数

test('bump 第三次失败把 until 设成 Infinity，blocked 据此判定', () => {
  const start = { fail: 0, until: null }
  const one = bump(start)
  assert.deepEqual(one, { fail: 1, until: null, at: null })
  assert.equal(blocked(one, 1000), false)
  const two = bump(one)
  assert.deepEqual(two, { fail: 2, until: null, at: null })
  assert.equal(blocked(two, 1000), false)
  const three = bump(two)
  assert.deepEqual(three, { fail: 3, until: Infinity, at: null })
  assert.equal(blocked(three, 1000), true)
  // 冷却之后还失败，也还是冷却着
  assert.deepEqual(bump(three), { fail: 4, until: Infinity, at: null })
  assert.deepEqual(start, { fail: 0, until: null }) // 入参不被改写
})

test('给了时钟就是时间窗冷却：到点自己解除，不必等下一次会话', () => {
  // 没有这个窗，一个修好了的零件会被永久摘掉——CLI 那一侧没有"会话开始"可以靠。
  let entry = { fail: 0, until: null }
  const at = 1_000_000
  entry = bump(entry, 3, at)
  entry = bump(entry, 3, at)
  entry = bump(entry, 3, at)
  assert.deepEqual(entry, { fail: 3, until: at + PART_COOLDOWN, at })
  assert.equal(blocked(entry, at + 1), true) // 刚摘掉
  assert.equal(blocked(entry, at + PART_COOLDOWN - 1), true) // 还差 1ms
  assert.equal(blocked(entry, at + PART_COOLDOWN), false) // 到点放回来
  // 再失败一次重新计时（不是"失败了就永远冷却"）
  assert.deepEqual(bump(entry, 3, at + PART_COOLDOWN).until, at + PART_COOLDOWN + PART_COOLDOWN)
})

test('时间窗冷却过一遍 JSON 也认得出：until 落成数字，不靠 Infinity 撑着', () => {
  const at = 1_000_000
  let entry = { fail: 0, until: null }
  for (let i = 0; i < 3; i += 1) entry = bump(entry, 3, at)
  const persisted = JSON.parse(JSON.stringify(entry))
  assert.deepEqual(persisted, { fail: 3, until: at + PART_COOLDOWN, at })
  assert.equal(blocked(persisted, at + 1), true)
  assert.equal(blocked(persisted, at + PART_COOLDOWN), false)
})

test('blocked 认时间冷却，也认"下一次会话"哨兵', () => {
  assert.equal(blocked({ fail: 1, until: 5000 }, 4000), true)
  assert.equal(blocked({ fail: 1, until: 5000 }, 5000), false) // 到点就解除
  assert.equal(blocked({ fail: 1, until: null }, 5000), false)
  assert.equal(blocked({ fail: 1, until: Infinity }, 5000), true)
  assert.equal(blocked(undefined, 5000), false)
})

test('冷却到下一次会话的哨兵过一遍 JSON 也不许解除(Infinity 落盘后是 null)', () => {
  const three = bump(bump(bump({ fail: 0, until: null })))
  const persisted = JSON.parse(JSON.stringify(three))
  assert.deepEqual(persisted, { fail: 3, until: null, at: null }) // JSON 里没有 Infinity
  // 没有 at 的老记录：宁可多摘一轮，也不许把坏零件放回来
  assert.equal(blocked(persisted, 1000), true)
})

test('会话开始清零之后冷却真的解除，两次失败不算冷却', () => {
  assert.equal(blocked({ fail: 0, until: null }, 1000), false)
  const two = JSON.parse(JSON.stringify(bump(bump({ fail: 0, until: null }))))
  assert.deepEqual(two, { fail: 2, until: null, at: null })
  assert.equal(blocked(two, 1000), false)
})

test('会话开始清账(clearAll)：所有零件回到没失败过，健康时不写盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  HOMES.push(dir)
  const ledger = openLedger(dir)
  // 健康的账：一个字节都不该写
  await ledger.clearAll()
  assert.deepEqual(records(dir), {})
  await ledger.mark('bad', { fail: 3, until: Infinity, at: null })
  // 落盘一圈 Infinity 就没了（JSON 没有它），这正是 blocked 还要认 at 的原因
  assert.deepEqual(records(dir), { bad: { fail: 3, until: null, at: null } })
  await ledger.clearAll()
  assert.deepEqual(records(dir), {})
})

// 用例跑完把临时数据目录删掉：一次全量会开出上百个，留在系统临时目录里就是垃圾（AGENTS 六）。
test.after(() => {
  for (const dir of HOMES) fs.rmSync(dir, { recursive: true, force: true })
})
