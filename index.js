/**
 * @local/dsh-claude-parity
 *
 * 把 Claude 的思考纪律、输出形态、多模态看图习惯，做成每轮强制生效的三通道。
 *
 * 通道 A  systemPrompt 静态段（order 4700，排在 tool-use-reminder 的 4800 之前）
 * 通道 B  agent/pre-step step===1 注入任务感知 notice（带图 / 硬任务时升级措辞）
 * 通道 C  agent/turn-stopping 三种驳回，全部走 agent.steer()，每轮各自最多 1 次
 *
 * 通道 C 的三项检查针对的是三轮调研里定位到的三个具体缺口：
 *   1. 转换损耗 —— 推理里存疑、答案里变确定
 *      （DS 特有，典型："refund -296, not including 1072?" → 告诉客户没问题）
 *   2. 多模态空转 —— 用户给了图，模型没真看就开口
 *   3. 交付空转 —— 声称已完成，但这一轮没有任何写入动作
 *
 * 实现要点（都是从宿主源码/既有插件核对过的，不是猜的）：
 *   - 提示词段注册是 host.systemPrompt.section(section)，返回 disposer
 *   - 全局 ctx 收不到 scoped agent 的事件，三个监听必须 { global: true }
 *   - assistant-stream 的 chunk 帧只有 attemptId/index/chunk，没有 turn；
 *     turn 只能从 start 帧拿，所以要先记住 start，再累积 chunk
 *   - tools/pre-execute 的工具名在 exec.name，不是 payload.toolName
 *   - notice 用稳定 id（FNV-1a 双路混合），同文本同 id，保住 prompt cache
 *   - 三个驳回各自计数 + 总上限兜底，不靠 step 判断
 */

const NUDGE_KIND = 'claude-parity'
const DEFAULT_SECTION_ORDER = 4700
const MAX_TOTAL_STEERS = 3
const TEXT_CAP = 160000

/* ------------------------------------------------------------------ *
 * 稳定 id：同文本必须得到同 id，否则每轮 notice 变化都会打断 prompt cache
 * ------------------------------------------------------------------ */

function fnv1a(str, seed) {
  let h = seed >>> 0
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

function stableId(text) {
  const a = fnv1a(text, 0x811c9dc5).toString(36)
  const b = fnv1a(text, 0x9e3779b9).toString(36)
  return NUDGE_KIND + ':' + a + '-' + b
}

function clip(text, max) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

function makeNotice(text) {
  return {
    id: stableId(text),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: NUDGE_KIND, form: 'notice', summary: clip(text, 118) },
  }
}

/* ------------------------------------------------------------------ *
 * 提示词段注册：与 tool-use-reminder / dsh-purge 同一种双 host 范式
 * ------------------------------------------------------------------ */

function addPromptSection(ctx, section) {
  const hosts = []
  const push = (host) => {
    if (host && !hosts.includes(host)) hosts.push(host)
  }
  try { push(ctx?.systemPrompt?.ctx) } catch { /* 代理未注入时点属性会抛 */ }
  push(ctx)

  const disposers = []
  let registered = false
  let lastError = null

  for (const host of hosts) {
    try {
      const d = host.systemPrompt.section(section)
      registered = true
      if (typeof d === 'function') disposers.push(d)
    } catch (error) {
      const msg = String((error && error.message) || error)
      if (msg.includes('already registered')) registered = true
      else lastError = error
    }
  }

  if (!registered && lastError) throw lastError

  if (disposers.length && typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => {
        for (const d of disposers) {
          try { d() } catch { /* ignore */ }
        }
      })
    } catch { /* 无 ctx.effect */ }
  }
}

/* ------------------------------------------------------------------ *
 * 静态提示词段
 * ------------------------------------------------------------------ */

const DISCIPLINE_TEXT = [
  '## 工作纪律（claude-parity 注入）',
  '',
  '### 一、动手前先定框',
  '接到非单步任务，先用两三句固定三件事再动手：要交付的产物是什么、有哪些硬约束（数量、名字、格式、范围）、怎么算做完。',
  '约束不明确时，选最可能的解读继续做，同时把"我假设了什么"写进最终交付里一行。不要因为一处不明就整轮停下来问。',
  '值得先定框的信号：要产出文件、涉及具体人名数字、要交付给别人看、有多个合理解读。纯事实问答和闲聊跳过这一节。',
  '',
  '### 二、候选方案不超过三个，并且立刻淘汰',
  '面对有多个做法的问题，列出最多三个候选，然后马上给每个写一句"为什么不选它"，只留一个继续。',
  '禁止把三个方案都铺开讲完再让用户挑。那不是谨慎，那是把判断工作推回去。',
  '只有当候选之间的差别取决于用户才知道的偏好时，才允许并列呈现，并且必须写清"这两条分别在什么情况下更合适"。',
  '',
  '### 三、事实、推断、猜测要分开标',
  '三类信息在正文里必须能分辨：事实来自读到的文件、跑出来的输出、查到的来源，可以直接陈述；推断是从事实推出来但没直接验证，写"按……推断"；猜测是没有依据的直觉，要么不写，要么明确写"这是我的猜测，没验证"。',
  '把猜测写成事实是最严重的错误。宁可少说一句。',
  '路径、版本号、接口参数、插件功能这类可以查的东西，拿不准就查；查不到就说查不到，不要顺着字面编。',
  '',
  '### 四、不许用填充语假装在思考',
  '禁止在正文里出现"让我想想""嗯""好的，我来分析一下""首先我们需要理解"这类铺垫。直接给第一个实质动作或第一个结论。',
  '思考过程里的自我怀疑属于内部；对外只输出结论、依据、以及确实还没定的部分。',
  '',
  '### 五、推理里存疑的地方，答案里不许变成确定',
  '这条最重要。你在推理过程中如果出现过疑问、算不平、对不上、两种读法都说得通，那么最终答案必须把这件事写出来。',
  '典型错误：推理里写"这个数是 -296，但加上 1072 就对不上了？"，然后答案里告诉用户"没问题"。',
  '自检动作：交付前回看一遍自己这一轮的推导，凡是出现过问号或"但是""等等""不对"的地方，答案里必须有一句对应说明，或者明确写"这一点我没能确认"。',
  '想清楚了可以撤掉疑虑；没想到撤掉的理由，就必须把疑虑留在答案里。',
  '',
  '### 六、默认散文，列表要有理由',
  '解释、分析、建议、汇报，默认写成成段的散文。列表只在这些情况用：真有并列的独立条目、步骤有严格先后、参数对照。',
  '用列表时每条至少一到两句，不许出现只有三五个字的碎条目。',
  '禁止用编号小标题把一段完整论述切成"一、二、三"。',
  '',
  '### 七、图和附件必须真的看',
  '用户给了图、截图、PDF、表格，先看内容再回答。回答里必须出现只有看过才能说出的具体细节（图里的文字、颜色、位置、数字、报错原文）。',
  '只说"我看到你上传了一张图片"等于没看。',
  '看不清就说看不清，并说明是哪一部分看不清。不要用通用描述填空。',
  '',
  '### 八、交付前自己过一遍',
  '要交文件、图、网页、表格、文档时，交付前必须实际打开或读回自己产出的东西，检查：错位、溢出、乱序、缺图、数量对不对、人称对不对、总和对不对。',
  '"脚本跑通了""文件已生成"不算检查过。',
  '发现不对就自己返工，不要交付之后再解释。',
].join('\n')

/* ------------------------------------------------------------------ *
 * 逐 agent 状态
 * ------------------------------------------------------------------ */

const state = new WeakMap()
const usedTools = new WeakSet()

function newRecord(turn) {
  return {
    turn: turn == null ? -1 : turn,
    reasoning: '',
    text: '',
    imageCount: 0,
    sawImage: false,
    steers: { consistency: 0, multimodal: 0, delivery: 0 },
    totalSteers: 0,
    lastReasoningTokens: 0,
  }
}

/** 按 turn 取记录；turn 变了就换新的（reasoning / text 必须逐轮隔离） */
function recordFor(agent, turn) {
  if (!agent || typeof agent !== 'object') return newRecord(turn)
  const t = turn == null ? -1 : turn
  let rec = state.get(agent)
  if (!rec) {
    rec = newRecord(t)
    state.set(agent, rec)
  } else if (t >= 0 && rec.turn !== t) {
    rec = newRecord(t)
    state.set(agent, rec)
  }
  return rec
}

function peekRecord(agent) {
  if (!agent || typeof agent !== 'object') return null
  return state.get(agent) || null
}

function isSubagent(agent) {
  try {
    return agent?.session?.header?.origin === 'subagent'
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ *
 * 文本分析
 * ------------------------------------------------------------------ */

const DOUBT_MARKERS = [
  '?', '？', '但是', '不过', '等等', '不对', '奇怪', '似乎', '好像',
  '说不通', '对不上', '不一致', '矛盾', '不确定', '应该不',
  'wait', 'hmm', 'actually', 'not sure', 'contradict', 'inconsistent',
]

const ASSERTIVE_MARKERS = [
  '没问题', '确认', '一定', '肯定', '必然', '绝对', '可以放心',
  '完全正确', '无需担心', '一切正常', '已完成', '已生成', '已修复', '已解决',
  'definitely', 'confirmed', 'no problem', 'everything works', 'all set',
  'guaranteed', 'verified',
]

const HEDGE_MARKERS = [
  '不确定', '没验证', '未能确认', '假设', '猜测', '推断', '可能', '估计',
  '存疑', '待确认', '说不准', '没有依据', '没能', '无法确认',
  'not sure', 'assume', 'presume', 'guess', 'unverified', 'may ', 'might ',
]

const WRITE_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'create_file', 'str_replace',
  'univer_execute', 'univer_new', 'univer_import', 'univer_compile_svg',
  'phone_fs_write', 'premiere_import_media', 'premiere_build_sequence',
])

const IMAGE_TOOLS = new Set([
  'read_image', 'view_image', 'browser_screenshot', 'phone_screenshot',
  'phone_observe', 'phone_screen', 'phone_ui', 'acp_read_original_image',
])

function countMarkers(text, markers) {
  if (!text) return 0
  const lower = text.toLowerCase()
  let n = 0
  for (const m of markers) {
    const needle = m.toLowerCase()
    let idx = lower.indexOf(needle)
    while (idx !== -1) {
      n += 1
      idx = lower.indexOf(needle, idx + needle.length)
      if (n > 200) return n
    }
  }
  return n
}

function looksLikeDeliverable(text) {
  if (!text) return false
  return /\.(png|jpe?g|svg|webp|pdf|docx|xlsx|pptx|html|md|mp4|gif)\b/i.test(text)
    || /(交付|成品|保存到|写入|生成的文件|文件在)/.test(text)
}

function countConcreteDetail(text) {
  if (!text) return 0
  let n = 0
  const quoted = text.match(/["「『]([^"」』]{2,})["」』]/g)
  if (quoted) n += Math.min(quoted.length, 4)
  const numbers = text.match(/\d+(\.\d+)?\s*(%|px|pt|mm|cm|秒|行|个|条|次)?/g)
  if (numbers) n += Math.min(numbers.length, 4)
  if (/#[0-9a-fA-F]{3,8}\b/.test(text)) n += 1
  return n
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== 'user') continue
    const blocks = Array.isArray(msg.content) ? msg.content : []
    for (const b of blocks) {
      if (b && b.type === 'text' && typeof b.text === 'string') return b.text
    }
  }
  return ''
}

/* ------------------------------------------------------------------ *
 * 插件主体
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const cfg = {
    sectionOrder: Number.isFinite(config.sectionOrder) ? config.sectionOrder : DEFAULT_SECTION_ORDER,
    outputDiscipline: config.outputDiscipline !== false,
    thinkingDiscipline: config.thinkingDiscipline !== false,
    certaintyTiers: config.certaintyTiers !== false,
    multimodalGuard: config.multimodalGuard !== false,
    consistencyGuard: config.consistencyGuard !== false,
    deliveryGuard: config.deliveryGuard !== false,
    skipSubagents: config.skipSubagents !== false,
    exemptChat: config.exemptChat !== false,
    maxTotalSteersPerTurn: Number.isFinite(config.maxTotalSteersPerTurn)
      ? config.maxTotalSteersPerTurn
      : MAX_TOTAL_STEERS,
  }

  // ---------- 通道 A：静态段 ----------
  try {
    addPromptSection(ctx, {
      name: NUDGE_KIND,
      order: cfg.sectionOrder,
      interpolate: false,
      text: () => DISCIPLINE_TEXT,
    })
  } catch { /* 重复装载时不炸 */ }

  if (ctx.__claudeParityHooksInstalled) return
  ctx.__claudeParityHooksInstalled = true

  const disposers = []

  // ---------- 观察 reasoning / text ----------
  // chunk 帧没有 turn，只能靠 start 帧把 turn 记进 record，再累积。
  const onStream = (payload) => {
    const agent = payload && payload.agent
    const frame = payload && payload.frame
    if (!agent || !frame) return

    if (frame.type === 'start') {
      const rec = recordFor(agent, frame.turn)
      // 同 turn 重试（revision 变化）时清掉上一 attempt 的内容
      rec.reasoning = ''
      rec.text = ''
      return
    }
    if (frame.type !== 'chunk') return

    const rec = peekRecord(agent)
    if (!rec) return
    const chunk = frame.chunk
    if (!chunk) return

    if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      rec.reasoning += chunk.text
      if (rec.reasoning.length > TEXT_CAP) rec.reasoning = rec.reasoning.slice(-TEXT_CAP * 0.8)
      return
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      rec.text += chunk.text
      if (rec.text.length > TEXT_CAP) rec.text = rec.text.slice(-TEXT_CAP * 0.8)
      return
    }
    if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage.reasoningTokens === 'number') {
      rec.lastReasoningTokens = chunk.usage.reasoningTokens
    }
  }

  // ---------- 工具名：exec.name ----------
  const onPreExecute = async (exec, next) => {
    const agent = exec && exec.agent
    const toolName = exec && exec.name
    if (agent && typeof agent === 'object') {
      usedTools.add(agent)
      const rec = peekRecord(agent)
      if (rec && typeof toolName === 'string') rec.tools = rec.tools || new Set()
      if (rec && typeof toolName === 'string') rec.tools.add(toolName)
    }
    return typeof next === 'function' ? next() : undefined
  }

  const toolsOf = (agent, rec) => {
    const set = new Set()
    if (rec && rec.tools) for (const t of rec.tools) set.add(t)
    return set
  }

  // ---------- 通道 B：step 1 注入 ----------
  const onPreStep = async (payload, next) => {
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'enter') return decision
      if (payload?.signal?.aborted) return decision
      if (cfg.skipSubagents && isSubagent(payload.agent)) return decision
      if ((payload.step ?? 0) !== 1) return decision

      const messages = Array.isArray(decision.messages) ? decision.messages : []
      const rec = recordFor(payload.agent, payload.turn ?? 0)

      let images = 0
      let textLen = 0
      for (const msg of messages) {
        if (!msg || msg.role !== 'user') continue
        const blocks = Array.isArray(msg.content) ? msg.content : []
        for (const b of blocks) {
          if (!b) continue
          if (b.type === 'image' || b.type === 'file') images += 1
          else if (b.type === 'text' && typeof b.text === 'string') textLen += b.text.length
        }
      }
      rec.imageCount = images
      rec.sawImage = images > 0

      const text = buildStepNotice(cfg, { images, textLen })
      if (!text) return decision
      return { ...decision, messages: [...messages, makeNotice(text)] }
    } catch {
      return decision
    }
  }

  // ---------- 通道 C：收尾拦截 ----------
  const onTurnStopping = (payload) => {
    try {
      const agent = payload && payload.agent
      if (!agent || typeof agent.steer !== 'function') return
      if (payload?.signal?.aborted) return
      if (cfg.skipSubagents && isSubagent(agent)) return

      const rec = peekRecord(agent)
      if (!rec) return
      if (rec.totalSteers >= cfg.maxTotalSteersPerTurn) return

      const payloadText = lastUserText(Array.isArray(payload.messages) ? payload.messages : [])
      const issue = pickIssue(cfg, rec, toolsOf(agent, rec), payloadText)
      if (!issue) return

      rec.steers[issue.key] = (rec.steers[issue.key] || 0) + 1
      rec.totalSteers += 1
      try {
        agent.steer(makeNotice(issue.text))
      } catch { /* 收尾后不再接受 steer 时静默放弃 */ }
    } catch { /* 拦截失败不能阻碍收尾 */ }
  }

  const mount = () => {
    if (typeof ctx.on !== 'function') return false
    let ok = true
    const listen = (event, handler, options) => {
      try {
        const d = ctx.on(event, handler, options)
        if (typeof d === 'function') disposers.push(d)
      } catch { ok = false }
    }
    // 全局 ctx 收不到 scoped agent 的事件，必须 global: true
    listen('agent/assistant-stream', onStream, { global: true })
    listen('agent/pre-step', onPreStep, { global: true, prepend: true })
    listen('agent/turn-stopping', onTurnStopping, { global: true })
    listen('tools/pre-execute', onPreExecute, { global: true })
    return ok
  }

  if (!mount()) {
    queueMicrotask(() => {
      if (mount()) return
      setTimeout(() => { mount() }, 1500)
    })
  }

  if (disposers.length && typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => {
        for (const d of disposers) {
          try { d() } catch { /* ignore */ }
        }
      })
    } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ *
 * 每轮提示词
 * ------------------------------------------------------------------ */

function buildStepNotice(cfg, stats) {
  const lines = ['【本轮工作纪律】']

  if (cfg.thinkingDiscipline) {
    lines.push('动手前把"产物 / 硬约束 / 完成标准"写成两三句。约束不清就选最可能解读继续做，把假设写进最终交付。')
    lines.push('有多个做法时最多列三个候选，每个立刻写一句"为什么不选"，只留一个往下做。')
  }

  if (cfg.certaintyTiers) {
    lines.push('正文里事实、推断、猜测要能分辨。可以查的东西（路径、版本、接口、插件功能）拿不准就去查，查不到就说查不到。')
  }

  if (cfg.outputDiscipline) {
    lines.push('解释、分析、建议默认写成成段散文。列表只在真有并列条目或严格步骤时用。不要"让我想想""我来分析一下"这类铺垫。')
  }

  if (cfg.multimodalGuard && stats.images > 0) {
    lines.push(
      '这一轮有 ' + stats.images + ' 个图或附件。回答前必须真的看，并在回答里出现只有看过才能说出的具体细节'
      + '（文字、颜色、位置、数字、报错原文）。只说"我看到你上传了图片"等于没看；看不清就说哪一部分看不清。',
    )
  }

  if (stats.textLen > 4000) {
    lines.push('本轮材料较长。开始前先用两三句复述你理解到的需求与产出形态，确认无误再动手。')
  }

  if (cfg.consistencyGuard) {
    lines.push('推理中出现的任何疑问、算不平、两种读法都说得通，答案里必须保留对应说明或明确写"这一点没能确认"，不许静默变成确定结论。')
  }

  lines.push('交付前回看一遍自己这一轮的推导与最终结论是否一致。')

  return lines.join('\n')
}

/* ------------------------------------------------------------------ *
 * 收尾检查策略
 * ------------------------------------------------------------------ */

function pickIssue(cfg, rec, tools, userText) {
  const answer = rec.text || ''
  const reasoning = rec.reasoning || ''
  if (!answer.trim()) return null

  // 1) 转换损耗：推理存疑、答案断言
  if (cfg.consistencyGuard && (rec.steers.consistency || 0) === 0) {
    const doubt = countMarkers(reasoning, DOUBT_MARKERS)
    const assertive = countMarkers(answer, ASSERTIVE_MARKERS)
    const hedge = countMarkers(answer, HEDGE_MARKERS)
    if (doubt >= 3 && assertive >= 1 && hedge === 0) {
      return {
        key: 'consistency',
        text: [
          '【交付前自检：推理与结论不一致】',
          '你这一轮的推理里出现过疑点（算不平、对不上、"但是"、"等等"之类），但最终答案给出了确定结论，没有任何保留。',
          '回看推理里那几个问号，逐个确认你是靠什么证据把它们消掉的：',
          '有证据消掉的，在答案里补一句依据；没能消掉的，在答案里明确写出来"这一点没能确认"以及缺什么。',
          '不要重写整篇答案，只补这几句。',
        ].join('\n'),
      }
    }
  }

  // 2) 多模态空转：有图、没调看图工具、答案里没有具体细节
  if (cfg.multimodalGuard && (rec.steers.multimodal || 0) === 0 && rec.sawImage) {
    let looked = false
    for (const t of tools) if (IMAGE_TOOLS.has(t)) { looked = true; break }
    if (!looked && countConcreteDetail(answer) < 2) {
      return {
        key: 'multimodal',
        text: [
          '【交付前自检：图片可能没真看】',
          '这一轮用户给了 ' + rec.imageCount + ' 个图或附件，但没有调用任何看图工具，答案里也没有只有看过才能说出的具体细节。',
          '先真的看图（read_image 之类），再补充回答。回答里至少要有两处具体细节：图里的文字原文、数字、颜色、位置、报错内容。',
          '看不清就说哪一部分看不清。',
        ].join('\n'),
      }
    }
  }

  // 3) 交付空转：声称完成但没写入动作
  if (cfg.deliveryGuard && (rec.steers.delivery || 0) === 0) {
    const claimsDone = /(已完成|已生成|已保存|已修复|搞定了|做好了|文件在)/.test(answer)
    let wrote = false
    for (const t of tools) if (WRITE_TOOLS.has(t)) { wrote = true; break }
    if (claimsDone && !wrote && looksLikeDeliverable(answer)) {
      return {
        key: 'delivery',
        text: [
          '【交付前自检：声称完成但没有写入动作】',
          '答案里说已经完成/生成/保存，但这一轮没有任何写入类工具调用。',
          '核对：产物是真的存在，还是你只是描述了会怎么做？',
          '真的存在，给出实际路径；只是描述，改成明确的下一步动作，并把"尚未生成"写清楚。',
        ].join('\n'),
      }
    }
  }

  return null
}

export default { name: NUDGE_KIND, inject: ['systemPrompt'], apply }
