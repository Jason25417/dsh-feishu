/**
 * Issue #26: unbound-session asks must produce an explicit receipt instead of
 * silently dropping the operator's answer. Unit level: registry dedup / TTL /
 * signal removal, pure card shapes, and the bot's claim-gate + inbound paths.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildAnswerUndeliveredCard,
  buildForeignAskNoticeCard,
  buildStaleAnswerCard,
  ForeignAskRegistry,
  foreignAskLabel,
  FOREIGN_ASK_TTL_MS,
} from '../lib/foreign-ask.js'
import { FeishuBot } from '../lib/bot.js'

const tick = (ms = 8) => new Promise(resolve => setTimeout(resolve, ms))
const askRequest = (sessionId, opts = {}) => ({
  questions: [
    { id: 'q1', question: '选择方案?', header: '方案', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: '继续吗?', header: '继续', options: [{ label: '是' }] },
  ],
  agent: { session: { id: sessionId } },
  ...opts,
})

// ------------------------------------------------------------------ registry --

test('registry: first observation is new, a replay of the same ask is deduplicated', () => {
  const registry = new ForeignAskRegistry(() => 1000)
  const first = registry.observe(askRequest('session-X'), 'deadbeef·repo')
  assert.equal(first.isNew, true)
  assert.deepEqual(first.ask.headers, ['方案', '继续'])
  assert.equal(foreignAskLabel(first.ask), 'deadbeef·repo')

  const replay = registry.observe(askRequest('session-X'), 'deadbeef·repo')
  assert.equal(replay.isNew, false)
  assert.equal(replay.ask, first.ask)
  assert.equal(registry.list().length, 1)

  const other = registry.observe(askRequest('session-Y'), undefined)
  assert.equal(other.isNew, true)
  assert.equal(foreignAskLabel(other.ask), 'session-', 'unknown label falls back to the id prefix')
  assert.equal(registry.list().length, 2)
})

test('registry: abort signal removes the ask so a later replay counts fresh', () => {
  const registry = new ForeignAskRegistry(() => 1000)
  const controller = new AbortController()
  registry.observe(askRequest('session-X', { signal: controller.signal }), undefined)
  assert.equal(registry.list().length, 1)
  controller.abort()
  assert.equal(registry.list().length, 0)
  assert.equal(registry.observe(askRequest('session-X'), undefined).isNew, true)
})

test('registry: TTL pruning drops stale asks on read', () => {
  let now = 1000
  const registry = new ForeignAskRegistry(() => now)
  registry.observe(askRequest('session-X'), undefined)
  now += FOREIGN_ASK_TTL_MS + 1
  assert.equal(registry.list().length, 0)
  assert.equal(registry.observe(askRequest('session-X'), undefined).isNew, true)
})

test('registry: ofRequest resolves only entries bound to that request object', () => {
  const registry = new ForeignAskRegistry(() => 1000)
  const request = askRequest('session-X')
  registry.observe(request, undefined)
  assert.ok(registry.ofRequest(request))
  assert.equal(registry.ofRequest(askRequest('session-X')), undefined)
})

// --------------------------------------------------------------- card shapes --

test('notice and undelivered cards are non-interactive schema-2 cards naming the session and headers', () => {
  const registry = new ForeignAskRegistry(() => 1000)
  const { ask } = registry.observe(askRequest('deadbeef-cafe'), 'deadbeef·repo')
  const notice = buildForeignAskNoticeCard([ask])
  const undelivered = buildAnswerUndeliveredCard([ask], 'prompt')
  const stale = buildStaleAnswerCard()
  for (const card of [notice, undelivered, stale]) {
    assert.equal(card.schema, '2.0')
    assert.match(card.header.title.content, /未投递|未绑定会话/)
    assert.equal(card.body.elements.some(element => element.tag === 'button'), false, 'no interactive controls')
  }
  const noticeText = JSON.stringify(notice)
  assert.match(noticeText, /deadbeef·repo/)
  assert.match(noticeText, /方案/)
  assert.match(noticeText, /继续/)
  const undeliveredText = JSON.stringify(undelivered)
  assert.match(undeliveredText, /回答未投递/)
  assert.match(undeliveredText, /当前会话/)
})

// ------------------------------------------------------------------ bot path --

function fakeEvents(warns) {
  return {
    ctx: {
      logger: { info() {}, warn(...args) { warns.push(args) }, error() {} },
      get: key => key === 'sessions' ? {
        get: () => ({ header: { cwd: '/tmp/repo' } }),
      } : undefined,
      on() { return () => true },
    },
  }
}

function recordGateway() {
  const rec = { cards: [], sends: [], texts: [] }
  return {
    rec,
    gateway: {
      async start() {}, close() {},
      async sendCard(_chatId, card) { rec.cards.push(card); return 'om_1' },
      async patchCard() { return true },
      async sendText(_chatId, text) { rec.texts.push(text); return 'om_text_1' },
      async react() {}, async downloadImage() {}, async fetchBotOpenId() {},
      async handlePrompt() {},
    },
  }
}

function makeBot({ state = {}, bindId = 's1', lark, warns = [] } = {}) {
  const events = fakeEvents(warns)
  const storeState = { lastChatId: 'oc_chat', askSilent: false, mutedSessions: [], boundSessionId: bindId, ...state }
  const bot = new FeishuBot({
    ctx: events.ctx,
    config: { statusIntervalMs: 60000, bodySegmentChars: 3500, askRace: true, askRouterTakeover: true },
    lark: lark ?? recordGateway().gateway,
    binder: {
      getSessionId: () => bindId,
      isReadOnlyView: () => false,
      dispose: async () => {},
      getAgent: () => undefined,
    },
    store: { ready: async () => {}, get: () => storeState, async update(patch) { Object.assign(storeState, patch) } },
    allowlist: new Set(['ou_op']),
    now: () => 1000,
  })
  return { bot, storeState, warns }
}

test('bot: a foreign ask sends exactly one notice card + warn; host replay is deduplicated', async () => {
  const { rec, gateway } = recordGateway()
  const warns = []
  const { bot } = makeBot({ lark: gateway, warns })
  bot.registerAskSurface()
  const listener = bot.ctx.on ? null : null // (registration uses the fake ctx's on(); grab via a real hook below)
  // The fake ctx on() does not retain listeners; use the router-claim path via
  // the public router registration instead: askRouterTakeover=true uses the
  // waterfall, so re-register with a hook-collecting ctx.
  const hooks = []
  const ctx = {
    logger: bot.ctx.logger,
    get: bot.ctx.get,
    on(event, fn) { hooks.push({ event, fn }); return () => true },
  }
  const withHooks = makeBot({ lark: gateway, warns })
  withHooks.bot.ctx.on = ctx.on
  withHooks.bot.registerAskSurface()
  assert.equal(hooks.length, 1)
  const request = askRequest('foreign-9999')
  const downstream = () => Promise.resolve({ answers: [{ id: 'q1', selected: ['gui'] }] })
  await hooks[0].fn(request, downstream)
  await tick()
  assert.equal(rec.cards.length, 1, 'exactly one notice card')
  assert.match(JSON.stringify(rec.cards[0]), /foreign-·repo/)
  assert.match(JSON.stringify(rec.cards[0]), /方案/)
  assert.equal(warns.filter(entry => String(entry[0]).includes('unbound session')).length >= 1, true)

  // Host replay: same session + same question ids → no second card.
  await hooks[0].fn(askRequest('foreign-9999'), downstream)
  await tick()
  assert.equal(rec.cards.length, 1)
})

test('bot: askSilent, muted session and missing chat suppress the notice card', async () => {
  for (const state of [
    { askSilent: true },
    { mutedSessions: ['foreign-9999'] },
    { lastChatId: undefined },
  ]) {
    const { rec, gateway } = recordGateway()
    const warns = []
    const hooks = []
    const { bot } = makeBot({ lark: gateway, warns, state })
    bot.ctx.on = (event, fn) => { hooks.push(fn); return () => true }
    bot.registerAskSurface()
    await hooks[0](askRequest('foreign-9999'), () => Promise.resolve({ answers: [] }))
    await tick()
    assert.equal(rec.cards.length, 0, `no notice card for ${JSON.stringify(state)}`)
    assert.equal(warns.some(entry => String(entry[0]).includes('unbound session')), true, 'warn still logged')
  }
})

test('bot: text to a bound session still delivers + an explicit undelivered card names the foreign ask', async () => {
  const { rec, gateway } = recordGateway()
  const hooks = []
  const { bot, storeState } = makeBot({ lark: gateway })
  bot.ctx.on = (event, fn) => { hooks.push(fn); return () => true }
  bot.registerAskSurface()
  const steered = []
  bot.binder.getAgent = () => ({
    session: { id: 's1' },
    followup() {},
    steer() { steered.push(arguments) },
  })
  await hooks[0](askRequest('foreign-9999'), () => Promise.resolve({ answers: [] }))
  await tick()
  const before = rec.cards.length
  // Drive the inbound path through the public ask-card action entry is not
  // possible for a text message; call the private handler the same way the
  // command dispatcher does (compiled JS keeps method names).
  await bot.handlePrompt({ messageId: 'om_msg', chatId: 'oc_chat' }, '这是回答')
  await tick()
  assert.equal(rec.cards.length, before + 1, 'one undelivered card after delivery')
  const text = JSON.stringify(rec.cards.at(-1))
  assert.match(text, /回答未投递/)
  assert.match(text, /foreign-·repo/)
  assert.equal(storeState.lastChatId, 'oc_chat')
})

test('bot: unbound text points at the pending foreign ask instead of a generic hint', async () => {
  const { rec, gateway } = recordGateway()
  const hooks = []
  const { bot, storeState } = makeBot({ lark: gateway, bindId: undefined })
  // The binder is unbound but a stored binding remains: ensureBoundAgent tries
  // to resume it and fails (no agent seam) — the real "unbound refusal" path.
  storeState.boundSessionId = 'stale-binding'
  bot.ctx.on = (event, fn) => { hooks.push(fn); return () => true }
  bot.registerAskSurface()
  await hooks[0](askRequest('foreign-9999'), () => Promise.resolve({ answers: [] }))
  await tick()
  await bot.handlePrompt({ messageId: 'om_msg', chatId: 'oc_chat' }, '这是回答')
  await tick()
  const reply = JSON.stringify(rec.cards.at(-2))
  assert.match(reply, /尚未绑定会话，这条消息没有投递/)
  assert.match(reply, /foreign-·repo/)
})

test('bot: stale ask-card submit returns an explicit receipt, never silent', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway })
  bot.onCardAction({
    operator: { open_id: 'ou_op' },
    action: {
      tag: 'button',
      value: { action: 'dsh_feishu_ask_submit', question_id: 'stale-question' },
      form_value: { q_0: 'A' },
    },
  })
  await tick()
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /回答未投递/)
  assert.match(JSON.stringify(rec.cards[0]), /失效/)
})
