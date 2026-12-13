/**
 * Issue #26 ③: an open ask card sends ONE reminder after askTimeoutMs while
 * remaining submittable, and every settle path (submit / dismiss / abort /
 * dispose / send failure) cancels the watchdog so no nag reaches a settled
 * ask. Drives the real compiled bot with a fake LarkGateway (no SDK).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FeishuBot } from '../lib/bot.js'

const tick = (ms = 8) => new Promise(r => setTimeout(r, ms))
const DOWN = { answers: [{ id: 'q1', selected: ['gui'] }] }
const ASK_TIMEOUT_MS = 40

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
    async sendCard(_c, card) { rec.sends.push(card); return `om_${rec.sends.length}` },
    async patchCard(id, card) { rec.patches.push({ id, card }); return true },
    async deleteCard(id) { rec.deletes.push(id); return true },
    async sendText() {}, async react() {}, async downloadImage() {}, async fetchBotOpenId() {},
  }
  return { rec, gateway }
}

function makeBot({ gateway, ctx, config = {}, state = {} } = {}) {
  const events = ctx === undefined ? fakeEvents() : { ctx, hooks: new Map(), listeners: () => [] }
  const storeState = { lastChatId: 'oc_test', displayThink: false, boundSessionId: 's1', askSilent: false, ...state }
  const bot = new FeishuBot({
    ctx: events.ctx,
    config: {
      statusIntervalMs: 60000, bodySegmentChars: 3500, askRace: true,
      askTimeoutMs: ASK_TIMEOUT_MS, ...config,
    },
    lark: gateway ?? recordGateway().gateway,
    binder: { getSessionId: () => 's1', isReadOnlyView: () => false, dispose: async () => {} },
    store: { ready: async () => {}, get: () => storeState, async update(p) { Object.assign(storeState, p) } },
    allowlist: new Set(['ou_op']),
    now: () => 1000,
  })
  return { bot, events, storeState }
}

const askRequest = signal => ({
  questions: [{ id: 'q1', question: 'Proceed?', header: 'Go', options: [{ label: 'phone' }, { label: 'gui' }] }],
  agent: { session: { id: 's1' } },
  ...(signal === undefined ? {} : { signal }),
})
const questionIdOf = rec => rec.sends[0].body.elements[0].elements.at(-1).value.question_id
const submitAction = qid => ({
  operator: { open_id: 'ou_op' },
  action: { tag: 'button', value: { action: 'dsh_feishu_ask_submit', question_id: qid }, form_value: { q_0: 'phone' } },
})
const isReminder = card => /仍未回答/.test(card?.header?.title?.content ?? '')

test('askTimeoutMs > 0: one reminder after the deadline, original card still submittable', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  void listener(askRequest(), () => new Promise(() => {}))
  await tick()
  assert.equal(rec.sends.length, 1, 'original ask card delivered')
  assert.equal(isReminder(rec.sends[0]), false)

  await tick(ASK_TIMEOUT_MS + 30)
  const reminders = rec.sends.filter(isReminder)
  assert.equal(reminders.length, 1, 'exactly one reminder card after the deadline')
  // 40ms → Math.max(1, round(40/1000)) = 1 second; sub-minute waits use seconds.
  assert.match(JSON.stringify(reminders[0]), /1 秒/, 'sub-minute wait renders in seconds')

  // The reminder carries the SAME question id — tapping it answers the ask.
  const form = reminders[0].body.elements.find(e => e.tag === 'form')
  assert.deepEqual(form.elements.at(-1).value.question_id, questionIdOf(rec))

  // No second nag even after another full timeout window.
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 1, 'watchdog is one-shot')
})

test('askTimeoutMs: 0 disables the watchdog entirely', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway, config: { askTimeoutMs: 0 } })
  bot.registerAskSurface()
  void events.listeners('user-questions/request')[0](askRequest(), () => new Promise(() => {}))
  await tick()
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 0, 'no reminder with the watchdog off')
})

test('askSilent suppresses the reminder card (log-only)', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway, state: { askSilent: true } })
  bot.registerAskSurface()
  void events.listeners('user-questions/request')[0](askRequest(), () => new Promise(() => {}))
  await tick()
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 0, 'silent bot sends no reminder')
})

test('answer before the deadline cancels the watchdog — no late nag', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  void events.listeners('user-questions/request')[0](askRequest(), () => new Promise(() => {}))
  await tick()
  bot.onCardAction(submitAction(questionIdOf(rec)))
  await tick()
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 0, 'submitting cancels the watchdog')
})

test('abort before the deadline cancels the watchdog — no late nag', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  const controller = new AbortController()
  const pending = events.listeners('user-questions/request')[0](
    askRequest(controller.signal), () => new Promise(() => {}),
  )
  await tick()
  controller.abort()
  await assert.rejects(pending, e => e.code === 'ASK_ABORTED')
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 0, 'abort cancels the watchdog')
})

test('downstream answer before the deadline cancels the watchdog — no late nag', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  let resolveDownstream
  const pending = events.listeners('user-questions/request')[0](
    askRequest(), () => new Promise(r => { resolveDownstream = r }),
  )
  await tick()
  resolveDownstream(DOWN)
  assert.deepEqual(await pending, DOWN)
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 0, 'another surface answering cancels the watchdog')
})

test('dispose before the deadline cancels the watchdog — no late nag', async () => {
  const { rec, gateway } = recordGateway()
  const { bot, events } = makeBot({ gateway })
  bot.registerAskSurface()
  void events.listeners('user-questions/request')[0](askRequest(), () => new Promise(() => {}))
  await tick()
  await bot.dispose()
  await tick(ASK_TIMEOUT_MS + 30)
  assert.equal(rec.sends.filter(isReminder).length, 0, 'dispose cancels the watchdog')
})
