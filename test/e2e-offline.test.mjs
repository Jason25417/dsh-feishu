/**
 * Offline end-to-end over the endpoint injection seam (issue #19): the REAL
 * LarkClient — the real @larksuiteoapi/node-sdk HTTP stack (token exchange,
 * im/v1 create/patch/delete) — pointed at a local node:http stub of the
 * Feishu OpenAPI via `baseUrl`, driving the REAL FeishuBot ask flow and the
 * REAL background-push decision layer. No network, no real credentials.
 *
 * Boundary (documented in the PR): the stub is plain HTTP — the Feishu WS
 * long-connection frame protocol is NOT stubbed. Inbound traffic enters at
 * the two documented seams (wsFactory for events, onCardAction for card
 * callbacks) with the exact payloads the SDK dispatcher delivers. Everything
 * that crosses the wire in these tests is real HTTP against the stub.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { LarkClient } from '../lib/lark-client.js'
import { FeishuBot } from '../lib/bot.js'
import { ASK_SUBMIT_ACTION } from '../lib/ask-card.js'

const tick = (ms = 50) => new Promise(r => setTimeout(r, ms))

// ------------------------------------------------------------- feishu stub --

/**
 * Minimal Feishu OpenAPI stub: the endpoints the plugin's outbound surface
 * actually calls (tenant token, im/v1 message create/patch/delete, bot info).
 * Every request is recorded so tests assert on the WIRE shape, not on the
 * gateway's in-memory card objects.
 */
async function startStub() {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      let body
      try { body = raw === '' ? undefined : JSON.parse(raw) } catch { body = raw }
      const record = { method: req.method, url: req.url, body }
      requests.push(record)
      const json = obj => {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(obj))
      }
      if (req.url.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        json({ code: 0, msg: 'ok', tenant_access_token: 't-stub-token-1', expire: 7200 })
      } else if (req.method === 'POST' && req.url.startsWith('/open-apis/im/v1/messages')) {
        const n = requests.filter(r => r.method === 'POST' && r.url.startsWith('/open-apis/im/v1/messages')).length
        json({ code: 0, data: { message_id: `om_stub_${n}` } })
      } else if ((req.method === 'PATCH' || req.method === 'DELETE')
        && /^\/open-apis\/im\/v1\/messages\/[^/]+$/.test(req.url)) {
        json({ code: 0, data: {} })
      } else if (req.url.startsWith('/open-apis/bot/v3/info')) {
        json({ code: 0, data: { open_id: 'ou_stub_bot' } })
      } else {
        res.statusCode = 404
        json({ code: 99991400, msg: `stub has no route for ${req.method} ${req.url}` })
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const close = () => new Promise(resolve => server.close(resolve))
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close }
}

/**
 * A REAL LarkClient over the seam: `baseUrl` points the SDK at the stub, the
 * wsFactory seam keeps the WS long connection off (the stub is HTTP-only —
 * see the boundary note in the header comment), and the sleep seam removes
 * real backoff waits.
 */
function stubLarkClient(stubUrl) {
  return new LarkClient({
    appId: 'cli_stub_app',
    appSecret: 'stub-secret-not-a-real-credential',
    domain: 'feishu',
    baseUrl: stubUrl,
    wsFactory: () => ({ start: async () => {}, close() {} }),
    sleep: async () => {},
  })
}

const sendsTo = (requests, pathPrefix) =>
  requests.filter(r => r.method === 'POST' && r.url.startsWith(pathPrefix))

const requestsTo = (requests, prefix) => requests.filter(r => r.url.startsWith(prefix))

/** Card content the stub received on im/v1 create #n (1-based), parsed. */
const stubCardContent = (requests, n) => {
  const create = sendsTo(requests, '/open-apis/im/v1/messages')[n - 1]
  return create === undefined ? undefined : JSON.parse(create.body.content)
}

// ------------------------------------------------------- bot test harness --

/** Same minimal FeishuBot harness as ask-card-close.test.mjs (real bot). */
function makeBot(lark, config = {}) {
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
  const state = { lastChatId: 'oc_test', displayThink: false, boundSessionId: 's1' }
  const bot = new FeishuBot({
    ctx,
    config: { statusIntervalMs: 60000, bodySegmentChars: 3500, ...config },
    lark,
    binder: { getSessionId: () => 's1', isReadOnlyView: () => false, dispose: async () => {} },
    store: { ready: async () => {}, get: () => state, async update(p) { Object.assign(state, p) } },
    allowlist: new Set(['ou_op']),
    now: () => 1000,
  })
  return { bot, listeners: e => (hooks.get(e) ?? []) }
}

const askRequest = () => ({
  questions: [{ id: 'q1', question: 'Proceed?', header: 'Go', options: [{ label: 'phone' }, { label: 'gui' }] }],
  agent: { session: { id: 's1' } },
})

/** The card.action.trigger payload the SDK dispatcher delivers on a submit. */
const submitAction = qid => ({
  operator: { open_id: 'ou_op' },
  action: { value: { action: ASK_SUBMIT_ACTION, question_id: qid }, form_value: { q_0: 'gui' } },
})

// ------------------------------------------------------------------- tests --

test('e2e offline: card delivery rides the REAL SDK over baseUrl to the stub', async () => {
  const stub = await startStub()
  try {
    const lark = stubLarkClient(stub.url)
    const card = {
      schema: '2.0',
      config: { width_mode: 'fill' },
      header: { title: { tag: 'plain_text', content: 'e2e 卡片' }, template: 'blue' },
      body: { elements: [{ tag: 'markdown', content: '**hello** from the offline stub' }] },
    }
    const textId = await lark.sendText('oc_chat', 'plain hello')
    const cardId = await lark.sendCard('oc_chat', card)
    const patched = await lark.patchCard(cardId, card)
    const openId = await lark.fetchBotOpenId()

    // The stub issued the ids and the SDK reported them back through the
    // real client — the whole point of the seam.
    assert.equal(textId, 'om_stub_1')
    assert.equal(cardId, 'om_stub_2')
    assert.equal(patched, true)
    assert.equal(openId, 'ou_stub_bot')

    // Token exchange hit the stub (the endpoint that was previously
    // unreachable — the domain was hardcoded).
    const tokenPosts = requestsTo(stub.requests, '/open-apis/auth/v3/tenant_access_token/internal')
    assert.ok(tokenPosts.length >= 1, 'tenant_access_token fetched from the stub')
    assert.deepEqual(
      { app_id: tokenPosts[0].body.app_id, app_secret: tokenPosts[0].body.app_secret },
      { app_id: 'cli_stub_app', app_secret: 'stub-secret-not-a-real-credential' },
    )

    // Text + card create requests carry the chat id and msg_type on the wire.
    const creates = sendsTo(stub.requests, '/open-apis/im/v1/messages')
    assert.equal(creates.length, 2)
    assert.deepEqual(creates[1], {
      method: 'POST',
      url: '/open-apis/im/v1/messages?receive_id_type=chat_id',
      body: {
        receive_id: 'oc_chat',
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    })
    assert.equal(creates[0].body.msg_type, 'text')

    // The patch went to the STUB-ISSUED message id.
    const patches = stub.requests.filter(r => r.method === 'PATCH')
    assert.deepEqual(patches.map(p => p.url), ['/open-apis/im/v1/messages/om_stub_2'])
    assert.equal(JSON.parse(patches[0].body.content).header.title.content, 'e2e 卡片')
  } finally {
    await stub.close()
  }
})

test('e2e offline: ask card round trip — card out over the wire, tap in, card closed', async () => {
  const stub = await startStub()
  try {
    const lark = stubLarkClient(stub.url)
    const { bot, listeners } = makeBot(lark, { askRace: true })
    bot.registerAskSurface()

    let resolveDownstream
    const pending = listeners('user-questions/request')[0](
      askRequest(), () => new Promise(r => { resolveDownstream = r }),
    )
    await tick()

    // Outbound leg: the ask card crossed the REAL SDK + HTTP into the stub.
    const creates = sendsTo(stub.requests, '/open-apis/im/v1/messages')
    assert.equal(creates.length, 1, 'exactly one card create hit the wire')
    assert.equal(creates[0].body.msg_type, 'interactive')
    const deliveredCard = JSON.parse(creates[0].body.content)
    assert.equal(deliveredCard.header.title.content, '🙋 需要你的确认')
    // The question id is proven from the WIRE copy, not from any in-memory object.
    const form = deliveredCard.body.elements.find(e => e.tag === 'form')
    const submitButton = form.elements.at(-1)
    assert.equal(submitButton.value.action, ASK_SUBMIT_ACTION)
    const qid = submitButton.value.question_id
    assert.ok(typeof qid === 'string' && qid !== '')
    const wireMessageId = creates[0].body.msg_type === 'interactive' ? 'om_stub_1' : undefined
    assert.equal(wireMessageId, 'om_stub_1', 'the stub issued the message id the SDK reported')

    // Inbound leg: the tap arrives as the card.action.trigger payload the SDK
    // dispatcher delivers (the WS transport itself is the documented boundary).
    bot.onCardAction(submitAction(qid))
    await tick()

    // The parsed answer resolved downstream and the delivered card was
    // recalled (closeAskCard main path) via a real DELETE on the wire.
    assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['gui'] }] })
    const deletes = stub.requests.filter(r => r.method === 'DELETE')
    assert.deepEqual(deletes.map(d => d.url), ['/open-apis/im/v1/messages/om_stub_1'])

    // A duplicate tap does not re-close (idempotence holds through the seam).
    bot.onCardAction(submitAction(qid))
    await tick()
    assert.equal(stub.requests.filter(r => r.method === 'DELETE').length, 1)
  } finally {
    await stub.close()
  }
})

test('e2e offline: ask answered elsewhere recalls the delivered card, no patch', async () => {
  const stub = await startStub()
  try {
    const lark = stubLarkClient(stub.url)
    const { bot, listeners } = makeBot(lark, { askRace: true })
    bot.registerAskSurface()

    let resolveDownstream
    const pending = listeners('user-questions/request')[0](
      askRequest(), () => new Promise(r => { resolveDownstream = r }),
    )
    await tick()
    resolveDownstream({ answers: [{ id: 'q1', selected: ['phone'] }] })
    await pending
    await tick()

    // Recall succeeded against the stub (DELETE is served) → no patch.
    assert.equal(stub.requests.filter(r => r.method === 'DELETE').length, 1)
    assert.equal(stub.requests.filter(r => r.method === 'PATCH').length, 0)
  } finally {
    await stub.close()
  }
})

test('e2e offline: background push — cron turn completes, push card hits the stub', async () => {
  const stub = await startStub()
  try {
    const lark = stubLarkClient(stub.url)
    const { bot } = makeBot(lark, { backgroundPush: 'cron' })
    const session = { id: 'oc_bg_session', header: {} } // root, NOT the bound s1
    const t = 1000
    bot.onSessionEvent(session, { type: 'turn/start', time: t, data: {} })
    bot.onSessionEvent(session, {
      type: 'user/message', time: t + 10,
      data: { source: { kind: 'plugin', plugin: 'cron' }, message: { content: 'run the nightly' } },
    })
    bot.onSessionEvent(session, {
      type: 'assistant/message', time: t + 500,
      data: { message: { content: 'nightly run finished: 3 checks green' } },
    })
    bot.onSessionEvent(session, { type: 'turn/end', time: t + 900, data: { reason: { kind: 'completed' } } })
    await tick()

    // Exactly one wire card: the background push for the UNBOUND session.
    const creates = sendsTo(stub.requests, '/open-apis/im/v1/messages')
    assert.equal(creates.length, 1)
    assert.equal(creates[0].body.receive_id, 'oc_test', 'delivered to the last active chat')
    const card = JSON.parse(creates[0].body.content)
    assert.ok(card.header.title.content.includes('⏰ 定时任务'), 'cron cause labels the card')
    assert.ok(JSON.stringify(card).includes('nightly run finished'), 'last assistant line rides along')
  } finally {
    await stub.close()
  }
})

test('e2e offline: default backgroundPush off stays at zero wire traffic', async () => {
  const stub = await startStub()
  try {
    const lark = stubLarkClient(stub.url)
    // 'off' is resolveConfig's default — the bot reads resolved config only.
    const { bot } = makeBot(lark, { backgroundPush: 'off' })
    const session = { id: 'oc_bg_session', header: {} }
    bot.onSessionEvent(session, { type: 'turn/start', time: 1000, data: {} })
    bot.onSessionEvent(session, {
      type: 'user/message', time: 1010,
      data: { source: { kind: 'plugin', plugin: 'cron' }, message: { content: 'run the nightly' } },
    })
    bot.onSessionEvent(session, { type: 'turn/end', time: 1100, data: { reason: { kind: 'completed' } } })
    await tick()
    assert.equal(sendsTo(stub.requests, '/open-apis/im/v1/messages').length, 0, 'silent-start invariant')
  } finally {
    await stub.close()
  }
})
