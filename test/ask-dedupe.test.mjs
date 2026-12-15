/**
 * Claimed-ask replay dedupe: the host replays an unanswered
 * `user-questions/request` to every newly connected owner (gateway
 * pendingRemoteEvents redelivery). Before the fix every replay sent its own
 * ask card — N replays, N cards, N-1 stale zombies after one answer. Now a
 * dispatch whose (session id, question ids) signature already has a LIVE
 * entry folds into it: one card, one answer settles every dispatch, a
 * settled ask is forgotten (the next same-signature dispatch is a NEW ask
 * and sends its own card), and duplicate settles never re-close the card.
 *
 * Drives the real compiled bot with a fake LarkGateway (no SDK), in race
 * mode — the surface production actually runs.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FeishuBot } from '../lib/bot.js'

const tick = (ms = 8) => new Promise(r => setTimeout(r, ms))
const DOWN = { answers: [{ id: 'q1', selected: ['gui'] }] }
const PHONE = { answers: [{ id: 'q1', selected: ['phone'] }] }
const never = () => new Promise(() => {})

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
    async sendCard(_c, card) { rec.sends.push(card); return `om_ask_${rec.sends.length}` },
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

const askRequest = () => ({
  questions: [{ id: 'q1', question: 'Proceed?', header: 'Go', options: [{ label: 'phone' }, { label: 'gui' }] }],
  agent: { session: { id: 's1' } },
})
const questionIdOf = (rec, index = 0) =>
  rec.sends[index].body.elements[0].elements.at(-1).value.question_id
const submitAction = qid => ({
  operator: { open_id: 'ou_op' },
  action: { tag: 'button', value: { action: 'dsh_feishu_ask_submit', question_id: qid }, form_value: { q_0: 'phone' } },
})

test('replayed ask folds into the live card: ONE send, both dispatches resolve with the same answer', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  const first = ask(askRequest(), never)
  await tick()                       // card delivered
  assert.equal(rec.sends.length, 1)
  const second = ask(askRequest(), never)   // host replay to a newly connected owner
  await tick()
  assert.equal(rec.sends.length, 1, 'no second card for the replayed ask')
  bot.onCardAction(submitAction(questionIdOf(rec)))
  assert.deepEqual(await first, PHONE, 'original dispatch gets the answer')
  assert.deepEqual(await second, PHONE, 'replayed dispatch gets the SAME answer')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'the single card closed exactly once')
  assert.equal(rec.patches.length, 0, 'no terminal patch on recall success')
})

test('after the ask settles it is forgotten: the next same-signature dispatch sends a NEW card', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  const first = ask(askRequest(), never)
  await tick()
  bot.onCardAction(submitAction(questionIdOf(rec)))
  assert.deepEqual(await first, PHONE)
  await tick()
  assert.equal(rec.sends.length, 1)
  const second = ask(askRequest(), never)   // same signature AFTER settle = a new ask
  await tick()
  assert.equal(rec.sends.length, 2, 'settled signature must not swallow a genuinely new dispatch')
  bot.onCardAction(submitAction(questionIdOf(rec, 1)))
  assert.deepEqual(await second, PHONE)
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1', 'om_ask_2'], 'each card closed exactly once')
})

test('duplicate dispatch settle is idempotent: late downstream settles recall nothing more', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  let resolveDown1
  let resolveDown2
  const first = ask(askRequest(), () => new Promise(r => { resolveDown1 = r }))
  const second = ask(askRequest(), () => new Promise(r => { resolveDown2 = r }))
  await tick()
  assert.equal(rec.sends.length, 1)
  bot.onCardAction(submitAction(questionIdOf(rec)))
  assert.deepEqual(await first, PHONE)
  assert.deepEqual(await second, PHONE)
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'])
  // BOTH requests settle downstream afterwards (GUI answered late): each
  // triggers dismissAskEntry on the shared entry — all must be no-ops.
  resolveDown1(DOWN)
  resolveDown2(DOWN)
  assert.deepEqual(await Promise.allSettled([first, second]).then(rs => rs.map(r => r.status)), ['fulfilled', 'fulfilled'])
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'no second recall from duplicate settles')
  assert.equal(rec.patches.length, 0, 'no redundant terminal patch either')
})

test('a replayed request aborting alone only detaches itself — the live ask keeps its card and answer', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  const first = ask(askRequest(), never)
  await tick()
  const abort1 = new AbortController()
  const replay = { ...askRequest(), signal: abort1.signal }
  const second = ask(replay, never)
  await tick()
  assert.equal(rec.sends.length, 1, 'still one shared card')
  abort1.abort()                     // the replayed request dies
  await assert.rejects(second, error => error.code === 'ASK_ABORTED', 'the aborted dispatch rejects')
  await tick()
  assert.equal(rec.sends.length, 1, 'no replacement card')
  assert.equal(rec.deletes.length, 0, 'the shared card stays live for the original')
  bot.onCardAction(submitAction(questionIdOf(rec)))
  assert.deepEqual(await first, PHONE, 'the original dispatch still answers normally')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'])
})

// ------------------------------------------------- P2 hardening (0.27.1) --
// Note: these use the NON-race waterfall so the ask promise reaches the caller
// directly — in race mode a card-path death is swallowed by the arbiter while
// a never-settling downstream keeps the race pending, which would hang
// assert.rejects instead of locking the entry/waiter semantics under test.

test('original dispatch aborting settles the shared entry: linked waiters reject ASK_ABORTED', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway, config: { askRace: false } })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  const abort1 = new AbortController()
  const first = ask({ ...askRequest(), signal: abort1.signal }, never)
  await tick()
  const second = ask(askRequest(), never)   // replay folds in as a waiter
  await tick()
  assert.equal(rec.sends.length, 1, 'one shared card')
  abort1.abort()                            // the ORIGINAL request dies
  await assert.rejects(first, error => error.code === 'ASK_ABORTED', 'the aborted original rejects')
  await assert.rejects(second, error => error.code === 'ASK_ABORTED', 'settle-all: the waiter rejects with the entry')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'the shared card closed exactly once')
  assert.equal(rec.patches.length, 0, 'recall success leaves no terminal patch')
})

test('dispose settles every dispatch: entry and linked waiters all reject ASK_ABORTED', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway, config: { askRace: false } })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  const first = ask(askRequest(), never)
  await tick()
  const second = ask(askRequest(), never)
  await tick()
  assert.equal(rec.sends.length, 1)
  await bot.dispose()
  await assert.rejects(first, error => error.code === 'ASK_ABORTED' && /unloading/.test(error.message))
  await assert.rejects(second, error => error.code === 'ASK_ABORTED', 'the waiter goes down with the entry')
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'the card got its terminal close on dispose')
})

test('non-race router mode: a replayed ask folds into the live card too', async () => {
  const { rec, gateway } = recordGateway()
  let surface
  const ctx = fakeEvents().ctx
  ctx.get = key => (key === 'askSurfaces' ? { register(s) { surface = s; return () => {} } } : undefined)
  const { bot } = makeBot({ gateway, ctx, config: { askRace: false } })
  bot.registerAskSurface()
  const first = surface.ask(askRequest())
  await tick()
  const second = surface.ask(askRequest())   // host replay to a new owner
  await tick()
  assert.equal(rec.sends.length, 1, 'router-mode replay sends no second card')
  bot.onCardAction(submitAction(questionIdOf(rec)))
  assert.deepEqual(await first, PHONE)
  assert.deepEqual(await second, PHONE)
  await tick()
  assert.deepEqual(rec.deletes, ['om_ask_1'], 'one card, closed once')
})

test('sendCard THROWING settles the shared entry: entry and waiters reject CARD_SEND_FAILED', async () => {
  // Regression: a throw (vs a resolving-undefined) used to hang the ask
  // forever AND surface as an unhandled rejection — the CARD_SEND_FAILED
  // terminal only ran for the undefined shape.
  const rec = { deletes: [] }
  const failing = {
    async start() {}, close() {},
    async sendCard() { throw new Error('gateway down') },
    async patchCard() { return true },
    async deleteCard(id) { rec.deletes.push(id); return true },
    async sendText() {}, async react() {}, async downloadImage() {}, async fetchBotOpenId() {},
  }
  const { bot, events } = makeBot({ gateway: failing, config: { askRace: false } })
  bot.registerAskSurface()
  const ask = events.listeners('user-questions/request')[0]
  const first = ask(askRequest(), never)
  const second = ask(askRequest(), never)   // attaches before the send lands
  await assert.rejects(first, error => error.code === 'CARD_SEND_FAILED')
  await assert.rejects(second, error => error.code === 'CARD_SEND_FAILED')
  await tick()
  assert.deepEqual(rec.deletes, [], 'no card was ever delivered, so nothing to close')
})
