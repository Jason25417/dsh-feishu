import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FeishuBot, shouldClaimAsk } from '../lib/bot.js'

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

const ASK_QUESTIONS = [{ id: 'q1', question: 'Proceed?', header: 'Go', options: [{ label: 'phone' }, { label: 'gui' }] }]

function fakeEvents() {
  const hooks = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on(event, fn, options) {
      if (!hooks.has(event)) hooks.set(event, [])
      hooks.get(event).push({ fn, options })
      return () => true
    },
  }
  return {
    ctx,
    hooks,
    listeners: event => (hooks.get(event) ?? []).map(h => h.fn),
  }
}

/**
 * Minimal bot harness (same shape as ask-race.test.mjs's makeBot) with a
 * mute list the fake store serves fresh on every get() — exactly what the
 * claim gates read. `muteSession` (optional) is a hook awaited inside the
 * store's muteSession — the mute-race tests gate it to suspend the handler
 * mid-await. Card patches are recorded in `patches`.
 */
function makeBot({ muted = ['s1'], race = false, askSilent = false, ctx, muteSession } = {}) {
  const events = ctx === undefined ? fakeEvents() : { ctx, hooks: new Map() }
  const sends = []
  const patches = []
  const muteCalls = []
  const state = { lastChatId: 'oc_test', displayThink: false, boundSessionId: 's1', picker: undefined, mutedSessions: muted, askSilent }
  const bot = new FeishuBot({
    ctx: events.ctx,
    config: { statusIntervalMs: 60000, bodySegmentChars: 3500, askRace: race },
    lark: {
      async sendCard(_chatId, card) { sends.push(card); return 'm1' },
      async patchCard(id, card) { patches.push({ id, card }); return true },
      async start() {},
      close() {},
    },
    binder: { getSessionId: () => 's1', getAgent: () => undefined, isReadOnlyView: () => false, dispose: async () => {} },
    store: {
      ready: async () => {},
      get: () => state,
      async update(p) { Object.assign(state, p) },
      // Mirrors the real muteSession (dedup write) behind the test hook.
      async muteSession(id) {
        muteCalls.push(id)
        await muteSession?.(id)
        if (!state.mutedSessions.includes(id)) state.mutedSessions = [...state.mutedSessions, id]
      },
      // Mirrors the real unmuteSession (remove, absent is a no-op).
      async unmuteSession(id) {
        state.mutedSessions = state.mutedSessions.filter(x => x !== id)
      },
    },
    allowlist: new Set(['ou_op']),
    now: () => 1000,
  })
  return { bot, events, sends, patches, muteCalls, state }
}

const askRequest = id => ({
  questions: ASK_QUESTIONS,
  agent: { session: { id } },
})

const approvalRequest = id => ({
  toolName: 'bash',
  reason: 'run tests',
  agent: { session: { id } },
})

// ---------------------------------------------------------------- ask gates --

test('waterfall (non-race): a muted session is NOT claimed — next() answers verbatim, no card', async () => {
  const { bot, events, sends } = makeBot({ muted: ['s1'] })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  let downstreamCalled = 0
  const result = await listener(askRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-answer'
  })
  await tick()
  assert.equal(result, 'downstream-answer')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [], 'a muted ask must never open a card')
})

test('waterfall race: a muted session delegates via next() instead of forking a card', async () => {
  const { bot, events, sends } = makeBot({ muted: ['s1'], race: true })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  let downstreamCalled = 0
  const result = await listener(askRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-answer'
  })
  await tick()
  assert.equal(result, 'downstream-answer')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [])
})

test('router claim callback: muted → false (router hands the ask to another surface)', () => {
  const claimed = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: key => key === 'askSurfaces'
      ? { register(surface) { claimed.push(surface); return () => {} } }
      : undefined,
    on(_event, _fn, _options) { return () => true },
  }
  const { bot } = makeBot({ muted: ['s1'], ctx })
  bot.registerAskSurface()
  const surface = claimed[0]
  assert.equal(typeof surface.claim, 'function')
  assert.equal(surface.claim(askRequest('s1')), false, 'muted bound session must not be claimed')

  // Control: the same claim on an unmuted bot sharing the router stays true.
  const unmuted = makeBot({ muted: [], ctx })
  unmuted.bot.registerAskSurface()
  const unmutedSurface = claimed[1]
  assert.equal(unmutedSurface.claim(askRequest('s1')), true, 'an unmuted session still claims (control)')
})

test('control: an unmuted session still claims the waterfall and opens the card', async () => {
  const { bot, events, sends } = makeBot({ muted: [] })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  let downstreamCalled = 0
  const pending = listener(askRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-answer'
  })
  await tick()
  assert.equal(downstreamCalled, 0)
  assert.equal(sends.length, 1, 'unmuted ask opens the phone card as before')
  // The card stays pending (answered via onCardAction) — drop the reference.
  pending.catch(() => undefined)
})

// ------------------------------------------------------------ approval gates --

test('approval waterfall (non-race): a muted session delegates via next()', async () => {
  const { bot, events, sends } = makeBot({ muted: ['s1'] })
  bot.registerApprovalSurface()
  const listener = events.listeners('approval/request')[0]
  let downstreamCalled = 0
  const result = await listener(approvalRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-outcome'
  })
  await tick()
  assert.equal(result, 'downstream-outcome')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [], 'a muted approval must never open a card')
})

test('approval race: a muted session delegates via next() instead of forking a card', async () => {
  const { bot, events, sends } = makeBot({ muted: ['s1'], race: true })
  bot.registerApprovalSurface()
  const listener = events.listeners('approval/request')[0]
  let downstreamCalled = 0
  const result = await listener(approvalRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-outcome'
  })
  await tick()
  assert.equal(result, 'downstream-outcome')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [])
})

// ----------------------------------------------- unified claim gate (ask silent) --

test('pure shouldClaimAsk: silent → false; restored → true; muted → false; bound → true', () => {
  const base = { askSilent: false, mutedSessions: [], boundSessionId: 's1', requestSessionId: 's1' }
  assert.equal(shouldClaimAsk(base), true, 'a normal bound request is claimed')
  assert.equal(shouldClaimAsk({ ...base, askSilent: true }), false, 'global silence (/feishu-plugin ask off) claims nothing')
  assert.equal(shouldClaimAsk({ ...base, mutedSessions: ['s1'] }), false, 'a muted session is not claimed')
  // Silence composes with mute and foreign ids — any single false blocks the claim.
  assert.equal(shouldClaimAsk({ ...base, askSilent: true, mutedSessions: ['s1'] }), false)
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: 'other' }), false, 'a foreign session is not claimed')
  assert.equal(shouldClaimAsk({ ...base, boundSessionId: undefined }), false, 'unbound claims nothing')
  // An ABSENT request id means the bound session itself (legacy shape).
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: undefined }), true)
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: undefined, askSilent: true }), false)
})

test('issue #26 ② foreignAskAnswer=on claims a foreign session; off/absent still delegate', () => {
  const base = {
    askSilent: false,
    mutedSessions: [],
    boundSessionId: 's1',
    requestSessionId: 'foreign-9999',
  }
  assert.equal(shouldClaimAsk(base), false, 'default (off) never claims a foreign ask')
  assert.equal(shouldClaimAsk({ ...base, foreignAskAnswer: 'off' }), false)
  assert.equal(shouldClaimAsk({ ...base, foreignAskAnswer: 'on' }), true, 'on claims the foreign ask')
  // Every other veto still holds with foreignAskAnswer on.
  assert.equal(shouldClaimAsk({ ...base, foreignAskAnswer: 'on', askSilent: true }), false)
  assert.equal(shouldClaimAsk({ ...base, foreignAskAnswer: 'on', mutedSessions: ['foreign-9999'] }), false)
  // A malformed empty request id is never claimed even with the switch on.
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: '', foreignAskAnswer: 'on' }), false)
  // An unbound bot claims nothing regardless of the switch.
  assert.equal(shouldClaimAsk({ ...base, boundSessionId: undefined, foreignAskAnswer: 'on' }), false)
  // A bound request stays claimed in both modes.
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: 's1', foreignAskAnswer: 'on' }), true)
})

test('pure shouldClaimAsk: null never mints the phantom id "null"; "" stays foreign; a "" bound id is unbound', () => {
  const base = { askSilent: false, mutedSessions: [], boundSessionId: 's1', requestSessionId: 's1' }
  // A null request id is an ABSENT id → the bound session itself (claimed),
  // never String(null) === 'null'.
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: null }), true)
  // The phantom guard: muting the literal "null" must NOT block a null-id
  // request — the mute id resolves to the bound session, not String(null).
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: null, mutedSessions: ['null'] }), true)
  // A present-but-empty '' id stays foreign (historical claimsAskSession
  // verdict) — delegating is the aligned behavior, never a bound-id fallback.
  assert.equal(shouldClaimAsk({ ...base, requestSessionId: '' }), false)
  // A '' bound id is as good as unbound — nothing is claimed.
  assert.equal(shouldClaimAsk({ ...base, boundSessionId: '' }), false)
  assert.equal(shouldClaimAsk({ ...base, boundSessionId: '', requestSessionId: undefined }), false)
})

test('ask-silent gate: a silenced bot delegates every ask via next(), no card; ask on restores', async () => {
  const { bot, events, sends, state } = makeBot({ askSilent: true, muted: [] })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  let downstreamCalled = 0
  const result = await listener(askRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-answer'
  })
  await tick()
  assert.equal(result, 'downstream-answer')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [], 'a silenced ask must never open a card')
  // /feishu-plugin ask on → askSilent false → the gate claims again.
  state.askSilent = false
  const pending = listener(askRequest('s1'), async () => 'downstream-answer')
  await tick()
  assert.equal(downstreamCalled, 1, 'the count stays at the FIRST delegation — the restored gate answered on the phone, downstream not called again')
  assert.equal(sends.length, 1, 'ask on re-opens the phone card')
  pending.catch(() => undefined)
})

test('router claim callback: silent → false, restored → true (through the same unified gate)', () => {
  const claimed = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: key => key === 'askSurfaces'
      ? { register(surface) { claimed.push(surface); return () => {} } }
      : undefined,
    on(_event, _fn, _options) { return () => true },
  }
  const { bot, state } = makeBot({ askSilent: true, muted: [], ctx })
  bot.registerAskSurface()
  assert.equal(claimed[0].claim(askRequest('s1')), false, 'silence must not be claimed by the router surface')
  state.askSilent = false
  assert.equal(claimed[0].claim(askRequest('s1')), true, 'ask on restores the router claim')
})

// ------------------------------------- ask-silent gates on the race paths --

test('ask-silent raceAsk: a silenced bot delegates via next() instead of racing a card', async () => {
  const { bot, events, sends } = makeBot({ askSilent: true, muted: [], race: true })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  let downstreamCalled = 0
  const result = await listener(askRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-answer'
  })
  await tick()
  assert.equal(result, 'downstream-answer')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [], 'a silenced raceAsk must never fork a card')
})

test('ask-silent approval (non-race): a silenced bot delegates via next()', async () => {
  const { bot, events, sends } = makeBot({ askSilent: true, muted: [] })
  bot.registerApprovalSurface()
  const listener = events.listeners('approval/request')[0]
  let downstreamCalled = 0
  const result = await listener(approvalRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-outcome'
  })
  await tick()
  assert.equal(result, 'downstream-outcome')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [], 'a silenced approval must never open a card')
})

test('ask-silent raceApproval: a silenced bot delegates via next() instead of racing a card', async () => {
  const { bot, events, sends } = makeBot({ askSilent: true, muted: [], race: true })
  bot.registerApprovalSurface()
  const listener = events.listeners('approval/request')[0]
  let downstreamCalled = 0
  const result = await listener(approvalRequest('s1'), async () => {
    downstreamCalled += 1
    return 'downstream-outcome'
  })
  await tick()
  assert.equal(result, 'downstream-outcome')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [])
})

// --------------------------------------------------- mute tap card patches --

const muteTap = questionId => ({
  operator: { open_id: 'ou_op' },
  action: { tag: 'button', value: { action: 'dsh_feishu_ask_mute', question_id: questionId } },
})

const submitTap = questionId => ({
  operator: { open_id: 'ou_op' },
  action: { tag: 'button', value: { action: 'dsh_feishu_ask_submit', question_id: questionId }, form_value: { q_0: 'phone' } },
})

test('mute vs submit race: a submit landing while the mute write is suspended wins — the answered terminal card survives', async () => {
  let releaseMute
  const gate = new Promise(resolve => { releaseMute = resolve })
  const { bot, events, sends, patches } = makeBot({ muted: [], muteSession: () => gate })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  const pending = listener(askRequest('s1'), async () => 'downstream-answer')
  await tick()
  assert.equal(sends.length, 1)
  const entry = [...bot.pendingAsks.values()][0]
  assert.ok(entry !== undefined)

  // Tap 🔕: the handler suspends inside the gated store.muteSession.
  bot.onCardAction(muteTap(entry.questionId))
  await tick()
  assert.equal(patches.length, 0, 'the muted patch waits behind the suspended mute write')

  // The operator submits the form while the mute write is still suspended —
  // the submit's terminal patch queues behind the in-flight mute handler.
  bot.onCardAction(submitTap(entry.questionId))
  await tick()
  releaseMute()

  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['phone'] }] }, 'the submit settles the ask')
  await tick()
  assert.equal(patches.length, 1, 'only the answered terminal patch may fire — a queued muted patch would resurrect a zombie form card')
  assert.equal(patches[0].card.header.title.content, '✅ 已收到回答')
})

test('mute vs abort race: an aborted ask keeps its cancelled terminal card, the muted patch never fires', async () => {
  let releaseMute
  const gate = new Promise(resolve => { releaseMute = resolve })
  const { bot, events, patches } = makeBot({ muted: [], muteSession: () => gate })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  const ac = new AbortController()
  const pending = listener({ ...askRequest('s1'), signal: ac.signal }, async () => 'downstream-answer')
  // Attach the rejection assertion NOW — the abort below rejects the ask
  // promise while the mute write is still gated, and an unhandled rejection
  // would fail the test before releaseMute() runs.
  const aborted = assert.rejects(pending, /aborted before the user answered/)
  await tick()
  const entry = [...bot.pendingAsks.values()][0]

  bot.onCardAction(muteTap(entry.questionId))
  await tick()
  ac.abort() // turn abort dismisses the card while the mute write hangs
  await tick()
  releaseMute()
  await tick()

  await aborted
  assert.equal(patches.length, 1, 'the dismissed terminal patch survives; the muted patch is dropped')
  assert.equal(patches[0].card.header.title.content, '⏹ 提问已取消')
})

test('a repeated 🔕 tap does not re-patch the muted notice (entry.muted idempotent), the ask stays submittable', async () => {
  const { bot, events, sends, patches } = makeBot({ muted: [] })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  const pending = listener(askRequest('s1'), async () => 'downstream-answer')
  await tick()
  const entry = [...bot.pendingAsks.values()][0]

  bot.onCardAction(muteTap(entry.questionId))
  await tick()
  bot.onCardAction(muteTap(entry.questionId))
  await tick()

  assert.equal(patches.length, 1, 'the second tap must not patch again')
  assert.equal(patches[0].card.header.title.content, '🔕 已屏蔽此会话')
  assert.equal(bot.pendingAsks.has(entry.questionId), true, 'the pending ask stays OPEN')
  pending.catch(() => undefined)
})

// ------------------------------------------------------------- /status text --

test('/status text: the think/ask hints name /feishu-plugin, never the removed /display', () => {
  const { bot } = makeBot({ muted: ['s1'] })
  const text = bot.statusText()
  assert.doesNotMatch(text, /\/display/)
  assert.match(text, /\/feishu-plugin think on\|off/)
  assert.match(text, /\/feishu-plugin ask on\|off/)
})

// ------------------------------------------- null / empty request session ids --

test('a null request session id claims as the bound session — the card names the bound id, never "null"', async () => {
  const { bot, events, sends } = makeBot({ muted: [] })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  const pending = listener(askRequest(null), async () => 'downstream-answer')
  await tick()
  assert.equal(sends.length, 1, 'a null id is an absent id — the bound session is claimed')
  const subtitle = sends[0].header.subtitle.content
  assert.match(subtitle, /会话 s1 ·/, `the card names the bound session: ${subtitle}`)
  assert.ok(!subtitle.includes('null'), `no phantom "null" id may leak into the label: ${subtitle}`)
  const entry = [...bot.pendingAsks.values()][0]
  assert.equal(entry.sessionId, 's1', 'the pending ask caches the bound id (a mute tap mutes "s1", not "null")')
  pending.catch(() => undefined)
})

test('an empty-string request session id stays foreign end-to-end — delegated via next(), no card', async () => {
  const { bot, events, sends } = makeBot({ muted: [] })
  bot.registerAskSurface()
  const listener = events.listeners('user-questions/request')[0]
  let downstreamCalled = 0
  const result = await listener(askRequest(''), async () => {
    downstreamCalled += 1
    return 'downstream-answer'
  })
  await tick()
  assert.equal(result, 'downstream-answer')
  assert.equal(downstreamCalled, 1)
  assert.deepEqual(sends, [], 'a present-but-empty id is never claimed, so no bound-id label can be minted')
})

// ------------------------------------------------- askSourceLabel degradation --

test('a throwing sessions registry degrades the source label to the bare id prefix — the card still opens', async () => {
  const warns = []
  const hooks = new Map()
  const ctx = {
    logger: { info() {}, warn(msg, ...args) { warns.push(msg) }, error() {} },
    get(key) {
      if (key === 'sessions') throw new Error('cannot get property "sessions" without inject')
      return undefined
    },
    on(event, fn, options) {
      if (!hooks.has(event)) hooks.set(event, [])
      hooks.get(event).push({ fn, options })
      return () => true
    },
  }
  const { bot, sends } = makeBot({ muted: [], ctx })
  bot.registerAskSurface()
  const listener = [...hooks.get('user-questions/request')][0].fn
  const pending = listener(askRequest('s1'), async () => 'downstream-answer')
  await tick()
  assert.equal(sends.length, 1, 'the label lookup failure must not fail the ask')
  const subtitle = sends[0].header.subtitle.content
  assert.match(subtitle, /会话 s1 ·/, `degraded to the bare id prefix: ${subtitle}`)
  assert.ok(!/会话 s1·/.test(subtitle), 'no cwd suffix may be appended when the registry is unreadable')
  assert.equal(warns.length, 1, 'the degradation is logged, not silent')
  pending.catch(() => undefined)
})

// ---------------------------------------------------------------- /unmute replies --

test('/unmute on a session that was never muted says so — it must not claim a release', async () => {
  const { bot, sends, state } = makeBot({ muted: [] })
  await bot.handleUnmute()
  assert.equal(sends.length, 1)
  const text = sends[0].body.elements[0].content
  assert.match(text, /不在屏蔽名单中/, `got: ${text}`)
  assert.ok(!text.includes('已解除'), `a no-op unmute must not reply 已解除: ${text}`)
  assert.deepEqual(state.mutedSessions, [])
})

test('/unmute after a mute confirms the release and really removes the session', async () => {
  const { bot, sends, state } = makeBot({ muted: ['s1'] })
  await bot.handleUnmute()
  assert.equal(sends.length, 1)
  const text = sends[0].body.elements[0].content
  assert.match(text, /已解除屏蔽 s1/, `got: ${text}`)
  assert.deepEqual(state.mutedSessions, [], 'the mute entry is gone')
})

// ------------------------------------------------- live role badge re-patch --

test('a role record on the live firehose re-patches the round card immediately — no card, no patch', async () => {
  const { bot, events, patches } = makeBot({ muted: [] })
  const roleRecord = { type: 'plugin:dsh-orchestrator/role', data: { role: 'executor', reason: 'handoff', plan: '# P', reviewRound: 0 }, time: 1000, seq: 1 }
  // No live card (cardMessageId undefined) → patchCurrentCard is a no-op.
  bot.onSessionEvent({ id: 's1' }, roleRecord)
  await tick()
  assert.deepEqual(patches, [], 'nothing to patch while no round card is up')
  // A live round card → the badge lands off-beat (same pattern as the
  // turn-stopping / request-error folds), not on the next 30s beat.
  bot.cardMessageId = 'm1'
  bot.onSessionEvent({ id: 's1' }, roleRecord)
  await tick()
  assert.equal(patches.length, 1, 'the role change re-patches the card immediately')
  // The header now carries the user prompt; the orchestrator badge rides the
  // status line (first markdown element) instead.
  assert.match(patches[0].card.body.elements[0].content, /🔧 Executor/)
})

// ---------------------------------------------------------- muted notice label --

test('the muted notice names the session with the SAME full label as the card it replaced', async () => {
  const hooks = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    // A cwd-bearing sessions registry: the label is `<id8>·repo`, not the
    // bare hash prefix the muted notice used to render.
    get: key => key === 'sessions'
      ? { get: () => ({ header: { cwd: '/Users/qingguee/repo' } }) }
      : undefined,
    on(event, fn, options) {
      if (!hooks.has(event)) hooks.set(event, [])
      hooks.get(event).push({ fn, options })
      return () => true
    },
  }
  const { bot, sends, patches } = makeBot({ muted: [], ctx })
  bot.registerAskSurface()
  const listener = [...hooks.get('user-questions/request')][0].fn
  const pending = listener(askRequest('s1'), async () => 'downstream-answer')
  await tick()
  assert.equal(sends.length, 1)
  assert.match(sends[0].header.subtitle.content, /会话 s1·repo · 共 1 个问题/, 'the original card carries the full label')

  const entry = [...bot.pendingAsks.values()][0]
  bot.onCardAction(muteTap(entry.questionId))
  await tick()

  assert.equal(patches.length, 1)
  const notice = patches[0].card
  assert.match(notice.header.subtitle.content, /会话 s1·repo · 本卡仍可提交/, `the notice keeps the full label: ${notice.header.subtitle.content}`)
  assert.match(notice.body.elements[0].content, /已屏蔽会话 \*\*s1·repo\*\*/, 'the body names the same session identifier')
  pending.catch(() => undefined)
})
