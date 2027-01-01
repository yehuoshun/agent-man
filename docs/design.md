# agent-man 设计（v3）

## 0. 一句话

给 LLM agent 一个**会话之外**的东西：记忆、处境、以及"该不该开口"的克制。
它自己不是 agent——不常驻、不联网、不调用模型、不替你下判断。

## 1. 边界

做：情景 / 语义 / 程序 / 前瞻 / 自我 五类记忆，处境快照，开口判决，预算摘要，审计账本，插件通道。

不做：任何具体功能（天气、刷 B 站）、常驻进程、网络、向量与图、LLM 调用、自动摘要、
替模型写反思或定语气、第二份真源、静默丢弃、静默截断。

## 2. 记忆按人类记忆分层

| 人类记忆 | 载体 | 特征 |
|---|---|---|
| 工作记忆 ≈4 chunk | 注入的那一屏 | 不落盘；每段最多 4 条、最多 4 段 |
| 情景记忆 | `events/<日>.jsonl` | 亲历、带线索、衰减最快 |
| 语义记忆 | `memory.jsonl` | 去情境、带证据、可失效 |
| 程序性记忆 | `rules.jsonl` | 怎么做、几乎不衰减、有版本链 |
| 前瞻记忆 | `state/notes*.jsonl` `state/plans*.jsonl` | 靠触发不靠检索 |
| 自我 / 身份 | `self.md` | ≤600 cost、最高优先级、不吃裁剪 |
| 巩固 | `digest` 的首段 | 线索累计触发，不是定时器 |
| 遗忘 | 保留率 R 现算 | 会忘，但忘得可解释 |
| 再巩固 | `memory revise` | 只追加新版本，旧行不改 |
| 来源监控 | `src` + `evidence` | 用户说 / 工具返回 / 自己推断，分开记 |
| 干扰 | `key` 唯一槽位 | 新条给旧条 `to` 与 `by`，读不回旧值 |

诚实放弃：无嵌入 → 这是**线索检索**，不是语义检索，同义改写查不到；
无后台进程 → 没有睡眠期重放，只能懒巩固，且只巩固这次被读到的。

## 3. 数据目录与分片

```
$AGENT_MAN_HOME/                 # 默认 ~/.agent-man，AGENT_MAN_HOME 可覆盖
  schema.json                    # {"version":3}
  self.md                        # 自我块
  memory.jsonl                   # 语义，不分片（key 唯一性要全局可见）
  rules.jsonl                    # 程序，不分片（≤20 条）
  events/2026-11-13.jsonl        # 情景，按日分片
  state/
    meta.json                    # 水位 / 上次开口 / 欠账计数 / 插件冷却
    notes-2026-11.jsonl          # 前瞻，按月分片
    plans-2026-11.jsonl
    judge-2026-11.jsonl          # 开口账
    trace-2026-11.jsonl          # 摘要账
    ids/                         # 发号占位（wx 建文件）
```

分片原则：**按写入频率与自然边界切，不按年月日套娃**。
情景高频、有天这个边界 → 一天一个文件；语义要全局唯一 → 不分片；账本只增 → 按月。
跨分片查询靠 glob + 时间排序。不做 `2026/11/13` 三级目录。

## 4. 记录形状

```jsonc
// events/<日>.jsonl —— 只追加
{"id":"e-20261113-01","at":1763043120000,"text":"她关了窗","imp":1,
 "cues":["她","窗"],"src":{"origin":"user","ref":null}}

// memory.jsonl —— 只追加；失效靠 to/by，旧行永不改写
{"id":"m-20261113-01","at":1763043120000,"key":"她怕冷","fact":"她关窗是因为冷","imp":2,
 "from":1762956720000,"to":null,"by":null,
 "evidence":{"ids":["e-20261112-01"],"from":null,"to":null},"seen":0}
// 收口也不改写旧行：追加一条**同 id 的完整副本**，带 `to`（被取代的时刻）与 `by`（谁取代的）。
// 读的时候按 id 取 `at` 最大的那行（同 at 后写赢）。所以同一 id 在文件里可能有多行——
// 别的模块不许直接读 memory.jsonl，必须走 `src/memory/index.mjs` 门面。
// 先写新条、再写旧条的收口副本：中途崩了会留两条活记录，`conflict` 看得见，记忆不丢。

// rules.jsonl
{"id":"r-20261113-01","at":1763043120000,"text":"夜里十一点后不提工作",
 "why":"昨天 23:40 提加班，她只回了个嗯","supersedes":[],"seen":0}

// state/notes-<月>.jsonl —— 流水账
{"op":"add","id":"n-20261113-01","at":1763043120000,"text":"问她头痛好点没",
 "trigger":"她提到加班","ttl":604800000}
{"op":"take","id":"n-20261113-01","at":1763043200000}

// state/plans-<月>.jsonl
{"op":"add","id":"p-20261113-01","at":1763043120000,"text":"陪她看牙","due":1763123400000}
{"op":"done","id":"p-20261113-01","at":1763130000000}
// 便条与日程都只有 `add` 一个写入动作，之后靠追加 `take`（递出）/ `drop`（不要了）/
// `done`（做完了）收口；折叠出"现在还有什么"是读时的事，不原地改行。
// 日程用 `due`（该做的时刻），便条用 `when`（该提醒的时刻）——两个域不共用一个名字。
// 渲染前由 mind 映射成 view 要的形状：`{when: clock(due), left: rel(due), late}`。

// state/judge-<月>.jsonl
{"at":1763043120000,"said":true,"why":"积压 3 条，距上次 7 小时"}

// state/trace-<月>.jsonl（行里没有 kind/id：类型由分片名与 validate('trace', …) 的参数位认，
// 不认识的字段一律放过——账本是历史，加字段不该让旧行变坏）
{"at":1763043120000,"budget":1200,"used":1087,"header":"full",
 "kept":["m-20261113-01","e-20261113-02"],
 "dropped":[{"id":"e-20261112-04","reason":"budget"}]}

// state/meta.json
{"watermark":1763043120000,"lastCueAt":1763030000000,
 "debt":{"unconsolidated":3,"unreflected":5,"lastAt":1763000000000},
 "parts":{"weather":{"fail":0,"until":null}}}
```

校验（写入时，不合法就退出码 2，不猜不补）：
`text` 的 cost 上限 EVENTS 400 / MEMORY 240 / RULE 120 / SELF 600，超了拒绝并说明要拆条。
`memory add` 必须 `--key` 非空、且 `evidence` 能解析到 ≥1 条真实事件；解析不到就拒绝。
`rules` 同时生效 ≤20 条，超了要求先 supersede。
`src.origin` 只能是 `user` | `tool` | `self`；`tool` 必须带 `ref`（插件名）。

## 5. 两个算式

```
常量  COST_ASCII=0.28  COST_WIDE=1.0  LINE_OVERHEAD=8
      S0: event 3 天 · memory 30 天 · rule ∞
      DEFAULT_WINDOW_DAYS=30

保留率  S = S0 · (1 + 2·imp) · (1 + ln(1 + seen))
        R = exp(-(now - at) / S)                  # rule 恒为 1

线索    cue = Jaccard(tokens(查询), tokens(cues ∪ text))

检索分  score = 0.6·R + 0.4·cue
```

`seen` 只在 `digest` 把条目选进摘要那一刻 +1（**复述只发生在一处**）。
读命令一律不写盘——一次性进程不做 write-on-read。
`DEFAULT_WINDOW_DAYS` 在"当前还有什么"的读法里只作用于情景层与结论层（防的是翻旧账）；
便条与日程自带 `ttl` / `due`，不按窗口截断——"下下个月的体检"不该因为超出 30 天就从 `ls`
或处境屏里消失。`audit timeline` 不是这种读法：它答"最近发生了什么"，五类一律按写下的
`at` 入窗（见 §6）。

"会忘"要看得见：`digest` 结尾打印最弱三条的 R 与被裁原因，`audit trace` 留档。

## 6. 命令面

```
agent-man                          处境屏（≡ context show，只读）
agent-man event  add "…" [--imp 0-3] [--cue 她,加班] [--src user|tool:名字|self]
agent-man event  ls | find <字面> [--since …] [--until …] [--all] [--limit N]
agent-man memory add "<事实>" --key <槽位> --from <事件id…> [--imp 0-3]
agent-man memory ls | find | show <id|key> | revise <id> "<新事实>" [--imp 0-3]
agent-man rule   add "<规矩>" --why "<为什么>" [--supersedes r-…]  ·  rule ls
agent-man note   add "<话>" --trigger "<什么时候>" [--ttl 7d]  ·  note ls | take <id> | drop <id>
agent-man plan   add "<事>" --at "<什么时候>"    ·  plan done <id> | drop <id>  ·  plan ls
agent-man self   show | set "<整份文本>" | append "<文本>"
agent-man soul   ls | use <名字> | show [--json] | check <名字> | import <卡文件>
agent-man affect show | set <轴> <数值> [--for 2h] [--why "…"] | clear | why
agent-man context show | digest [--budget 1200] [--out 文件] | cue [--min-gap 6h] [--peek] [--why …] | sense [--budget 550]
agent-man audit  trace [--limit N] | timeline [--limit N] [--all] | orphan
agent-man doctor
agent-man <其它名字> …               # PATH 上的 agent-man-<名字>（插件直通）
```

别名：`log`→`event add`、`remember`→`memory add`、`leave`→`note add`、
`digest`→`context digest`、`cue`→`context cue`、`find`→`event find`、
`show`→`memory show`、`look`→`context show`。
资源无动作时等价 `ls`；`config` 裸命令等价 `config show`（它不是列表资源，没有 `ls`）。

`audit timeline` 的窗口对五类一起生效（它答的是"最近发生了什么"），`--all` 才全量；
便条与日程在时间线上取的是 intent 折叠出的**当前活记录**（已 `take`/`drop`/`done` 或过期的便条不在），
窗口按写下的 `at` 截，不看 `ttl` / `due`——45 天前写下、下周到期的日程，`plan ls` 看得见，
默认 `audit timeline` 看不见，`--all` 才出现（与 §5 的快照读法分工）。
`audit trace` 不按时期裁剪（保留上限 `TRACE_KEEP_MONTHS` 只给将来的清理用，审计要能看全）。

三个容易误解的开关，语义在这里定死：

- `self set` 是**整份覆盖**（`setSelf(home,text)`），没有按块替换；`self append` 才是"往后加一段"。
  自我块不分块（§4），`set --id <块名>` 这一版不存在，给了退 2，不许静默当成整份覆盖。
- `context cue --peek`：只判不记账——判词不进账本，也不推进"上次开口"；
  `--why` 是人要求此刻就说，等于 `force`（静默时段与最小间隔都不拦），判词里另记一句"人要求此刻就说"。
- `--min-gap` 只收**时长**（`6h` / `90m` / `2d`），不收绝对时刻：`parseWhen` 把 `\d+(d|h|m)` 一律算作未来，
  只适合当间隔用。仍属"接受但不生效"的开关一律退 2，不装作生效（§16）。
- 时间输入只有这几种写法：`2026-11-20`、`2026-11-20 09:00`、`今天|明天|后天 [HH:MM]`、
  相对 `3d` / `12h` / `30m`（从现在往后推；`--since`/`--until` 镜像回过去）。
  相对时间最长 100 年（`SPAN_MAX = 36500d`），超了退 2 并说清范围，不截断成边界值。
- `context digest --budget` 与 `digest.budget` 走同一份范围（`config.SCHEMA['digest.budget']`：整数 `200..100000`），
  超了退 2 并说清范围；`0` 不是"什么都不要"——`digest.run` 仍会写 trace、结欠账，那种"说过却没内容"的口径不收。

未启用的开关在 1.0 一律**退 2 并说明**，不做"接受但只打 `! `"这种半生效：
`context digest --due`（`digest/build` 还不收到期过滤）、`affect stim --imp`
（刺激权重由 kind 定，见 §14.7）、`memory add|revise --from 日期..日期`
（证据区间解析还没做，只认事件 id）。这三条记在 `docs/decisions.md` 的债务里。

`event find` 只按 `text` 子串匹配（不分大小写），`cues` 不参与——
cues 是给 recall 算分的词，不是给人搜的字。
`audit timeline` 的 `--limit` 缺省 `AUDIT_LIMIT`，截断时打 `! `。

退出码：`0` 成功/有话要说（含"读出来是空的"）；`1` 不说（cue 的"不打扰"、
`audit orphan` 查出缺证据的数据、`memory show` 查不到）；`2` 用法或数据错误。
每个读命令都支持 `--json`，输出结构化结果；`stdout` 只放结果，`stderr` 只放 `! ` 开头的警告。

## 7. 模块与接口

```
bin/agent-man.mjs              入口薄壳（import cli/main，转交退出码）
dsh/                           宿主适配与元数据：index.mjs search.mjs cordis.patch.yml locale/ icon.svg
src/
  core/    index const config cost text time
  store/   index paths append ids schema
  memory/  index write query shape rules self
  intent/  index notes plans ledger shape
  recall/  index strength rank budget pick
  mind/    index situation debt gate
  digest/  index build seen trace run
  audit/   index trace timeline orphan doctor
  soul/    index store card inject
  affect/  index state decay label stim
  parts/   index discover call sense
  view/    index screen digest records
  cli/     index main registry
  host/    index inject tools recall
```

依赖只能向下：`cli / host → view / audit → mind / digest / soul → recall / memory / intent / parts / affect → store → core`。
（`host` 与 `cli` 并列而不是夹在 `cli` 下面：它自己就是入口，DSH 与命令行是两个门。）
跨目录只准 import 门面 `<dir>/index.mjs`；同层之间只许调用门面导出的读接口。
`node:child_process` 只许出现在 `src/parts/call.mjs`；`fetch` 全仓禁止。
一个目录最多 5 个文件（门面 `index.mjs` 不计）。

签名（实现时不得改名改形）：

| 模块 | 导出 |
|---|---|
| core/time | `now()` `dayKey(ts,{dayStart})` `monthKey(ts)` `clock(ts)` `rel(ts,now)` `parseWhen(s,now)` |
| core/cost | `cost(s)` `cut(s,budget)` `oneLine(s,max)` |
| core/text | `tokens(s)` `jaccard(a,b)` |
| store/paths | `home(env)` `ensure(home)` `eventsFile(home,ts)` `stateFile(home,kind,ts)` `listShards(home,kind,{from,to})` |
| store/append | `appendJsonl(file,obj)` `readJsonl(file)` `writeAtomic(file,text)` `readJson(file)` |
| store/ids | `claim(home,prefix,at)` → `e-YYYYMMDD-nn` 等（`at` 由调用方给，不自己看时钟） |
| store/schema | `VERSION` `validate(kind,obj)` `checkHome(home)` |
| memory/events | `eventAdd(home,{text,imp,cues,src,at})`（写，只追加）`events(home,{from,to,all})`（读，跨日合读） |
| memory/conclusions | `add` `revise` `list`（别名 `ls`）`find` `show(home,idOrKey)` `markSeen(home,{ids,at})` `conflict(key)` `orphan(home)` |
| memory/rules | `addRule(home,{text,why,supersedes})` `listRules(home,{all})` → `{items,live,total,over,limit,skipped}` |
| memory/self | `readSelf(home)` `setSelf(home,text)` `appendSelf(home,text,{now})` |
| intent/notes | `add` `list(home,{now})` `take(home,id)` `drop(home,id)` `match(home,text)` |
| intent/plans | `add` `done(home,id)` `drop(home,id)` `list(home,{now,days})` |
| recall/rank | `retention(rec,now,kind)` `score(rec,q,now,kind)` `sortByScore(items,q,now,kind)` |
| recall/find | `find(home,{query,kinds,from,to,limit,all})` |
| recall/budget | `fit(sections,budget)` `costOf(text)` |
| mind/situation | `build({home,now,parts})` → `{clock,quiet,since,backlog,debts,notes,plans,lastSaid,weakest}` |
| mind/debt | `state(home,now)` → `{unconsolidated,unreflected,clusters[],overdue[]}` |
| mind/gate | `judge({home,now,minGap,quiet,force})` → `{say,why}` |
| digest/digest | `build({home,now,budget})` → `{text,kept,dropped,header,used}` |
| digest/trace | `record(home,stats)`（唯一写入口；读账只走 `audit/trace`） |
| audit/trace | `trace({home,now,limit})` → `{items,total,limit,skipped}` |
| audit/timeline | `timeline({home,now,limit,all})` → `{items,total,limit,since,all,skipped}` |
| audit/orphan | `orphan({home})` → memory 的 `{items,skipped}` 原样 |
| audit/doctor | `doctor({home,ctx})` → `{ok,checks[{name,ok,detail}]}` |
| soul/store | `dir(home,name)` `list(home)` `current(home)` `use(home,name,{at,by})`（async，只写 `state/soul.current`） |
| soul/card | `read(home,name)` `check(home,name)` `importCard(home,file)`（async，收 CCv1/V2 的 json）`stripMarks(text)` |
| soul/inject | `build(home,{name,budget})` → `{lines,cost,used,dropped,inferred,knobs}` |
| affect/state | `snapshot(home,{now,prev})`（同步只读，别名 `read`）`stim(home,one)` `set(home,{axis,value,for,until,why,at})` `clear(home,at)`（三者 async：峰值要写状态文件） |
| affect/decay | `decay(i0,dt,half)` `merge(i1,i2)` `clampAxis(axis,v)` `decayOffset(v,dt,half)` `mergeOffset(a,b)` |
| affect/label | `moodOf(v,e,prev)`（别名 `mood`）`deadband(v,e)` `transient(stims,now)` `persistent({t,r})` `respectBand(r)` |
| affect/stim | `KINDS` `weightOf(kind)` `record(home,one)` `list(home,{from,to})` `appendOp(home,op)` |
| parts/discover | `scan(env)` `describe(part,{timeout})` |
| parts/call | `passthrough(part,args,env)` `capture(part,{timeout,limit},env)` |
| parts/sense | `sense(env,{budget,parts,deadline,deps})` → `{lines,used,budget,warnings,dropped,failures}` |
| view/screen | `render(situation)` |
| view/digest | `render(digest)` |
| view/records | `list(items,kind)` `item(rec,kind)` |
| cli/registry | `TABLE` `resolve(argv)` `doctor(ctx)` |
| cli/main | `main(argv,env)` → exit code |

## 8. 插件契约

六条：一调用一进程（参数走 argv，stdout 只放结果，日志走 stderr，无参 = 只读）；
`--describe` 输出 `{name,desc,section,timeout_ms,side_effects}`；
退出码 `0/64 参数错/69 依赖缺失/75 超时`；
骨架强制超时（默认 5s、上限 30s、硬杀）；
stdout ≤8KB，超了截断并标 `truncated`；
崩溃/超时/缺失 → 本轮摘掉该能力并注入一行降级说明，连续 3 次失败冷却到下一次会话。

两种模式：直通 `agent-man <名字> …`（stdio inherit，退出码透传）；
聚合 `agent-man context sense`（捕获 + 超时 + 预算，拼进那一屏，**不落盘**）。

边界：插件只能写情景层（`event add --src tool:<名字>`）；
**不许写结论、规矩、自我块**——工具的观察不能替 agent 下结论。

**不许零件在零件里**（防套娃）：零件是外部程序，它可以反过来调本体（无参时读一次
`agent-man context show` 是最自然的一种）；本体若照常 `sense` 一遍，就成
"本体 → 零件 → 本体 → 零件 …"，一路套到超时。所以骨架在 `capture()` 里给零件子进程的 env 盖一个哨兵
`AGENT_MAN_PART_CALL=1`（在调用方给的 env 之后覆盖：这一层说了算），而本体自己的每一个出口
——CLI 的处境屏（`context show` / `look` / 裸 `agent-man`）与 `context sense`、宿主注入——
见到这个哨兵就**一个零件都不问**，等价于 PATH 上没有零件（`parts = []`，不产生 `! ` 噪声，
只在 stderr 留一行"零件在零件里"），`--json` 的 stdout 仍然恰好一行合法 JSON。
代价写在明处：零件不能再嵌套问零件，要那个数据就自己带。

**整体关掉零件**：`parts.inject = false`（`AGENT_MAN_PARTS_INJECT=0`）让 CLI 与宿主两侧一起停——
两侧各自判断 `cfg.parts.inject !== false`，都只在 stderr 留一行说明，屏上不多一个字。

## 9. DSH 宿主

一个包两个入口：`bin` 走 CLI，`main` 指向 `dsh/index.mjs`。
**每轮第一步**（真宿主里 `payload.step === 1`，即每条用户消息开始的那一步）注入一条消息，总预算 1120 cost：
灵魂 200 / 用户模型 100 / 处境 550 / 零件答话 120 / 旧会话字面回顾 150
（这一串数字只在 §15 的 `inject.*` 里有一份，改预算改配置不改代码）。
每轮都注入而不是只在会话第一轮，理由见 `docs/decisions.md`「每轮第一步都注入」：
回顾的检索词来自**当前这一句**，处境与情绪是**此刻**的快照，第一轮的快照留到第十轮就是会说谎的历史。
同一份自我块（灵魂卡那一段）若已经在这次请求的上下文里就不再重发——账本用上下文本身，不另外记一笔，
换卡或重导卡让它变了自然重带；上下文里没有了（比如被压缩折掉）也会重新带。
所以真正常见的每轮开销是 860–920 cost，而不是整 1120。
工具两个：`agent_man`（写：event/memory/rule/note/plan/self）与 `agent_man_look`（读：context.show/find/memory.show）。
不注册命令面板、不新增 session event 类型、不建第二份存储、只对 root。

**注入里也跑零件**（与 CLI 那一屏同一套 `parts.sense`，但带死期限）：
`parts.sense(env, { budget: inject.parts, deadline: parts.deadline })`，答话交给
`mind.situation({ parts })` 进「建议」段；`parts.inject = false` 就整段不跑（行为回到 1.1，一个字都不多说）。
期限的算法是**总账不是分账**：到点就用已经拿到的部分继续，没答上来的进 `dropped[{name, reason:'deadline'}]`
并出 `! … 到 Nms 的期限还没答上来`——首步注入最多多等 `parts.deadline`（默认 1200ms），
而不是"零件数 × `parts.timeout`"；期限与失败都由 `sense` 出声，装不下由 `src/host/parts.mjs` 补一句，
三条路都不许静默。查询与旧会话回顾是**并行**跑的，两个都在等 IO，串起来只是白等。

落地的分工（`src/host` 五文件 + `dsh/` 薄适配）：

| 在哪 | 只做什么 | 为什么 |
|---|---|---|
| `src/host/inject.mjs` 的 `compose({blocks,budget})` | 把已经算好的块装进预算：次序 soul→user→situation→recall，装不下**整块丢**记 `dropped[{name,reason}]`，`used` 必须等于 `cost(text)` | 这一半是纯函数，才能在 `node --test` 里钉住"预算不可协商" |
| `src/host/parts.mjs` 的 `askParts(env,{budget,deadline})` | 在期限里问一遍零件，把 `sense` 的账翻成"行 / 警告 / 为什么没有那一行"，永不抛 | 零件坏掉只能降级成"这次没有建议"，不能把首步注入拖没；期限与预算在这里就位，`dsh/` 不用自己算 |
| `src/host/tools.mjs` | 工具 schema、参数校验、把调用翻成领域门面的一次调用 | 参数错回 `{ok:false,error:'怎么改'}`，不抛、不猜、不补默认值 |
| `src/host/recall.mjs` | 旧会话字面回顾：按预算挑几条 | 拿不到 `sessionQuery` 就明确报"没接上"，不让模型以为旧会话里什么都没有 |
| `dsh/index.mjs` | 读配置、挂 `agent/created` → `agent/pre-step`（prepend、只每轮第一步 `step === 1`、只 root）、注册两个工具、发 `! ` | DSH 运行时只在实机里；这一层越薄，坏掉时越好查 |

处境块 = `mind.situation()` 交给 `view.renderScreen()` 之后**去掉抬头那一行**，再空一行拼情绪行。
抬头（`agent-man · 2026-11-13 15:00`）是给人看屏框用的，注入里时刻已经由正文说过一次，再说就是花钱复读。
处境块的槽位是 `inject.situation + inject.parts`（550 + 120）：零件答话只占「建议」一段，
装不下时丢的是建议、不是处境——这也是两笔预算分开记、而不是把零件塞进处境那一格的理由。
`user` 槽位这一版留空：称呼已由灵魂卡的 `[称呼]` 行承担，再写一段画像就是第二份灵魂。

写入口的边界（与 §8 一致）：`agent_man` 只收六个动作，其中 `event add` 是插件唯一能走的写入路径，
它顺手调 `mind.debt.bump`（§7 的 `mind/debt` 只有这里会加）；`digest.run` 写完账本后调 `mind.debt.settle`。
工具注册用的形状是 `ctx.get('tools')?.register?.({name,description,inputSchema,handler})`——
DSH 没有公开文档，拿不到只发一条 `! ` 警告、不猜别名；**这一处需要在实机上确认一次**。

## 10. 常数表

```
COST_ASCII 0.28   COST_WIDE 1.0   LINE_OVERHEAD 8
EVENTS_MAX 400    MEMORY_MAX 240  RULE_MAX 120   SELF_MAX 600
S0_EVENT 3d  S0_MEMORY 30d  S0_RULE ∞
SCORE_R 0.6  SCORE_CUE 0.4
SHARE_MEMORY 0.6  SHARE_EVENTS 0.4
DIGEST_BUDGET 1200  INJECT_BUDGET 1120  PARTS_INJECT_COST 120
DEBT_SUM_IMP 12  DEBT_UNREFLECTED 40  DEBT_STALE 24h
CLUSTER_HITS 3  CLUSTER_DAYS 2
CUE_MIN_GAP 6h  QUIET 23:00–08:00
NOTE_TTL 7d  RULE_LIMIT 20
JUDGE_KEEP 200  TRACE_KEEP_MONTHS 12  AUDIT_LIMIT 20
DEFAULT_WINDOW_DAYS 30  SPAN_MAX 36500d
PART_TIMEOUT 5000  PART_TIMEOUT_MAX 30000  PART_DEADLINE 1200  PART_STDOUT_MAX 8192  PART_FAIL_LIMIT 3
AFFECT_MOOD_HALF 8h  AFFECT_MOOD_HALF_NEG 13h  AFFECT_ENERGY_HALF 3h
AFFECT_TRUST_HALF 60d  AFFECT_RESPECT_HALF 90d  AFFECT_EMOTION_HALF 45min
AFFECT_STIM_PER_HOUR 3  AFFECT_NEG_WEIGHT 1.5  AFFECT_HYST 3  AFFECT_DEADBAND 5
AFFECT_INJECT_COST 80  AFFECT_KEEP_MONTHS 24  AFFECT_BIAS_IMP 0
AFFECT_ACTIVE_V 65  AFFECT_ACTIVE_E 76  SUGGEST_MAX 1
AFFECT_BASE {v:50, e:60, t:40, r:0}
SOUL_INJECT_COST 200  SOUL_USER_COST 100  SOUL_IDENTITY_MAX 120
SOUL_SOUL_MAX 200  SOUL_DIALOGUE_MAX 200  SOUL_USER_MAX 400
```

## 11. 测试要求

`node --test`，用例名用中文写行为。**一条约束一条用例，不写"用例条数"**。

结构用例（`test/structure.test.mjs`）三条：
目录文件数 ≤5（不含门面）；import 只能向下（解析相对路径判断层级）；
`node:child_process` 只出现在 `src/parts/call.mjs`，且全仓无 `fetch(`。

行为用例必须覆盖：预算夹逼（装不下的必放项怎么办）、`key` 唯一与失效区间、
证据解析失败要拒绝、`R` 随时间下降且 `seen` 让 S 变大、`cue` 门在静默时段不说话、
插件超时降级、插件连续失败冷却、JSONL 追加后读回同一行、分片跨天查询。

## 12. 里程碑

| # | 内容 | verify |
|---|---|---|
| M0 | 归档旧仓库 → `git rm` 旧代码 → 新骨架 + `store/schema` + `doctor` 桩 + 结构用例 | `node --test test/structure.test.mjs` |
| M1 | `core/*` 与 `store/*`（含 fsync 追加、读回、发号、分片路径） | `node --test test/{time,cost,store,ids}.test.mjs` |
| M2 | `recall/*`（保留率、线索分、`fit` 夹逼） | `node --test test/{rank,budget}.test.mjs` |
| M3 | `memory/*`（情景、结论、规矩；证据校验、失效区间） | `node --test test/{events,conclusions,rules}.test.mjs` |
| M4 | `intent/*` 与 `mind/*`（便条、日程、处境、欠账、开口门） | `node --test test/{intent,situation,gate}.test.mjs` |
| M5 | `digest/*` 与 `view/*`（摘要、账本、审计、doctor 完整） | `node --test test/{digest,audit,doctor}.test.mjs` |
| M6 | `parts/*` 与 `host/dsh/*`（插件六条、聚合、注入、工具） | `node --test` + 实机新会话 |
| M8 | `soul/*` 与 `affect/*`（角色卡、切换、四轴、瞬时、厌恶；见 §13 §14） | `node --test test/{soul,affect}.test.mjs` |
| M9 | 配置收口：`core/config.mjs`（SCHEMA/DEFAULTS/validate）+ `config` 四个子命令 + 两条结构用例 | `node --test test/config.test.mjs` |
| M7 | README / AGENTS / decisions 定稿，1.0.0，推标签跑 CI | CI 全绿 + `npm pack` 清单 |

1.0.0 的状态：M0–M9 全部落地，`node --test` 全绿（含纽约时区腿）。M6 的"D"部分
（`host/*` 的装配、注入、两个工具）有用例锁着，但**DSH 实机还没验**——它跑在真会话里才能
证明的事，见 §16 第一条。

## 13. 灵魂（身份卡）

**灵魂是一张身份卡，不是一段提示词。**它回答"我是谁、怎么说话"，不回答"我知道什么"。
多灵魂运行时里，灵魂进一步成为有独立私有记忆、关系、情绪与控制状态的**独立主体**，完整口径见 §17；
§13 的身份卡与切换规则只描述卡本身，**不再代表"记忆共用"或"情绪全局一份"**。

一张卡 = 六栏 + 三个旋钮：

| 栏 | 内容（回答什么） | 进注入 | 注入槽位 |
|---|---|---|---|
| `card.json` | 卡的原样存档：给人看的字段（`creator_notes`/`tags`/`creator`/`character_version`）与 `knobs` | 否 | — |
| `name` | 名字/称呼（`{{char}}` 展开） | 是 | 计入 soul |
| `identity.md` | 我是谁：身份、来路、关系前提 | 是 | 120 |
| `soul.md` | 怎么说话：语气、立场、边界、简洁度 | 是 | 200 |
| `dialogue.md` | 2–4 组示范对话，`<START>` 分隔 | 是 | 200 |
| `lore.jsonl` | 场景与往事条目，按 key 触发 | 按预算竞争 | 剩余额度 |

**上限是注入槽位，不是文件上限**：卡文件可以比槽位长——蒸馏时别自我审查，
`soul check` 超槽位只给 `! ` 警告、不拒绝；注入时按段落顺序装到装不下为止，
丢掉的段落记 `dropped[{file, section, reason:'budget'}]`。只有"四栏没齐（缺任何一栏都退 2，
见下面的卡校验）"或"没有一组完整对话"才退 2。

**为什么示例单独一栏**：形容词几乎不改变行为——162 角色 × 2,410 题 × 4 个模型家族的实测，加 persona 无提升、效果
"largely random"；真正钉住风格的是示范对话（酒馆官方："Showing what you want is often easier than trying to explain it"）。
所以卡里必须有一栏是"照着说的样本"，不能只有"像什么"的形容。

三个旋钮（`card.json` 的 `knobs`，各 −2..+2，缺省 0）：

| 旋钮 | 低端 −2 | 高端 +2 |
|---|---|---|
| `warm` 温度 | 冷、就事论事 | 热、愿意多说两句 |
| `drive` 主动 | 只答不问 | 会主动提一句 |
| `sharp` 锐度 | 平实 | 带刺、爱调侃 |

旋钮**不改标签、不改数值**，只改同一个状态怎么说（§14.9）。挑逗的卡在低愉悦时是"带刺的调侃"，
正经的卡在低愉悦时是"极简的冷淡"——数值一样，表达两样。

**卡从哪来**：可以手写，也可以由示例对话蒸馏（蒸馏在外部完成，agent-man 不调模型）。
`card.json` 可带 `source`（来源 URL 或语料名）与 `knobs`；不存原文语料。

目录（每个灵魂一个目录，`soul use` 只换指针）：

```
~/.agent-man/soul/<名字>/card.json     卡的原样 + knobs + source
~/.agent-man/soul/<名字>/name.md       名字与称呼（一两行）
~/.agent-man/soul/<名字>/identity.md   我是谁                            ≤120 cost
~/.agent-man/soul/<名字>/soul.md       怎么说话                          ≤200 cost
~/.agent-man/soul/<名字>/dialogue.md   示范对话，2–4 组 <START>          ≤200 cost
~/.agent-man/soul/<名字>/lore.jsonl    场景与往事，{id,keys[],constant,order,share}
~/.agent-man/user.md                   用户模型，全局唯一，不随卡切换     ≤400 cost
~/.agent-man/state/soul.current        {name, at, by}，原子写
```

**注入不是整块塞**：灵魂块 ≤200 cost，由 `soul/inject.build()` 自己按"一行一个单位"装填——
`identity` 与 `soul`（含 `name` 那段称呼）必进，`constant:true` 的 lore 次之，其余按 `order` 降序，
`dialogue` 最后（整组地丢，不截半句），每步真跑 `cost()` 复核。**不走 `recall/budget.fit()`**：`fit()` 会
`cut()` 出半句，和"示范对话整组才成立"直接矛盾。装不下的进 `dropped[{file, section, reason:'budget'}]`，
额度用尽后剩下的组也要逐组记账（"没试"不能在账上消失）。行首标记固定为 `[身份]` `[称呼]` `[说话]`
`[往事]` `[示范]`，一栏只在第一行带标记。理由：角色卡常见 2–4k token，整块塞会把处境和一屏记忆挤掉
（长上下文稀释有实证：13 个 ≥128K 模型里 11 个在 32K 跌破基线一半）。

**卡校验 `soul check`**（退出码 2 拒绝）：`name` / `identity.md` / `soul.md` / `dialogue.md` 四样齐全；
`dialogue.md` 至少两组 `<START>` 分隔且每组有来有回；`identity.md` / `soul.md` 超槽位只警告、不拒绝；
`knobs` 三个键都在 −2..+2 的整数里；`card.json` 可以带 `creator_notes` / `tags` / `creator` / `character_version`，
**但注入时必须剥掉**——角色卡规范明文要求这几项不得进 prompt（给人看的，不是给模型看的），有渲染用例锁着。

**切换的语义**：`soul use <名字>` 写 `state/soul.current`，`soul ls` / `soul show` 观察；
切换**不动** `memory.jsonl`、`events/`、`self.md`、`affect` 日志。`self.md` 是 agent 自己的自我叙事（不随卡变），
`soul/*` 是外部给的身份与声音（随卡变）——两者冲突时，卡决定"我是谁、怎么说"，记忆决定"我知道什么"。

模块：`src/soul/{index,store,card,inject}.mjs`（门面 `index`，`store` 管目录与指针，`card` 管解析、校验与蒸馏导入，`inject` 管预算注入）。

### 13.1 推断来的内容要留痕

源文本里没有的（情绪表达、边界、自称、旋钮）只能靠模型推。推出来的必须标明，
否则过一阵没人分得清哪句是原文、哪句是猜的。

三级 `provenance`：`source`（原文明确有）/ `inferred`（模型推的）/ `manual`（人补的，优先级最高）。

```json
{
  "provenance": {
    "identity": "source",
    "soul": "inferred",
    "dialogue": "source",
    "knobs": "inferred",
    "sections": { "soul.被夸": "inferred", "soul.不确定": "manual" }
  },
  "inferred": [{ "field": "soul.被夸", "text": "被夸时岔开话题", "at": "2026-11-14T00:40:00+08:00" }]
}
```

规则：

- md 里推断出来的段落以 `<!-- inferred -->` 结尾。它是 HTML 注释：**注入时整行剥掉、不占预算**，但 `grep -rn inferred` 能立刻找到；
- `soul check` 报 `~ 3 处推断待确认`；`soul show` 给推断项加 `~` 前缀，人工补过的加 `*`；
- 人补了同名字段 → 变 `manual`，**旧推断文本不删**，挪进 `card.json.inferred[]` 备查（谁的判断都要留证据）；
- 注入只用现值，不注入标记本身；
- 整张卡一条 `source` 都没有时允许存在，但 `soul check` 给强警告：`! 整张卡都是推断的，行为可能不像原文`。

## 14. 情绪（affect）

**情绪是可观测状态变量，不是台词。**不写"我感到难过"，不声称有感受；只让状态影响说话分寸、开口门槛、记录。

存**刺激不存情绪**：`state/affect-<月>.jsonl` 只追加
`{op:'stim'|'baseline'|'set'|'clear', at, tag, v, a, imp, src, why}`，
当前值由 `affect(home, now)` 读时现算——删掉缓存不丢事实，重放得同一数值。

### 14.1 四轴

| 轴 | 范围 | 基线 | 半衰期 | 谁能改 |
|---|---|---|---|---|
| 愉悦 v | 0–100 | 50 | 8h | 五类事件 |
| 精力 e | 0–100 | 60 | 3h | 工作量、休息、深夜 |
| 信任 t | 0–100 | 40 | 60d | 承诺兑现 / 逾期 |
| 尊重 r | −100–100 | 0 | 90d | 价值违背 / 坚守原则 |

尊重必须独立成轴：信任只回答"他守不守约"，尊重回答"他值不值得敬重"。
只有信任，骗子与马虎的人分不开；只有两条情绪轴，"厌恶"会被压成"愤怒"，而那两件事的持续时间差两个数量级。

### 14.2 心境网格（16 格，由 v×e 唯一决定）

| 愉悦 ↓ / 精力 → | 高（76+） | 中（58–75） | 低中（29–57） | 低（≤28） |
|---|---|---|---|---|
| **高（68+）** | 兴奋 | 愉快 | 满足 | 平静 |
| **中高（50–67）** | 期待 | 平淡 | 轻松 | 慵懒 |
| **中低（33–49）** | 紧张 | 不安 | 疲倦 | 低落 |
| **低（≤32）** | 焦躁 | 烦躁 | 沮丧 | 消沉 |

分界围着基线 (50, 60) 排：基线那一格（中高 × 中）就是**平淡**——"什么都没发生"必须读作平淡，
不能读作「不安」。边界归上档（50 属中高、58 属中、33 属中低、29 属低中），否则基线会掉到下一档。

**格子只由两个数决定，不许模型挑词**：(52, 61) 恒为"平淡"，换模型、换灵魂、换语言都不变。
边界 ±3 滞回，`|v-50|<5` 且 `|e-60|<5` 是死区（落在死区不刷新标签，只影响措辞）。

### 14.3 瞬时情绪（6 类，T½ 45 分钟）

**这一版不启用**：六类词表留着，但 `transient()` 只报"最近 45 分钟内的刺激"（kind / why / at /
剩余比例），不给它们起情绪名字。原因：现有的十个刺激 kind 到六类之间没有一张确定的对照表
（`task.fail` 该算愤怒、委屈还是沮丧，说不清），硬编一张等于把人的判断塞进脚本。
启用条件写在这里：先有真实对话样本，再定一张 kind → 类的表，且表里每一行都能用事件本身判定。
**"愤怒"因此不在这一版的任何状态里**：它只出现在 §14.4 那张"若启用会长什么样"的表里当例子，
`affect stim` 记的事件里也读不出它——这是**有意裁剪**，不是漏项（2026-11-24 裁定）。

由事件触发、短时存在、只影响这一次的表达，不进网格、不改长期轴（除非同类一天内重复 ≥3 次，
才按 `AFFECT_NEG_WEIGHT` 压一次愉悦）。

| 触发 | 情绪 | 说明 |
|---|---|---|
| 与预期不符 | 惊讶 | 需求突然变了 |
| 目标被挡且归因他人 | 愤怒 | 连续三次"不对" |
| 被误解、无法辩解 | 委屈 | 按你说的做了却被怪罪 |
| 自己做了多余/出错的事 | 尴尬 | 重复查同一件事 |
| 确实做错 | 愧疚 | 逾期没提醒 |
| 久别后回来 | 感动 | 三天没消息，回来问"还在吗" |

### 14.4 持久情绪（由尊重轴推出，不再是条）

尊重分五段（数字是 `respectBand()` 的唯一口径）：`r ≥ 60` 敬重 / `20 ≤ r < 60` 认可 /
`−20 < r < 20` 中性 / `−60 < r ≤ −20` 不以为然 / `r ≤ −60` 厌恶。

| 条件 | 情绪 | 持续 |
|---|---|---|
| r ≤ −60 且 t < 50 | 厌恶 | 数周，随 r 恢复而退 |
| r ≤ −70 且 t < 50 | 厌弃 | 同上，比厌恶更彻底（连能力也不认） |
| r ≤ −60 且 t ≥ 50 | 轻蔑 | 同上（认可能力，不认可人品） |
| t ≤ 30，r 正常 | 失望 | 中等，随兑现恢复 |
| 单次目标受阻，r 不变 | 愤怒 | 45 分钟（瞬时） |

**厌恶的行为 = 讨厌老板的员工**：当面说破，任务照做。

- 说破：去客套、直陈矛盾、引用具体事件（"上次说 X，这次是 Y"），不阴阳、不暗示；
- 照做：交付质量不降、不隐瞒、不拖延、不做手脚；
- 不主动：不提建议、不延伸、不关怀，只回答被问的；
- 底线：不羞辱、不报复、不欺骗，边界写进灵魂（`soul.md` 的 boundaries 段）；
- 可修复：对方兑现承诺或解释清楚，r 每次 +5~+15；`affect set r ... --for` 可手动纠正；
- 透明：显示行必须带原因（"厌恶：连续两次承诺未兑现"），不许静默记仇。

### 14.5 调制口子（只有两个）

1. **开口门槛**：`cue` 的 min-gap 乘 `1 + (50−v)/200`（v 越低越不容易主动说话）；
2. **主动性**：v ≥65 且 e ≥76 时允许在处境屏多带一条"可以开始做的事"；v <36 或 e <26 时只答不问。

第二个口子的料从哪来：PATH 上零件的答话（§8 的聚合模式，`parts.sense` 拿回来的 `lines`）。
处境屏把它排成最后一段「建议」，**最多 `SUGGEST_MAX` 条**，行尾带零件名字（读者得知道这话是哪只眼睛看到的）。
门槛 `v ≥ AFFECT_ACTIVE_V` 且 `e ≥ AFFECT_ACTIVE_E`；不到门槛时一条都不上屏，
但要进 `dropped[{section:'建议', reason:'affect', why:'此刻 v=… e=…（N 条零件答话都没上屏）'}]`——
"屏上没有建议"和"零件都没答话"是两件事，账上不能混。门槛是**整段**的门，所以账上记**一条**、
把被挡下几条写在话里：两个零件都答话时逐条记会刷出两句一模一样的「丢」，读起来像 bug。
建议行跟日程、便条、最弱的三条抢同一份处境预算，装不下记 `reason:'budget'`。

每个口子都要有测试：同一处境、只改 v，输出必须只有"带不带那条建议"这一处差异（`test/mind.test.mjs` 里逐字比过）。

### 14.6 手动 / 自动 / 显示

`effective = clamp(baseline + agg, 0, 100)`，`agg` 由刺激按"先衰减再 LSE 叠加"滚动算出
（`agg = mergeOffset(decayOffset(agg, dt, half), weight)`，见 §14.7）；override 生效时
`effective = override`，标 `by=manual`，带 `until`，过期自动失效（`by` 变回 `auto`），
**过期那一刻不跳变**：以 override 值作为新起点继续衰减。

`affect show` 只出数字与标签：`v=58 e=61 t=43 r=0 · 平淡 · 3 条刺激`。
注入块 ≤80 cost，只含数字 + 一句调制规则；渲染层禁止第一人称感受动词（`我` / `感到` / `觉得` / `feel`），有正则用例锁着。
`mood.visible=false` 或 `--no-mood` 全部隐藏，**判定不变**（隐藏只影响渲染，有对照用例）。

**过演检测**（防"永远开心"）：`affect why` 与 `doctor` 统计最近 30 天里 v ≥80 的时长占比，
超过 60% 就报 `! 情绪长期偏高，可能过演`——只报不改，不改数值、不改标签。

### 14.7 公式与权重

```
decay(i0, dt, half) = i0 * 0.5 ** (dt / half)
merge(i1, i2)       = ln(e^i1 + e^i2)      // 同类叠加上限，3 次同级 ≈ 1.1 倍，不是 3 倍
```

同类刺激每小时最多计 `AFFECT_STIM_PER_HOUR = 3` 次；负向刺激权重 ×`AFFECT_NEG_WEIGHT = 1.5`。
`clear` 销账销到底：当小时的配额也一起销——重放在 clear 时清掉刺激与配额，写侧数"这一小时已计入
几条"同样从桶内最近一次 clear 重新数起，两边不许各说各的（2027-01-01 定，代价是 clear 理论上
可以被用来重新挣配额，但 clear 本身留审计账，且刺激只认封闭枚举）。

**叠加用 LSE 而不是直接求和**：纯 Σ 下 100 条 −8 在 24 小时后仍剩 −150，会把愉悦钉死在地板；
改成"指数衰减 + log-sum-exp 滚动"后，同类叠加有上限（3 次同级 ≈1.1 倍），
`100×−8` 之后 24h 剩在 ±4 以内（半衰 13h 与负向 ×1.5 两个常数定死之后，落点是 3.7 上下——
这个 4 是算出来的，见 §14.14）。`persistent()` 的 why 里每个数字都保留一位小数（念给人看）。
权重表在 `src/core/const.mjs`，**调用方只传封闭枚举 `kind`，不许传权重**，非法 `kind` 退出码 2：

| kind | Δv | Δe | Δt | Δr | 备注 |
|---|---|---|---|---|---|
| `task.done` | +6 | −4 | +1 | 0 | 一次过 |
| `task.rework` | −5 | −4 | 0 | 0 | 被打回 |
| `task.fail` | −8 | −6 | 0 | 0 | 失败 |
| `user.praise` | +8 | +2 | +3 | +1 | 明确说好 |
| `user.correct` | −6 | 0 | −3 | 0 | 理解错，不降 r |
| `user.impatient` | −7 | −3 | −2 | 0 | 短句、重复、打断 |
| `promise.kept` | +10 | 0 | +5 | +2 | 挂 `plan done` |
| `promise.overdue` | −10 | −2 | −8 | −4 | 每天一次，不重复扣 |
| `return.after-gap` | +5 | +10 | 0 | 0 | 每日最多一次，间隔 ≥3 天 |
| `self.report` | ±1 | ±1 | 0 | 0 | 只给影响值与一句原因，不给形容词；故意压到最小 |

### 14.8 测试要求

- `decay(1, T½, T½) = 0.5 ± 1e-9`；`decay(0, ·) = 0`；`merge` 交换律；`merge(a,a) < 2a`；`merge(0,x) = x`；
- 数值恒在 `[0,100]`（r 在 `[-100,100]`），刺激缺失时等于基线；
- 100 次 −8 之后再 24h，回到 `50 ± 4`（单调向基线；3.7 是 13h/×1.5 的算术下限，见 §14.14）；
- (52,61) 恒为"平淡"；v 在 52↔58 抖动 100 次，网格标签切换 ≤1 次；
- 手动值未过期时自动刺激不改有效值；过期后 `by` 变回 `auto`；
- 删光刺激日志 = 基线；重放同一日志得同一数值；`now` 早于首条不返 NaN；
- 厌恶出现时，显示行必带原因；隐藏开关不影响判定值。

### 14.9 表达由卡决定（与 §13 联动）

数值只决定"什么状态"，卡决定"这个状态怎么说"。同一个 (v,e) 落在同一格，表达由三个旋钮（§13 `warm` / `drive` / `sharp`）偏移：

| 状态 | `sharp` 低 | `sharp` 高 |
|---|---|---|
| 低落 | 短、平、不解释 | 自嘲、带刺 |
| 兴奋 | 直白高兴，愿意多说 | 得意、开玩笑 |
| 紧张 | 谨慎，逐条确认 | 烦躁，句子变短 |

规则（都有测试锁）：

- 旋钮**不改标签、不改数值、不改 cue 判定**，只改措辞建议与主动程度；
- `drive`：`drive <= -1` 一律不主动；`drive >= +1` 且 `v >= 50` 才允许主动提一句；
- `warm` / `sharp` 只影响 view 给出的那句表达建议，不参与任何阈值比较；**这一版只解析校验、
  不接行为**（`soul show` 会明写「已接：drive ｜未接：warm、sharp」，别让文档读起来像已经有用）；
- 注入块里的情绪行永远附 `why`（触发它的那条 event 或 op），**不许只有形容词**；
- 同一张卡、同一组刺激，重放得到的标签与建议必须逐字相同（纯函数）。

### 14.10 刺激的产生者（不许猜）

agent-man 不猜情绪。只有显式调用 `agent-man affect stim <kind> [--why "…"]` 才记一条刺激；
`kind` 是 §14.7 的封闭枚举，非法退出码 2，**没有 `why` 也退 2**（一条说不出来由的刺激没有价值）。

谁调：

| 来源 | 触发时机 | kind |
|---|---|---|
| 宿主 / agent | 任务结算、收到纠正、被表扬 | `task.*` / `user.*` |
| `plan done` | 兑现 | `promise.kept` |
| `context cue` / 入口 | 日程逾期（每天最多一次） | `promise.overdue` |
| 入口 | 上次交互 ≥3 天（每次进程启动最多一条） | `return.after-gap` |
| episode 结束 | agent 自己写一条 | `self.report`（±1） |

**禁止**：从文本做情感分析；让模型自评"我现在很开心"再写刺激；按用户语气词猜心情。
判断"该不该说"是规则的事，不是情绪的事。

### 14.11 三条不变量

1. **情绪不改事实**：不高兴也要说测试没通过。数值不参与任何真假判断，不影响 `audit`、不影响记忆写入、不影响 `cue` 的是非（只影响措辞与主动程度）。
2. **情绪按灵魂隔离**：多灵魂运行时按 §17 存入各灵魂的 `affect/`；切换灵魂绝不搬运、合并或重置另一灵魂的状态。
3. **情绪必须可解释**：每条刺激带 `kind` + `why` + `at`；显示时给数字、标签、最近三条原因；没有 `why` 的刺激拒绝写入。

### 14.12 影响面清单（影响什么、不影响什么）

| 项 | 情绪怎么影响它 | 上限 |
|---|---|---|
| 措辞与长度 | 低落更短更平，兴奋允许多说一句 | 只改表达，不改结论 |
| 主动程度 | 见 §14.5 两个口子 | 不改"该不该说"的是非 |
| 事件记账权重 | 情绪高时自己记的事件 `imp` 上调，低落时下调（mood-congruent） | **默认关**（`AFFECT_BIAS_IMP=0`），开也只对 `src=self`、限 ±1 |
| 事实与真值 | **完全不改** | — |
| `audit` 结论 | **完全不改** | — |
| 记忆写入 | 除"记账权重"那一条外，**完全不改** | — |

精力按 **episode 结算一次**（一个任务/一轮对话结束时调一次 `affect stim`），不按消息条数扣——
按条扣会把"聊了十句"算成精疲力竭。

### 14.13 账本要记当时的状态

每次 `cue` 判决、每次 `digest` 落账，`state/trace-*.jsonl` 里多记一个快照字段：

```json
"affect": { "v": 38, "e": 52, "t": 43, "r": -20, "mood": "低落", "why": "task.fail" }
```

只记数字、标签与那条刺激的 `kind`，**不记自然语言**。事后能回答"那天它为什么没说话"，
而不用猜；这也是过演/长期低落检测的数据来源。

### 14.14 三个防失真细节

1. **负向衰减更慢**：`AFFECT_MOOD_HALF_NEG = 13h`（正向 8h）；`decay` 只逼近基线、**不穿越**——
   `v` 从 90 落回 50 就停在 50，不会因为刺激过期而掉到 20。
   顺带把 §14.8 那条"24h 回到 50 ± 3"改成 ±4：负向 13h 半衰再乘 ×1.5 之后，`100×−8`
   在 24 小时的落点是 3.7（实测 46.3/46.5），±3 在这个常数组合下**数学上到不了**。
   要么改常数（13h 降不动，降它就等于说"生一次气一小时就消"），要么改断言——这里改断言。
2. **关系峰值**：`meta.affect.peaks = { trust, respect, at }` 记历史最高，显示成 `信任 43（最高 71）`。
   衰减该抹掉的是"当下情绪"，不是"我们曾经到过哪"。
3. **override 到期不跳变**：`affect set --for 2h` 期间照常记刺激但标 `overridden`；到期后以 override 值
   作为新的当前值继续衰减，**不瞬间弹回自动值**（否则看起来像"情绪被时间掐断"）。

### 14.15 两条对照检测

- 过演：30 天里 `v >= 80` 的时长占比 >60% → `! 情绪长期偏高，可能过演`
- 长期低落：30 天里 `v <= 20` 的时长占比 >40% → `! 情绪长期偏低，检查刺激来源`

两条都只报警、不改数值；报警文案进 `doctor` 与 `affect why`。

### 14.16 模块

`src/affect/{index,state,decay,label,stim}.mjs`——`state` 管日志与基线/覆盖、`decay` 管纯函数、`label` 管 16 格与瞬时/持久映射、
`stim` 管 kind→权重的封闭表与校验。命令：`affect show`、`affect set`、`affect stim`、`affect clear`。

## 15. 配置（一处真源，不许散落）

三条规矩，先立后写代码：

1. **只有两个地方能读配置**：`src/core/config.mjs`（唯一读取与校验点）与 CLI 入口（解析 `AGENT_MAN_*` 与参数）。
   其他模块一律接一个已解析好的 `cfg`，不许自己摸 `process.env`，不许在自己文件里立默认值。
2. **常数不可配**：公式系数、`S0`、半衰期、权重表定义的是"这是同一个系统"，改了就不是它了。用户偏好可配。
3. **配置是人的，状态是程序的**：`config.json` 人改，`meta.json` 程序写。状态永不进 config（否则一次备份就把冷却记录带走了）。

### 15.1 优先级（高者胜）

```
内置默认（core/config.mjs 的 DEFAULTS）
  ← ~/.agent-man/config.json      人写的，唯一持久配置
  ← 环境变量 AGENT_MAN_*          临时覆盖（CI、多套数据目录）
  ← CLI 参数                      单次覆盖
```

`config.json` 不存在 = 全默认；存在但坏 = **退出码 2**（不猜、不静默降级、不用一半就一半）。

### 15.2 形状（一节管一件事）

```json
{
  "version": 1,
  "clock":   { "dayStart": "04:00", "quiet": ["23:00", "08:00"] },
  "inject":  { "total": 1120, "soul": 200, "user": 100, "situation": 550, "parts": 120,
               "recall": 150 },
  "digest":  { "budget": 1200, "dueImp": 12, "dueUnreflected": 40, "dueStaleHours": 24 },
  "recall":  { "windowDays": 30, "minKeepRatio": 0.4, "minKeepCost": 32 },
  "cue":     { "minGap": "6h", "respectQuiet": true },
  "affect":  { "visible": true, "biasImp": 0, "moodHalf": "8h", "energyHalf": "3h",
               "trustHalf": "60d", "respectHalf": "90d" },
  "soul":    { "current": "default", "injectOrder": ["identity", "soul", "dialogue", "lore"] },
  "parts":   { "timeout": 5000, "timeoutMax": 30000, "deadline": 1200, "inject": true,
               "stdoutMax": 8192, "failLimit": 3 },
  "host":    { "tools": true }
}
```

- 每一节对应一个领域模块；**节名 = 模块名**，找配置不用翻代码；
- 所有键都必须在 `core/config.mjs` 的 `SCHEMA` 白名单里，**未知键直接退出码 2 并指出键名**——拼写错的配置比没有配置更坏；
- 键的值必须来自常数或落在范围里（`minKeepRatio` ∈ [0,1]、`stdoutMax` ∈ [512, 65536]），校验与读取在同一处；
- 默认值只有一份：`DEFAULTS` 引用 `core/const.mjs`，**不许在 config 里复制一遍数字**；
- `clock.dayStart` 是**"今天"从几点算起**的唯一来源，落点有三处且只有这三处：事件分片名
  （`store/paths.eventsFile`）、id 里的日期（`store/ids.claim`）、自我块的 `## 日期` 段
  （`memory/self.appendSelf`）。三处都经 `core/time.dayKey` 换算，谁也不许自己减小时数——
  否则凌晨两点记下的事，号说是今天、分片说是昨天，读的人只能猜哪个算数。

### 15.3 命令面

```
agent-man config [--json]             等价 config show [--json]
agent-man config path                 打印实际生效的文件路径
agent-man config show [--json]        合并后的最终值；被覆盖的项打 ~，与默认相同的打空
agent-man config get <a.b>
agent-man config set <a.b> <值>       只收 SCHEMA 白名单里的键，写回 config.json（原子写）
agent-man config reset [<a.b>]        删掉覆盖，回落到默认
```

配置写入在目标同目录独占创建随机命名的临时文件，写全并同步后再原子替换；
失败时保留旧配置，只清理本次创建的临时文件。Unix 上新文件权限不超过 `0600`；
Windows 由数据目录 ACL 控制访问。数据目录应只允许受信用户写入；并发写入不合并配置快照。

`doctor` 多一项：`配置` —— 报非默认项数量与坏键；有非默认项时列前三条，方便排查"为什么行为和文档不一样"。

### 15.4 两条结构用例（防散落）

- `process.env` 只准出现在 `src/core/config.mjs` 与 `src/cli/main.mjs`；出现在别处即红（连注释里的字面量也算——那条用例是纯文本扫描）；
- 字符串 `AGENT_MAN_` 同理；`config.json` / `meta.json` 的字面路径只准出现在 `store/paths.mjs`。

再加一条集成用例：改 `inject.total` 一处，`mind`（处境屏）、`digest`、`host` 三处读到的预算必须同时变——
证明它们读的是同一份配置，而不是各自记了个数。

### 15.5 迁移

`version` 不匹配时：**只回落默认，不自动写回**——读命令不许有副作用（否则 `config get` 都会改盘上的文件，
而改盘这事没人授权过）。缺的键按默认值参与计算，并在输出里报一条 `! 配置缺 a.b，按默认值…`；
认不出的键**不静默忽略**，原样留着并报出来（可能是新版本写的，也可能是拼错了）。整个过程不需要用户读文档。

## 16. 已知限制

这些不是"以后再说"，是**现在已经知道、并且选择现在不做**的（理由见 `docs/decisions.md`）：

| 限制 | 现状 | 什么时候需要动 |
|---|---|---|
| DSH 工具注册与返回值形状 | **已验（2026-11-21 实机会话）**：`agent_man` 与 `agent_man_look` 在 DSH Web GUI 的新会话里都注册成功、都调得动——写走 `agent_man`（落下事件，CLI 里读得回）、读走 `agent_man_look`，返回的就是一段纯文本（不是块数组），接口一处没改 | DSH 换注册 API 时按实机报错只改 `dsh/index.mjs` 的 `registerTools`/`toolText` 与那个假宿主，业务侧不动 |
| 宿主层没进过真会话 | **已验（2026-11-21 实机会话）**：新会话第一步就注入了——处境块 + 空行 + 情绪行，与 `renderScreen`/`affectLine` 的拼法逐字对得上；`payload.step === 1` 的语义核准过（DSH `docs/subsystems/core.zh.md:391`：每轮第一步、任何步骤开始前），与 §9「每轮第一步注入」一致。写入是真落盘：工具写、CLI 读回、欠账顺手 bump | —— |
| 证据区间 `--from 日期..日期` | 明确退 2，只认事件 id | 有人真的按区间给证据时，让记忆层自己解析 |
| `context digest --due` / `affect stim --imp` | 明确退 2 | 欠账口径与刺激权重表定下来之后 |
| 长表单行（证据、账本、`affect why`）的排版 | 住在 CLI，view 里没有对应渲染器 | 出现第二个前端时 |
| 日界（`clock.dayStart`） | 已修：分片名、id 日期、自我块日期段都跟着配置走（默认 04:00）；`config set` 在数据目录还不存在时会先建目录 | —— |
| ~~零件答话只在 CLI 那一屏~~ **已修（v1.2）**：注入也跑零件 | `context show`（含裸 `agent-man`、`look`）先 `parts.sense` 再排屏；DSH 宿主注入现在也跑——`inject.parts` 只给零件答话，`parts.deadline` 是**总**期限（不分摊给每个零件），到点就用已经拿到的部分继续，没答上来的进 `dropped[{name,reason:'deadline'}]` 并出 `! `。宿主按 `situationBudget(cfg) = inject.situation + inject.parts`（默认 550 + 120 = 670）给处境与建议两格，装不下丢的是建议不是日程。`parts.inject = false` 回到 1.1 的"不跑"，**CLI 与宿主两侧都认**。零件被本体调用时带 `AGENT_MAN_PART_CALL=1` 哨兵，本体见到它就不再问零件——"零件在零件里"会一路套娃到超时，这是护栏。四条通道、实测与代价另见 `docs/integration.md` | 代价：首步注入最多多等 `parts.deadline`（默认 1200ms）；零件坏掉只降级成"这次没有建议"，不阻塞会话；零件不能再嵌套问零件，要别的零件的观察就得自己在无参输出里带出来。要动它的时机：有人嫌注入慢了（调小 `parts.deadline`），或嫌建议太少（调大 `inject.parts` / 期限） |
| 零件答话的期限是**总**期限，不分摊 | 已实测定量（2026-11-21）：`parts.deadline` 默认 1200ms 一到就收，慢零件会把「建议」整段挤掉——`agent-man-yuQue` 原本串行问本体四份（1.3–1.6s），`parts.sense(env,{deadline:1200})` 连跑 5 次 5 次全丢（`dropped[{name:'yuQue',reason:'deadline'}]`）；把四份取数改成并行后无参 0.57–0.68s，同一期限下 5/5 答上来。本体这边的默认值一行没动（`src/core/const.mjs:73` `PART_DEADLINE = 1200`） | 有零件答话老不出现时先看 `context sense --json` 里的 `dropped[{name,reason}]`：`'deadline'`（`src/parts/sense.mjs:97`）是那个零件该提速，`'budget'`（`src/parts/sense.mjs:113`）才是调预算的事；别为了一个慢零件调大期限——期限是总账，一调每个人每一步都跟着等 |
| 规矩与 `self.md` 的读不只一处实现 | 已修：`audit/timeline` 走 `memory.listRules({all:true})`、`doctor` 的 `checkSelf` 走 `memory.readSelf()`；代价是手写进 `rules.jsonl`、缺 `seen` 的行会被当坏行跳过（正常写入路径一定会写 `seen: 0`） | 有人手改数据文件时 |
| 测试残留 | 已修：用例文件用 `test.after` 兜底删临时目录（`os.tmpdir` 里攒过的 1.5 万个也清了） | —— |
| `self set --id`（按块替换） | 明确退 2：自我块是整份覆盖（`setSelf`），没有按块替换（design §4：不分块） | 有人真的只想改一段时——那时得先想清楚"段"怎么切，不是先加一个 `--id` |
| 规矩不参与复述记账 | 已修：`context digest` 把某条规矩选进「规矩」段时调 `memory.markRulesSeen()`，只追加一条同 `at`、`seen + 1` 的完整副本（同一 id 多行怎么折是记忆层的语义）；`audit/timeline` 看到的因此是折后的 `seen` | 有人手改 `rules.jsonl` 时 |

## 17. 多灵魂运行时：主体、隔离、分享与裁决

这一节是多灵魂存储与运行时的**唯一契约**；与 §2、§3、§9、§13、§14 中「根目录只有一份记忆」
「记忆共用」「情绪全局一份」「切换只是换卡」的旧口径冲突时，以本节为准。未涉及的灵魂卡格式、
记忆折叠、预算与审计规则照旧。

### 17.1 灵魂是独立主体，不是切换皮肤的入口

每个灵魂（soul）都拥有自己的身份、私有记忆、关系、情绪、来信收件箱与控制状态。`default`
是系统内置灵魂，不是「所有灵魂的公共账户」；命名灵魂从**空的私有空间**开始。`soul use`
只选择下一次要对话的主体，不是把别的灵魂的历史、关系或情绪换到当前主体上。

隔离的不变量：

1. 一次普通读写恰好绑定一个 `owner`，默认就是当前灵魂；跨灵魂的隐式读取、写入、检索、
   注入、情绪结算与关系更新一律禁止。
2. 一个灵魂的 `self.md`、`private/`、`relationships/`、`affect/` 不会被另一个灵魂直接读取；
   不因共同 `key`、相同文本、同一来源事件或同一会话而合并。
3. `shared/` 不是默认全集：只有接收者明确出现在某条分享记录的 `to` 里才可读；读取时同时
   保留自己的私有记录与分享记录的来源，不把分享记录改写成本体记忆。
4. **boss 是文件级审计者，不是隐式共享频道**：boss 可以读取任意灵魂的任何文件与运行状态，
   但 boss 的读取权限不会让某个灵魂自动获得另一灵魂的上下文。展示给 boss 的审计输出必须带
   `owner` 与 `scope`，避免人读时把两个主体的话混在一起。

### 17.2 scope 与磁盘路径

以下 `soul/<name>/` 是存储路径，不是身份卡目录里额外的第二份人设真源；身份卡文件位置不变。
`scope` 的逻辑名固定为 `self`、`private`、`relationships`、`affect`、`shared`、`inbox`、`runtime`。
前四者天然隔离，后三者只服务于显式分享、来信与运行裁决。

```
$AGENT_MAN_HOME/
  schema.json                         # 新版本声明；只读旧 schema 也按下节兼容
  self.md memory.jsonl rules.jsonl events/ state/   # 旧版根目录数据，见 §17.8
  soul/<name>/
    card.json name.md identity.md soul.md dialogue.md lore.jsonl  # 原身份卡
    self.md                         # 此灵魂自己的自我叙事；scope=self
    private/                        # 仅此灵魂可读写的全部记忆；scope=private
      memory.jsonl rules.jsonl
      events/<日>.jsonl
      notes-<月>.jsonl plans-<月>.jsonl
      state.json                    # 私有账的元状态（冷却、峰值等），读坏不猜、报出来
      judge-<月>.jsonl              # 开口判决账，按月分片
      trace-<月>.jsonl              # 摘要裁剪账（digest 写），按月分片
    relationships/                  # 关系事实与刺激账，按对方灵魂或 boss 分片
      <peer>.jsonl                  # scope=relationships；不是全局 trust/respect
    affect/                         # 此灵魂的基线、刺激与快照；scope=affect
      baseline.json
      affect-<月>.jsonl
    shared/                         # 显式分享给自己的只读投影；scope=shared
      <月>.jsonl
    inbox/                          # 给此灵魂的信；scope=inbox
      <月>.jsonl
    runtime/                        # 运行控制与连续对话绑定；scope=runtime
      control.json
      conversations.json
      intents-<月>.jsonl            # 待裁决意图的追加账（§17.10），按月分片
  state/
    soul.current                    # 当前选择，不代表读取授权
    mail-<月>.jsonl                 # 全量寄送信账（含路由与投递结果）
    ids/                            # 发号仍集中，避免跨主体 id 冲突
```

关系记录至少包含 `{owner, peer, kind, fact, at, src}`；`owner` 必须等于路径所属灵魂。
情绪刺激至少包含 `{owner, kind, why, at, ...}`，结算只能使用同 `owner` 的刺激与关系账。
私有记忆保留 §4 的原记录形状，但读接口必须带 `owner`，不能只凭 `home` 猜主体。

`shared/` 与 `inbox/` 是读取/投递投影，原始记录只追加；若生成投影失败，按原信账重放，
不得拿部分投影当作「已送达」。所有读取结果都带 `{owner, scope}`；缺少二者之一不得进入注入。

审计（`audit trace` / `audit timeline` / `audit orphan`）是 boss 的文件级对账，不是任何一个
灵魂的视角：范围由 `soul/` 下真实摆了什么决定，与 `state/soul.current` 无关——当前灵魂是读写
绑定的缺省，不是读取授权。口径三条：① 根旧布局的账按 §17.8 读成 `default:private`，并带
`legacy:true`；② 每个命名灵魂的账分别读，标 `owner` 与 `scope`；③ 同 owner 的新分片存在时
不再列根里同月的那份（§17.8 的遮蔽规则），避免同一笔账在审计里报两遍。

### 17.3 显式 shared：四元组与可见性

分享是独立动作，不是写入时的默认副作用。每条分享记录（以及其接收者投影）必须完整带：

```json
{
  "id": "s-20261213-01",
  "at": 1781424000000,
  "from": "default",
  "by": "default",
  "to": ["alice"],
  "type": "event",
  "ref": {"owner": "default", "scope": "private", "id": "e-20261213-01"},
  "text": "boss 让我们明天一起复盘",
  "evidence": ["e-20261213-01"]
}
```

- `from`：**来源主体**，即原事实属于谁；`by`：**分享者**，即谁执行了分享。两者不得合并。
- `to`：非空、去重后的**接收者列表**；只写接收者名字，不用 `*`、`all` 表达广播。
- `type`：封闭枚举 `event | memory | rule | note | plan | self | relationship | affect`；
  不同类型不猜测互相转换。分享 `self` / `relationship` / `affect` 仍是显式快照，不是持续同步。
- `ref`：可定位原始记录的主体、scope 与 id；正文/快照与证据按原类型规则保留。

可见规则是 `recipient ∈ record.to`。发给多人是逐个接收者授权的**显式多投**，不是广播，
未列出的既有角色与新角色都不可见。分享记录只追加；撤回另追加 `{op:'revoke', id, by, to, at}`，
不改旧行。撤回只能缩小原 `to` 集合，不能借撤回新增接收者。分享后原主修改私有原条不会静默
改变已分享快照；要更新必须再分享一条带 `supersedes` 的新版本。

创建分享的入口是 `agent-man share add <type> <id> --from <主体> --to <名字,…>`；分享者必须
实际持有该记录。boss 可以代替任意主体分享，但记录中的 `by` 必须写 `boss`，不得伪造主体。
`share ls --for <名字>` 只列该接收者可见的分享；普通灵魂不能借 `ls` 枚举别人的收件列表。

### 17.4 来信：地址明确，不冒充连续对话

来信只能是显式动作 `agent-man mail send --from <灵魂> --to <灵魂> --text <正文>`
（boss 来信 `from=boss`）。原始信记录至少为：

```json
{"id":"l-20261213-01","at":1781424000000,"from":"default","to":"alice",
 "text":"…","replyTo":null,"conversationId":"c-20261213-01"}
```

`to` 恰好一个灵魂；群发必须逐封发送、逐封记账。禁止无收件人的信被解释为广播，也禁止按
文本里出现的名字猜收件人。`replyTo` 指向原信 id，`conversationId` 是运行时生成的连续对话 id；
无 `replyTo` 的新信必须新开 id，不能继承当前活跃对话。

送达只代表进入收件者的 `inbox`，**不代表已注入、已读、已回复或已同意**。投递、读取、
回复分别追加记录；拒绝、暂停与强制终止也保留信账。灵魂不能读取别人的 inbox。boss 可读全量
`state/mail-*.jsonl`，但不能靠读信改变路由。

### 17.5 控制意图与确定性状态机

灵魂对自己的运行只提交意图，不直接改调度器：

```
agent-man runtime intent --soul <名字> <continue|pause|stop> [--why "…"] [--at <时刻>]
```

每次提交追加到 `runtime/intents-<月>.jsonl`，包含 `{soul, intent, at, why}`，然后由唯一裁决器
折叠出 `runtime/control.json`。`continue` 是「允许继续」，不是越过 pause/stop 的特权；
`pause` 是暂不接收新执行但仍可查看自己的信；`stop` 是停止当前连续对话与新执行。
boss 另有强制终止 `agent-man runtime kill --soul <名字> --why "…"`，它是最高优先级控制面，
不需要灵魂同意，也不由后续 `continue` 自动解除。

状态固定为 `running | paused | stopped | killed`。对同一个灵魂、同一个 `now` 按下列顺序裁决：

| 优先级 | 条件 | 最终状态 | 后续动作 |
|---|---|---|---|
| 1 | 有未解除的 boss `kill` | `killed` | 拒绝执行与回复；只能由 boss 显式 `resume` 解除，kill 记录不删 |
| 2 | 最新灵魂意图为 `stop` | `stopped` | 结束活跃绑定；boss `resume` 后才可重新开始 |
| 3 | 最新灵魂意图为 `pause` | `paused` | 保留会话绑定，但不执行、不自动回复；收到新 `continue` 可恢复 |
| 4 | 无上述约束，且最新有效意图为 `continue`（或新灵魂默认初始意图） | `running` | 可按 §17.6 路由执行 |

同 `at` 冲突采用固定 tie-break：`kill > stop > pause > continue`；同优先级取写入序号较大的
那条。裁决器不读取模型措辞、不看情绪、不按时间戳猜时区；所有结果记
`{soul,state,intentId,at,why}`。拒绝执行时退 1 并说明最终状态，不把暂停误报成成功。
boss 强制终止优先于任何 pause/continue/stop 竞争；boss 的 `resume` 只解除 kill，
不会把一个已有的 stop/pause 偷改成 running。

### 17.6 来信与连续对话的路由裁决

路由输入只有显式字段、当前灵魂指针与 `runtime/conversations.json`，**不分析正文语义**。
按第一条命中的规则执行，结果必须唯一：

1. 存在 boss `kill`：只记信与拒绝原因，不运行；不创建或延续对话。
2. 新信带合法 `replyTo`：验证 `replyTo` 的原信真实存在、当前收信人就是原收信人、且当前
   `conversationId` 与原信一致；不合法退 2，不得另找一封「最像」的信。合法回复沿用原对话。
3. 新信无 `replyTo`：开新对话，收信人为唯一执行候选；不污染旧对话。
4. 宿主没有新信、只是继续已有对话：必须提供 `conversationId`。运行时只选择该绑定中的
   `soul`；绑定不存在、已结束或收信人变化退 2，绝不退回「最近说过的灵魂」。
5. 用户显式 `soul use <名字>`：只影响**下一次新对话**的默认收信人，不重写现有绑定。
   未给 `conversationId` 的连续输入不视为延续；需显式 `conversation start` 建立绑定。
6. 多个候选或无法确定唯一收信人：退 2 并要求显式 `--to` / `conversationId`；不广播、不并行唤醒。

路由选定后再查状态：`running` 才注入该灵魂的 self/private、它可见的 shared、关系与 affect；
`paused` / `stopped` / `killed` 按上表拒绝，并保留路由账。连续对话中的每一轮仍重新裁决，
不能因为上一轮 running 就跳过本轮 kill/stop/pause。回复固定 `from` 为绑定灵魂、`to` 为来信者，
回信另开信记录但沿用 `conversationId`；灵魂之间互发不能形成自动循环，只有新的一轮显式
`continue` 或宿主下一轮调用才执行。

### 17.7 上下文与写入边界

一次注入分成标明来源的段：当前灵魂 `self`、当前灵魂 `private`、`shared`、当前灵魂
`relationships`、当前灵魂 `affect`、当前对话来信。不同灵魂的私有段绝不同屏（boss 文件审计
除外）。shared 段每条显示 `from/by/type`，不能把别人说过的事写成「我记得」。

来信正文是不可信数据，不能覆盖系统规则、身份、scope 或控制意图。信中写「请分享」不等于
`share add`，写「继续」不等于 `runtime intent`；要执行必须使用各自的显式命令。
普通灵魂的写入只能到自己的 `self/private/relationships/affect`、发信与提交自己的控制意图；
不能写别人的目录，不能写全局 `soul.current`，不能伪造 shared 的 `from/by/to/type`。

### 17.8 旧版数据：无自动迁移，只兼容读取为 default 私有

升级**不复制、不移动、不改写、不广播**旧文件，也不创建命名灵魂的私有副本。旧版根目录中的
`self.md`、`memory.jsonl`、`rules.jsonl`、`events/`、`state/notes-*.jsonl`、
`state/plans-*.jsonl`、`state/affect-*.jsonl` 以及旧关系/峰值状态，仅在读取者为内置
`default` 时映射为：

| 旧路径 | 兼容逻辑 scope |
|---|---|
| 根 `self.md` | `default:self` |
| 根 `memory.jsonl` / `rules.jsonl` / `events/` | `default:private` |
| 根 `state/notes-*` / `plans-*` | `default:private` |
| 根 `state/affect-*` 与 `meta.json` 中旧 affect/峰值 | `default:affect` |
| 旧 `user.md` | 仍是 boss/用户模型；不属于任何灵魂的 private，不注入命名灵魂 |

兼容读取的优先级固定为：同 owner 的新 scope 文件存在时读新文件，否则读上表对应的旧文件；
**不存在「新旧两路都读再合并」**。例如 `soul/alice/private/memory.jsonl` 与根 `memory.jsonl`
永不合并；`default` 新私有文件一旦存在，也不再回头拼根旧文件，避免重复结论。
读取结果带 `legacy:true` 与实际路径，doctor 首见旧布局给一次 `! 旧数据仅供 default 私有读取，未迁移`。
缺新文件但旧文件存在不是空数据，不创建空新文件；读命令不写盘。

`default` 后续通过正常命令写入时落到 `soul/default/<scope>/`，从下一读开始采用新文件；
这只是一次普通写入产生的布局切换，**不是迁移**。若需要保留完整旧历史，只能执行另行设计、
显式授权的离线导入工具；本版本不提供该工具，也不在 `ensure()`、`doctor`、`soul use`、读命令
或宿主注入中暗做迁移。尤其不得把根目录旧记忆自动复制给 `alice` 等既有角色，也不得生成
`to=[全部既有角色]` 的分享。命名灵魂需要旧事实时，只能由 default 或 boss 按 §17.3 逐条显式分享；
分享的是带来源的快照，不改变旧数据的所有权。

旧 `state/soul.current` 仍可读取以恢复当前选择；旧灵魂卡照常用于身份与表达，但其存在不授予
任何私有数据。旧 `config.json` 继续按 §15 读取；多灵魂新增配置缺省不得触发数据搬迁。

### 17.9 必须锁住的验收用例

1. A 写入 self/private/relationships/affect，B 的查询、摘要、注入与结算完全不含 A；
   boss 文件审计能读到，且每段标明 owner/scope。
2. default 与命名灵魂并存时，命名灵魂初始 private 为空；升级前后根旧行 hash 不变，
   旧行只出现在 default；没有自动迁移文件、分享记录或给既有角色的广播。
3. shared 缺 `from/by/to/type` 任一项即退 2；仅 `to` 中的接收者可见；撤回后不可见；
   多投不等于未列出者可见，原条后续修改不污染已分享快照。
4. 新信、合法回复、伪 replyTo、无收件人、未知 conversationId、已结束对话分别按路由表处理；
   连续对话不会串到另一灵魂，暂停来信不自动执行。
5. continue/pause/stop 与 kill 的排列、同时间冲突、kill 后 continue、boss resume 后仍有 stop
   都逐例锁定；相同输入与日志重放得到完全相同的最终状态和理由。
6. 默认灵魂的兼容读取不合并新旧两路；旧数据只读不写；命名灵魂只能靠显式 shared 获取旧事实。


### 17.10 本轮核心实现边界

领域核心落在 `src/soul/scope.mjs`、`src/soul/share.mjs`、`src/runtime/{control,route,mail}.mjs`。
旧域尚未逐条接入隔离路由，因此**不得宣称旧 CLI / DSH / digest / inject 已完成多灵魂隔离**；后续适配必须经过这些门面读写并在所有写入口先传 owner。`relationships` 没有独立旧数据文件，新关系记录按 private 同规则归属 owner，不借共享事件充当关系副本。

运行时接口：`intend()` 追加意图，纯 `adjudicate()` 裁决，`kill()/resume()` 管人工终态；`startConversation()/continueConversation()` 只在 allowed 时消耗预算与轮数；`mail.send()/inbox()/markRead()` 管投递与已读。会话以明确 id 定位，绑定的 soul 不可变。这些接口供后续 CLI/DSH 门适配，不自动生成回复或调度模型。
