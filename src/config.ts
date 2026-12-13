/**
 * Plugin configuration: schema + validation + defaults. Sources, in ascending
 * priority: patch-file `config:` block, then `DSH_FEISHU_*` environment
 * variables. Secrets (app secret) are deliberately NOT accepted from the
 * static config schema except as an explicit escape hatch — prefer the dsh
 * credentials service or the env var; see README.
 */

import z from '@deepseek-ai/schemastery'

/** Plugin configuration as written in the patch-file `config:` block. */
export interface Config {
  /** `off` disables the plugin entirely (default `on`). */
  mode?: 'on' | 'off'
  /** Feishu tenant (default) or Lark. */
  domain?: 'feishu' | 'lark'
  /**
   * Operator open_id allowlist. REQUIRED to arm the bot — an empty list
   * leaves the bot inert (it connects to nothing and replies to nobody).
   */
  operators?: string[]
  /**
   * Plaintext app id (not secret). Preferred sources: credentials service ref
   * or DSH_FEISHU_APP_ID.
   */
  appId?: string
  /**
   * Plaintext app secret — escape hatch for local tests ONLY. Preferred
   * sources: credentials service ref or DSH_FEISHU_APP_SECRET.
   */
  appSecret?: string
  /** Credentials-service ref for the app id (default `DSH_FEISHU_APP_ID`). */
  appIdRef?: string
  /** Credentials-service ref for the app secret (default `DSH_FEISHU_APP_SECRET`). */
  appSecretRef?: string
  /**
   * Feishu OpenAPI base URL override (default unset = the official domain for
   * `domain`). Injection seam for offline end-to-end tests (issue #19): point
   * the SDK's REST + token endpoints at a local stub, e.g.
   * `http://127.0.0.1:8787`. Credential-injection seam: pair with
   * DSH_FEISHU_APP_ID/DSH_FEISHU_APP_SECRET to arm against the stub. Unset in
   * production, this changes nothing (the hardcoded official domains stay).
   * Env fallback (config wins): DSH_FEISHU_BASE_URL.
   */
  baseUrl?: string
  /** Status-card update beat in ms (default 5000 — pseudo-streaming; clamped to [5000, 600000]). */
  statusIntervalMs?: number
  /**
   * Minimum interval between mid-turn progress-card pushes in ms
   * (default 180000 = 3 min; clamped to [30000, 3600000]). Output produced
   * inside the window merges into the next push.
   */
  /** Long assistant bodies are segmented for Feishu at this size (default 3500). */
  bodySegmentChars?: number
  /**
   * `/resume` list rendering style (default `auto`): `auto` sends the native
   * table card first and falls back to a markdown ordered list when the send
   * fails; `table` / `list` force one renderer.
   */
  resumeListStyle?: 'auto' | 'table' | 'list'
  /**
   * Recent-conversation messages carried into a `/btw` side call
   * (default 6, clamped to [0, 50]; 0 = no snapshot). Parity with
   * dsh-tui-pi's DSH_TUI_BTW_CONTEXT_MESSAGES knob.
   */
  btwContextMessages?: number
  /**
   * Background completion push for sessions the phone is NOT bound to
   * (default `off` — the bot never messages unprompted unless told to):
   * `cron` pushes turns that carried a cron delivery or a subagent-settled
   * notice; `all` pushes every completed turn. Delivered to the last active
   * chat. Override: DSH_FEISHU_BACKGROUND_PUSH.
   */
  backgroundPush?: 'off' | 'cron' | 'all'
  /**
   * Quick-action buttons on the round cards (default `off`): `on` renders
   * ⛔ 停止 under the live card and ▶️ 继续 under the ended card. Off keeps
   * both buttons out — stopping still works via the `/stop` command (which
   * asks for a confirmation). Override: DSH_FEISHU_ROUND_BUTTONS.
   */
  roundButtons?: 'on' | 'off'
  /**
   * Surface tool arguments on the round card's activity section (default
   * `off`, which keeps today's output byte-for-byte). `brief` shows a
   * whitespace-folded, clipped single-line digest of the raw arguments JSON;
   * `full` keeps the multi-line shape, clipped at a larger budget.
   * Override: DSH_FEISHU_TOOL_DETAIL.
   */
  toolDetail?: 'off' | 'brief' | 'full'
  /**
   * Ask/approval prepend + race against the host's client bridge (default
   * `on`): register the phone answerer at the waterfall head and let the
   * GUI/phone surfaces race for bound sessions. `off` keeps the legacy
   * tail-registered, claim-and-consume behaviour byte-for-byte.
   * Override: DSH_FEISHU_ASK_RACE.
   */
  askRace?: boolean
  /**
   * Escape hatch for an unpatched dsh-ask-router (default `off`): when an
   * `askSurfaces` service is present AND askRace is on, `on` skips
   * `router.register` and races on the standalone waterfall instead. `off`
   * keeps today's router path. Never both — a takeover must not stack a
   * second card. Override: DSH_FEISHU_ASK_ROUTER_TAKEOVER.
   */
  askRouterTakeover?: boolean
  /**
   * Let the phone answer asks from sessions it is NOT bound to (default
   * `off`). `on` makes the claim gate accept a foreign session and deliver a
   * normal interactive ask card (labelled 「未绑定 · …」); the submitted answer
   * is returned through the waterfall, so the asking session is answered
   * without any host change. `off` keeps the 0.25.0 receipt-only behaviour.
   * Env override: DSH_FEISHU_FOREIGN_ASK_ANSWER.
   */
  foreignAskAnswer?: 'off' | 'on'
  /**
   * Remind once when a delivered ask card has gone unanswered this long, in
   * ms (default `0` = disabled; clamped to [0, 3600000]). A single reminder
   * card is sent at the deadline; the card stays submittable. Env override:
   * DSH_FEISHU_ASK_TIMEOUT_MS.
   */
  askTimeoutMs?: number
  /**
   * Nav-entry visibility on the round card (default `show`): `auto` shows or
   * hides the entry by the runtime configured state; `show` always shows it,
   * `hide` always hides it.
   */
  navbarEntry?: 'auto' | 'show' | 'hide'
  /**
   * State-file scope (default `shared`): `shared` keeps today's single
   * `~/.dsh/dsh-feishu-state.json`; `isolated` uses one state file per dsh
   * profile. Decided at startup — deliberately NOT volatile.
   */
  stateScope?: 'shared' | 'isolated'
}

/**
 * Runtime schema for {@link Config} (cordis validates the patch config with it).
 *
 * Volatile policy (dsh 0.1.7 settings projection): the ten presentation and
 * behaviour keys below (including `navbarEntry`) are `.volatile()` — the host
 * projects them onto the plugin settings page as live-editable fields and
 * hands apply() live refs, so a page write lands without a restart. Identity
 * keys (mode/domain/operators), the plaintext escape hatch (appId/appSecret),
 * the credentials ref names and `stateScope` are deliberately NOT volatile:
 * they decide whether the bot arms at all (and `stateScope` fixes the state
 * file path at startup), and dsh-settings refuses non-volatile paths on every
 * live write.
 */
export const Config = z.object({
  mode: z.union([z.const('on'), z.const('off')]).default('on'),
  domain: z.union([z.const('feishu'), z.const('lark')]).default('feishu'),
  operators: z.array(z.string()).default([]),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  appIdRef: z.string().default('DSH_FEISHU_APP_ID'),
  appSecretRef: z.string().default('DSH_FEISHU_APP_SECRET'),
  // Identity-family key (like domain/mode): NOT volatile, but panel-writable
  // via config/write — edits land in the config file and take effect on the
  // next restart/re-arm, not on the live session.
  baseUrl: z.string().default(''),
  statusIntervalMs: z.number().min(5000).max(600000).step(1).default(5000).volatile(),
  bodySegmentChars: z.number().min(500).max(30000).step(1).default(3500).volatile(),
  resumeListStyle: z.union([z.const('auto'), z.const('table'), z.const('list')]).default('auto').volatile(),
  btwContextMessages: z.number().min(0).max(50).step(1).default(6).volatile(),
  backgroundPush: z.union([z.const('off'), z.const('cron'), z.const('all')]).default('off').volatile(),
  roundButtons: z.union([z.const('on'), z.const('off')]).default('off').volatile(),
  toolDetail: z.union([z.const('off'), z.const('brief'), z.const('full')]).default('off').volatile(),
  askRace: z.boolean().default(true).volatile(),
  askRouterTakeover: z.boolean().default(false).volatile(),
  foreignAskAnswer: z.union([z.const('off'), z.const('on')]).default('off').volatile(),
  askTimeoutMs: z.number().min(0).max(3600000).step(1).default(0).volatile(),
  navbarEntry: z.union([z.const('auto'), z.const('show'), z.const('hide')]).default('show').volatile(),
  stateScope: z.union([z.const('shared'), z.const('isolated')]).default('shared'),
}) as unknown as z<Config>

/**
 * Snapshot one config slot: a live `{ get() }` ref (what the 0.1.7 host hands
 * apply() for `.volatile()` fields) reads current, a plain value reads itself.
 */
export function readConfigValue<T>(slot: { get?: () => T } | T): T {
  if (typeof slot === 'object' && slot !== null && typeof (slot as { get?: unknown }).get === 'function') {
    return (slot as { get(): T }).get()
  }
  return slot as T
}

/**
 * Project a raw patch config into the plain shape resolveConfig expects:
 * known keys go through {@link readConfigValue} (live ref → current value),
 * unknown keys pass through untouched so resolveConfig keeps failing loud on
 * a typo'd patch config.
 */
export function projectLiveConfig(config: Config): Config {
  const raw: Record<string, unknown> = {}
  for (const key of Object.keys(config)) {
    const slot = (config as Record<string, unknown>)[key]
    if (slot === undefined) continue
    const value = CONFIG_KEYS.has(key) ? readConfigValue(slot) : slot
    if (value !== undefined) raw[key] = value
  }
  return raw as Config
}

/** Live-config seam: see {@link liveConfig}. */
export interface LiveConfig {
  /** Freshly resolved values — re-resolves (and re-validates) on every call. */
  now(): ResolvedConfig
  /** Stable façade over {@link LiveConfig.now}: every property read is live. */
  readonly view: ResolvedConfig
}

/**
 * Live config for the volatile settings flow: `now()` re-resolves the patch
 * config so a settings-page write lands without a restart, and `view` is the
 * getter façade the bot reads (`this.config.X` stays untouched). A
 * re-resolve that throws (a hand-edited patch went invalid mid-run) keeps
 * the last-good resolution — a running bot must not crash on config.
 */
export function liveConfig(config: Config): LiveConfig {
  let last = resolveConfig(projectLiveConfig(config))
  const now = (): ResolvedConfig => {
    try {
      last = resolveConfig(projectLiveConfig(config))
    } catch {
      // Invalid live state — keep serving the last-good resolution.
    }
    return last
  }
  // Getter façade over now(). Deliberately NOT a Proxy over `last`:
  // resolveConfig freezes its result, and a proxy whose target holds
  // non-writable, non-configurable own properties must return the target's
  // exact value from get() — which a live view by definition cannot. Plain
  // per-key getters re-read on every property access instead.
  const KEYS = [
    'mode', 'domain', 'operators', 'appId', 'appSecret', 'appIdRef', 'appSecretRef',
    'baseUrl',
    'statusIntervalMs', 'bodySegmentChars', 'resumeListStyle', 'btwContextMessages',
    'backgroundPush', 'roundButtons', 'toolDetail', 'askRace', 'askRouterTakeover',
    'foreignAskAnswer', 'askTimeoutMs',
    'navbarEntry', 'stateScope',
  ] as const
  const view = {} as ResolvedConfig
  for (const key of KEYS) {
    Object.defineProperty(view, key, {
      enumerable: true,
      get: () => Reflect.get(now(), key),
    })
  }
  return { now, view }
}

/** Fully resolved, immutable runtime configuration. */
export interface ResolvedConfig {
  readonly mode: 'on' | 'off'
  readonly domain: 'feishu' | 'lark'
  readonly operators: readonly string[]
  readonly appId: string | undefined
  readonly appSecret: string | undefined
  readonly appIdRef: string
  readonly appSecretRef: string
  /** Base URL override for the OpenAPI endpoints; undefined = official domain. */
  readonly baseUrl: string | undefined
  readonly statusIntervalMs: number
  readonly bodySegmentChars: number
  readonly resumeListStyle: 'auto' | 'table' | 'list'
  readonly btwContextMessages: number
  readonly backgroundPush: 'off' | 'cron' | 'all'
  readonly roundButtons: 'on' | 'off'
  readonly toolDetail: 'off' | 'brief' | 'full'
  readonly askRace: boolean
  readonly askRouterTakeover: boolean
  readonly foreignAskAnswer: 'off' | 'on'
  readonly askTimeoutMs: number
  readonly navbarEntry: 'auto' | 'show' | 'hide'
  readonly stateScope: 'shared' | 'isolated'
}

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'mode', 'domain', 'operators', 'appId', 'appSecret', 'appIdRef', 'appSecretRef',
  'baseUrl',
  'statusIntervalMs', 'bodySegmentChars', 'resumeListStyle', 'btwContextMessages',
  'backgroundPush', 'roundButtons', 'toolDetail', 'askRace', 'askRouterTakeover',
  'foreignAskAnswer', 'askTimeoutMs',
  'navbarEntry', 'stateScope',
])

/**
 * Keys the settings page writes live through the host's volatile config
 * projection — exactly the twelve `.volatile()` slots of {@link Config}. They
 * are deliberately NOT writable through the panel's `config/write` route.
 */
export const VOLATILE_KEYS: readonly string[] = [
  'statusIntervalMs', 'bodySegmentChars', 'resumeListStyle', 'btwContextMessages',
  'backgroundPush', 'roundButtons', 'toolDetail', 'askRace', 'askRouterTakeover',
  'foreignAskAnswer', 'askTimeoutMs',
  'navbarEntry',
]

/** Keys the panel's `config/write` route may edit (identity + credential refs). */
export const NON_VOLATILE_KEYS: readonly string[] = [
  'mode', 'domain', 'operators', 'stateScope', 'appIdRef', 'appSecretRef',
  'baseUrl',
]

/** Plaintext credentials are never writable from the settings page. */
export const PLAIN_SECRET_KEYS: readonly string[] = ['appId', 'appSecret']

/** Host credentials-service ref grammar (the same pattern dsh-credentials uses). */
export const REF_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Validate a single settings-page config write. `undefined` means the write
 * is legal; any other string is a short, user-facing rejection reason.
 * Volatile keys belong to the host's live config projection and plaintext
 * secrets belong to the credentials service — neither crosses this route.
 */
export function validateConfigWrite(key: string, value: unknown): string | undefined {
  if (PLAIN_SECRET_KEYS.includes(key)) {
    return `plaintext secret key "${key}" is not writable from the settings page`
  }
  if (VOLATILE_KEYS.includes(key)) {
    return `volatile config key "${key}" is not writable via config/write`
  }
  if (!NON_VOLATILE_KEYS.includes(key)) return `unknown config key "${key}"`
  switch (key) {
    case 'mode':
      return value === 'on' || value === 'off' ? undefined : 'mode must be "on" or "off"'
    case 'domain':
      return value === 'feishu' || value === 'lark' ? undefined : 'domain must be "feishu" or "lark"'
    case 'stateScope':
      return value === 'shared' || value === 'isolated' ? undefined : 'stateScope must be "shared" or "isolated"'
    case 'operators':
      return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim() !== '')
        ? undefined
        : 'operators must be an array of non-empty strings'
    case 'appIdRef':
    case 'appSecretRef':
      return typeof value === 'string' && REF_NAME_PATTERN.test(value)
        ? undefined
        : `${key} must match ${REF_NAME_PATTERN.source}`
    case 'baseUrl':
      // Injection seam (issue #19): any http(s) endpoint is legal — the stub
      // decides its own URL shape. Panel-write gate only: resolve-level
      // env/config values are not re-checked here (seam flexibility; a bad
      // value is rejected at the write, not silently degraded). Clearing
      // happens via patch/env.
      return typeof value === 'string' && value.trim() !== '' && /^https?:\/\//.test(value.trim())
        ? undefined
        : 'baseUrl must be a non-empty http:// or https:// URL string'
    default:
      return `unknown config key "${key}"`
  }
}

function envString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim()
  return value === undefined || value === '' ? undefined : value
}

/** Boolean env override — accepts on/off, true/false, 1/0 (case-insensitive); junk = unset. */
function envBoolean(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  const value = envString(env, key)?.toLowerCase()
  if (value === 'on' || value === 'true' || value === '1') return true
  if (value === 'off' || value === 'false' || value === '0') return false
  return undefined
}

/**
 * Validate, default, and merge the static config with `DSH_FEISHU_*` env
 * overrides (`DSH_FEISHU_OPERATORS` is APPENDED to the config list; the rest
 * are first-wins). Throws on unknown keys (a typo'd patch config must not
 * silently disarm the bot).
 */
export function resolveConfig(config: Config | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!CONFIG_KEYS.has(key)) throw new Error(`dsh-feishu: unknown config key "${key}"`)
    }
  }
  const domain = config?.domain === 'lark' ? 'lark' : 'feishu'
  const statusIntervalMs = config?.statusIntervalMs ?? 5000
  if (!Number.isSafeInteger(statusIntervalMs) || statusIntervalMs < 5000 || statusIntervalMs > 600000) {
    throw new Error('dsh-feishu: statusIntervalMs must be an integer in [5000, 600000]')
  }
  const bodySegmentChars = config?.bodySegmentChars ?? 3500
  if (!Number.isSafeInteger(bodySegmentChars) || bodySegmentChars < 500 || bodySegmentChars > 30000) {
    throw new Error('dsh-feishu: bodySegmentChars must be an integer in [500, 30000]')
  }
  const resumeListStyle = config?.resumeListStyle ?? 'auto'
  if (resumeListStyle !== 'auto' && resumeListStyle !== 'table' && resumeListStyle !== 'list') {
    throw new Error('dsh-feishu: resumeListStyle must be one of "auto", "table", "list"')
  }
  const btwConfigValue = config?.btwContextMessages
  if (btwConfigValue !== undefined && (!Number.isSafeInteger(btwConfigValue) || btwConfigValue < 0 || btwConfigValue > 50)) {
    throw new Error('dsh-feishu: btwContextMessages must be an integer in [0, 50]')
  }
  const envPush = envString(env, 'DSH_FEISHU_BACKGROUND_PUSH')
  const pushValue = config?.backgroundPush ?? (envPush === 'cron' || envPush === 'all' ? envPush : undefined)
  const backgroundPush = pushValue === 'cron' || pushValue === 'all' ? pushValue : 'off'
  const envRoundButtons = envString(env, 'DSH_FEISHU_ROUND_BUTTONS')
  const buttonsValue = config?.roundButtons ?? (envRoundButtons === 'on' || envRoundButtons === 'off' ? envRoundButtons : undefined)
  const roundButtons = buttonsValue === 'on' ? 'on' : 'off'
  const envToolDetail = envString(env, 'DSH_FEISHU_TOOL_DETAIL')
  const toolDetailValue = config?.toolDetail
    ?? (envToolDetail === 'off' || envToolDetail === 'brief' || envToolDetail === 'full' ? envToolDetail : undefined)
  if (toolDetailValue !== undefined && toolDetailValue !== 'off' && toolDetailValue !== 'brief' && toolDetailValue !== 'full') {
    throw new Error('dsh-feishu: toolDetail must be one of "off", "brief", "full"')
  }
  const toolDetail = toolDetailValue ?? 'off'
  const askRace = config?.askRace ?? envBoolean(env, 'DSH_FEISHU_ASK_RACE') ?? true
  const askRouterTakeover = config?.askRouterTakeover ?? envBoolean(env, 'DSH_FEISHU_ASK_ROUTER_TAKEOVER') ?? false
  const envForeignAnswer = envBoolean(env, 'DSH_FEISHU_FOREIGN_ASK_ANSWER')
  const foreignAskAnswer = config?.foreignAskAnswer ?? (envForeignAnswer === true ? 'on' : 'off')
  if (foreignAskAnswer !== 'off' && foreignAskAnswer !== 'on') {
    throw new Error('dsh-feishu: foreignAskAnswer must be one of "off", "on"')
  }
  const envTimeoutRaw = envString(env, 'DSH_FEISHU_ASK_TIMEOUT_MS')
  const parsedEnvTimeout = envTimeoutRaw === undefined ? undefined : Number(envTimeoutRaw)
  // Junk env (NaN) is ignored like envBoolean's junk=unset; a bad CONFIG value
  // still throws below so a typo'd patch config is never silently accepted.
  const envTimeoutMs = parsedEnvTimeout !== undefined && Number.isFinite(parsedEnvTimeout)
    ? parsedEnvTimeout
    : undefined
  const askTimeoutMs = config?.askTimeoutMs ?? envTimeoutMs ?? 0
  if (!Number.isSafeInteger(askTimeoutMs) || askTimeoutMs < 0 || askTimeoutMs > 3600000) {
    throw new Error('dsh-feishu: askTimeoutMs must be an integer in [0, 3600000]')
  }
  const navbarEntry = config?.navbarEntry ?? 'show'
  if (navbarEntry !== 'auto' && navbarEntry !== 'show' && navbarEntry !== 'hide') {
    throw new Error('dsh-feishu: navbarEntry must be one of "auto", "show", "hide"')
  }
  const stateScope = config?.stateScope ?? 'shared'
  if (stateScope !== 'shared' && stateScope !== 'isolated') {
    throw new Error('dsh-feishu: stateScope must be one of "shared", "isolated"')
  }
  const configAppId = config?.appId?.trim()
  const configAppSecret = config?.appSecret?.trim()
  // DSH_FEISHU_OPERATORS (comma-separated open_ids) EXTENDS the config list —
  // the dormant-state warning has long promised this variable to users, so the
  // resolver must actually read it. Entries are trimmed; empties are dropped.
  const envOperators = env.DSH_FEISHU_OPERATORS
  const envOperatorList = envOperators === undefined || envOperators.trim() === ''
    ? []
    : envOperators.split(',').map(id => id.trim()).filter(id => id !== '')
  // Ref names must be valid environment-variable-style identifiers — the host
  // credentials service rejects anything else (dsh-credentials REF_PATTERN),
  // and a ref written under an invalid name bricks the NEXT dsh boot with a
  // parse error. The v0.13.0 defaults carried hyphens (`dsh-feishu-app-id`);
  // any configured ref outside the grammar is swapped for the legal default.
  const appIdRef = config?.appIdRef !== undefined && REF_NAME_PATTERN.test(config.appIdRef)
    ? config.appIdRef
    : 'DSH_FEISHU_APP_ID'
  const appSecretRef = config?.appSecretRef !== undefined && REF_NAME_PATTERN.test(config.appSecretRef)
    ? config.appSecretRef
    : 'DSH_FEISHU_APP_SECRET'
  // Endpoint injection seam (issue #19): config beats env (first-wins, same
  // family as the credentials above). Blank/unset → undefined → the SDK keeps
  // its hardcoded official domain: zero behavior change by default.
  const configBaseUrl = config?.baseUrl?.trim()
  const baseUrl = configBaseUrl !== undefined && configBaseUrl !== ''
    ? configBaseUrl
    : envString(env, 'DSH_FEISHU_BASE_URL')
  return Object.freeze({
    mode: config?.mode === 'off' ? 'off' : 'on',
    domain,
    operators: Object.freeze([...(config?.operators ?? []), ...envOperatorList]),
    appId: configAppId && configAppId !== '' ? configAppId : envString(env, 'DSH_FEISHU_APP_ID'),
    appSecret: configAppSecret && configAppSecret !== ''
      ? configAppSecret
      : envString(env, 'DSH_FEISHU_APP_SECRET'),
    appIdRef,
    appSecretRef,
    baseUrl,
    statusIntervalMs,
    bodySegmentChars,
    resumeListStyle,
    btwContextMessages: btwConfigValue ?? 6,
    backgroundPush,
    roundButtons,
    toolDetail,
    askRace,
    askRouterTakeover,
    foreignAskAnswer,
    askTimeoutMs,
    navbarEntry,
    stateScope,
  })
}
