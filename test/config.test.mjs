import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Config,
  NON_VOLATILE_KEYS,
  PLAIN_SECRET_KEYS,
  REF_NAME_PATTERN,
  VOLATILE_KEYS,
  resolveConfig,
  validateConfigWrite,
} from '../lib/config.js'

test('defaults apply for an empty config', () => {
  const resolved = resolveConfig({}, {})
  assert.equal(resolved.mode, 'on')
  assert.equal(resolved.domain, 'feishu')
  assert.deepEqual(resolved.operators, [])
  assert.equal(resolved.statusIntervalMs, 5000)
  assert.equal(resolved.bodySegmentChars, 3500)
  assert.equal(resolved.appIdRef, 'DSH_FEISHU_APP_ID')
  assert.equal(resolved.appSecretRef, 'DSH_FEISHU_APP_SECRET')
  assert.equal(resolved.appId, undefined)
  assert.equal(resolved.appSecret, undefined)
})

test('unknown config keys throw (a typo must not silently disarm)', () => {
  assert.throws(() => resolveConfig({ operator: ['ou_a'] }, {}), /unknown config key "operator"/)
})

test('env supplies credentials when config omits them', () => {
  const resolved = resolveConfig({}, {
    DSH_FEISHU_APP_ID: 'cli_a',
    DSH_FEISHU_APP_SECRET: 'sec',
  })
  assert.equal(resolved.appId, 'cli_a')
  assert.equal(resolved.appSecret, 'sec')
})

test('config credentials win over env', () => {
  const resolved = resolveConfig(
    { appId: 'cli_config', appSecret: 'sec_config' },
    { DSH_FEISHU_APP_ID: 'cli_env', DSH_FEISHU_APP_SECRET: 'sec_env' },
  )
  assert.equal(resolved.appId, 'cli_config')
  assert.equal(resolved.appSecret, 'sec_config')
})

test('mode off and domain lark are honored', () => {
  const resolved = resolveConfig({ mode: 'off', domain: 'lark' }, {})
  assert.equal(resolved.mode, 'off')
  assert.equal(resolved.domain, 'lark')
})

test('out-of-range numeric options throw', () => {
  assert.throws(() => resolveConfig({ statusIntervalMs: 1000 }, {}), /statusIntervalMs/)
  assert.throws(() => resolveConfig({ bodySegmentChars: 100 }, {}), /bodySegmentChars/)
})

test('progressIntervalMs is gone with the progress-card feature (unknown key)', () => {
  assert.throws(() => resolveConfig({ progressIntervalMs: 60000 }, {}), /unknown config key "progressIntervalMs"/)
})

test('resumeListStyle defaults to auto', () => {
  assert.equal(resolveConfig({}, {}).resumeListStyle, 'auto')
})

test('resumeListStyle accepts table/list overrides', () => {
  assert.equal(resolveConfig({ resumeListStyle: 'table' }, {}).resumeListStyle, 'table')
  assert.equal(resolveConfig({ resumeListStyle: 'list' }, {}).resumeListStyle, 'list')
})

test('unknown resumeListStyle value throws', () => {
  // The static schema rejects it at runtime via the unknown-value union.
  assert.throws(() => resolveConfig({ resumeListStyle: 'plain' }, {}), /resumeListStyle/)
})

test('btwContextMessages defaults to 6', () => {
  assert.equal(resolveConfig({}, {}).btwContextMessages, 6)
})

test('btwContextMessages accepts 0..50 and rejects the rest', () => {
  assert.equal(resolveConfig({ btwContextMessages: 0 }, {}).btwContextMessages, 0)
  assert.equal(resolveConfig({ btwContextMessages: 50 }, {}).btwContextMessages, 50)
  assert.throws(() => resolveConfig({ btwContextMessages: 51 }, {}), /btwContextMessages/)
  assert.throws(() => resolveConfig({ btwContextMessages: -1 }, {}), /btwContextMessages/)
  assert.throws(() => resolveConfig({ btwContextMessages: 1.5 }, {}), /btwContextMessages/)
})

test('backgroundPush defaults to off and accepts the three modes', () => {
  assert.equal(resolveConfig({}, {}).backgroundPush, 'off')
  assert.equal(resolveConfig({ backgroundPush: 'cron' }, {}).backgroundPush, 'cron')
  assert.equal(resolveConfig({ backgroundPush: 'all' }, {}).backgroundPush, 'all')
})

test('backgroundPush env override picks up cron/all and coerces junk to off', () => {
  assert.equal(resolveConfig({}, { DSH_FEISHU_BACKGROUND_PUSH: 'cron' }).backgroundPush, 'cron')
  assert.equal(resolveConfig({}, { DSH_FEISHU_BACKGROUND_PUSH: 'all' }).backgroundPush, 'all')
  assert.equal(resolveConfig({}, { DSH_FEISHU_BACKGROUND_PUSH: 'loud' }).backgroundPush, 'off')
  assert.equal(resolveConfig({ backgroundPush: 'cron' }, { DSH_FEISHU_BACKGROUND_PUSH: 'all' }).backgroundPush, 'cron')
})

test('roundButtons defaults to off and accepts on/off', () => {
  assert.equal(resolveConfig({}, {}).roundButtons, 'off')
  assert.equal(resolveConfig({ roundButtons: 'on' }, {}).roundButtons, 'on')
  assert.equal(resolveConfig({ roundButtons: 'off' }, {}).roundButtons, 'off')
})

test('roundButtons env override picks up on/off and coerces junk to off', () => {
  assert.equal(resolveConfig({}, { DSH_FEISHU_ROUND_BUTTONS: 'on' }).roundButtons, 'on')
  assert.equal(resolveConfig({}, { DSH_FEISHU_ROUND_BUTTONS: 'off' }).roundButtons, 'off')
  assert.equal(resolveConfig({}, { DSH_FEISHU_ROUND_BUTTONS: 'loud' }).roundButtons, 'off')
  assert.equal(resolveConfig({ roundButtons: 'on' }, { DSH_FEISHU_ROUND_BUTTONS: 'off' }).roundButtons, 'on')
})

test('roundButtons is a known config key (typo guard stays intact)', () => {
  assert.throws(() => resolveConfig({ roundButton: 'on' }, {}), /unknown config key "roundButton"/)
})

test('askRace defaults to true; askRouterTakeover defaults to false', () => {
  const resolved = resolveConfig({}, {})
  assert.equal(resolved.askRace, true)
  assert.equal(resolved.askRouterTakeover, false)
})

test('askRace / askRouterTakeover accept explicit config values', () => {
  const resolved = resolveConfig({ askRace: false, askRouterTakeover: true }, {})
  assert.equal(resolved.askRace, false)
  assert.equal(resolved.askRouterTakeover, true)
})

test('DSH_FEISHU_ASK_RACE / DSH_FEISHU_ASK_ROUTER_TAKEOVER env overrides are read', () => {
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_RACE: 'off' }).askRace, false)
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_RACE: 'false' }).askRace, false)
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_ROUTER_TAKEOVER: 'on' }).askRouterTakeover, true)
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_RACE: 'loud', DSH_FEISHU_ASK_ROUTER_TAKEOVER: 'junk' }).askRace, true)
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_ROUTER_TAKEOVER: 'junk' }).askRouterTakeover, false)
  assert.equal(resolveConfig({ askRace: false }, { DSH_FEISHU_ASK_RACE: 'on' }).askRace, false, 'config wins over env')
})

test('askRace / askRouterTakeover are known config keys (typo guard stays intact)', () => {
  assert.throws(() => resolveConfig({ askRce: true }, {}), /unknown config key "askRce"/)
  assert.throws(() => resolveConfig({ askRouterTakeoverX: true }, {}), /unknown config key/)
})

// ------------------------------------- issue #26 ② foreignAskAnswer / ③ askTimeoutMs --

test('foreignAskAnswer defaults to off and accepts off/on', () => {
  assert.equal(resolveConfig({}, {}).foreignAskAnswer, 'off')
  assert.equal(resolveConfig({ foreignAskAnswer: 'on' }, {}).foreignAskAnswer, 'on')
  assert.equal(resolveConfig({ foreignAskAnswer: 'off' }, {}).foreignAskAnswer, 'off')
})

test('foreignAskAnswer env override reads on/off; junk is ignored; config wins', () => {
  assert.equal(resolveConfig({}, { DSH_FEISHU_FOREIGN_ASK_ANSWER: 'on' }).foreignAskAnswer, 'on')
  assert.equal(resolveConfig({}, { DSH_FEISHU_FOREIGN_ASK_ANSWER: 'off' }).foreignAskAnswer, 'off')
  assert.equal(resolveConfig({}, { DSH_FEISHU_FOREIGN_ASK_ANSWER: 'junk' }).foreignAskAnswer, 'off')
  assert.equal(
    resolveConfig({ foreignAskAnswer: 'off' }, { DSH_FEISHU_FOREIGN_ASK_ANSWER: 'on' }).foreignAskAnswer,
    'off',
    'config wins over env',
  )
})

test('foreignAskAnswer rejects an unknown value and is a known key (typo guard)', () => {
  assert.throws(() => resolveConfig({ foreignAskAnswer: 'maybe' }, {}), /foreignAskAnswer/)
  assert.throws(() => resolveConfig({ foreignAnswer: 'on' }, {}), /unknown config key/)
})

test('askTimeoutMs defaults to 0 (watchdog off)', () => {
  assert.equal(resolveConfig({}, {}).askTimeoutMs, 0)
})

test('askTimeoutMs accepts 0..3600000 and rejects out-of-range / non-integers', () => {
  assert.equal(resolveConfig({ askTimeoutMs: 1 }, {}).askTimeoutMs, 1)
  assert.equal(resolveConfig({ askTimeoutMs: 3600000 }, {}).askTimeoutMs, 3600000)
  assert.throws(() => resolveConfig({ askTimeoutMs: -1 }, {}), /askTimeoutMs/)
  assert.throws(() => resolveConfig({ askTimeoutMs: 3600001 }, {}), /askTimeoutMs/)
  assert.throws(() => resolveConfig({ askTimeoutMs: 1.5 }, {}), /askTimeoutMs/)
})

test('askTimeoutMs env override reads a number; junk is ignored; config wins', () => {
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_TIMEOUT_MS: '30000' }).askTimeoutMs, 30000)
  assert.equal(resolveConfig({}, { DSH_FEISHU_ASK_TIMEOUT_MS: 'junk' }).askTimeoutMs, 0)
  assert.equal(
    resolveConfig({ askTimeoutMs: 5000 }, { DSH_FEISHU_ASK_TIMEOUT_MS: '30000' }).askTimeoutMs,
    5000,
    'config wins over env',
  )
})

test('askTimeoutMs is a known key (typo guard stays intact)', () => {
  assert.throws(() => resolveConfig({ askTimeOutMs: 100 }, {}), /unknown config key/)
})

test('DSH_FEISHU_OPERATORS is appended to config.operators (the documented env override actually reads)', () => {
  assert.deepEqual(resolveConfig({ operators: ['ou_a'] }, { DSH_FEISHU_OPERATORS: 'ou_b,ou_c' }).operators, ['ou_a', 'ou_b', 'ou_c'])
  assert.deepEqual(resolveConfig({}, { DSH_FEISHU_OPERATORS: 'ou_b' }).operators, ['ou_b'])
})

test('DSH_FEISHU_OPERATORS entries are trimmed and empty items dropped', () => {
  assert.deepEqual(
    resolveConfig({}, { DSH_FEISHU_OPERATORS: ' ou_b ,  ,ou_c,,' }).operators,
    ['ou_b', 'ou_c'],
  )
})

test('DSH_FEISHU_OPERATORS absent/blank leaves the config list untouched', () => {
  assert.deepEqual(resolveConfig({}, {}).operators, [])
  assert.deepEqual(resolveConfig({}, { DSH_FEISHU_OPERATORS: '' }).operators, [])
  assert.deepEqual(resolveConfig({}, { DSH_FEISHU_OPERATORS: '   ' }).operators, [])
  assert.deepEqual(resolveConfig({ operators: ['ou_a'] }, {}).operators, ['ou_a'])
})

test('resolveConfig keeps legal custom ref names', () => {
  const resolved = resolveConfig({ appIdRef: 'MY_CUSTOM_REF', appSecretRef: 'MY_OTHER_REF' })
  assert.equal(resolved.appIdRef, 'MY_CUSTOM_REF')
  assert.equal(resolved.appSecretRef, 'MY_OTHER_REF')
})

test('resolveConfig swaps invalid ref names (host credentials grammar) for the defaults', () => {
  // Host REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/ — hyphenated names brick the
  // next boot when the credentials service parses the document.
  const resolved = resolveConfig({ appIdRef: 'dsh-feishu-app-id', appSecretRef: 'dsh-feishu-app-secret' })
  assert.equal(resolved.appIdRef, 'DSH_FEISHU_APP_ID')
  assert.equal(resolved.appSecretRef, 'DSH_FEISHU_APP_SECRET')
})

// ------------------------------------------------ navbarEntry + write policy --

test('navbarEntry defaults to show in both the schema and resolveConfig', () => {
  // Volatile slots mount as live refs; the schema default is read via get().
  assert.equal(Config({}).navbarEntry.get(), 'show')
  assert.equal(resolveConfig({}, {}).navbarEntry, 'show')
  assert.equal(resolveConfig({ navbarEntry: 'auto' }, {}).navbarEntry, 'auto')
  assert.equal(resolveConfig({ navbarEntry: 'hide' }, {}).navbarEntry, 'hide')
  assert.throws(() => resolveConfig({ navbarEntry: 'always' }, {}), /navbarEntry/)
})

test('VOLATILE_KEYS / NON_VOLATILE_KEYS / PLAIN_SECRET_KEYS are disjoint and cover all 21 schema keys', () => {
  const schemaKeys = Object.keys(Config({}))
  const all = [...VOLATILE_KEYS, ...NON_VOLATILE_KEYS, ...PLAIN_SECRET_KEYS]
  assert.equal(schemaKeys.length, 21)
  assert.equal(new Set(all).size, all.length, 'a key must not belong to two policy sets')
  assert.deepEqual([...all].sort(), [...schemaKeys].sort())
})

test('validateConfigWrite accepts every non-volatile key with a valid value', () => {
  const valid = {
    mode: 'on',
    domain: 'feishu',
    baseUrl: 'http://127.0.0.1:8787',
    operators: ['ou_a'],
    stateScope: 'shared',
    appIdRef: 'DSH_FEISHU_APP_ID',
    appSecretRef: 'MY_CUSTOM_SECRET',
  }
  assert.deepEqual([...NON_VOLATILE_KEYS].sort(), Object.keys(valid).sort())
  for (const key of NON_VOLATILE_KEYS) {
    assert.equal(validateConfigWrite(key, valid[key]), undefined, `valid ${key} must be writable`)
  }
  // The other enum branches are legal too.
  assert.equal(validateConfigWrite('mode', 'off'), undefined)
  assert.equal(validateConfigWrite('domain', 'lark'), undefined)
  assert.equal(validateConfigWrite('stateScope', 'isolated'), undefined)
  assert.equal(validateConfigWrite('operators', []), undefined)
})

test('validateConfigWrite rejects volatile keys, plaintext secrets, and unknown keys', () => {
  for (const key of VOLATILE_KEYS) {
    assert.match(validateConfigWrite(key, 'x') ?? '', /volatile/, `${key} is volatile`)
  }
  for (const key of PLAIN_SECRET_KEYS) {
    assert.match(validateConfigWrite(key, 'x') ?? '', /plaintext secret/, `${key} is a secret`)
  }
  assert.match(validateConfigWrite('typoKey', 'x') ?? '', /unknown config key/)
  assert.match(validateConfigWrite('', 'x') ?? '', /unknown config key/)
})

test('validateConfigWrite rejects invalid enum values, operator lists, and ref names', () => {
  const invalid = [
    ['mode', 'loud'], ['mode', undefined],
    ['domain', 'feishu-cn'], ['domain', 1],
    ['stateScope', 'global'], ['stateScope', null],
    ['operators', 'ou_a'], ['operators', ''], ['operators', ['ou_a', '']], ['operators', [1]],
    ['appIdRef', ''], ['appIdRef', '1REF'], ['appIdRef', 'bad-ref'], ['appIdRef', 'has space'],
    ['appSecretRef', 'REF.X'], ['appSecretRef', 42],
  ]
  for (const [key, value] of invalid) {
    assert.notEqual(validateConfigWrite(key, value), undefined, `${key}=${JSON.stringify(value)} must be rejected`)
  }
  assert.equal(REF_NAME_PATTERN.test('DSH_FEISHU_APP_ID'), true)
  assert.equal(REF_NAME_PATTERN.test('_ref1'), true)
  assert.equal(REF_NAME_PATTERN.test('1ref'), false)
  assert.equal(REF_NAME_PATTERN.test('dsh-feishu'), false)
})

// ------------------------------------------------- baseUrl injection seam (#19) --

test('baseUrl seam: unset by default — official domains stay (zero default change)', () => {
  assert.equal(resolveConfig({}, {}).baseUrl, undefined)
  assert.equal(resolveConfig({ baseUrl: '' }, { DSH_FEISHU_BASE_URL: '' }).baseUrl, undefined)
  assert.equal(resolveConfig({ baseUrl: '   ' }, {}).baseUrl, undefined)
})

test('baseUrl seam: config beats env override (same family as credentials)', () => {
  const resolved = resolveConfig(
    { baseUrl: 'http://127.0.0.1:8787' },
    { DSH_FEISHU_BASE_URL: 'http://127.0.0.1:9999' },
  )
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:8787')
  assert.equal(
    resolveConfig({}, { DSH_FEISHU_BASE_URL: 'http://127.0.0.1:9999' }).baseUrl,
    'http://127.0.0.1:9999',
  )
  // Values are trimmed; schema rejects nothing else — a URL is just a string.
  assert.equal(resolveConfig({ baseUrl: '  http://stub.local:1  ' }, {}).baseUrl, 'http://stub.local:1')
})

test('baseUrl seam: schema default is blank, non-volatile, panel-writable', () => {
  assert.equal(Config({}).baseUrl, '')
  assert.equal(validateConfigWrite('baseUrl', 'http://127.0.0.1:8787'), undefined)
  assert.notEqual(validateConfigWrite('baseUrl', ''), undefined)
  assert.notEqual(validateConfigWrite('baseUrl', '   '), undefined)
  assert.notEqual(validateConfigWrite('baseUrl', 42), undefined)
  assert.throws(() => Config({ baseUrl: 42 }), TypeError)
  // An unknown baseUrl-like typo still fails loud.
  assert.throws(() => resolveConfig({ baseUrlTypo: 'x' }, {}), /unknown config key/)
})

test('baseUrl seam: panel write rejects scheme-less / non-http(s) values', () => {
  // A scheme-less value would brick the next startup (REST + WS endpoint
  // discovery both point at it), so the write gate demands http(s)://.
  assert.notEqual(validateConfigWrite('baseUrl', '127.0.0.1:8787'), undefined)
  assert.notEqual(validateConfigWrite('baseUrl', 'localhost:8787'), undefined)
  assert.notEqual(validateConfigWrite('baseUrl', 'ftp://127.0.0.1:8787'), undefined)
  // The error message names the actual requirement.
  assert.match(validateConfigWrite('baseUrl', '127.0.0.1:8787'), /http:\/\/ or https:\/\//)
  // WS (non-http) schemes and surrounding whitespace are handled consistently.
  assert.equal(validateConfigWrite('baseUrl', '  https://stub.internal:8787  '), undefined)
})
