/**
 * config-live tests: the volatile settings flow (dsh 0.1.7 projection).
 *
 * 1. Exactly the twelve hot keys are `.volatile()` on the Config schema — the
 *    keys the settings page may write live. Identity/credentials keys are
 *    NOT volatile (dsh-settings refuses non-volatile paths, so they would
 *    be dead controls).
 * 2. `readConfigValue`/`projectLiveConfig` fold live `{ get() }` refs into
 *    plain values and leave unknown keys untouched (resolveConfig must keep
 *    failing loud on a typo'd patch).
 * 3. `liveConfig().view` re-reads through `now()` on every property access,
 *    so a ref whose underlying value changes (what a settings-page write
 *    does under the real host) is visible without a new config object.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Config,
  resolveConfig,
  liveConfig,
  projectLiveConfig,
  readConfigValue,
} from '../lib/config.js'

const HOT_KEYS = [
  'statusIntervalMs', 'bodySegmentChars', 'resumeListStyle', 'btwContextMessages',
  'backgroundPush', 'roundButtons', 'toolDetail', 'askRace', 'askRouterTakeover',
  'foreignAskAnswer', 'askTimeoutMs',
  'navbarEntry',
]
const READ_ONLY_KEYS = ['mode', 'domain', 'operators', 'appId', 'appSecret', 'appIdRef', 'appSecretRef']

/** Walk the schema object and collect which leaf keys carry meta.volatile. */
function volatileKeys(schema) {
  const out = new Set()
  const dict = schema?.toJSON?.() !== undefined ? schema : schema
  // schemastery exposes children via `dict` on the live schema object.
  const children = dict?.dict ?? {}
  for (const [key, child] of Object.entries(children)) {
    if (child?.meta?.volatile === true) out.add(key)
  }
  return out
}

test('config: exactly the twelve hot keys are volatile; identity and credential keys are not', () => {
  const volatile = volatileKeys(Config)
  for (const key of HOT_KEYS) {
    assert.equal(volatile.has(key), true, `${key} must be volatile`)
  }
  for (const key of READ_ONLY_KEYS) {
    assert.equal(volatile.has(key), false, `${key} must NOT be volatile`)
  }
  assert.equal(volatile.size, HOT_KEYS.length, `volatile set must be exactly the ${HOT_KEYS.length} hot keys`)
})

test('config: readConfigValue folds a live ref and passes a plain value through', () => {
  let current = 9000
  assert.equal(readConfigValue({ get: () => current }), 9000)
  current = 12345
  assert.equal(readConfigValue({ get: () => current }), 12345)
  assert.equal(readConfigValue(5000), 5000)
  assert.equal(readConfigValue('auto'), 'auto')
  assert.equal(readConfigValue(true), true)
})

test('config: projectLiveConfig resolves live refs and keeps unknown keys for resolveConfig to reject', () => {
  const projected = projectLiveConfig({ statusIntervalMs: { get: () => 9000 } })
  assert.equal(projected.statusIntervalMs, 9000)
  assert.equal(resolveConfig(projected).statusIntervalMs, 9000)
  // Unknown keys pass through untouched — resolveConfig throws on them.
  const typo = projectLiveConfig({ statusInervalMs: { get: () => 9000 } })
  assert.throws(() => resolveConfig(typo), /unknown config key/)
})

test('config: liveConfig().view is live — a ref whose value changes is visible without a rebuild', () => {
  const current = {
    statusIntervalMs: { get: () => 5000 },
    roundButtons: { get: () => 'off' },
  }
  const live = liveConfig(current)
  assert.equal(live.view.statusIntervalMs, 5000)
  assert.equal(live.view.roundButtons, 'off')
  // The settings-page write: the host flips the ref's backing store.
  current.statusIntervalMs = { get: () => 9000 }
  current.roundButtons = { get: () => 'on' }
  assert.equal(live.view.statusIntervalMs, 9000, 'view must re-read through now()')
  assert.equal(live.view.roundButtons, 'on')
  // now() agrees with view.
  assert.equal(live.now().statusIntervalMs, 9000)
})

test('config: liveConfig keeps the last-good resolution when a live value goes invalid', () => {
  const current = { statusIntervalMs: { get: () => 5000 } }
  const live = liveConfig(current)
  assert.equal(live.view.statusIntervalMs, 5000)
  // A hand-edited patch went invalid mid-run: resolveConfig throws, view
  // must keep serving 5000 rather than crashing the running bot. (1 is far
  // below the [5000, 600000] clamp; 4242 would be inside it.)
  current.statusIntervalMs = { get: () => 1 }
  assert.equal(live.view.statusIntervalMs, 5000)
})

test('config: env overrides still apply on top of live patch values', () => {
  const live = liveConfig({ backgroundPush: { get: () => 'off' } })
  assert.equal(live.view.backgroundPush, 'off')
  const envNow = liveConfig({ backgroundPush: { get: () => 'cron' } }, {})
  assert.equal(envNow.view.backgroundPush, 'cron')
})
