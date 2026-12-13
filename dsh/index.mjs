// DSH 宿主适配（design §9/§17）：逐轮注入 + 两个工具。
// 这一层只做四件事：读配置、挂生命周期、把取数结果递给 src/host、发警告。
// 业务判断一件都不许写在这里——装什么块由 src/host 决定，写什么由领域门面决定。
import { randomUUID } from 'node:crypto'

import { snapshot as affectSnapshot } from '../src/affect/index.mjs'
import { config, now as nowTs } from '../src/core/index.mjs'
import {
  affectLine, askParts, beginSession, callTool, compose, recall, situationBudget, TOOLS,
  adjudicateRuntime, assembleRuntime,
} from '../src/host/index.mjs'
import { situation } from '../src/mind/index.mjs'
import { renderScreen } from '../src/view/index.mjs'
import { build as buildSoul, current as currentSoul, knobsOf } from '../src/soul/index.mjs'
import { home as homeOf } from '../src/store/index.mjs'
import { extractNeedles, lastUserText, makeSearch } from './search.mjs'

// apply(ctx, options)：options.env / options.warn 只为测试与宿主留口子。
// DSH 没给 logger 的公开形状，警告先走 console.error 的一行 `! …`（与 CLI 的措辞一致）。
export function apply(ctx, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') return
  const opts = options && typeof options === 'object' ? options : {}
  // 环境从这个门进来：结构用例把 dsh/ 与 bin/ 一起扫了，"谁能读环境"是全仓的事实。
  const env = opts.env ?? process.env
  const warn = typeof opts.warn === 'function' ? opts.warn : (line) => console.error(line)

  let cfg = null
  let homeDir = ''
  try {
    cfg = config.load({ env, warn })
    homeDir = homeOf(env)
  } catch (e) {
    // 配置坏了就整层不启用：拿默认值硬跑比不跑更坏（人改了配置却看不出没生效）。
    warn(`! 宿主层这次不启用（${messageOf(e)}）：先修配置或数据目录`)
    return
  }

  const deps = { cfg, homeDir, env, warn, ctx, owner: boundOwner(env), actor: boundActor(env) }
  registerTools(deps)

  try {
    ctx.on('agent/created', ({ agent } = {}) => {
      const agentCtx = agent && agent.ctx ? agent.ctx : null
      if (!agentCtx || typeof agentCtx.on !== 'function') return
      const register = () => agentCtx.on('agent/pre-step',
        (payload, next) => preStep(deps, agent, payload, next), { prepend: true })
      // effect 有就挂进作用域（会话结束自动卸），没有就直接注册：两种都得能跑。
      if (typeof agentCtx.effect === 'function') agentCtx.effect(register)
      else register()
    })
  } catch (e) {
    warn(`! 首步注入没挂上（${messageOf(e)}）：这次会话不会注入，工具仍在`)
  }
}

// pre-step：先让宿主算完它的决定（next），再判断要不要在开头插一条。
// 任何异常都不许漏出去——注入失败最多是"这次没注入"，绝不能让会话开不起来。
// 这一趟宿主进程有没有清过冷却账（见 buildInjection 里那段）。
let sessionBegun = false

async function preStep(deps, agent, payload, next) {
  const decision = await next()
  try {
    // 只在每个用户回合的第一模型步插：step>1 是同回合续跑，再插一条就是重复注入。
    // 逐轮裁决靠的是每一回合都重跑 buildInjection，不是每一步都插。
    if (!payload || payload.step !== 1) return decision
    if (payload.signal && payload.signal.aborted) return decision
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

    const header = headerOf(payload, agent)
    if (!isRoot(header)) return decision

    const at = nowTs()
    const userText = lastUserText(payload.messages) || lastUserText(decision.messages)
    // 上下文先问会话本身的 surface：那才是这次请求真正会带上的消息。
    // 真宿主里 payload.messages 只是这一轮新认领的那几条，上一轮我们插进去的注入不在里面，
    // 只看 payload 等于永远看不见自己发过什么（去重会静默失效）。拿不到 surface 才退回这两条来源。
    const context = surfaceMessages(agent) ?? [...(Array.isArray(payload.messages) ? payload.messages : []),
      ...(Array.isArray(decision.messages) ? decision.messages : [])]
    const built = await buildInjection(deps, { header, userText, at, context })
    for (const line of built.warnings) deps.warn(line)
    if (built.text === '') return decision
    return { ...decision, messages: [injectionMessage(built.text), ...decision.messages] }
  } catch (e) {
    deps.warn(`! 首步注入失败（${messageOf(e)}）：这次不注入`)
    return decision
  }
}

// 取数 + 装配：唯一一处把"环境里的东西"变成"块"的地方。
// context 是这次请求已经认领的消息：自我块已在里面就不再发第二份（见 alreadyInContext）。
async function buildInjection(deps, { header, userText, at, context = [] }) {
  const { cfg, homeDir } = deps
  const warnings = []
  const owner = deps.owner ?? null
  const actor = deps.actor ?? (owner ?? 'boss')

  // 多灵魂门：每一个 pre-step 都重新裁决，上一轮 running 不是本轮许可。
  // 拒绝态保留路由/控制账，但不读私有、不注入、不自动回复。
  if (owner !== null) {
    const scoped = { home: homeDir, owner, actor }
    const conversationId = typeof deps.conversationId === 'string' ? deps.conversationId : undefined
    const route = adjudicateRuntime(scoped, { now: at, conversationId })
    if (route.status !== 'running') return { text: '', warnings: [], status: route.status }
    const injected = assembleRuntime(scoped, { now: at, budget: cfg.inject.total, decision: route })
    warnings.push(...injected.warnings)
    return { text: injected.text, warnings, status: route.status }
  }

  let soul = ''
  // 名字必须由调用方给（soul/inject.build 没有"取当前卡"的默认值），所以先问指针。
  // 指针说"builtin"就是没导入过卡：那是正常状态，注入空着、不报警（空着比编一张假卡诚实）。
  const cur = currentSoul(homeDir)
  if (cur && cur.by !== 'builtin' && typeof cur.name === 'string') {
    try {
      const got = buildSoul(homeDir, { name: cur.name, budget: cfg.inject.soul })
      soul = Array.isArray(got.lines) ? got.lines.join('\n') : ''
    } catch (e) {
      // 指针指着卡但读不出来才是问题：卡坏了或删了，说一句，别让会话以为灵魂还在。
      warnings.push(`! 灵魂卡 ${cur.name} 没读出来（${messageOf(e)}）：这次自我块空着`)
    }
  }

  // 同一份自我块已经在这次请求的上下文里：不再重发（每轮省 200 cost）。
  // 判断只比文本、不比时间——换卡、卡被重导、压缩把旧消息折掉，都会让它重新出现或改变。
  if (soul !== '' && alreadyInContext(context, soul)) soul = ''

  // 零件（§8 / §9）：注入里也问一遍 PATH 上的零件，答话并进处境块的「建议」段。
  // 两件事值得单独说：一是先发出去、后收（和下面的旧会话回顾并行跑），首步注入最多多等
  // parts.deadline 而不是"零件数 × PART_TIMEOUT"；二是到点没答上来的由 sense 记进 dropped 并
  // 出 `! `，装不下的也出 `! `——零件坏掉只降级成"这次没有建议"，绝不阻塞、也绝不静默。
  // 一次宿主进程 = 一次会话（§8"冷却到下一次会话"）：进程里第一次注入之前把零件冷却账清零，
  // 坏零件在新会话里重新有一次机会。只清一次，后面每一轮沿用这一会话里攒下的账。
  if (!sessionBegun) {
    sessionBegun = true
    if (cfg.parts.inject !== false) await beginSession(homeOf(deps.env))
  }

  const asking = cfg.parts.inject === false ? null : askParts(deps.env, {
    budget: cfg.inject.parts,
    deadline: cfg.parts.deadline,
    // 四个 parts 配置键以前是死键（可读可校验、却没有任何读者）：期限、上限、截断预算、
    // 冷却门槛都从这里进 sense，才和 `config set parts.timeout` 那一屏说的是一件事。
    timeout: cfg.parts.timeout,
    timeoutMax: cfg.parts.timeoutMax,
    stdoutMax: cfg.parts.stdoutMax,
    failLimit: cfg.parts.failLimit,
    // 冷却账住在数据目录的 meta 里（§4），所以要把 home 给下去；给不了就只在这次进程里记，不落盘。
    home: homeOf(deps.env),
    now: at,
  })

  let recalled = ''
  try {
    const search = searchFor(deps, { header, userText })
    const got = await recall({ search, now: at, budget: cfg.inject.recall })
    recalled = got.text
    for (const line of got.warnings) warnings.push(line)
  } catch (e) {
    warnings.push(`! 旧会话回顾失败（${messageOf(e)}）：这次不回顾`)
  }

  // 处境块 = 处境正文 + 零件答话的「建议」段 + 情绪行（§13）。正文交给 mind 与 view，宿主只负责拼：
  // 抬头那一行是给人看的屏框（"agent-man · 2026-11-13 15:00"），注入里用不上——
  // 时刻已经在正文里说过一次，再说一遍就是花模型的钱复读。
  let partLines = []
  if (asking !== null) {
    const asked = await asking
    partLines = asked.lines
    for (const line of asked.warnings) warnings.push(line)
  }
  const situation = situationBlock(deps, at, warnings, partLines)

  // user 槽位（§15.2 的 100 cost）暂时没有上游：称呼已经由灵魂卡出在 [称呼] 行里，
  // 再在这里编一段画像就是第二份灵魂。空着，等真有画像来源再接。
  const blocks = [
    { name: 'soul', text: soul, budget: cfg.inject.soul },
    { name: 'user', text: '', budget: cfg.inject.user },
    { name: 'situation', text: situation, budget: situationBudget(cfg) },
    { name: 'recall', text: recalled, budget: cfg.inject.recall },
  ]
  const out = compose({ blocks, budget: cfg.inject.total })
  for (const line of out.warnings) warnings.push(line)
  return { text: out.text, warnings }
}

// 这次请求真正会带上的那些消息：会话 surface 里还活着的 user/message。
// 真宿主里 `payload.messages` 只是这一轮新认领的那几条（`preStep` 里 `claimed`），
// 我们上一轮插进去的注入不在里面——只看 payload 等于永远看不见自己发过什么。
// surface 是请求真正用到的那份投影：压缩、替换之后旧消息会从 `nodes` 里消失，那时"就不在了"。
// 拿不到（假宿主、形状变了、读事件抛错）返回 null，让调用方退回 payload 那两条来源。
function surfaceMessages(agent) {
  const session = agent && typeof agent === 'object' ? agent.session : undefined
  if (!session || typeof session.snapshotEvents !== 'function') return null
  const surface = session.surface
  if (!surface || !Array.isArray(surface.nodes)) return null
  const nodes = new Set(surface.nodes)
  const out = []
  try {
    for (const event of session.snapshotEvents()) {
      if (event === null || typeof event !== 'object') continue
      if (event.type !== 'user/message' || !nodes.has(event.seq)) continue
      out.push(event.data)
    }
  } catch {
    return null
  }
  return out
}

// 这段字是不是已经在**这次请求的上下文**里了：只比段首一小截，不记账、不比时间。
// 用上下文本身当账本的好处是自动跟着压缩走：旧消息被折掉之后它就"不在了"，
// 下一轮自然重发一遍；反过来，只要还在历史里，就不再塞第二份（每轮省 200 cost）。
function alreadyInContext(messages, text) {
  const head = typeof text === 'string' ? text.slice(0, 60) : ''
  if (head === '' || !Array.isArray(messages)) return false
  for (const one of messages) {
    for (const part of partsOf(one)) {
      if (part.includes(head)) return true
    }
  }
  return false
}

// 只认"能读成文字"的部分：content 可能是字符串，也可能是 [{type:'text',text}] 的块。
function partsOf(message) {
  const out = []
  if (!message || typeof message !== 'object') return out
  const content = message.content
  if (typeof content === 'string') out.push(content)
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part.text === 'string') out.push(part.text)
    }
  }
  return out
}

function situationBlock(deps, at, warnings, partLines = []) {
  const { cfg, homeDir } = deps
  const lines = Array.isArray(partLines) ? partLines : []
  const chunks = []
  try {
    // 预算给两笔之和（处境 550 + 零件 120）：零件答话只进「建议」一段，装不下就由 mind
    // 记 dropped{reason:'budget'}，处境正文照发——丢的是建议，不是处境。
    // 旋钮一起递下去（§14.9）：建议段出不出的最后一票在卡的 drive 上。
    const scene = situation(homeDir, {
      now: at, cfg, parts: lines, budget: situationBudget(cfg), knobs: knobsOf(homeDir),
    })
    const body = renderScreen(scene)
      .split('\n')
      .filter((line, i) => !(i === 0 && line.startsWith('agent-man')))
      .join('\n')
      .trim()
    if (body !== '') chunks.push(body)
  } catch (e) {
    // 处境读不出来不该让整个注入消失：灵魂与回顾照发，只少了这一块，并说清为什么。
    warnings.push(`! 处境没算出来（${messageOf(e)}）：这次不带处境`)
  }
  const mood = moodLine(deps, at, warnings)
  if (mood !== '') chunks.push(mood)
  return chunks.join('\n\n')
}

// 情绪行：数字只从 affect 的快照里取，宿主这一层连加法都不做（§14.6 的口径）。
// 预算不传：让 affectLine 用 §14.6 规定的 AFFECT_INJECT_COST（80）。
// 这里曾经传的是 inject.situation（≈550），于是那条 80 的上限在真机路径上一次都没生效过。
function moodLine(deps, at, warnings) {
  const { cfg, homeDir } = deps
  try {
    const snap = affectSnapshot(homeDir, { now: at })
    return affectLine(snap, { visible: cfg.affect.visible })
  } catch (e) {
    warnings.push(`! 情绪快照没读出来（${messageOf(e)}）：这次不带情绪行`)
    return ''
  }
}

// 旧会话回顾的取数：拿不到 sessionQuery、或者这一句里没有可搜的串，就交 null 给 recall
// （它会明确报"没接上"，而不是让模型以为"旧会话里什么都没有"）。
function searchFor(deps, { header, userText }) {
  const sessionQuery = typeof deps.ctx.get === 'function' ? deps.ctx.get('sessionQuery') : null
  const needles = extractNeedles(userText)
  return makeSearch(sessionQuery, {
    needles,
    cwd: header && typeof header.cwd === 'string' ? header.cwd : '',
    exclude: header && typeof header.id === 'string' ? header.id : '',
  })
}

// 两个工具：注册形状照 DSH 真实现（app.asar 里 dsh-tools/lib/index.js:433 的 register）。
// 它要的是 { name, description, parameters(JSON Schema), output: { schema, render }, execute }，
// 缺 output 会抛 TypeError，所以我们这边只做翻译：src/host 给"名字/说明/入参"，宿主形状在这里拼。
function registerTools(deps) {
  const { cfg, homeDir, env, warn, ctx } = deps
  if (cfg.host && cfg.host.tools === false) return
  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : null
  if (!tools || typeof tools.register !== 'function') {
    warn('! 工具没注册：宿主没提供 ctx.get("tools").register')
    return
  }
  for (const tool of TOOLS) {
    try {
      tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        output: {
          // 交出去的永远是纯文本：模型读得懂，宿主也不用猜结构。
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        execute: async (args) => {
          const box = {
            home: homeDir, owner: deps.owner ?? null, actor: deps.actor ?? (deps.owner ?? 'boss'),
            now: nowTs(), env, dayStart: cfg.clock.dayStart,
          }
          return toolText(await callTool(tool.name, args, box))
        },
      })
    } catch (e) {
      warn(`! 工具 ${tool.name} 没注册上（${messageOf(e)}）：模型这轮看不到它`)
    }
  }
}

// 执行结果统一成一段纯文本（宿主按 output.schema={type:'string'} 校验，所以这里不许交对象）。
function toolText(out) {
  if (typeof out === 'string') return out
  if (out && typeof out === 'object' && typeof out.error === 'string') return `! ${out.error}`
  return `! 工具没给出可读结果：${JSON.stringify(out)}`
}

// root 判断照旧实现（code\dsh-agent-man\index.mjs）：root 才注入，子代理不共享记忆。
// 拿不到 header 就不注入——宁可不注入，也不能把主会话的自我块塞进子代理。
function isRoot(header) {
  if (!header || typeof header !== 'object') return false
  const depth = header.delegationDepth
  return header.parentSession == null
    && header.origin !== 'subagent'
    && (depth == null || depth === 0)
    && header.isSeeded !== true
}

// header 出现的位置随宿主版本变：几处常见位置都认，找不到就算了（isRoot 会拒绝）。
function headerOf(payload, agent) {
  const spots = [
    payload && payload.session && payload.session.header,
    payload && payload.header,
    agent && agent.session && agent.session.header,
    agent && agent.header,
  ]
  for (const one of spots) if (one && typeof one === 'object') return one
  return null
}

// 注入消息照旧实现的形状：role=user + source 标记，好让人从 session log 看出这条是谁塞的。
function injectionMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-man', version: 1 },
  }
}

// 两个变量的名字与解释都在 core/config：这里只是把同一个答案拿来用，别自己再认一遍空值。
function boundOwner(env) {
  return config.soulFromEnv(env)
}
function boundActor(env) {
  return config.actorFromEnv(env, boundOwner(env))
}
function messageOf(e) {
  return e && e.message ? e.message : String(e)
}
