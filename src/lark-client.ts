/**
 * Lark/Feishu client wrapper — the plugin's ONLY outbound surface. One
 * WebSocket (official SDK WSClient, outbound connect, no public port) carries
 * inbound events; sends go through the SDK's REST client (tenant token).
 *
 * Hard constraints honored here (design §1):
 * - the receive handler must return within ~3s — it only enqueues (the
 *   callback handed to `start` is the bot's sync push);
 * - cluster mode does not broadcast — exactly one bot instance per app may
 *   connect (the single-instance lock in index.ts enforces the local side).
 *
 * Every send is best-effort: failures are reported to `onError` and degrade
 * to a skipped message/patch — a Feishu outage must never crash the dsh
 * process or the attached session. All im/v1 calls go through
 * {@link requestFeishu}, which normalizes fulfilled non-zero-code bodies into
 * {@link FeishuApiError} and retries rate limits with exponential backoff.
 */

import { randomUUID } from 'node:crypto'
import * as lark from '@larksuiteoapi/node-sdk'
import type { AnyCard } from './card.ts'
import type { MediaSendGateway, OutboundFileType, OutboundImageMediaType } from './outbound.ts'

/** Minimal outbound surface the bot depends on (mockable in tests). */
export interface LarkGateway extends MediaSendGateway {
  /** Open the event stream; `onMessage` is the sync enqueue-only callback. */
  start(onMessage: (data: unknown) => void): Promise<void>
  close(): void
  sendText(chatId: string, text: string): Promise<string | undefined>
  sendCard(chatId: string, card: AnyCard): Promise<string | undefined>
  patchCard(messageId: string, card: AnyCard): Promise<boolean>
  /** Recall a bot message (im/v1/message.delete); false on any failure.
   *  Optional capability: gateways without it degrade to the terminal patch. */
  deleteCard?(messageId: string): Promise<boolean>
  react(messageId: string, emojiType: string): Promise<void>
  /** Download one image resource; undefined on failure (best-effort). */
  downloadImage(messageId: string, imageKey: string): Promise<Uint8Array | undefined>
  /** Download one file resource (same message-resource endpoint, type=file);
   *  undefined on failure (best-effort), mirroring downloadImage. */
  downloadFile(messageId: string, fileKey: string): Promise<Uint8Array | undefined>
  /** The bot's own open_id (mention routing); undefined when unresolvable. */
  fetchBotOpenId(): Promise<string | undefined>
}

/** Best-effort error sink (`what` names the failed operation). */
export type LarkErrorSink = (what: string, error: unknown) => void

/** Severity a bridged SDK log line is delivered at. */
export type BridgedLogLevel = 'debug' | 'warn' | 'error'

/** Sink that receives bridged SDK log lines (wired to the plugin's logger). */
export type LarkLogSink = (level: BridgedLogLevel, message: string) => void

/** Lifecycle states surfaced on the settings page's connection chip. */
export type LarkConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'unknown'

/**
 * Connection snapshot carried by the panel's `status` route. Presence only —
 * never a credential, token, or raw SDK error object.
 */
export interface PanelConnection {
  state: LarkConnectionState
  reconnectAttempts: number
  lastConnectTime?: number
  nextConnectTime?: number
  lastError?: string
  /** ms timestamp of the most recent observed state transition. */
  since: number
}

/** Structural subset an injected WS handle may report directly. */
export interface LarkWsConnectionStatus {
  state: LarkConnectionState
  reconnectAttempts?: number
  lastConnectTime?: number
  nextConnectTime?: number
}

/**
 * The dispatcher's notice for events without a registered handler (read
 * receipts, reaction events, …) — expected traffic, not worth a warn.
 */
const NO_HANDLER_RE = /^no \S+ handle[r]?$/i

/**
 * Build an SDK `Logger` that routes every line into the plugin's log channel
 * instead of the SDK default (bare console writes that bypass the TUI
 * alt-screen renderer). Mapping: info/debug/trace → debug, warn → warn,
 * error → error; "no <event> handler" warnings downgrade to debug.
 */
export function bridgeSdkLogger(sink: LarkLogSink): lark.Logger {
  // The SDK's LoggerProxy forwards its collected arguments as ONE ARRAY, so
  // `warn(msg)` arrives here as `warn(['no x handler'])` — flatten that array
  // layer first or every string gets a JSON `["…"]` wrapper and pattern
  // matching against the plain text never fires.
  const flatten = (...msg: unknown[]): string =>
    msg.flat()
      .map(item => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join(' ')
  return {
    error: (...msg) => { sink('error', flatten(...msg)) },
    warn: (...msg) => {
      const text = flatten(...msg)
      sink(NO_HANDLER_RE.test(text.trim()) ? 'debug' : 'warn', text)
    },
    info: (...msg) => { sink('debug', flatten(...msg)) },
    debug: (...msg) => { sink('debug', flatten(...msg)) },
    trace: () => { /* too chatty even for debug — drop */ },
  }
}

// ----------------------------------------------------- im/v1 request wrapper --

/**
 * Feishu business error: HTTP 200 but the response body carries a non-zero
 * `code` (the SDK fulfills instead of throwing on those).
 */
export class FeishuApiError extends Error {
  readonly feishuCode: number
  readonly msg: string

  constructor(feishuCode: number, msg: string) {
    super(`feishu api error code=${feishuCode}${msg === '' ? '' : ` msg=${msg}`}`)
    this.name = 'FeishuApiError'
    this.feishuCode = feishuCode
    this.msg = msg
  }
}

/** Exponential-backoff retry budget for rate-limited sends. */
const MAX_RETRIES = 2
const BASE_DELAY_MS = 500

/** Feishu rate-limit business codes treated like HTTP 429. */
const RETRYABLE_FEISHU_CODES = new Set([230020, 11232])

/** The `{ code, msg, data }` envelope every Feishu OpenAPI response body has. */
interface FeishuEnvelope {
  code?: unknown
  msg?: unknown
  data?: unknown
}

function envelopeOf(value: unknown): FeishuEnvelope | undefined {
  return value !== null && typeof value === 'object' ? value as FeishuEnvelope : undefined
}

/** Non-zero business code of an API result, when it is a number. */
function bodyCode(result: unknown): number | undefined {
  const code = envelopeOf(result)?.code
  return typeof code === 'number' ? code : undefined
}

/**
 * The `data` object of an OpenAPI body. `client.request` returns the body
 * VERBATIM (unlike the generated `im.*` methods, which unwrap `.data` and
 * thereby discard `code`/`msg`) — that envelope is what requestFeishu
 * normalizes, so the multipart uploads go through it and their business
 * errors keep the readable Feishu code.
 */
function envelopeDataOf(result: unknown): Record<string, unknown> | undefined {
  const data = envelopeOf(result)?.data
  return data !== null && typeof data === 'object' ? data as Record<string, unknown> : undefined
}

/**
 * Pull `image_key`/`file_key` out of a fulfilled upload body. requestFeishu
 * has already rejected non-zero codes, so a missing key here means an
 * unexpected response shape — a plain Error, not a silent undefined.
 */
function mediaKeyOf(response: unknown, key: 'image_key' | 'file_key', what: string): string {
  const value = envelopeDataOf(response)?.[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`feishu ${what} returned no ${key}`)
  }
  return value
}

/** HTTP status attached to a thrown SDK/axios error, when present. */
function httpStatusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const status = (error as { response?: { status?: unknown } }).response?.status
  return typeof status === 'number' ? status : undefined
}

/** Rate-limit classification: HTTP 429 or a known Feishu limit code. */
function isRateLimited(error: unknown): boolean {
  if (httpStatusOf(error) === 429) return true
  if (error instanceof FeishuApiError) return RETRYABLE_FEISHU_CODES.has(error.feishuCode)
  const data = envelopeOf((error as { response?: { data?: unknown } }).response?.data)
  const code = typeof data?.code === 'number' ? data.code : undefined
  return code !== undefined && RETRYABLE_FEISHU_CODES.has(code)
}

export interface RequestFeishuOptions {
  /** Injectable timer seam for tests (defaults to a real setTimeout sleep). */
  sleep?: (ms: number) => Promise<void>
  /** Base backoff delay in ms; doubles per retry. */
  baseDelayMs?: number
  /** Retry budget beyond the first attempt. */
  maxRetries?: number
}

/**
 * Unified wrapper around every im/v1 call: a fulfilled response whose body
 * carries `code !== 0` is rethrown as {@link FeishuApiError}, and rate-limit
 * failures (HTTP 429 or Feishu codes 230020/11232) are retried with
 * exponential backoff (500ms base, at most 2 retries). Everything else
 * propagates to the caller untouched.
 */
export async function requestFeishu<T>(
  request: () => Promise<T>,
  options: RequestFeishuOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const baseDelayMs = options.baseDelayMs ?? BASE_DELAY_MS
  const maxRetries = options.maxRetries ?? MAX_RETRIES
  let delay = baseDelayMs
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await request()
      // The SDK may fulfill with a rate-limit/error body instead of throwing —
      // normalize it into FeishuApiError so classification sees one shape.
      const code = bodyCode(result)
      if (code !== undefined && code !== 0) {
        const msg = envelopeOf(result)?.msg
        throw new FeishuApiError(code, typeof msg === 'string' ? msg : '')
      }
      return result
    } catch (error) {
      if (attempt >= maxRetries || !isRateLimited(error)) throw error
      await sleep(delay)
      delay *= 2
    }
  }
}

export interface LarkClientOptions {
  readonly appId: string
  readonly appSecret: string
  readonly domain: 'feishu' | 'lark'
  /**
   * Endpoint injection seam (issue #19): full OpenAPI base URL override,
   * passed to the SDK as its `domain` (the SDK accepts `Domain | string` and
   * non-enum strings pass through verbatim — token + REST endpoints derive
   * from it). Points the client at a local stub for offline end-to-end tests;
   * undefined keeps today's behavior (the `domain` enum decides).
   */
  readonly baseUrl?: string
  readonly onError?: LarkErrorSink
  /** Receives every SDK log line, bridged into the plugin's log channel. */
  readonly onLog?: LarkLogSink
  /**
   * Card interaction callbacks (`card.action.trigger` over the long
   * connection — requires the app to subscribe the event in the developer
   * console). Undefined disables the handler entirely.
   */
  readonly onCardAction?: (data: unknown) => void
  /** Test seam: overrides the WS client factory. */
  readonly wsFactory?: (options: LarkClientOptions, onMessage: (data: unknown) => void, onError: LarkErrorSink) => LarkWsHandle
  /** Test seam: overrides the retry backoff timer (see requestFeishu). */
  readonly sleep?: (ms: number) => Promise<void>
}

/** The WSClient surface this wrapper needs (structural for testability). */
export interface LarkWsHandle {
  start(): Promise<void>
  close(): void
  /** Optional lifecycle snapshot; absent on old SDKs/handles degrades to 'unknown'. */
  connectionStatus?(): LarkWsConnectionStatus
}

/**
 * The SDK's WSClient silently DROPS frames whose header type is "card"
 * (card.action.trigger callbacks) — only "event" frames reach the
 * dispatcher (same defect as oapi-sdk-python #126; openclaw-lark patches
 * around it in production). Rewrite the header before the original
 * handler runs; the card payload is already the v2 event shape, so the
 * dispatcher routes it to the registered card.action.trigger handler.
 * Instance-level patch: absent on a future SDK that handles card frames
 * natively, it becomes a no-op.
 */
function patchCardFrames(ws: unknown, onLog?: LarkLogSink): void {
  const handle = ws as { handleEventData?: (data: unknown) => Promise<void> }
  const orig = handle.handleEventData
  if (typeof orig !== 'function') return
  handle.handleEventData = (data: unknown) => {
    const headers = (data as { headers?: Array<{ key?: unknown; value?: unknown }> } | undefined)?.headers
    if (Array.isArray(headers)) {
      for (const header of headers) {
        if (header?.key === 'type' && header?.value === 'card') {
          header.value = 'event'
          onLog?.('debug', 'rewrote card frame header to event (card.action.trigger)')
          break
        }
      }
    }
    return orig.call(ws, data)
  }
}

/** States the SDK's `getConnectionStatus()` is known to report. */
const SDK_CONNECTION_STATES: ReadonlySet<string> = new Set([
  'idle', 'connecting', 'connected', 'reconnecting', 'failed',
])

/**
 * The SDK `domain` value for these options: the baseUrl override verbatim
 * (endpoint injection seam), else the official-domain enum — exactly the
 * mapping used before the seam existed.
 */
function sdkDomainOf(options: LarkClientOptions): lark.Domain | string {
  return options.baseUrl !== undefined && options.baseUrl !== ''
    ? options.baseUrl
    : options.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu
}

/**
 * The SDK's fillApiPath replaces every `:<segment>` in the assembled URL
 * (colon included) from `path` — an explicit PORT in a baseUrl stub endpoint
 * (`http://127.0.0.1:8787`) matches that pattern and dies as a missing
 * placeholder ("request miss <port> path argument"). Supplying the port as a
 * placeholder whose replacement is `:<port>` keeps the URL byte-identical.
 * The official domains carry no port, so undefined changes nothing.
 */
function pathSeamOf(options: LarkClientOptions): Record<string, string> | undefined {
  const port = /:(\d+)(?=\/|\?|$)/.exec(options.baseUrl ?? '')?.[1]
  return port === undefined ? undefined : { [port]: `:${port}` }
}

/** Clip an arbitrary thrown value into a short, safe, user-facing string. */
function errorTextOf(error: unknown): string {
  try {
    const raw = error instanceof Error ? error.message : String(error)
    const flat = String(raw).replace(/\s+/g, ' ').trim()
    if (flat === '') return 'unknown error'
    return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat
  } catch {
    return 'unknown error'
  }
}

/** Mutable connection state shared by the SDK callbacks and the handle snapshot. */
export interface ConnectionTracker {
  /** Live object (callbacks mutate it in place); take {@link snapshot} to hand out. */
  readonly status: PanelConnection
  onReady(): void
  onReconnecting(): void
  onReconnected(): void
  /** SDK connect failure: record the error AND mark the state 'failed'. */
  onError(error: unknown): void
  /** WS-level error from an injected handle: record only, no state invention. */
  recordError(error: unknown): void
  /** Defensive copy for the wire. */
  snapshot(): PanelConnection
}

/**
 * Create the mutable status object behind the WS lifecycle callbacks. It
 * starts at 'unknown' with no error — an SDK without any of these APIs must
 * degrade to exactly that, never to a fabricated 'idle'/'failed'.
 */
export function createConnectionTracker(now: () => number = Date.now): ConnectionTracker {
  const status: PanelConnection = { state: 'unknown', reconnectAttempts: 0, since: now() }
  const transition = (state: LarkConnectionState): void => {
    status.state = state
    status.since = now()
  }
  const recordError = (error: unknown): void => {
    status.lastError = errorTextOf(error)
    status.since = now()
  }
  const connected = (): void => {
    status.lastConnectTime = now()
    status.lastError = undefined
    status.reconnectAttempts = 0
    transition('connected')
  }
  return {
    status,
    onReady: connected,
    onReconnecting: () => transition('reconnecting'),
    onReconnected: connected,
    onError: error => {
      recordError(error)
      transition('failed')
    },
    recordError,
    snapshot: () => ({ ...status }),
  }
}

/**
 * Pure merge of an optional SDK lifecycle snapshot with the callback-tracked
 * state. Unknown/missing SDK fields are ignored; a missing snapshot leaves the
 * tracked state (including its initial 'unknown') untouched. No field is ever
 * copied from a raw SDK object without a type check.
 */
export function mergeConnectionStatus(sdk: unknown, tracked: PanelConnection): PanelConnection {
  const out: PanelConnection = { ...tracked }
  if (sdk !== null && typeof sdk === 'object') {
    const raw = sdk as Record<string, unknown>
    if (typeof raw.state === 'string' && SDK_CONNECTION_STATES.has(raw.state)) {
      out.state = raw.state as LarkConnectionState
    }
    if (typeof raw.reconnectAttempts === 'number' && Number.isFinite(raw.reconnectAttempts)) {
      out.reconnectAttempts = raw.reconnectAttempts
    }
    if (typeof raw.lastConnectTime === 'number' && Number.isFinite(raw.lastConnectTime)) {
      out.lastConnectTime = raw.lastConnectTime
    }
    if (typeof raw.nextConnectTime === 'number' && Number.isFinite(raw.nextConnectTime)) {
      out.nextConnectTime = raw.nextConnectTime
    }
  }
  return out
}

function defaultWsFactory(
  options: LarkClientOptions,
  onMessage: (data: unknown) => void,
  onError: LarkErrorSink,
): LarkWsHandle {
  // Bridge the SDK logger so nothing writes to the console directly —
  // unregistered-event notices and transport warnings flow through onLog.
  const sdkLogger = bridgeSdkLogger(options.onLog ?? (() => {}))
  const dispatcher = new lark.EventDispatcher({ logger: sdkLogger }).register({
    'im.message.receive_v1': (data: unknown) => {
      // Enqueue-only: the bot's handler is synchronous and cheap; the 3s
      // window belongs to the SDK's ack, not to our processing.
      try {
        onMessage(data)
      } catch (error) {
        onError('event-handler', error)
      }
    },
  })
  if (options.onCardAction !== undefined) {
    dispatcher.register({
      'card.action.trigger': (data: unknown) => {
        try {
          options.onCardAction!(data)
        } catch (error) {
          onError('card-action-handler', error)
        }
      },
    })
  }
  // SDK lifecycle callbacks are optional (structural): they mirror the state
  // into one mutable object, and never let a user callback break the SDK's
  // internal state machine. The SDK reports counts via getConnectionStatus;
  // our callback object owns `since` and `lastError`.
  const tracker = createConnectionTracker()
  const ws = new lark.WSClient({
    appId: options.appId,
    appSecret: options.appSecret,
    domain: sdkDomainOf(options),
    loggerLevel: lark.LoggerLevel.warn,
    logger: sdkLogger,
    autoReconnect: true,
    onReady: () => {
      try { tracker.onReady() } catch { /* a status read must never break the WS */ }
    },
    onError: error => {
      try { tracker.onError(error) } catch { /* onError is a sink: never throw */ }
      try { onError('ws-connect', error) } catch { /* caller sink is also a sink */ }
    },
    onReconnecting: () => {
      try { tracker.onReconnecting() } catch { /* contained */ }
    },
    onReconnected: () => {
      try { tracker.onReconnected() } catch { /* contained */ }
    },
  })
  patchCardFrames(ws, options.onLog)
  return {
    start: () => ws.start({ eventDispatcher: dispatcher }),
    close: () => ws.close({ force: true }),
    connectionStatus: () => {
      const withStatus = ws as lark.WSClient & { getConnectionStatus?: () => unknown }
      if (typeof withStatus.getConnectionStatus !== 'function') return tracker.snapshot()
      let sdk: unknown
      try {
        sdk = withStatus.getConnectionStatus()
      } catch {
        sdk = undefined
      }
      return mergeConnectionStatus(sdk, tracker.snapshot())
    },
  }
}

/** Connected Lark client: WS receive + REST send. */
export class LarkClient implements LarkGateway {
  private readonly options: LarkClientOptions
  private readonly client: lark.Client
  private readonly onError: LarkErrorSink
  private readonly sleep: ((ms: number) => Promise<void>) | undefined
  private readonly wsFactory: (options: LarkClientOptions, onMessage: (data: unknown) => void, onError: LarkErrorSink) => LarkWsHandle
  private readonly status: ConnectionTracker
  /** Port placeholder for baseUrl stub endpoints (see {@link pathSeamOf}); merged into every `path`. */
  private readonly pathSeam: Record<string, string> | undefined
  private ws: LarkWsHandle | undefined

  constructor(options: LarkClientOptions) {
    this.options = options
    this.pathSeam = pathSeamOf(options)
    // The caller's sink is unchanged, but WS-level errors also land in the
    // connection status's lastError so the panel can show WHY a connect failed.
    const sink = options.onError ?? (() => {})
    this.onError = (what, error) => {
      if (what.startsWith('ws-') || what === 'event-handler' || what === 'card-action-handler') {
        try { this.status.recordError(error) } catch { /* sink: never throw */ }
      }
      try { sink(what, error) } catch { /* sink: never throw */ }
    }
    this.status = createConnectionTracker()
    this.sleep = options.sleep
    this.wsFactory = options.wsFactory ?? defaultWsFactory
    this.client = new lark.Client({
      appId: options.appId,
      appSecret: options.appSecret,
      appType: lark.AppType.SelfBuild,
      domain: sdkDomainOf(options),
      loggerLevel: lark.LoggerLevel.warn,
      logger: bridgeSdkLogger(options.onLog ?? (() => {})),
    })
  }

  /** Open the event WebSocket; resolves once the connection attempt settles. */
  async start(onMessage: (data: unknown) => void): Promise<void> {
    const ws = this.wsFactory(this.options, onMessage, this.onError)
    this.ws = ws
    await ws.start()
  }

  close(): void {
    try {
      this.ws?.close()
    } catch (error) {
      this.onError('ws-close', error)
    }
    this.ws = undefined
  }

  /**
   * Snapshot for the panel's status route. An SDK handle that reports its own
   * lifecycle maps its state/counts; otherwise the callback-tracked state is
   * used (starting at 'unknown' when the SDK has no lifecycle APIs at all).
   */
  connectionStatus(): PanelConnection {
    const base = this.status.snapshot()
    const handle = this.ws as (LarkWsHandle & { getConnectionStatus?: () => unknown }) | undefined
    let reported: unknown
    if (handle?.connectionStatus !== undefined) {
      try {
        reported = handle.connectionStatus()
      } catch {
        reported = undefined
      }
    } else if (typeof handle?.getConnectionStatus === 'function') {
      try {
        reported = handle.getConnectionStatus()
      } catch {
        reported = undefined
      }
    } else {
      return base
    }
    const merged = mergeConnectionStatus(reported, base)
    if (merged.lastError === undefined && base.lastError !== undefined) merged.lastError = base.lastError
    return merged
  }

  async sendText(chatId: string, text: string): Promise<string | undefined> {
    try {
      const response = await requestFeishu(
        () => this.client.im.message.create({
          // pathSeam rides as a spread: the create overload has no `path` in
          // its types (path-less endpoint) while the runtime still routes it
          // through fillApiPath — see pathSeamOf.
          ...(this.pathSeam === undefined ? {} : { path: this.pathSeam }),
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'text',
            content: JSON.stringify({ text }),
          },
        }),
        { sleep: this.sleep },
      )
      return response?.data?.message_id
    } catch (error) {
      this.onError('send-text', error)
      return undefined
    }
  }

  async sendCard(chatId: string, card: AnyCard): Promise<string | undefined> {
    try {
      const response = await requestFeishu(
        () => this.client.im.message.create({
          // Same spread-as-pathSeam note as sendText.
          ...(this.pathSeam === undefined ? {} : { path: this.pathSeam }),
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'interactive',
            content: JSON.stringify(card),
          },
        }),
        { sleep: this.sleep },
      )
      return response?.data?.message_id
    } catch (error) {
      this.onError('send-card', error)
      return undefined
    }
  }

  async patchCard(messageId: string, card: AnyCard): Promise<boolean> {
    try {
      await requestFeishu(
        () => this.client.im.message.patch({
          path: { ...this.pathSeam, message_id: messageId },
          data: { content: JSON.stringify(card) },
        }),
        { sleep: this.sleep },
      )
      return true
    } catch (error) {
      this.onError('patch-card', error)
      return false
    }
  }

  /**
   * Recall a bot message via im/v1/message.delete. Best-effort: a failure
   * (expired recall window, message already gone, permission, outage) is
   * reported to onError and returned as false — the caller degrades to the
   * terminal-card patch, and a Lark outage never breaks the ask's card chain.
   * The SDK's non-zero-code bodies are normalized to FeishuApiError by
   * requestFeishu, so a fulfilled error envelope is caught here too.
   */
  async deleteCard(messageId: string): Promise<boolean> {
    try {
      await requestFeishu(
        () => this.client.im.message.delete({ path: { ...this.pathSeam, message_id: messageId } }),
        { sleep: this.sleep },
      )
      return true
    } catch (error) {
      this.onError('delete-card', error)
      return false
    }
  }

  async react(messageId: string, emojiType: string): Promise<void> {
    try {
      await requestFeishu(
        () => this.client.im.messageReaction.create({
          path: { ...this.pathSeam, message_id: messageId },
          data: { reaction_type: { emoji_type: emojiType } },
        }),
        { sleep: this.sleep },
      )
    } catch {
      // Reactions are a low-noise extra channel; never report their failure.
    }
  }

  async downloadImage(messageId: string, imageKey: string): Promise<Uint8Array | undefined> {
    return this.downloadResource(messageId, imageKey, 'image')
  }

  async downloadFile(messageId: string, fileKey: string): Promise<Uint8Array | undefined> {
    return this.downloadResource(messageId, fileKey, 'file')
  }

  /**
   * Shared body of downloadImage/downloadFile: GET im/v1/messages/:id/
   * resources/:key with `type` picking the resource kind (user-sent images
   * AND files must both go through this endpoint — the standalone images/
   * files download endpoints only serve the bot's own uploads). Aggregate the
   * response stream into bytes; any failure is sink-reported and degrades to
   * undefined, exactly like every best-effort operation here.
   */
  private async downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<Uint8Array | undefined> {
    try {
      const response = await requestFeishu(
        () => this.client.im.messageResource.get({
          params: { type },
          path: { ...this.pathSeam, message_id: messageId, file_key: fileKey },
        }),
        { sleep: this.sleep },
      )
      const stream = response?.getReadableStream?.()
      if (stream === undefined) return undefined
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
      }
      return new Uint8Array(Buffer.concat(chunks))
    } catch (error) {
      this.onError(`download-${type}`, error)
      return undefined
    }
  }

  /**
   * Upload ≤10MB image bytes for sending (im/v1/images, image_type=message).
   * The multipart shape matches the SDK's generated `im.image.create` (its
   * type: `{ data: { image_type: 'message' | 'avatar'; image: Buffer |
   * fs.ReadStream } }`, runtime sets Content-Type: multipart/form-data over
   * the plain object — axios 1.x serializes that into form-data with Buffer
   * values as binary parts). The request goes through `client.request`
   * instead so the response body keeps its `{code,msg,data}` envelope and
   * requestFeishu can normalize business errors into a FeishuApiError with
   * the real code (234006 oversize, permission denials) for the tool layer to
   * map. Throws on failure — the caller owns the error copy. `image.mediaType`
   * is accepted for signature symmetry with the routing layer and future
   * logging; Feishu re-sniffs the bytes server-side, so it is not sent.
   */
  async uploadImage(bytes: Uint8Array, _image: { mediaType: OutboundImageMediaType }): Promise<string> {
    const response = await requestFeishu(
      () => this.client.request({
        url: '/open-apis/im/v1/images',
        method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data' },
        data: { image_type: 'message', image: Buffer.from(bytes) },
      }),
      { sleep: this.sleep },
    )
    return mediaKeyOf(response, 'image_key', 'image upload')
  }

  /**
   * Upload ≤30MB file bytes (im/v1/files). Same envelope rationale as
   * uploadImage; the generated `im.file.create` type pins the multipart
   * shape: `{ data: { file_type: 'opus'|'mp4'|'pdf'|'doc'|'xls'|'ppt'|
   * 'stream'; file_name: string; file: Buffer | fs.ReadStream } }`.
   */
  async uploadFile(bytes: Uint8Array, file: { fileName: string; fileType: OutboundFileType }): Promise<string> {
    const response = await requestFeishu(
      () => this.client.request({
        url: '/open-apis/im/v1/files',
        method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data' },
        data: {
          file_type: file.fileType,
          file_name: file.fileName,
          file: Buffer.from(bytes),
        },
      }),
      { sleep: this.sleep },
    )
    return mediaKeyOf(response, 'file_key', 'file upload')
  }

  /**
   * Send msg_type=image to a chat (im/v1/message create). The uuid idempotency
   * key is generated ONCE per logical send, OUTSIDE the requestFeishu closure:
   * its retry loop re-runs the same closure, so every backoff attempt carries
   * the SAME key — a request that times out after the server accepted it
   * cannot send twice (Feishu dedupes by uuid for 1 hour). Unlike the card
   * sends, failures THROW (FeishuApiError via requestFeishu): this is a
   * tool-driven delivery whose caller must see and map the error.
   */
  async sendImageMessage(chatId: string, imageKey: string): Promise<string | undefined> {
    const uuid = randomUUID()
    const response = await requestFeishu(
      () => this.client.im.message.create({
        // Same spread-as-pathSeam note as sendText.
        ...(this.pathSeam === undefined ? {} : { path: this.pathSeam }),
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
          uuid,
        },
      }),
      { sleep: this.sleep },
    )
    return response?.data?.message_id
  }

  /** Send msg_type=file to a chat; same uuid idempotency as sendImageMessage. */
  async sendFileMessage(chatId: string, fileKey: string): Promise<string | undefined> {
    const uuid = randomUUID()
    const response = await requestFeishu(
      () => this.client.im.message.create({
        ...(this.pathSeam === undefined ? {} : { path: this.pathSeam }),
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'file',
          content: JSON.stringify({ file_key: fileKey }),
          uuid,
        },
      }),
      { sleep: this.sleep },
    )
    return response?.data?.message_id
  }

  async fetchBotOpenId(): Promise<string | undefined> {
    try {
      const response = await requestFeishu(
        () => this.client.request<{ data?: { open_id?: unknown } }>({
          url: '/open-apis/bot/v3/info',
          method: 'GET',
        }),
        { sleep: this.sleep },
      )
      const openId = response?.data?.open_id
      return typeof openId === 'string' && openId !== '' ? openId : undefined
    } catch (error) {
      this.onError('bot-info', error)
      return undefined
    }
  }
}

/** Emoji keys used by the bot (Feishu reaction API emoji_type values). */
export const EMOJI_SEEN = 'EYES'
export const EMOJI_DONE = 'THUMBSUP'
