/**
 * Ask-card close: every terminal path must CLOSE the card (recall via im/v1
 * delete; degrade to a terminal patch when recall is unavailable) so it stops
 * occupying the bottom of the operator's chat. Covers the real production
 * path where the card has already been DELIVERED (messageId set) before the
 * terminal event arrives — that is the closeAskCard() main path, distinct
 * from the submit-in-chain and in-flight-send-death paths.
 *
 * Drives the real compiled bot with a fake LarkGateway (no SDK).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FeishuBot } from '../lib/bot.js'

const tick = (ms = 8) => new Promise(r => setTimeout(r, ms))
const DOWN = { answers: [{ id: 'q1', selected: ['gui'] }] }

function fakeEvents() {
  const hooks = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on(event, fn) {
      if (!hooks.has(event)) hooks.set(event, [])
      hooks.get(event).push(fn)
      return () => true
    },
  }
  return { ctx, hooks, listeners: e => (hooks.get(e) ?? []) }
}

function recordGateway() {
  const rec = { sends: [], patches: [], deletes: [] }
  const gateway = {
    async start() {}, close() {},
    async sendCard(_c, card) { rec.sends.push(card); return 'om_ask_1' },
    async patchCard(id, card) { rec.patches.push({ id, card, header: card?.header?.title?.content }); return true },
    async deleteCard(id) { rec.deletes.push(id); return true },
    async sendText() {}, async react() {}, async downloadImage() {}, async fetchBotOpenId() {},
  }
  return { rec, gateway }
}

function makeBot({ gateway, ctx, config = {} } = {}) {
  const events = ctx === undefined ? fakeEvents() : { ctx, hooks: new Map(), listeners: () => [] }
  const state = { lastChatId: 'oc_test', displayThink: false, boundSessionId: 's1' }
  const bot = new FeishuBot({
    ctx: events.ctx,
    config: { statusIntervalMs: 60000, bodySegmentChars: 3500, askRace: true, ...config },
    lark: gateway ?? recordGateway().gateway,
    binder: { getSessionId: () => 's1', isReadOnlyView: () => false, dispose: async () => {} },
    store: { ready: async () => {}, get: () => state, async update(p) { Object.assign(state, p) } },
    allowlist: new Set(['ou_op']),
    now: () => 1000,
  })
  return { bot, events }
}

const askRequest = (signal) => ({
  questions: [{ id: 'q1', question: 'Proceed?', header: 'Go', options: [{ label: 'phone' }, { label: 'gui' }] }],
  agent: { session: { id: 's1' } },
  ...(signal === undefined ? {} : { signal }),
})
const questionIdOf = rec => rec.sends[0].body.elements[0].elements.at(-1).value.question_id
const submitAction = qid => ({
  operator: { open_id: 'ou_op' },
  action: { tag: 'button', value: { action: 'dsh_feishu_ask_submit', question_id: qid }, form_value: { q_0: 'phone' } },
})

test('closeAskCard main path: card delivered, then another surface answers → recalled, exact elsewhere reason, ONE recall', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  let resolveDownstream
  const pending = events.listeners('user-questions/request')[0](
    askRequest(), () => new Promise(r => { resolveDownstream = r }),
  )
  await tick()                       // card delivered, messageId = om_ask_1
  assert.equal(rec.sends.length, 1)
  resolveDownstream(DOWN)            // GUI / other profile wins AFTER delivery
  assert.deepEqual(await pending, DOWN)
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'recalled exactly once')
  assert.equal(rec.patches.length, 0, 'no redundant terminal patch on recall success')
  // A late phone tap must not re-close / re-recall the card.
  bot.onCardAction(submitAction(questionIdOf(rec)))
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'idempotent across late submit')
})

test('router settled() path: surface.settled(request, "dsh-tui") recalls the delivered card', async () => {
  const { rec, gateway } = recordGateway()
  let surface
  const ctx = fakeEvents().ctx
  ctx.get = (key) => key === 'askSurfaces'
    ? { register(s) { surface = s; return () => {} } }
    : undefined
  const { bot } = makeBot({ gateway, ctx })
  bot.registerAskSurface()
  assert.equal(typeof surface.settled, 'function')
  const request = askRequest()
  // Drive ask() directly with the SAME request object the router hands to
  // settled() (as dsh-ask-router's routeAsk does). The card lands, then the
  // other surface wins and settled() fires.
  const cardPromise = surface.ask(request)
  await tick()
  assert.equal(rec.sends.length, 1, 'card delivered')
  surface.settled(request, 'dsh-tui')
  await assert.rejects(cardPromise, e => e.code === 'ANSWERED_ELSEWHERE')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'card recalled on router settled()')
})

test('abort after delivery: request.signal abort recalls the delivered card with ASK_ABORTED', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const controller = new AbortController()
  const pending = events.listeners('user-questions/request')[0](
    askRequest(controller.signal), () => new Promise(() => {}),
  )
  await tick()                       // card delivered
  controller.abort()
  await assert.rejects(pending, e => e.code === 'ASK_ABORTED')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'aborted card recalled')
})

test('dispose after delivery: unload recalls the delivered card', async () => {
  const { rec, gateway } = recordGateway()
  let surface
  const ctx = fakeEvents().ctx
  ctx.get = (key) => key === 'askSurfaces'
    ? { register(s) { surface = s; return () => {} } }
    : undefined
  const { bot } = makeBot({ gateway, ctx })
  bot.registerAskSurface()
  const cardPromise = surface.ask(askRequest())
  const observed = cardPromise.then(() => {}, () => {})
  await tick()                       // card delivered
  assert.equal(rec.sends.length, 1)
  await bot.dispose()
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'card recalled on dispose')
  await observed
})

test('recall failure degrades to terminal patch (elsewhere reason), turn still settles', async () => {
  const { rec, gateway } = recordGateway()
  gateway.deleteCard = async () => { throw new Error('feishu outage') }
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  let resolveDownstream
  const pending = events.listeners('user-questions/request')[0](
    askRequest(), () => new Promise(r => { resolveDownstream = r }),
  )
  await tick()
  resolveDownstream(DOWN)
  await pending
  await tick()
  assert.equal(rec.patches.length, 1, 'terminal patch is the fallback')
  assert.ok(JSON.stringify(rec.patches[0].card).includes('其他端回答'), 'exact elsewhere reason preserved')
  assert.equal(rec.deletes.length, 0)
})

test('phone submit (in-chain path): recall succeeds, answer resolves, exactly one recall', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const pending = events.listeners('user-questions/request')[0](
    askRequest(), () => new Promise(() => {}),
  )
  await tick()
  bot.onCardAction(submitAction(questionIdOf(rec)))
  await tick()
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['phone'] }] })
  assert.deepEqual(rec.deletes, ['om_ask_1'])
  assert.equal(rec.patches.length, 0, 'recall success skips redundant patch')
  bot.onCardAction(submitAction(questionIdOf(rec)))
  await tick()
  assert.equal(rec.deletes.length, 1, 'duplicate tap does not re-recall')
})

test('in-flight abort: card lands after abort → cached cancelled card recalled', async () => {
  const { rec, gateway } = recordGateway()
  let resolveSend
  gateway.sendCard = (_c, card) => { rec.sends.push(card); return new Promise(r => { resolveSend = r }) }
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const controller = new AbortController()
  const pending = events.listeners('user-questions/request')[0](
    askRequest(controller.signal), () => new Promise(() => {}),
  )
  const settled = pending.then(() => {}, () => {}) // observe rejection immediately
  await tick()
  controller.abort()                 // settle BEFORE the card lands
  await tick()
  resolveSend('om_ask_late')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_late'], 'stray late card recalled')
  await settled
})

test('foreignAskAnswer=on: submitting a FOREIGN ask does not rotate the bound session card', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway, config: { foreignAskAnswer: 'on' } })
  bot.registerAskSurface()
  // Give the bound session a live process card, so a spurious rotation would
  // be observable as an extra sendCard (openCard) for the new card index.
  bot.runState.running = true
  bot.cardMessageId = 'om_live_card'
  bot.cardIndex = 1
  const foreignAsk = () => ({
    questions: [{ id: 'q1', question: 'Proceed?', header: 'Go', options: [{ label: 'phone' }, { label: 'gui' }] }],
    agent: { session: { id: 'foreign-9999' } },
  })
  const pending = events.listeners('user-questions/request')[0](
    foreignAsk(), () => new Promise(() => {}),
  )
  await tick()
  const sendsBeforeSubmit = rec.sends.length
  assert.ok(sendsBeforeSubmit >= 1, 'foreign ask card delivered')
  const qid = rec.sends.at(-1).body.elements[0].elements.at(-1).value.question_id
  bot.onCardAction(submitAction(qid))
  await tick()
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['phone'] }] })
  // The ask card itself may close via patch/recall, but no NEW round card is
  // opened (the bound session's live card must not rotate).
  assert.equal(bot.cardIndex, 1, 'card index unchanged — no rotation for a foreign answer')
  assert.equal(bot.cardMessageId, 'om_live_card', 'bound card message unchanged')
})

test('gateway without deleteCard capability degrades to terminal patch, no throw', async () => {
  const { rec, gateway } = recordGateway()
  delete gateway.deleteCard
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  let resolveDownstream
  const pending = events.listeners('user-questions/request')[0](
    askRequest(), () => new Promise(r => { resolveDownstream = r }),
  )
  await tick()
  resolveDownstream(DOWN)
  await pending
  await tick()
  assert.equal(rec.patches.length, 1, 'terminal patch lands without recall capability')
  assert.equal(rec.deletes.length, 0)
})
