/**
 * dsh-feishu — drive an existing dsh session from Feishu/Lark.
 *
 * A companion cordis plugin (independent package + own bundle patch): it
 * holds the ONLY outbound Lark WebSocket, attaches to EXISTING sessions via
 * the /resume picker (it never calls agents.create), and renders one status
 * card per turn (in-place updates on a 30s beat, assistant body on turn/end).
 * Designed to coexist with dsh-tui-pi in the same profile — it never touches
 * the terminal — and to work without it.
 *
 * Startup is SILENT by design: the bot connects and listens, but sends
 * nothing until the operator writes first.
 *
 * @module @aiwayds/dsh-feishu
 */

import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
// Types only (erased at emit). The runtime import is deliberately avoided:
// the registry-published dsh-skill lib imports host-closure siblings
// (@deepseek-ai/dsh-scope, dsh-llm — peers of it, but absent from a plugin
// repo's own dependency graph), which dies under pnpm's isolated layout.
// The host injects the real service at runtime; these types only shape the
// provider object this plugin hands it.
import type { SkillCandidate, SkillDefinition, SkillProvider } from '@deepseek-ai/dsh-skill'

/** Mirrors dsh-skill's bundled-skill rank (a non-load-bearing ordering hint;
 *  the constant is hardcoded there too). Local copy — see the type-import
 *  note above for why dsh-skill is not loaded at runtime here. */
const BUNDLED_SKILL_RANK = 600
import { buildAllowlist } from './allowlist.ts'
import { FeishuBot } from './bot.ts'
import { SessionBinder } from './binder.ts'
import { Config, liveConfig, projectLiveConfig, readConfigValue, resolveConfig, type LiveConfig, type ResolvedConfig } from './config.ts'
import { registerPanelRpc, type PanelRpcDeps } from './panel-rpc.ts'
import { LarkClient, type PanelConnection } from './lark-client.ts'
import { UpgradeService } from './upgrade-rpc.ts'
import { runOnboard, type AskSeam, type CredentialsSource } from './onboard.ts'
import { buildFeishuSendFileTool } from './send-file-tool.ts'
import { resolveStatePath, StateStore } from './state-store.ts'

export const name = 'dsh-feishu'

/** Seams consumed: the agent service that drives sessions, the skill
 *  registry that serves the bundled usage/config guide, and the tool
 *  registry that hosts the model-facing feishu_send_file tool. */
export const inject = ['agents', 'skills', 'tools']

export { Config, resolveConfig, liveConfig, readConfigValue, projectLiveConfig }
export type { ResolvedConfig, LiveConfig }
export { FeishuBot, SessionBinder, StateStore, LarkClient, buildAllowlist, releaseLock }

// ------------------------------------------------------------ single instance --

/** Lock file path: one bot instance per machine (cluster mode has no broadcast). */
export function lockFilePath(): string {
  return join(tmpdir(), 'dsh-feishu-bot.lock')
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Acquire the single-instance lock (returns the open fd, or undefined when
 * another live instance holds it). A stale lock (dead pid) is stolen; a live
 * one means another dsh process runs this bot — this instance stays dormant,
 * because Lark's long-connection mode would otherwise randomly split events
 * between the two clients.
 */
export function acquireLock(path = lockFilePath()): number | undefined {
  const create = (): number => {
    const fd = openSync(path, 'wx', 0o644)
    try {
      writeSync(fd, `${process.pid}\n`)
    } catch {
      // The lock still works as an exclusive marker without the pid body.
    }
    return fd
  }
  try {
    return create()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return undefined
  }
  // Existing lock: steal it only when its pid is dead.
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
    if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) return undefined
    unlinkSync(path)
    return create()
  } catch {
    return undefined
  }
}

function releaseLock(fd: number | undefined, path = lockFilePath()): void {
  if (fd === undefined) return
  try { closeSync(fd) } catch { /* contained */ }
  try { unlinkSync(path) } catch { /* contained */ }
}

/** Installed manifest version for the panel's version chip; '' when unreadable. */
function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && typeof (parsed as { version?: unknown }).version === 'string') {
      return (parsed as { version: string }).version
    }
  } catch {
    /* a broken/unreadable manifest must not take the routes down */
  }
  return ''
}

/** Connection chip fallback before the first arm (or after teardown). */
function unknownConnection(): PanelConnection {
  return { state: 'unknown', reconnectAttempts: 0, since: Date.now() }
}

// -------------------------------------------------------------- credentials --

/** The credentials-service surface used (structural, optional at runtime). */
interface CredentialsSeam {
  resolve(ref: string): Promise<{ value: string } | undefined>
}

/**
 * Obtain the (optional) credentials service, waiting bounded time for it to
 * activate: at plugin-apply time the service may not be started yet, and a
 * plain `ctx.get` would wrongly conclude "no credentials" and disarm the bot.
 */
function activeCredentials(ctx: Context, timeoutMs = 5000): Promise<CredentialsSeam | undefined> {
  const immediate = ctx.get('credentials') as CredentialsSeam | undefined
  if (immediate !== undefined) return Promise.resolve(immediate)
  return new Promise(resolve => {
    let settled = false
    const finish = (value: CredentialsSeam | undefined) => {
      if (!settled) {
        settled = true
        resolve(value)
      }
    }
    try {
      ctx.inject(['credentials'], ictx => {
        finish((ictx as Context & { credentials: CredentialsSeam }).credentials)
        return () => { /* service gone — later resolves fail closed */ }
      })
    } catch {
      finish(undefined)
    }
    setTimeout(() => finish(undefined), timeoutMs).unref?.()
  })
}

/**
 * Credential PRESENCE for the panel (never values): provenance mirrors
 * resolveAppCredentials' priority (config > env > refs), and refs presence
 * is answered live by the credentials service's `describe` — reading ONLY
 * the `configured` booleans, never the values. A missing or failing seam
 * reports both unset (the page's credential card is the authoritative
 * async reader anyway).
 */
async function credentialPresence(
  ctx: Context,
  appIdRef: string,
  appSecretRef: string,
  resolved?: { appId?: string; appSecret?: string },
): Promise<{ appIdConfigured: boolean; appSecretConfigured: boolean; source: 'config' | 'env' | 'refs' | 'none' }> {
  // Provenance mirrors resolveAppCredentials' priority: static config beats
  // env beats credentials refs.
  const configSupplied = (resolved?.appId?.trim() ?? '') !== '' && (resolved?.appSecret?.trim() ?? '') !== ''
  if (configSupplied) return { appIdConfigured: true, appSecretConfigured: true, source: 'config' }
  const envSupplied = (process.env.DSH_FEISHU_APP_ID?.trim() ?? '') !== ''
    && (process.env.DSH_FEISHU_APP_SECRET?.trim() ?? '') !== ''
  if (envSupplied) return { appIdConfigured: true, appSecretConfigured: true, source: 'env' }
  try {
    const seam = ctx.get('credentials') as
      | { describe(refs: readonly string[]): Promise<unknown> }
      | undefined
    if (seam === undefined || typeof seam.describe !== 'function') {
      return { appIdConfigured: false, appSecretConfigured: false, source: 'none' }
    }
    const response = await seam.describe([appIdRef, appSecretRef]) as
      | { value?: Record<string, { configured?: boolean }> }
      | undefined
    const view = response?.value ?? {}
    return {
      appIdConfigured: view[appIdRef]?.configured === true,
      appSecretConfigured: view[appSecretRef]?.configured === true,
      source: 'refs',
    }
  } catch {
    return { appIdConfigured: false, appSecretConfigured: false, source: 'none' }
  }
}

/**
 * Resolve the Lark app credentials. Priority: static config/env (already
 * merged into the resolved config) → dsh credentials service refs. Returns
 * undefined when nothing supplies a complete pair — the plugin stays dormant
 * rather than retrying a connection that cannot authenticate.
 */
export async function resolveAppCredentials(
  ctx: Context,
  config: ResolvedConfig,
): Promise<{ appId: string; appSecret: string } | undefined> {
  if (config.appId !== undefined && config.appSecret !== undefined) {
    return { appId: config.appId, appSecret: config.appSecret }
  }
  const credentials = await activeCredentials(ctx)
  if (credentials === undefined) return undefined
  try {
    const [id, secret] = await Promise.all([
      config.appId === undefined ? credentials.resolve(config.appIdRef) : undefined,
      config.appSecret === undefined ? credentials.resolve(config.appSecretRef) : undefined,
    ])
    const appId = config.appId ?? id?.value
    const appSecret = config.appSecret ?? secret?.value
    if (appId === undefined || appId === '' || appSecret === undefined || appSecret === '') return undefined
    return { appId, appSecret }
  } catch {
    return undefined
  }
}

// ----------------------------------------------------------- bundled skill --

/** Provider name under `ctx.skills`; doubles as the skill name. */
const SKILL_PROVIDER_NAME = 'dsh-feishu-config'

/** Packaged skill body; `../skills/` resolves to the package root from both lib/ and src/. */
const SKILL_BODY_URL = new URL('../skills/dsh-feishu-config/SKILL.md', import.meta.url)

/** Resource base served with the skill so its relative links resolve. */
const SKILL_RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('../skills/dsh-feishu-config/', import.meta.url)),
} as const

const SKILL_INVOCATION = { modelInvocable: true, userInvocable: true } as const

/** Routing description; must stay identical to the SKILL.md frontmatter (asserted in tests). */
const SKILL_DESCRIPTION = 'dsh 飞书机器人插件配置指南：飞书/Lark 接入、机器人申请、手机端控制 dsh、卡片交互、后台推送。首次配置用桌面 TUI /feishu-onboard 扫码建应用并写入凭据与 operators；日常用左侧导航栏「飞书机器人」独立页（desktop/web，与 Plugins 同级；右上角查版本或升级，显示长连接状态）。手动见 cordis.patch.yml config 段 20 键（含 mode/operators/凭据 refs/askRace/askRouterTakeover/foreignAskAnswer/askTimeoutMs/navbarEntry/stateScope 等）、DSH_FEISHU_* 环境变量、operators 空=配对模式、dsh-feishu-state.json 为运行态配置。向 agent 要文件/图片时 agent 用 feishu_send_file 工具发回（≤30MB；图片>10MB 以文件卡片送达；需会话已绑定）。触发词：飞书、feishu、lark、机器人。'

const SKILL_CANDIDATE: SkillCandidate = {
  name: SKILL_PROVIDER_NAME,
  description: SKILL_DESCRIPTION,
  invocation: SKILL_INVOCATION,
  provider: SKILL_PROVIDER_NAME,
  source: 'bundled',
  resourceBase: SKILL_RESOURCE_BASE,
  rank: BUNDLED_SKILL_RANK,
  locator: SKILL_BODY_URL,
}

const skillProvider: SkillProvider = {
  name: SKILL_PROVIDER_NAME,
  list: () => Promise.resolve([SKILL_CANDIDATE]),
  async get(_candidate): Promise<SkillDefinition> {
    return {
      name: SKILL_CANDIDATE.name,
      description: SKILL_CANDIDATE.description,
      invocation: SKILL_CANDIDATE.invocation,
      provider: SKILL_CANDIDATE.provider,
      source: SKILL_CANDIDATE.source,
      resourceBase: SKILL_RESOURCE_BASE,
      content: stripFrontmatter(await readFile(SKILL_BODY_URL, 'utf8')),
    }
  },
}

/**
 * Strip a leading YAML frontmatter block (`---` / body / `---`) from a skill
 * markdown file. `SkillDefinition.content` must be the instruction body after
 * metadata removal — the same shape the filesystem provider serves — so the
 * bundled SKILL.md, which keeps its frontmatter for the GitHub/manual install
 * paths, has the block removed when served through {@link skillProvider.get}.
 * Tolerant by design: input that does not open with a `---` line, or whose
 * frontmatter block is never closed, is returned unchanged. Mirrors the
 * delimiter semantics of the upstream skill-filesystem provider.
 */
export function stripFrontmatter(raw: string): string {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return raw
  let lineStart = firstLineEnd + 1
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') {
      return raw.slice(nextNewline < 0 ? raw.length : nextNewline + 1).trim()
    }
    if (nextNewline < 0) return raw
    lineStart = nextNewline + 1
  }
  return raw
}

// ------------------------------------------------------------------- apply --

/** Structural shape of the host's command invocation (dsh-commands). */
interface CommandInvocationLike {
  readonly rawInput: string
  readonly signal: AbortSignal
  /**
   * The exact receiving agent (live runtime root) the host executes this
   * command against. Carried into the ask requests so they dispatch on the
   * AGENT-scoped waterfall — the only surface the web bridge forwards to the
   * browser (a plain agent-less ask is declined by the bridge and dies as
   * NO_PROVIDER, since the web answerer registers per agent scope). Optional:
   * host invocations always supply it, test mocks may not.
   */
  readonly agent?: unknown
}

/** dsh-commands CommandResult (structural). */
type CommandResultLike =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

/** Structural registration surface of the host's commands service. */
interface CommandsSeam {
  register(definition: {
    readonly name: string
    readonly description: string
    readonly handler: (invocation: CommandInvocationLike) => CommandResultLike | Promise<CommandResultLike>
  }): () => void
}

/**
 * The host's structured ask service (dsh-user-questions), passed to onboard
 * only when it really exposes `.ask` — anything else degrades the command to
 * its guide-only mode. Never throws: a mock/partial ctx just yields undefined.
 */
function askSeamOf(ctx: Context): AskSeam | undefined {
  try {
    const service = ctx.get('userQuestions') as { ask?: unknown } | undefined
    if (service !== null && typeof service === 'object' && typeof service.ask === 'function') {
      return service as unknown as AskSeam
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Outcome of one arm attempt; `detail` is a one-sentence failure reason. */
interface ArmOutcome {
  readonly armed: boolean
  readonly detail: string
}

/** Clip a raw error message into a one-line reason for user-facing text. */
function oneLineReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
}

export function apply(ctx: Context, config: Config = {}): void {
  // `inject = ['skills']` guarantees the service exists on every real host;
  // register unconditionally (before the dormant early-returns below) so a
  // missing service fails loud instead of silently dropping the bundled
  // guide — which matters most exactly when the bot is not configured yet.
  ctx.skills.registerProvider(() => skillProvider)

  // Live config (0.1.7 volatile projection): the ten `.volatile()` keys can
  // be rewritten from the plugin settings page while this process runs, and
  // the host hands apply() live refs for them. `cfgNow()` re-resolves on
  // every call; `live.view` is the getter façade the bot reads, so its 18
  // `this.config.X` sites pick up a page write with zero changes. The
  // first resolution failing (a typo'd patch config) stays fatal — the
  // plugin is disabled exactly as before. A re-resolve that goes invalid
  // MID-RUN keeps the last-good values inside liveConfig.
  let policy: ResolvedConfig
  let live: LiveConfig
  try {
    // The 0.1.7 host hands the ten `.volatile()` keys as LIVE REFS
    // (`{ get() }`), not plain values. resolveConfig validates plain values,
    // so project the patch config first — folding refs to their current
    // values — and resolve THAT. Before 0.20 this line ran resolveConfig on
    // the raw config and threw on every volatile mount, silently disabling
    // the plugin before the panel routes could ever register.
    const plain = projectLiveConfig(config)
    policy = resolveConfig(plain)
    live = liveConfig(plain)
  } catch (error) {
    ctx.logger.error('dsh-feishu: invalid config — plugin disabled: %o', error)
    return
  }
  const cfgNow = (): ResolvedConfig => live.now()

  // Constructed BEFORE every early-return: pairing claims and the onboard
  // command persist through it even while the bot never arms (construction
  // itself is safe without any backing file — the store then serves the
  // in-memory copy and persists from the first successful write on).
  // stateScope is non-volatile: the state-file path is fixed at startup.
  const stateScope = policy.stateScope
  const statePath = resolveStatePath(ctx, stateScope)
  const store = new StateStore(ctx, { stateScope })

  // Arm lifecycle shared by startup and the onboard hot-activation.
  let bot: FeishuBot | undefined
  /** Current LarkClient (replaced on every arm/reconnect) for the panel's chip. */
  let lastConnection: LarkClient | undefined
  /** Last failed arm attempt, for the panel's connection chip (fail-visible). */
  let lastFailedConnection: PanelConnection | undefined
  let tornDown = false
  let lockFd: number | undefined
  let armed = false
  let arming: Promise<ArmOutcome> | undefined

  const releaseArmLock = (): void => {
    releaseLock(lockFd)
    lockFd = undefined
  }

  /** The effective admin list: config/env operators ∪ persisted pairing admins. */
  const effectiveOperators = (): ReadonlySet<string> => {
    // Live read: `operators` is a NON-volatile identity key, so its value can
    // only change via a patch edit + restart — but re-reading through cfgNow()
    // costs nothing and keeps this helper correct under any future wiring.
    const ids = new Set<string>(buildAllowlist(cfgNow().operators))
    for (const id of store.getPairedOperators()) {
      const value = id.trim()
      if (value !== '') ids.add(value)
    }
    return ids
  }

  /**
   * Connect the bot (single instance, credentials resolved, pairing mode when
   * the admin list is empty). Single-flight: an in-flight attempt is joined
   * and a settled SUCCESS short-circuits — the WS must never connect twice
   * and the lock must never be raced by our own fiber. A FAILED attempt is
   * retryable (its slot clears on settle): the dormant startup must not
   * poison a later /feishu-onboard hot-activation, whose whole point is that
   * the blockers it just removed (credentials, admins) are re-checked fresh.
   * Returns a one-sentence reason on failure so the onboard flow can tell
   * the operator what happened.
   */
  const tryArm = (): Promise<ArmOutcome> => {
    if (armed) return Promise.resolve({ armed: true, detail: 'already armed' })
    if (arming !== undefined) return arming
    const attempt = (async (): Promise<ArmOutcome> => {
      // Bounded — makes the persisted pairing admins visible before the
      // effective-operator reads below.
      await store.ready()
      const fd = acquireLock()
      if (fd === undefined) {
        ctx.logger.warn('dsh-feishu: another instance holds the bot lock — this fiber stays dormant')
        return { armed: false, detail: '另一实例持有机器人锁' }
      }
      lockFd = fd
      let instance: FeishuBot | undefined
      try {
        const creds = await resolveAppCredentials(ctx, policy)
        // Teardown may land while credentials resolve (the seam wait is bounded,
        // not instant): arming after disposal would open a WS nothing will ever
        // close and re-create the lock file the effect already released.
        if (tornDown) {
          releaseArmLock()
          return { armed: false, detail: '插件正在卸载' }
        }
        if (creds === undefined) {
          releaseArmLock()
          if (effectiveOperators().size === 0) {
            ctx.logger.warn(
              'dsh-feishu: no Lark credentials and no operators —— 在桌面 TUI 运行 /feishu-onboard 一键配置',
            )
          } else {
            ctx.logger.warn(
              'dsh-feishu: no Lark credentials (tried config/env, then refs %s / %s) — plugin dormant',
              policy.appIdRef,
              policy.appSecretRef,
            )
          }
          return { armed: false, detail: '未解析到可用的飞书凭据' }
        }
        // Pairing mode: credentials but an EMPTY admin list still arms — the
        // bot's decidePairing gate offers the first p2p DM the pairing card
        // and a claim lands in-process immediately. The allowlist handed to
        // the bot is the config-side union; the bot unions the persisted
        // pairing list per message (pairing.ts keeps both consistent).
        const operators = effectiveOperators()
        if (operators.size === 0) {
          ctx.logger.warn('dsh-feishu: no operators configured — pairing mode (first DM can claim admin via pairing card)')
        }
        // Construct the Lark client first and KEEP it: the panel's connection
        // chip reads `lastConnection.connectionStatus()` even before start()
        // settles, and a reconnect replaces this variable with the new client.
        lastConnection = new LarkClient({
          appId: creds.appId,
          appSecret: creds.appSecret,
          domain: policy.domain,
          // Endpoint injection seam (issue #19): undefined in production —
          // the SDK keeps its official domains; set only via config/env.
          baseUrl: policy.baseUrl,
          onError: (what, error) => ctx.logger.warn('dsh-feishu: %s failed: %o', what, error),
          // Bridge SDK log lines into the plugin channel so nothing from the
          // Lark SDK ever touches the console/stderr behind the TUI's back.
          onLog: (level, message) => ctx.logger[level]('dsh-feishu[lark-sdk]: %s', message),
          // Card interaction callbacks (ask-user submits, pairing taps) —
          // the bot resolves pending questions and claims from these.
          onCardAction: data => bot?.onCardAction(data),
        })
        instance = new FeishuBot({
          ctx,
          // The live façade: every `this.config.X` read inside the bot is
          // live, so a settings-page write takes effect without a restart.
          config: live.view,
          lark: lastConnection,
          binder: panelBinder,
          store,
          allowlist: operators,
        })
        bot = instance
        await instance.start()
        armed = true
        ctx.logger.info('dsh-feishu: armed (%d operator(s), %s)', operators.size, policy.domain)
        return { armed: true, detail: operators.size === 0 ? 'armed in pairing mode' : 'armed' }
      } catch (error) {
        ctx.logger.error('dsh-feishu: startup failed — plugin dormant: %o', error)
        bot = undefined
        lastConnection = undefined
        await instance?.dispose().catch(() => undefined)
        releaseArmLock()
        return { armed: false, detail: `启动失败：${oneLineReason(error)}` }
      }
    })()
    arming = attempt
    // Settle-hook: a failed attempt clears its slot so a later call retries;
    // a successful one keeps `armed` set, which short-circuits regardless.
    void attempt.then((outcome) => {
      // The connection chip stays fail-visible: a dormant bot shows WHY, not
      // a fabricated 'unknown'. A later successful arm clears the marker.
      lastFailedConnection = outcome.armed
        ? undefined
        : { state: 'failed', reconnectAttempts: 0, lastError: outcome.detail, since: Date.now() }
      if (arming === attempt && !armed) arming = undefined
    })
    return attempt
  }

  /** The /feishu-onboard command handler: orchestrate onboarding, then hot-arm. */
  const runOnboardCommand = async (invocation: CommandInvocationLike): Promise<CommandResultLike> => {
    // Credential provenance, highest priority first: plaintext config beats
    // env beats refs. resolveAppCredentials applies the same priority and
    // yields the ACTUAL values (config/env were merged into `policy`; refs
    // resolved live). `existing` === undefined ⇔ source 'none'.
    const configSupplied = typeof config.appId === 'string' && config.appId.trim() !== ''
      && typeof config.appSecret === 'string' && config.appSecret.trim() !== ''
    const envSupplied = (process.env.DSH_FEISHU_APP_ID?.trim() ?? '') !== ''
      && (process.env.DSH_FEISHU_APP_SECRET?.trim() ?? '') !== ''
    const existingCredentials = await resolveAppCredentials(ctx, policy)
    const credentialsSource: CredentialsSource = configSupplied
      ? 'config'
      : envSupplied
        ? 'env'
        : existingCredentials !== undefined ? 'refs' : 'none'
    const report = await runOnboard({
      domain: policy.domain,
      existingCredentials,
      credentialsSource,
      ask: askSeamOf(ctx),
      // The invoking session's live root agent: ask requests carry it so the
      // host dispatches them on the agent-scoped waterfall — how the web UI
      // (browser answerer, per-agent scope) actually receives them.
      agent: invocation.agent !== null && typeof invocation.agent === 'object'
        ? invocation.agent
        : undefined,
      credentials: await activeCredentials(ctx),
      store,
      log: (level, message) => ctx.logger[level]('dsh-feishu[onboard]: %s', message),
      signal: invocation.signal,
    })
    let text = report.text
    // Hot activation: when onboarding changed anything the bot can use right
    // now (credentials written or admins paired), arm THIS process instead of
    // demanding a restart — and report the outcome inline.
    if (report.credentialsWritten || report.operatorsPaired.length > 0) {
      const arm = await tryArm()
      text += arm.armed
        ? '\n\n✅ 机器人已在本进程激活，现在就可以在飞书私聊它了'
        : `\n\n⚠️ 本进程激活失败（${arm.detail}），重启 dsh 后生效`
    }
    return report.ok ? { kind: 'success', text } : { kind: 'error', text }
  }

  // /feishu-onboard — registered BEFORE every dormant early-return so the
  // first-config path exists even (especially) when the bot cannot arm. The
  // commands service may be absent (minimal profiles, test mocks): a missing
  // or failing registration only warns — it must never take the plugin down.
  try {
    const commands = ctx.get('commands') as CommandsSeam | undefined
    if (commands !== undefined && typeof commands.register === 'function') {
      ctx.effect(() => commands.register({
        name: 'feishu-onboard',
        description: '配置飞书机器人：扫码一键创建应用或绑定已有应用，自动写入凭据与管理员白名单',
        handler: invocation => runOnboardCommand(invocation),
      }), 'dsh-feishu: /feishu-onboard')
    }
  } catch (error) {
    ctx.logger.warn('dsh-feishu: /feishu-onboard registration failed: %o', error)
  }

  /** The single SessionBinder, shared by every arm and the panel's unbind. */
  const panelBinder = new SessionBinder(ctx)

  // feishu_send_file — the agent-side outbound media tool. Registered
  // BEFORE the dormant early-return (like the skills provider and the
  // onboard command): the tool exists whenever the plugin loads, and its
  // execute guards read the arm state live, so a dormant bot answers with
  // a readable error instead of the tool missing entirely. Every
  // dependency is a closure over THIS scope — reconnects swap
  // `lastConnection`, rebinds and watch-mode flips are seen at call time
  // without re-registering. A tools-less composition (test mocks) only
  // warns: it must never take the plugin down.
  try {
    ctx.effect(() => ctx.tools.register(buildFeishuSendFileTool({
      gateway: () => lastConnection,
      boundSessionId: () => store.get().boundSessionId,
      chatId: () => store.get().lastChatId,
      isReadOnlyView: () => panelBinder.isReadOnlyView(),
    })), 'dsh-feishu: feishu_send_file')
  } catch (error) {
    ctx.logger.warn('dsh-feishu: feishu_send_file registration failed: %o', error)
  }

  // Upgrade chip: the standalone UpgradeService owns check/run; the panel
  // route delegates here. registerUpgradeRpc is deliberately NOT called —
  // panel-rpc.ts already registers the one live /api/feishu/upgrade path.
  const upgrade = new UpgradeService(ctx)

  // ---- Web panel data plane (settings-page runtime card + actions) --------
  // Registered BEFORE the dormant early-return so the panel works even while
  // the bot cannot arm — the card is exactly how the user sees WHY. All
  // state reads go through closures over this apply() scope; panel-rpc.ts
  // never touches the store or the bot directly.
  const operatorSources = (): { config: readonly string[]; paired: readonly string[]; env: readonly string[] } => {
    const resolved = cfgNow()
    const envList: string[] = []
    const envRaw = process.env.DSH_FEISHU_OPERATORS
    if (envRaw !== undefined && envRaw.trim() !== '') {
      for (const id of envRaw.split(',')) {
        const value = id.trim()
        if (value !== '') envList.push(value)
      }
    }
    const configList = resolved.operators.filter(id => !envList.includes(id))
    return { config: configList, paired: [...store.getPairedOperators()], env: envList }
  }
  const panelDeps: PanelRpcDeps = {
    getConfig: () => {
      const resolved = cfgNow()
      return {
        mode: resolved.mode,
        domain: resolved.domain,
        operators: resolved.operators,
        appIdRef: resolved.appIdRef,
        appSecretRef: resolved.appSecretRef,
      }
    },
    getOperators: operatorSources,
    getCredentials: () => {
      // Provenance mirrors resolveAppCredentials' priority: static config
      // (appId/appSecret in the patch) beats env beats credentials refs.
      const resolved = cfgNow()
      return credentialPresence(ctx, resolved.appIdRef, resolved.appSecretRef, resolved)
    },
    getBoundSessionId: () => store.get().boundSessionId,
    getLastChatId: () => store.get().lastChatId,
    isArmed: () => armed,
    getStateInfo: () => ({ scope: stateScope, path: statePath }),
    getVersion: () => readPackageVersion(),
    getConnection: () => lastConnection?.connectionStatus() ?? lastFailedConnection ?? unknownConnection(),
    getConfigEntry: () => {
      const editor = ctx.get('configEditor') as
        | { entries?(): Array<{ options?: { id?: unknown } }> }
        | undefined
      const fromEditor = editor?.entries?.().find(row => row.options?.id === 'dsh-feishu')
      return fromEditor ?? (ctx as unknown as { fiber?: { entry?: unknown } }).fiber?.entry
    },
    editConfig: (() => {
      const editor = ctx.get('configEditor') as
        | { edit(e: unknown, c: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>): Promise<void> }
        | undefined
      if (!editor || typeof editor.edit !== 'function') return undefined
      return (entry: unknown, change: (current: Record<string, unknown>) => Record<string, unknown>) =>
        editor.edit(entry, c => change(c))
    })(),
    upgrade: (action, target) => action === 'check' ? upgrade.check() : upgrade.run(target!),
    unbind: async () => {
      // Clear the persisted binding first (the durable record), then detach
      // the live binder — an absent live handle must not skip the store write.
      await store.update({ boundSessionId: undefined })
      await panelBinder.detach().catch(() => undefined)
      ctx.logger.info('dsh-feishu[panel]: unbound the current session')
    },
    reconnect: async () => {
      // Dispose the running bot (its effect cleanup must NOT race us, so we
      // bypass tornDown) and arm again — credentials/operators/config are
      // re-checked fresh by tryArm.
      const current = bot
      bot = undefined
      lastConnection = undefined
      armed = false
      await current?.dispose().catch(() => undefined)
      releaseArmLock()
      return tryArm()
    },
  }
  try {
    ctx.inject(['connection'], cctx => {
      registerPanelRpc(cctx as unknown as Parameters<typeof registerPanelRpc>[0], panelDeps)
    })
  } catch (error) {
    ctx.logger.warn('dsh-feishu: panel rpc registration failed: %o', error)
  }

  if (policy.mode === 'off') return

  void tryArm()

  ctx.effect(() => async () => {
    tornDown = true
    const current = bot
    bot = undefined
    lastConnection = undefined
    armed = false
    await current?.dispose().catch(() => undefined)
    releaseArmLock()
  }, 'dsh-feishu: stop bot and release lock')
}
