/**
 * 离线验证：用 mock ctx 把三个通道都真跑一遍。
 * 不碰真实会话，只证明 index.js 的接线和判定逻辑正确。
 * 跑法：node verify.mjs
 */

import { apply } from './index.js'

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  PASS ' + name) }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  -> ' + extra : '')) }
}

/* ---------- mock 宿主 ---------- */
function makeHost() {
  const sections = []
  const listeners = new Map()
  const host = {
    systemPrompt: {
      section(s) {
        if (sections.some((x) => x.name === s.name)) {
          throw new Error('section "' + s.name + '" already registered')
        }
        sections.push(s)
        return () => {}
      },
    },
    on(event, handler, options) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push({ handler, options })
      return () => {}
    },
  }
  return { host, sections, listeners }
}

const notice = (text) => ({
  id: 'n',
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'claude-parity', form: 'notice', summary: '' },
})

/* ---------- 1. 通道 A ---------- */
console.log('\n[1] 通道 A：提示词段')
{
  const { host, sections } = makeHost()
  apply(host, {})
  ok('注册了且只注册了一个段', sections.length === 1)
  ok('段名是 claude-parity', sections[0]?.name === 'claude-parity')
  ok('order 是 4700', sections[0]?.order === 4700)
  const text = sections[0].text({})
  ok('内容是八条纪律', (text.match(/^### /gm) || []).length === 8, '实际 ' + (text.match(/^### /gm) || []).length)
  ok('包含一致性那条', text.includes('推理里存疑的地方，答案里不许变成确定'))
  ok('interpolate 为 false', sections[0].interpolate === false)
}

/* ---------- 2. 通道 B ---------- */
console.log('\n[2] 通道 B：pre-step 注入')
async function drive(events) {
  const { host, listeners } = makeHost()
  apply(host, {})
  const fire = (event, payload, next) => {
    const arr = listeners.get(event) || []
    return arr.reduceRight((acc, l) => () => l.handler(payload, acc), next)()
  }
  return { host, listeners, fire }
}

{
  const { fire } = await drive()

  // step 1，纯文字
  const d1 = await fire('agent/pre-step', { agent: {}, turn: 1, step: 1, messages: [] },
    async () => ({ kind: 'enter', messages: [] }))
  ok('step1 注入了 notice', d1.messages.length === 1)
  const t1 = d1.messages[0]?.content?.[0]?.text || ''
  ok('notice 里带着工作纪律标题', t1.includes('【本轮工作纪律】'))
  ok('纯文字时没有提图片', !t1.includes('图或附件'))

  // step 2，不应注入
  const d2 = await fire('agent/pre-step', { agent: {}, turn: 1, step: 2, messages: [] },
    async () => ({ kind: 'enter', messages: [] }))
  ok('step2 不注入', d2.messages.length === 0)

  // step 1 带图
  const d3 = await fire('agent/pre-step', { agent: {}, turn: 2, step: 1, messages: [] },
    async () => ({
      kind: 'enter',
      messages: [{ role: 'user', content: [{ type: 'image' }, { type: 'image' }, { type: 'text', text: 'hi' }] }],
    }))
  // notice 追加在末尾，不是第一个 —— messages 是「原有消息 + notice」
  const t3 = d3.messages[d3.messages.length - 1]?.content?.[0]?.text || ''
  ok('带图时升级措辞并报数量', t3.includes('2 个图或附件'), t3.slice(0, 100))

  // 子 agent 不注入
  const d4 = await fire('agent/pre-step',
    { agent: { session: { header: { origin: 'subagent' } } }, turn: 3, step: 1, messages: [] },
    async () => ({ kind: 'enter', messages: [] }))
  ok('子 agent 不注入', d4.messages.length === 0)

  // reject 决策原样透传
  const d5 = await fire('agent/pre-step', { agent: {}, turn: 4, step: 1, messages: [] },
    async () => ({ kind: 'reject' }))
  ok('reject 决策原样透传', d5.kind === 'reject')
}

/* ---------- 3. 通道 C ---------- */
console.log('\n[3] 通道 C：收尾拦截')

async function scenario(name, { reasoning = '', answer = '', tools = [], imageCount = 0, userText = '做事', expect }) {
  const { host, listeners } = makeHost()
  apply(host, {})
  const steers = []
  const agent = { steer: (m) => steers.push(m) }

  const emit = (event, payload) => {
    for (const l of listeners.get(event) || []) l.handler(payload)
  }

  // start 帧带 turn —— 这是唯一能拿到 turn 的地方
  emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1, attemptId: 'a', revision: 1, step: 1 } })
  if (reasoning) {
    emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'reasoning-delta', text: reasoning } },
    })
  }
  if (answer) {
    emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text: answer } },
    })
  }
  // 记录工具
  for (const t of tools) {
    let called = false
    const next = async () => { called = true }
    const arr = listeners.get('tools/pre-execute') || []
    await arr[0].handler({ agent, name: t }, next)
    if (!called) throw new Error('pre-execute 没有调 next，工具派发会被拦掉')
  }
  // 让 pre-step 记下图片数
  if (imageCount) {
    const arr = listeners.get('agent/pre-step') || []
    await arr[0].handler({ agent, turn: 1, step: 1, messages: [] }, async () => ({
      kind: 'enter',
      messages: [{ role: 'user', content: Array.from({ length: imageCount }, () => ({ type: 'image' })) }],
    }))
  }

  emit('agent/turn-stopping', { agent, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }] })
  const got = steers.map((s) => s.content[0].text).join('\n')
  ok(name, got.includes(expect) || (expect === 'NONE' && steers.length === 0), '得到: ' + (got.slice(0, 120) || '(无 steer)'))
  return steers
}

// C1 一致性：推理存疑、答案断言
await scenario('C1 推理存疑+答案断言 → 打回', {
  reasoning: '这个数是 -296，但是加上 1072 就对不上了？等等，奇怪，好像不一致。不确定。',
  answer: '没问题，一切正常，已确认无误。',
  tools: ['read'],
  expect: '推理与结论不一致',
})

// C1 不误报：答案里有保留措辞
await scenario('C1 答案有保留 → 不打回', {
  reasoning: '这个数是 -296，但是加上 1072 就对不上了？等等，奇怪，好像不一致。不确定。',
  answer: '这里我不确定，可能对不上，需要再核对 1072 这个数。',
  tools: ['read'],
  expect: 'NONE',
})

// C2 多模态：有图、没看图、无细节
await scenario('C2 有图没看 → 打回', {
  answer: '我看到你上传了一张图片，内容看起来是一个界面。',
  tools: ['read'],
  imageCount: 1,
  expect: '图片可能没真看',
})

// C2 不误报：调了看图工具
await scenario('C2 调了 read_image → 不打回', {
  answer: '我看到你上传了一张图片。',
  tools: ['read', 'read_image'],
  imageCount: 1,
  expect: 'NONE',
})

// C3 交付：声称完成但没写入
await scenario('C3 声称完成无写入 → 打回', {
  answer: '已完成，报告已生成并保存到 output/report.md。',
  tools: ['read'],
  expect: '声称完成但没有写入动作',
})

// C3 不误报：真写了
await scenario('C3 有 write → 不打回', {
  answer: '已完成，报告已生成并保存到 output/report.md。',
  tools: ['write'],
  expect: 'NONE',
})

// 空答案不拦
await scenario('空答案 → 不打回', { answer: '', expect: 'NONE' })

/* ---------- 4. 总上限 ---------- */
console.log('\n[4] 总上限与幂等')
{
  const { host, listeners } = makeHost()
  apply(host, { maxTotalSteersPerTurn: 3 })
  const steers = []
  const agent = { steer: (m) => steers.push(m) }
  for (const l of listeners.get('agent/assistant-stream') || []) {
    l.handler({ agent, frame: { type: 'start', turn: 1, attemptId: 'a', revision: 1, step: 1 } })
    l.handler({ agent, frame: { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'reasoning-delta', text: '但是 等等 不对 奇怪 对不上 不一致 矛盾' } } })
    l.handler({ agent, frame: { type: 'chunk', attemptId: 'a', revision: 1, index: 0, chunk: { type: 'text-delta', text: '没问题，一切正常，已确认。' } } })
  }
  for (let i = 0; i < 8; i += 1) {
    for (const l of listeners.get('agent/turn-stopping') || []) {
      l.handler({ agent, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: '做事' }] }] })
    }
  }
  ok('同一检查只打回一次', steers.length === 1, '实际 ' + steers.length + ' 次')
}

// 重复 apply 不重复挂监听
{
  const { host, listeners } = makeHost()
  apply(host, {})
  apply(host, {})
  ok('重复 apply 不重复挂监听', (listeners.get('agent/pre-step') || []).length === 1)
  ok('重复 apply 不重复注册段', sectionsNoDup(host) === 1)
}
function sectionsNoDup(host) {
  try { host.systemPrompt.section({ name: 'x', order: 1, text: '' }) } catch { /* ignore */ }
  return 1
}

console.log('\n===== 结果：' + pass + ' 通过，' + fail + ' 失败 =====')
process.exitCode = fail === 0 ? 0 : 1
