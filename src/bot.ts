/**
 * The bot orchestrator: inbound queue → command routing → session binding →
 * status-card lifecycle.
 *
 * Lifecycle rules (design doc §2/§5 定稿):
 * - silent startup — the bot never sends anything unprompted;
 * - pairing mode: with a COMPLETELY empty operator list (config ∪ persisted
 *   paired), the first p2p DM is offered a pairing confirmation card whose
 *   tap claims admin (persisted, effective in-process immediately); groups
 *   never pair, and once any admin exists strangers are silent again;
 * - binding only through /resume; unbound input gets one hint line;
 * - prompts inject via `agent.steer` while a turn runs (join the CURRENT
 *   turn's next round — the operator's mid-course corrections land
 *   immediately) and `agent.followup` when idle (open the next turn);
 * - accumulating cards per TURN: opened at turn/start, patched in place on
 *   the 5s status beat ONLY when content changed (pseudo-streaming: in-flight
 *   text grows a ✍️ tail between beats), each settled round adds a panel to
 *   that SAME card (the latest settled one expanded, older ones folded,
 *   pure-tool rounds showing their tool list), and at most 10 rounds share a
 *   card — the 11th continues on a fresh card with TURN-level round numbers
 *   (no restart); at turn/end the last card freezes grey and a separate
 *   final-answer card carries the last reply verbatim;
 * - card operations serialize on a chain so the beat never interleaves with
 *   settlement or turn/end;
 * - no replay of session history on bind (live events from bind time on).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock, type FileBlock, type ImageBlock, type LlmRuntime, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { UserQuestionError, type AskUserQuestionAnswer, type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { isOperator } from './allowlist.ts'
import {
  buildAskAnsweredCard,
  buildAskCard,
  buildAskDismissedCard,
  buildAskMutedNotice,
  buildAskTimeoutReminderCard,
  parseAskAction,
  parseAskFormValue,
  parseAskMuteAction,
  type ParsedAskMuteAction,
} from './ask-card.ts'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import { defaultRepairBackend, type RepairBackend } from './log-repair.ts'
import {
  buildModelCancelledCard,
  buildModelPickCard,
  buildModelProviderCard,
  buildModelProviderSettledCard,
  buildModelSettledCard,
  parseModelProviderAction,
  parseModelSubmitAction,
  type ModelInfo,
  type ModelProviderInfo,
} from './model-card.ts'
import { resolveProfileLabel } from './profile.ts'
import type { Model } from '@deepseek-ai/dsh-agent'
import { SelectorManager, type SelectorOutcome } from './selector.ts'
import { parseSelectorAction, type SelectorSpec } from './selector-card.ts'
import {
  DEFAULT_EFFORT,
  runPermissionCommand,
  runProfileSwitchCommand,
  runSelectSkillCommand,
  runThinkCommand,
  type CurrentSelection,
  type InteractiveHost,
  type ModelSelectionUpdate,
} from './interactive.ts'
import { buildResumePickerCard, buildResumePickedCard, parseResumeAction, type ParsedResumeAction } from './card.ts'
import { buildBodyCard, buildFinalCard, buildPushCard, buildSessionListAsMarkdown, buildSessionListCard, buildStatusCard, parseRoundCardAction, type RoundActionOp, type Schema2Card } from './card.ts'
import { classifyInbound, helpText, refusedReply } from './commands.ts'
import { ORCHESTRATOR_ROLE_RECORD } from './dsh-events.ts'
import { buildNewSessionCard, buildNewSessionCreatedCard, buildNewSessionFailedCard, parseNewSessionAction, type NewCardChoice, type NewSessionCardSpec, type NewSummaryRow } from './new-card.ts'
import { NewSessionFlowManager, type NewSessionOutcome } from './new-flow.ts'
import { buildBtwSnapshot, type BtwStreamChunk } from './btw.ts'
import { BtwManager } from './btw-bot.ts'
import type { ResolvedConfig } from './config.ts'
import { raceSurfaces } from './race.ts'
import { parseReceiveEvent, type InboundMessage } from './inbound.ts'
import { EMOJI_DONE, EMOJI_SEEN, type LarkGateway } from './lark-client.ts'
import {
  buildPairingOfferCard,
  buildPairingRejectedCard,
  buildPairingSuccessCard,
  decidePairing,
  PAIRING_PERSIST_NOTE,
  pairingActionContextOf,
  parsePairingAction,
  type PairingActionContext,
} from './pairing.ts'
import { buildResumeRows, loadSessionLastUpdates, pickResumeRow, readPersistedSession, type ResumeRow, type SessionPersistenceLike } from './resume-table.ts'
import {
  applyChildBackfill,
  applyRouteBackfill,
  backfillFromChildLog,
  backfillRouteFromLog,
  beginCard,
  beginRound,
  CARD_MAX_REPLIES,
  foldBoundEvent,
  foldBoundStreamChunk,
  foldChildEvent,
  foldChildStreamChunk,
  foldRequestError,
  foldTurnStopping,
  finalReplyText,
  initialRunState,
  ORCHESTRATOR_MAX_REVIEW_ROUNDS,
  type RunState,
  subagentRows,
} from './run-state.ts'

/**
 * Structural shape of one `agent/assistant-stream` frame — only chunk frames
 * matter here (start/end are lifecycle markers the settlements already cover).
 */
interface StreamFrame {
  readonly type: 'start' | 'chunk' | 'end'
  /** Chunk-frame timestamp (epoch ms, same clock as firehose events). */
  readonly time?: number
  readonly chunk?: {
    readonly type?: string
    readonly text?: string
  }
}

/** The llm service surface the model cards need (structural). */
interface LlmModelSurface {
  listProviders(): readonly ModelProviderInfo[]
  listModels(provider: string): Promise<readonly ModelInfo[]>
  resolveModelInfo(provider: string, model: string): Promise<{ context?: { contextWindow?: number } }>
}
import type { BindResult, SessionBinder, WorkspaceRegistryLike } from './binder.ts'
import type { StateStore } from './state-store.ts'
import { clipLine, segmentText } from './text.ts'
import { imageExtensionOf, sniffImageMediaType } from './image.ts'
import { foldPushEvent, initialPushTrack, pushCauseLabel, shouldPush, type PushTrack } from './push.ts'
import {
  buildAnswerUndeliveredCard,
  buildForeignAskNoticeCard,
  buildStaleAnswerCard,
  ForeignAskRegistry,
  foreignAskLabel,
  type ForeignAsk,
  type ForeignAskRequestLike,
} from './foreign-ask.ts'

/** Structural view of the host's attachment service (dsh-attachment ctx service). */
interface AttachmentsLike {
  readonly imageLimits?: { readonly maxImageBytes: number; readonly mediaTypes: readonly string[] }
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<unknown>
  /** Verbatim file commit — no admission limits on the host side (any bytes accepted). */
  saveFile(input: { data: Uint8Array; name?: string }): Promise<unknown>
}

/** Structural view of the host's approval waterfall request (dsh-user-approval). */
interface ApprovalRequestLike {
  readonly agent?: { session?: { id?: unknown } }
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}

/** The closed approval outcome vocabulary (dsh-user-approval). */
type ApprovalOutcomeLike = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** A pending /resume table awaiting its index reply (5-minute lifetime). */
interface PendingPicker {
  /** Matches the interactive picker card's submit button (card callback path). */
  id: string
  rows: readonly ResumeRow[]
  expiresAt: number
}

/**
 * Structural view of dsh's ask request (the fields the phone side needs).
 * The agent reference identifies the asking session for claim routing.
 */
interface AskRequestLike {
  questions: AskUserQuestionItem[]
  agent?: { session?: { id?: unknown } }
  signal?: AbortSignal
}

/** Structural view of the ask-router's surface registry (dsh-ask-router). */
interface AskSurfacesLike {
  register(surface: {
    name: string
    claim(request: AskRequestLike): boolean
    ask(request: AskRequestLike): Promise<AskUserQuestionAnswer>
    settled?(request: AskRequestLike, by: string): void
  }): () => void
}

/**
 * A duplicate dispatch (host replays `user-questions/request` to every newly
 * connected owner) attached to an already-live ask entry instead of getting
 * its own card. It settles exactly when the shared entry settles: one answer
 * resolves every dispatch, one terminal path rejects them all.
 */
interface LinkedAskWaiter {
  readonly resolve: (answer: AskUserQuestionAnswer) => void
  readonly reject: (error: Error) => void
}

/** One live question whose card is out on the operator's phone. */
interface PendingAsk {
  readonly questionId: string
  readonly questions: AskUserQuestionItem[]
  messageId: string | undefined
  readonly resolve: (answer: AskUserQuestionAnswer) => void
  readonly reject: (error: Error) => void
  /** Race transient: once settled, dismisses/submits are ignored (R-B gate). */
  settled: boolean
  /** Asking agent session id (resolved: request id, else the bound one). */
  readonly sessionId?: string
  /**
   * The card's source label (askSourceLabel product) captured at creation —
   * the muted notice must name the session EXACTLY like the card it replaced
   * (full `<id8>·<cwd>` label, not a bare hash prefix).
   */
  readonly sourceLabel?: string
  /** Set once the 🔕 mute tap patched the card — guards duplicate patches. */
  muted?: boolean
  /**
   * Set once a TERMINAL path (submit / dismiss / abort / dispose) owns the
   * card's close (terminal patch + recall). Separate from `settled` because
   * the race gate and the card-close gate are different concerns; together
   * they make every close path idempotent even when two fire in the same tick.
   */
  cardClosed?: boolean
  /** Terminal card cached when settled before the send landed (see closeAskCard). */
  terminalCard?: ReturnType<typeof buildAskCard>
  /** Issue #26 ③: one-shot timeout watchdog handle (cleared on every settle path). */
  timeoutTimer?: ReturnType<typeof setTimeout>
  /** Issue #26 ③: the reminder was already sent — never nag twice. */
  reminded?: boolean
  /**
   * Duplicate dispatches of the SAME ask (same session + question ids) that
   * joined this entry instead of sending their own card. Cleared when the
   * entry settles — each waiter settles exactly once, with the entry.
   */
  linked?: LinkedAskWaiter[]
}

/** The operator open_id a card.action payload carries, when well-formed. */
function cardOperatorOf(data: unknown): string | undefined {
  const operator = (data as { operator?: { open_id?: unknown } }).operator?.open_id
  return typeof operator === 'string' ? operator : undefined
}

/** Explicit inputs of the unified ask-claim gate (every read resolved by the caller). */
export interface AskClaimInput {
  /** Global ask-card silence (/feishu-plugin ask off). */
  readonly askSilent: boolean
  /** The persisted mute list (/mute per session). */
  readonly mutedSessions: readonly string[]
  /** The live bound session id; undefined = unbound (nothing is claimed). */
  readonly boundSessionId: string | undefined
  /**
   * The asking session id as carried by the request (structurally unknown
   * upstream); an ABSENT id means the bound session itself.
   */
  readonly requestSessionId: unknown
  /** `foreignAskAnswer` config: `on` lets the phone claim a foreign session. */
  readonly foreignAskAnswer?: 'off' | 'on'
}

/**
 * The unified ask/approval claim gate — one pure predicate for all five
 * registration sites (router claim, waterfall non-race, raceAsk, approval
 * non-race, raceApproval): the phone claims a request only when ask cards
 * are ON (not globally silenced), the asking session is NOT muted (/mute),
 * and the request belongs to the bound session. A false answer obligates the
 * caller to delegate via next() (or return false to the router) — never to
 * swallow the request. Pure and explicit-parameter so the silent ∙ mute ∙
 * binding interaction is unit-testable without a bot.
 */
export function shouldClaimAsk(input: AskClaimInput): boolean {
  const bound = input.boundSessionId
  // '' is as good as unbound — an empty id can never match a real request.
  if (bound === undefined || bound === '') return false
  const asking = input.requestSessionId
  // Only an ABSENT (or null) request id means the bound session itself; a
  // present foreign id is not ours. null must never stringify into the
  // phantom id 'null'; '' stays a present-but-empty foreign id (the
  // historical claimsAskSession verdict, kept byte-for-byte).
  // A present-but-EMPTY request id is malformed — never claim it (keeps the
  // historical degenerate-path contract: no card, no label minted).
  if (asking === '') return false
  const foreign = asking !== undefined && asking !== null && String(asking) !== bound
  // Issue #26 ②: with foreignAskAnswer on, the phone also answers asks from
  // sessions it is not bound to (the card is labelled 未绑定 · …). The answer
  // is returned through the waterfall to the asking session. Everything else
  // (empty bound id, global silence, mute) still vetoes, in this order.
  if (foreign && input.foreignAskAnswer !== 'on') return false
  if (input.askSilent === true) return false
  // The mute id resolves like askSessionId: absent or null → the bound id
  // ('' already returned false above — it never reaches this line).
  const sessionId = asking === undefined || asking === null ? bound : String(asking)
  const muted = input.mutedSessions
  return !(Array.isArray(muted) && muted.includes(sessionId))
}

const PICKER_TTL_MS = 5 * 60 * 1000

/** Pairing-offer card cache cap (chatId → messageId); over this, drop the oldest. */
const PAIRING_CARD_CACHE_LIMIT = 32


export interface BotDeps {
  readonly ctx: Context
  readonly config: ResolvedConfig
  readonly lark: LarkGateway
  readonly binder: SessionBinder
  readonly store: StateStore
  readonly allowlist: ReadonlySet<string>
  /** Clock seam for deterministic tests. */
  readonly now?: () => number
  /** Corrupt-log repair seam (tests inject a fake; default spawns the tool). */
  readonly repair?: RepairBackend
}

export class FeishuBot {
  private readonly ctx: Context
  private readonly config: ResolvedConfig
  private readonly lark: LarkGateway
  private readonly binder: SessionBinder
  private readonly store: StateStore
  private readonly allowlist: ReadonlySet<string>
  private readonly now: () => number
  private readonly repair: RepairBackend

  private readonly runState: RunState = initialRunState()
  /** Serializes card operations (open/patch/settle/finalize) in event order. */
  private cardChain: Promise<unknown> = Promise.resolve()
  private pendingPicker: PendingPicker | undefined
  private cardMessageId: string | undefined
  private cardHash: string | undefined
  /** 1-based index of the current accumulating card, bumped on each rotation. */
  private cardIndex = 1
  /** Whether any card has landed since the binding (first turn stays card 1). */
  private cardOpened = false
  /** Session id whose route facts were already backfilled from its log. */
  private routeBackfilledFor: string | undefined
  /** Live ask-user questions keyed by the card's question id. */
  private readonly pendingAsks = new Map<string, PendingAsk>()
  /** Issue #26: asks from sessions the phone cannot claim (notice/undelivered receipts). */
  private readonly foreignAsks: ForeignAskRegistry
  /** ask() request object → question id (router settled() arrives per-request). */
  private readonly askRequestIds = new WeakMap<object, string>()
  /** The interactive /resume picker card awaiting a form submit. */
  private resumeCardMessageId: string | undefined
  /** Bot-created sessions' agent-owned model selection surfaces (/model live-switch). */
  private readonly selectionRefs = new Map<string, Model>()
  /** Session id → agent-preset id learned at bind/create time (footer display). */
  private readonly presetBySession = new Map<string, string>()
  /** /btw side-question manager (phone surface; per-surface by design). */
  private readonly btw: BtwManager
  /** The in-flight /model two-step flow. */
  private modelFlow: {
    id: string
    provider: string | undefined
    providerCardMessageId: string | undefined
    cardMessageId: string | undefined
  } | undefined
  /** Generic selection-card flows (selector FW; driven via presentSelection). */
  private readonly selectors: SelectorManager
  private readonly newFlow: NewSessionFlowManager
  /** Session ids with a corrupt-repair confirmation card currently out. */
  private readonly repairFlows = new Set<string>()
  /** A /stop confirmation card is currently out (single slot). */
  private stopConfirmInFlight = false
  /** Bot-side surfaces the interactive adapters drive (selector-FW commands). */
  private readonly host: InteractiveHost
  /** Inbound message that triggered the current turn (for the done reaction). */
  private turnOriginMessageId: string | undefined
  /** Launching dsh profile name for the card header (resolved once at start). */
  private readonly profileName: string | undefined
  /** The bot's own open_id — group mention routing (resolved at start; optional). */
  private botOpenId: string | undefined
  /**
   * Pairing-offer cards currently out (chatId → messageId), so a repeated DM
   * in the same chat PATCHES the existing card instead of stacking a new one.
   * Bounded: over the cap the oldest chat's entry is dropped (a fresh card is
   * simply sent next time — self-healing, no correctness impact).
   */
  private readonly pairingCards = new Map<string, string>()
  /** Per-session background-push scratch (firehose fold; bounded). */
  private readonly pushTracks = new Map<string, PushTrack>()
  private ticker: ReturnType<typeof setInterval> | undefined
  private disposed = false

  /** Inbound queue — the WS handler only pushes; a serial drain processes. */
  private readonly queue: InboundMessage[] = []
  private draining = false

  constructor(deps: BotDeps) {
    this.ctx = deps.ctx
    this.config = deps.config
    this.profileName = resolveProfileLabel(deps.ctx)
    this.runState.toolDetail = deps.config.toolDetail
    this.lark = deps.lark
    this.binder = deps.binder
    this.store = deps.store
    this.allowlist = deps.allowlist
    this.now = deps.now ?? Date.now
    this.foreignAsks = new ForeignAskRegistry(this.now)
    this.repair = deps.repair ?? defaultRepairBackend
    this.selectors = new SelectorManager({
      // Card ops ride the same serial chain as every other card lifecycle
      // step so selector sends/patches never interleave with a settle.
      sendCard: (chatId, card) => this.chain(() => this.lark.sendCard(chatId, card as Schema2Card)),
      patchCard: (messageId, card) => this.chain(() => this.lark.patchCard(messageId, card as Schema2Card)),
      allowlisted: openId => this.mayOperate(openId),
      logger: this.ctx.logger,
    })
    this.newFlow = new NewSessionFlowManager({
      sendCard: (chatId, card) => this.chain(() => this.lark.sendCard(chatId, card as Schema2Card)),
      patchCard: (messageId, card) => this.chain(() => this.lark.patchCard(messageId, card as Schema2Card)),
      logger: this.ctx.logger,
    })
    this.host = {
      ctx: this.ctx,
      store: this.store,
      binder: this.binder,
      reply: text => this.reply(text),
      presentSelection: (chatId, spec) => this.presentSelection(chatId, spec),
      applyModelSelection: selection => this.applyModelSelection(selection),
      injectPrompt: text => this.injectPrompt(text),
      executeCommand: (name, line) => this.handlePassthrough(name, line),
      currentSelection: () => this.currentModelSelection(),
      boundAgent: () => this.ensureBoundAgent(),
    }
    // /btw — by-the-way side questions (phone copy of dsh-tui-pi's engine,
    // docs/adr/0001-btw-duplicated-not-shared.md). Per-surface by design:
    // this queue/slot/cancellation is independent of the TUI's overlay.
    this.btw = new BtwManager({
      stream: options => {
        const llm = this.ctx.get('llm') as LlmRuntime | undefined
        if (llm === undefined) throw new Error('LLM 服务不可用。')
        return llm.stream({
          provider: options.provider,
          model: options.model,
          ...(options.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.reasoningEffort as ReasoningEffortId }),
          messages: options.messages,
          system: options.system,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }) as AsyncIterable<BtwStreamChunk>
      },
      sendCard: (chatId, card) => this.chain(() => this.lark.sendCard(chatId, card as Schema2Card)),
      patchCard: (messageId, card) => this.chain(() => this.lark.patchCard(messageId, card as Schema2Card)),
      notify: text => { void this.reply(text).catch(() => undefined) },
      resolveSelection: () => {
        // Sync projection only: a running main line always has a live route
        // (selection surface / runState) — the persistence fallback is irrelevant
        // for a btw, which requires the main line to be running.
        const bound = this.binder.getSessionId()
        const ref = bound === undefined ? undefined : this.selectionRefs.get(bound)?.current()
        if (ref !== undefined && ref.provider !== undefined && ref.model !== undefined) {
          return {
            provider: ref.provider,
            model: ref.model,
            ...(ref.reasoningEffort === undefined ? {} : { reasoningEffort: ref.reasoningEffort }),
          }
        }
        if (this.runState.provider !== undefined && this.runState.model !== undefined) {
          return {
            provider: this.runState.provider,
            model: this.runState.model,
            ...(this.runState.reasoningEffort === undefined ? {} : { reasoningEffort: this.runState.reasoningEffort }),
          }
        }
        return undefined
      },
      buildSnapshot: () => {
        const agent = this.binder.getAgent()
        // dsh 0.1.7: the surface-driven derived history replaces the
        // soft-deprecated raw `snapshotEvents()` scan — compaction-replaced
        // turns drop off, so the side call sees the history the main agent
        // actually holds (see buildBtwSnapshot for the role/source filter).
        return agent === undefined
          ? []
          : buildBtwSnapshot(agent.session.deriveMessages(), this.config.btwContextMessages)
      },
      isMainRunning: () => this.binder.getAgent()?.status === 'running',
      isReadOnlyView: () => this.binder.isReadOnlyView(),
      beatMs: this.config.statusIntervalMs,
      logger: this.ctx.logger,
    })
  }

  /** Wire subscriptions, start the beat, open the Lark connection. */
  async start(): Promise<void> {
    await this.store.ready()
    const offFirehose = this.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      try {
        this.onSessionEvent(session, event)
      } catch (error) {
        this.ctx.logger.warn('dsh-feishu: firehose fold failed: %o', error)
      }
    })
    // dsh 0.1.5-rc.1: incremental streaming left the `session/event` firehose
    // (settlements only) and moved to per-agent `agent/assistant-stream`
    // frames. Root-scope listening sees every agent; frames are routed by the
    // agent's session id exactly like the firehose above.
    const offStream = this.ctx.on('agent/assistant-stream', (payload: { agent: { readonly id: SessionId }; frame: StreamFrame }) => {
      try {
        this.onStreamFrame(payload.agent, payload.frame)
      } catch (error) {
        this.ctx.logger.warn('dsh-feishu: stream frame fold failed: %o', error)
      }
    })
    // dsh 0.1.5 agent lifecycle notifications: `agent/turn-stopping` fires the
    // moment a cancel/stop starts being honored (the phone sees "⛔ 停止中"
    // instead of the stale live phase), `agent/request-error` surfaces a model
    // failure immediately (the card shows the one-line summary even while a
    // retry is still scheduled). Both are routed by the agent's session id
    // exactly like the stream frames; children are ignored (their failures
    // settle through the parent's own request cycle). Neither event is part of
    // the cordis type surface this plugin imports — structural casts, same as
    // the ask/approval waterfalls.
    const onStopping = (this.ctx.on as unknown as (
      event: 'agent/turn-stopping',
      listener: (payload: { agent: { readonly id: SessionId } }) => void | Promise<void>,
    ) => () => boolean)
    const offStopping = onStopping('agent/turn-stopping', payload => {
      try {
        const boundId = this.binder.getSessionId()
        if (boundId !== undefined && String(payload.agent.id) === boundId) {
          foldTurnStopping(this.runState)
          this.patchCurrentCard()
        }
      } catch (error) {
        this.ctx.logger.warn('dsh-feishu: turn-stopping fold failed: %o', error)
      }
    })
    const onRequestError = (this.ctx.on as unknown as (
      event: 'agent/request-error',
      listener: (payload: { agent: { readonly id: SessionId }; failure?: { message?: unknown } }) => Promise<{ kind: 'retry' } | undefined>,
    ) => () => boolean)
    const offRequestError = onRequestError('agent/request-error', async payload => {
      try {
        const boundId = this.binder.getSessionId()
        if (boundId !== undefined && String(payload.agent.id) === boundId) {
          const message = typeof payload.failure?.message === 'string' ? payload.failure.message : undefined
          foldRequestError(this.runState, message)
          this.patchCurrentCard()
        }
      } catch (error) {
        this.ctx.logger.warn('dsh-feishu: request-error fold failed: %o', error)
      }
      return undefined // observe-only: never owns the request recovery
    })
    const interval = setInterval(() => {
      try {
        this.beat()
      } catch {
        // A throwing beat must never take the process down.
      }
    }, this.config.statusIntervalMs)
    interval.unref?.()
    this.ticker = interval
    this.cleanupFns.push(offFirehose, offStream, offStopping, offRequestError, () => clearInterval(interval))
    this.registerAskSurface()
    this.registerApprovalSurface()
    await this.lark.start(data => this.enqueue(data))
    // The bot's own open_id gates group mentions (only @bot dispatches).
    // Best-effort: a failure only degrades the gate to "any mention counts",
    // never blocks the p2p path.
    this.botOpenId = await this.lark.fetchBotOpenId()
    if (this.botOpenId === undefined) {
      this.ctx.logger.warn('dsh-feishu: bot open_id unresolvable — group mention gate accepts any mention')
    }
    // Restore the binding WITHOUT resuming: if the persisted session happens
    // to be live in this process, attach to it (no side effects). A stored
    // but cold id stays in the store only — the lazy resume happens on the
    // operator's first interaction, because an eager resume at startup would
    // occupy the registry and could block the TUI from resuming that session.
    const storedId = this.store.get().boundSessionId
    if (storedId !== undefined && this.binder.getAgentFor(storedId) === undefined) {
      this.ctx.logger.info('dsh-feishu: stored binding %s is not live — will resume on first use', storedId)
    }
    await this.attachStoredBindingIfLive('startup')
  }

  /**
   * Attach the stored binding when its session is ALREADY live — never resume.
   *
   * Runs at startup and again from the firehose. A session the desktop opens
   * after this plugin started is not live at startup time, so the attach was
   * skipped and the phone went silent: `binder.getSessionId()` stays undefined,
   * which drops every card (`onSessionEvent` returns early) and makes every
   * claim false. `session/event` is a global subscription, so the stored
   * session's first event is a reliable second chance to finish the attach.
   *
   * @param reason - what triggered the attempt (log only).
   * @returns whether a live agent was found and bound.
   */
  private async attachStoredBindingIfLive(reason: string): Promise<boolean> {
    if (this.storedAttachInFlight) return false
    if (this.binder.getSessionId() !== undefined) return false
    const bound = this.store.get().boundSessionId
    if (bound === undefined || this.binder.getAgentFor(bound) === undefined) return false
    this.storedAttachInFlight = true
    try {
      await this.binder.bind(bound)
      void this.learnPreset(bound)
      this.backfillRoute()
      this.maybeOpenCardForRunningAgent()
      if (reason !== 'startup') {
        this.ctx.logger.info('dsh-feishu: attached the stored binding %s (%s)', bound, reason)
      }
      return true
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: stored binding %s attach failed (%s): %o', bound, reason, error)
      return false
    } finally {
      this.storedAttachInFlight = false
    }
  }

  /** One stored-binding attach in flight; the firehose may fire many events. */
  private storedAttachInFlight = false

  private readonly cleanupFns: Array<() => void> = []

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const fn of this.cleanupFns.splice(0)) {
      try { fn() } catch { /* contained */ }
    }
    if (this.ticker !== undefined) clearInterval(this.ticker)
    this.btw.dispose()
    // Clear every phone-side interactive flow before the WS dies: the cards
    // get a terminal patch instead of surviving as submittable zombies aimed
    // at a disposed bot. In race mode this only kills the CARD path — the
    // downstream/GUI route belongs to the host and stays alive, so the
    // arbiter must NOT fail the whole ask with ASK_ABORTED here (R-E, B2):
    // a dispose with an un-aborted request.signal is a card-path death, and
    // the race promise is allowed to settle later from downstream.
    for (const [questionId, entry] of [...this.pendingAsks]) {
      this.pendingAsks.delete(questionId)
      this.clearAskTimeout(entry)
      this.closeAskCard(entry, buildAskDismissedCard(entry.questions, 'cancelled', ''))
      const discarded = new UserQuestionError('dsh-feishu is unloading — the ask was discarded', 'ASK_ABORTED')
      this.settleLinkedAsks(entry, waiter => waiter.reject(discarded))
      entry.reject(discarded)
    }
    this.selectors.cancelAll('dsh-feishu disposed')
    // Let the terminal card patches flush while the WS is still open.
    await this.cardChain.catch(() => undefined)
    this.lark.close()
    await this.binder.dispose().catch(() => undefined)
  }

  // ------------------------------------------------------------- inbound --

  /** WS receive callback — enqueue-only (3s ack window; no business logic). */
  private enqueue(data: unknown): void {
    const message = parseReceiveEvent(data)
    if (message === undefined) return
    this.queue.push(message)
    if (this.queue.length > 50) this.queue.splice(0, this.queue.length - 50)
    void this.drain()
  }

  /** Run a card operation after every previously queued one completes. */
  private chain<T>(op: () => Promise<T>): Promise<T> {
    const run = this.cardChain.then(op, op)
    this.cardChain = run.catch(() => undefined)
    return run
  }

  private async drain(): Promise<void> {
    if (this.draining || this.disposed) return
    this.draining = true
    try {
      while (this.queue.length > 0 && !this.disposed) {
        const message = this.queue.shift()!
        try {
          await this.process(message)
        } catch (error) {
          this.ctx.logger.warn('dsh-feishu: inbound processing failed: %o', error)
        }
      }
    } finally {
      this.draining = false
    }
  }

  /** Reply with a body card — markdown renders in lark_md, not in msg_type=text. */
  private async reply(text: string): Promise<void> {
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) return
    await this.lark.sendCard(chatId, buildBodyCard(text))
  }

  /** Reply with a long body, segmented at the configured size; each segment ships as its own card. */
  private async replyLong(text: string): Promise<void> {
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) return
    for (const segment of segmentText(text, this.config.bodySegmentChars)) {
      await this.lark.sendCard(chatId, buildBodyCard(segment))
    }
  }

  /**
   * Group gate: only @-mentions of the bot are dispatched — group traffic
   * delivers EVERY message to the bot, and replying to all of them would
   * spam the chat. Without a resolvable bot open_id any mention counts (a
   * gate that dropped everything forever would be worse than a loose one).
   *
   * Images and files are the one exception to the mention rule: neither
   * message can carry @mentions, so a group image/file counts as addressed
   * when THIS chat is the bot's current dispatch surface (the operator has
   * been driving from here) and a session is bound. A group that never
   * touched the bot never receives media injection. Folders ride that same
   * file exception through this gate (their msg_type is 'file', the folder
   * shape being file_name="folder") and are declined silently inside
   * handleFile's group branch — net behavior identical to the unsupported
   * group types, the refusal just lives one layer down.
   */
  private groupGate(message: InboundMessage): boolean {
    if (message.mentions.length === 0) {
      return (message.messageType === 'image' || message.messageType === 'file')
        && this.store.get().lastChatId === message.chatId
        && this.boundId() !== undefined
    }
    return this.botOpenId === undefined || message.mentions.some(mention => mention.openId === this.botOpenId)
  }

  private async process(message: InboundMessage): Promise<void> {
    // Pairing gate (replaces the plain allowlist check): the operator lists
    // are unioned with the PERSISTED pairing admins, re-read on every message
    // so a just-confirmed pairing takes effect in this very process. When the
    // union is empty, the first p2p DM is offered the pairing card instead of
    // being dropped; groups and configured-away senders stay silent.
    const decision = decidePairing({
      chatType: message.chatType,
      senderOpenId: message.openId,
      configOperators: [...this.allowlist],
      pairedOperators: this.store.get().pairedOperators ?? [],
    })
    if (decision.kind === 'ignore') return // silent — non-operator
    if (decision.kind === 'offer-pairing') {
      await this.offerPairing(message.chatId)
      return
    }
    if (message.chatType === 'group' && !this.groupGate(message)) return
    if (this.store.get().lastChatId !== message.chatId) {
      await this.store.update({ lastChatId: message.chatId })
    }
    if (message.messageType === 'image') {
      await this.handleImage(message)
      return
    }
    // File/folder messages route to their own handler; handleFile declines
    // folders with a friendly p2p reply (group folders stay silent — the
    // existing unsupported-type policy) and never lets a folder reach the
    // download path (a folder's key cannot be fetched via API).
    if (message.messageType === 'file' || message.messageType === 'folder') {
      await this.handleFile(message)
      return
    }
    if (message.messageType !== 'text' || message.text === undefined || message.text === '') {
      // Silence policy: a bare @ in a group (the common empty mention) and a
      // whitespace-only p2p text (parsed to '') were always no-ops — keep it
      // that way; only a genuinely unsupported p2p TYPE earns the pointer.
      if (message.chatType === 'group' || message.messageType === 'text') return
      await this.reply('目前仅支持文本和图片消息。')
      return
    }
    const intent = classifyInbound(message.text)
    switch (intent.kind) {
      case 'help': await this.reply(helpText(this.boundId() !== undefined)); break
      case 'resume': await this.handleResumeList(); break
      case 'resume-pick': await this.handleResumePick(intent.n); break
      case 'new': await this.handleNew(); break
      case 'status': await this.reply(this.statusText()); break
      case 'mute': await this.handleMute(); break
      case 'unmute': await this.handleUnmute(); break
      case 'stop': await this.handleStop(); break
      case 'sub': await this.handleSub(intent.n); break
      case 'model': await this.handleModel(); break
      // #10: interactive pickers wait for an operator tap — never await them
      // on the inbound drain, or every later message (incl. plain prompts and
      // /status) queues up behind a card the operator has not touched.
      case 'think': void this.interactiveCommand(runThinkCommand).catch(error => this.ctx.logger.warn('dsh-feishu: interactive command crashed: %o', error)); break
      case 'permission': void this.interactiveCommand(runPermissionCommand).catch(error => this.ctx.logger.warn('dsh-feishu: interactive command crashed: %o', error)); break
      case 'select-skill': void this.interactiveCommand(runSelectSkillCommand).catch(error => this.ctx.logger.warn('dsh-feishu: interactive command crashed: %o', error)); break
      case 'profile-switch': void this.interactiveCommand(runProfileSwitchCommand).catch(error => this.ctx.logger.warn('dsh-feishu: interactive command crashed: %o', error)); break
      case 'btw': await this.handleBtw(message, intent.line); break
      case 'onboard':
        // Desktop-only one-shot config — never let it reach the model as a
        // prompt from the phone.
        await this.reply('「/feishu-onboard」是桌面端首次配置命令，请在电脑端 dsh 的 TUI 里运行；手机端完成配置后即可用 /help 开始。')
        break
      case 'display':
        if (intent.target === 'ask') {
          // on = 弹卡开 → askSilent false; off = 静默 → askSilent true.
          await this.store.update({ askSilent: intent.value === 'off' })
          await this.reply(intent.value === 'on'
            ? '已开启提问弹卡。'
            : '已关闭提问弹卡（静默：提问与审批委托其他端；/feishu-plugin ask on 重新开启）。')
        } else {
          await this.store.update({ displayThink: intent.value === 'on' })
          await this.reply(intent.value === 'on' ? '已开启思考尾行显示。' : '已关闭思考尾行显示（/feishu-plugin think on 重新开启）。')
        }
        break
      case 'rejected':
        await this.reply(refusedReply(intent.name))
        break
      case 'passthrough': await this.handlePassthrough(intent.name, intent.line); break
      case 'prompt': await this.handlePrompt(message, intent.text); break
    }
  }

  // ----------------------------------------------------------- pairing --

  /**
   * Effective operator gate: the configured allowlist OR a persisted pairing
   * admin (read fresh — a claim must take effect in-process immediately).
   * Every interactive surface (card callbacks, selector FW) funnels through
   * here so a paired admin is a first-class operator everywhere, not only on
   * the message path.
   */
  private mayOperate(openId: string | undefined): boolean {
    if (isOperator(openId, this.allowlist)) return true
    if (openId === undefined || openId === '') return false
    const paired = this.store.get().pairedOperators
    return Array.isArray(paired) && paired.includes(openId)
  }

  /**
   * Whether an admin exists at all (config ∪ paired, freshly read) — the
   * pairing card's claim window is open only while this is false.
   */
  private hasAnyOperator(): boolean {
    if (this.allowlist.size > 0) return true
    const paired = this.store.get().pairedOperators
    return Array.isArray(paired) && paired.length > 0
  }

  /**
   * Offer the pairing confirmation card in a p2p chat. A repeated DM in the
   * same chat patches the already-out card (no stacking); a patch failure
   * (card deleted/too old) falls back to a fresh send. Both sends swallow
   * API errors — `undefined` messageId simply means the offer never landed
   * and the next DM retries.
   */
  private async offerPairing(chatId: string): Promise<void> {
    const existing = this.pairingCards.get(chatId)
    if (existing !== undefined) {
      const patched = await this.chain(() => this.lark.patchCard(existing, buildPairingOfferCard()))
      if (patched) return
      this.pairingCards.delete(chatId)
    }
    const messageId = await this.chain(() => this.lark.sendCard(chatId, buildPairingOfferCard()))
    if (messageId === undefined) return
    this.pairingCards.set(chatId, messageId)
    if (this.pairingCards.size > PAIRING_CARD_CACHE_LIMIT) {
      const oldest = this.pairingCards.keys().next().value
      if (oldest !== undefined) this.pairingCards.delete(oldest)
    }
  }

  /**
   * A pairing-card tap arrived: claim admin for the TAPPER (the open_id in
   * the event, never the card's original target). The claim window is
   * re-checked at tap time against the CURRENT config ∪ paired union — a
   * stale card tapped after an operator was configured resolves to the
   * "已有管理员" terminal state instead of a second admin. Never throws:
   * a failed claim degrades to a log line, the card callback contract
   * forbids leaking errors into the SDK dispatcher.
   */
  private async handlePairingClaim(openId: string, context: PairingActionContext): Promise<void> {
    try {
      const chatId = context.chatId ?? this.pairingChatIdOf(context.messageId)
      const messageId = context.messageId ?? (chatId === undefined ? undefined : this.pairingCards.get(chatId))
      if (this.hasAnyOperator()) {
        if (messageId !== undefined) await this.lark.patchCard(messageId, buildPairingRejectedCard())
        if (chatId !== undefined) this.pairingCards.delete(chatId)
        return
      }
      await this.store.addPairedOperator(openId)
      if (messageId !== undefined) await this.lark.patchCard(messageId, buildPairingSuccessCard())
      if (chatId !== undefined) {
        this.pairingCards.delete(chatId)
        await this.lark.sendText(chatId, PAIRING_PERSIST_NOTE)
      }
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: pairing claim for %s failed: %o', openId, error)
    }
  }

  /** Reverse lookup: which chat a tracked pairing card was sent to. */
  private pairingChatIdOf(messageId: string | undefined): string | undefined {
    if (messageId === undefined) return undefined
    for (const [chatId, tracked] of this.pairingCards) {
      if (tracked === messageId) return chatId
    }
    return undefined
  }

  // ------------------------------------------------------------ commands --

  private async handleResumeList(): Promise<void> {
    const persistence = this.ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
    if (persistence === undefined) {
      await this.reply('当前 profile 没有 session 持久化服务，无法列出会话。')
      return
    }
    let rows: ResumeRow[]
    try {
      // Same last-update ordering as the TUI picker (jsonl mtimes; the walk
      // is best-effort and never throws — an unknown store root degrades to
      // createdAt ordering).
      rows = await buildResumeRows(persistence, await loadSessionLastUpdates())
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: /resume list failed: %o', error)
      await this.reply('读取会话列表失败，请稍后再试。')
      return
    }
    const pickerId = randomUUID()
    this.pendingPicker = { id: pickerId, rows, expiresAt: this.now() + PICKER_TTL_MS }
    await this.store.update({ picker: this.pendingPicker })
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) return
    const style = this.config.resumeListStyle ?? 'auto'
    if (style === 'list') {
      await this.lark.sendCard(chatId, buildSessionListAsMarkdown(rows, this.now()))
      return
    }
    // sendCard swallows API errors and resolves undefined — that is the only
    // failure signal we get at send time: server rejection, rate-limit retries
    // exhausted, or a transport error. An old client that receives the card but
    // silently renders the table element blank fails AFTER delivery, which is
    // undetectable here — that scenario needs `resumeListStyle: 'list'` to
    // force the markdown list outright. In `auto` mode degrade exactly once on
    // a send-time failure; a second failure falls through to the existing
    // onError sink.
    const messageId = await this.lark.sendCard(chatId, buildResumePickerCard(rows, pickerId, this.now()))
    if (messageId === undefined && style === 'auto') {
      this.ctx.logger.warn('dsh-feishu: /resume picker card failed to send — falling back to markdown list')
      await this.lark.sendCard(chatId, buildSessionListAsMarkdown(rows, this.now()))
      return
    }
    this.resumeCardMessageId = messageId
  }

  /**
   * The effective picker: the in-memory one wins, the PERSISTED one is the
   * fallback after a restart (bot state survives reboots; the raw picker
   * previously died with the process, stranding `/resume N` replies).
   */
  private currentPicker(): PendingPicker | undefined {
    return this.pendingPicker ?? this.store.get().picker
  }

  private async handleResumePick(n: number): Promise<void> {
    await this.resumePickCore(n)
  }

  /** Interactive picker submit (card.action.trigger) → same core as /resume N. */
  private async handleResumeAction(parsed: ParsedResumeAction): Promise<void> {
    const picker = this.currentPicker()
    if (picker === undefined || picker.id !== parsed.pickerId) {
      // A stale card from an earlier list — its picker id no longer matches.
      this.reply('选择已过期（旧列表的卡片）。先发 /resume 刷新。').catch(() => undefined)
      return
    }
    await this.resumePickCore(parsed.index)
  }

  /** Shared bind flow for the text path (/resume N) and the card submit. */
  private async resumePickCore(n: number): Promise<void> {
    const picker = this.currentPicker()
    if (picker === undefined || picker.expiresAt < this.now()) {
      this.pendingPicker = undefined
      await this.store.update({ picker: undefined })
      this.resumeCardMessageId = undefined
      await this.reply('选择已过期。先发 /resume 查看会话列表。')
      return
    }
    const row = pickResumeRow(picker.rows, n)
    if (row === undefined) {
      await this.reply(`序号超出范围（1–${picker.rows.length}）。重新发 /resume 刷新列表。`)
      return
    }
    try {
      await this.bindAndAnnounce(row)
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: bind %s failed: %o', row.sessionId, error)
      if (error instanceof SessionAlreadyOwnedError) {
        await this.degradeToRemoteWatch(row)
        return
      }
      // The reason rides along (clipped): a bare "failed" on the phone gave
      // nothing to debug from — the whole /resume investigation stalled on it.
      const reason = clipLine(String(error instanceof Error ? error.message : error), 200)
      if (/corrupt .*(session|zstandard) log/i.test(reason)) {
        // Torn record inside a complete zstd frame — historical double-writer
        // damage. The phone can repair it in place (vendored tool + backup);
        // without a locatable log dir, keep pointing at the desktop tool.
        await this.offerCorruptRepair(row)
        return
      }
      await this.reply(`进入会话失败：${reason === '' ? '未知错误' : reason}`)
    }
  }

  /**
   * The host's single-writer guard fired on a bind (SessionAlreadyOwnedError):
   * another dsh process drives the session under its kernel write lease.
   * Degrade to a READ-ONLY view over its persisted log instead of a dead end
   * — the same fold pipeline paints round cards, so every turn's final reply
   * lands on the phone (poll-delayed). Queued follow-ups drive an automatic
   * takeover once the other process releases the session. Shared by the
   * /resume failure path and the post-repair re-entry (a racer can take the
   * session in the gap between the repair and the bind).
   */
  private async degradeToRemoteWatch(row: ResumeRow): Promise<void> {
    // Read-only watching is not a live main line — btw has nothing to run
    // alongside; cancel any in-flight side call on the switch.
    this.btw.cancelAll()
    try {
      await this.binder.watchRemote(row.sessionId, async events => {
        for (const event of events) {
          // Stub session header matching the bound id — turn cards,
          // tool rows and todo updates reuse the live pipeline verbatim.
          this.onSessionEvent({ id: row.sessionId } as Session, event as unknown as SessionEvent)
        }
      })
      // Queued follow-ups drive an automatic takeover at the next idle.
      this.binder.setOnPromotable(async () => {
        await this.store.update({ boundSessionId: row.sessionId })
        this.resetRunView()
        this.backfillRoute()
        this.binder.drainOutboxIntoAgent()
        await this.reply('已自动接管该会话，排队消息已发送；本轮起由此端驱动。')
      })
      await this.store.update({ boundSessionId: row.sessionId })
      void this.learnPreset(row.sessionId)
      await this.reply(
        `已进入只读旁观：${row.preview}\n`
        + '该会话正由另一个进程驱动，为避免日志分叉不能从这里派活；\n'
        + '对面的最终回复会同步到这里，此时发消息会先排队，对面释放后自动接管并发出。/resume 或 /new 可切换。',
      )
    } catch (watchError: unknown) {
      this.ctx.logger.warn('dsh-feishu: watch remote %s failed: %o', row.sessionId, watchError)
      // Watching is best-effort — its own failure gets a plain refusal.
      const reason = clipLine(String(watchError instanceof Error ? watchError.message : watchError), 200)
      await this.reply(`只读旁观失败：${reason === '' ? '未知错误' : reason}`)
    }
  }

  /**
   * The bind + first-reply + picker-settle half of a successful /resume —
   * shared by the picker path and the post-repair re-entry (whose picker is
   * long gone; the row alone is enough). `notice`, when given, prefixes the
   * announcement so a repair lands as ONE message after the bind succeeded.
   */
  private async bindAndAnnounce(row: ResumeRow, notice?: string): Promise<BindResult> {
    // Switching sessions strands the btw context snapshot — cancel first.
    this.btw.cancelAll()
    const bound = await this.binder.bind(row.sessionId, await this.resolveResumeRoute(row.sessionId))
    void this.learnPreset(row.sessionId)
    // An explicit resume can itself be the takeover the promote poll waits
    // for (0.16.1 made bind clear the view) — drain what the operator queued
    // while spectating. Switching to a DIFFERENT session drops their queue.
    let queueNote = ''
    if (bound.tookOverWatch === true) {
      const queued = this.binder.outboxSize()
      this.binder.drainOutboxIntoAgent()
      if (queued > 0) queueNote = `\n（排队 ${queued} 条已随接管发送）`
    } else if (typeof bound.droppedQueued === 'number' && bound.droppedQueued > 0) {
      queueNote = `\n（已丢弃 ${bound.droppedQueued} 条排队消息——它们属于之前被旁观的会话）`
    }
    await this.store.update({ boundSessionId: row.sessionId, picker: undefined })
    this.pendingPicker = undefined
    this.resetRunView()
    this.backfillRoute()
    await this.reply(
      (notice === undefined ? '' : `${notice}\n`)
      + `已进入会话：${row.preview}\n`
      + `（${bound.mode === 'attached' ? '附着正在运行的会话' : '已从持久化恢复'} · ${row.sessionId.slice(0, 8)}）`
      + `${queueNote}\n`
      + '直接发消息即可派活；/help 查看全部命令。',
    )
    // Settle the interactive picker card (best-effort; absent after restart).
    if (this.resumeCardMessageId !== undefined) {
      const cardId = this.resumeCardMessageId
      this.resumeCardMessageId = undefined
      void this.chain(() => this.lark.patchCard(cardId, buildResumePickedCard(row)))
    }
    this.maybeOpenCardForRunningAgent()
    return bound
  }

  // -------------------------------------------------------- corrupt repair --

  /**
   * A /resume died on a corrupt log: resolve the session's storage dir and
   * put up a repair confirmation card. The interactive part runs DETACHED —
   * resumePickCore can be executing inside a card-chain task (card submit
   * path), and presentSelection dead-locks when awaited from that chain
   * (its sends enqueue on the very same chain).
   */
  private async offerCorruptRepair(row: ResumeRow): Promise<void> {
    const dir = await this.binder.sessionDirOf(row.sessionId)
    const chatId = this.store.get().lastChatId
    if (dir === undefined || chatId === undefined) {
      await this.reply(this.corruptPointerText())
      return
    }
    if (this.repairFlows.has(row.sessionId)) {
      await this.reply('修复确认卡已在上面，请在原卡片上操作。')
      return
    }
    this.repairFlows.add(row.sessionId)
    // Detached — see the invariant above. The catch mirrors the interactive
    // command wrapper: log, then ONE best-effort reply (itself allowed to
    // fail), so a flaky Lark send never surfaces as an unhandled rejection
    // in this long-lived process.
    void this.repairFlow(row, dir, chatId)
      .catch(async error => {
        this.ctx.logger.warn('dsh-feishu: repair flow for %s failed: %o', row.sessionId, error)
        await this.reply('修复流程异常中断，原文件未动。').catch(() => undefined)
      })
      .finally(() => {
        this.repairFlows.delete(row.sessionId)
      })
  }

  /** The desktop-tool pointer (degrade path when no log dir is resolvable). */
  private corruptPointerText(): string {
    return '该会话日志已损坏（多为历史双写者写入所致），无法从这里进入。\n'
      + '修复要在电脑端做：关闭使用该会话的 dsh 进程后，运行 dsh-tui-pi 的\n'
      + 'scripts/repair-session-log.mjs <session.jsonl.zstd> --apply，\n'
      + '按提示把 *.repaired 换回原位，再重试 /resume。'
  }

  /** Confirmation card → one-shot repair → re-enter the session. */
  private async repairFlow(row: ResumeRow, dir: string, chatId: string): Promise<void> {
    let outcome: SelectorOutcome
    try {
      outcome = await this.presentSelection(chatId, {
        title: '会话日志已损坏',
        description: '（多为历史双写者写入所致）修复会重建日志并保留备份，原文件不会删除。',
        options: [
          { value: 'repair', label: '🛠 修复并进入' },
          { value: 'skip', label: '先不修' },
        ],
        mode: 'buttons',
      })
    } catch (error) {
      // The card never went out — degrade to the desktop-tool pointer.
      this.ctx.logger.warn('dsh-feishu: repair card for %s failed: %o', row.sessionId, error)
      await this.reply(this.corruptPointerText())
      return
    }
    // Expired stays silent: the framework already patched the card grey, and
    // the operator who left it to expire should not get pinged afterwards.
    if (outcome.status === 'expired') return
    if (outcome.status !== 'picked' || outcome.value !== 'repair') {
      await this.reply('好的，未做修改。')
      return
    }
    await this.repairAndEnter(row, dir)
  }

  /**
   * The guarded repair: rebuild the corrupt log, verify the result, then swap
   * and re-enter. Every failure path leaves the original byte-identical.
   *
   * Cross-process arbitration note (0.1.5): a corrupt log cannot be DRIVEN —
   * any process that tries to open it for write fails at log validation and
   * the host's kernel write lease is released with that failure, so there is
   * no live writer to exclude during the rebuild window (the pre-0.1.5
   * pid-file guard here was deleted with the host lease taking over
   * arbitration). A racer that takes the session after the swap degrades the
   * re-entry below to the same read-only watch a refused /resume gets.
   */
  private async repairAndEnter(row: ResumeRow, dir: string): Promise<void> {
    // Compressed or raw — sessions written without zstd exist on disk.
    const logPath = await this.repair.locateSessionLog(dir)
    if (logPath === undefined) {
      await this.reply('修复失败：会话目录下没有日志文件，原文件未动。')
      return
    }
    try {
      const applied = await this.repair.runRepair(logPath, { apply: true })
      if (applied.status === 'failed') {
        await this.reply(`修复失败：${applied.detail ?? '未知原因'}，原文件未动。`)
        return
      }
      if (applied.status !== 'repaired' || applied.repairedPath === undefined) {
        // The tool found no seq violations — the bind failure had another
        // shape; touching nothing is the only safe answer.
        await this.reply('修复检查未发现可修的损坏，原文件未动；请重新 /resume 看具体报错。')
        return
      }
      if (!(await this.repair.verifyClean(applied.repairedPath))) {
        await this.reply('修复失败：重建的日志未通过完整性校验，未换入，原文件未动。')
        return
      }
      await this.repair.swapRepaired(logPath, applied.repairedPath)
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: repair %s failed: %o', logPath, error)
      await this.reply(`修复失败：${clipLine(String(error instanceof Error ? error.message : error), 200) || '未知原因'}，原文件未动。`)
      return
    }
    // Bind FIRST, announce after: replying (a network round-trip) before the
    // bind would only widen the window for a racer — and the bind's own
    // SessionAlreadyOwnedError has a degrade path below.
    try {
      await this.bindAndAnnounce(row, '✅ 已修复并换入（原件备份为 .corrupt-bak）。')
    } catch (error) {
      if (error instanceof SessionAlreadyOwnedError) {
        await this.degradeToRemoteWatch(row)
        return
      }
      const reason = clipLine(String(error instanceof Error ? error.message : error), 200)
      if (/corrupt .*(session|zstandard) log/i.test(reason)) {
        await this.reply(`换入后仍报日志损坏（${reason}）——请改用电脑端工具核查。`)
        return
      }
      await this.reply(`进入会话失败：${reason === '' ? '未知错误' : reason}`)
    }
  }

  /**
   * /new: close the current binding and start a FRESH session bound to the
   * bot. The old stream gets its visual boundary — the last card greys out
   * (已解绑), then a 🆕 header card marks where the new session begins; the
   * chat history itself is never deleted (round cards are the operator's
   * record). The new session inherits the previous one's cwd when readable,
   * else the process cwd.
   */
  private async handleBtw(message: InboundMessage, rawInput: string): Promise<void> {
    const text = await this.btw.handleBtw(rawInput, message.chatId)
    await this.reply(text)
  }

  private async handleNew(): Promise<void> {
    // A fresh session strands the btw context snapshot — cancel first.
    this.btw.cancelAll()
    const previousId = this.binder.getSessionId() ?? this.store.get().boundSessionId
    const cwd = this.newSessionCwd(previousId)
    const selection = this.newSessionDefaultSelection(previousId)
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) {
      await this.reply('还没有可用的飞书会话，先在手机上给机器人发条消息。')
      return
    }
    const spec = await this.buildNewSessionSpec(cwd, selection)
    // No workspace to land in → /new is impossible (NA). The registry is the
    // authoritative source; a profile WITHOUT the service keeps the legacy
    // fallback cwd behavior instead of blocking.
    if (spec.workspaces !== undefined && spec.workspaces.length === 0) {
      await this.reply('当前环境没有任何已注册的 workspace（NA），无法创建新会话。请先在桌面端或 Web UI 打开一个工作目录后再试 /new。')
      return
    }
    // The config card goes out; the session is minted ONLY on submit
    // (handleNewOutcome). Cancel/expiry patch the grey terminal card inside
    // the flow manager and land here as no-ops. present() resolves
    // undefined when the CARD SEND itself failed (sendCard swallows API
    // errors) — never stay silent there, the operator tapped /new and got
    // nothing otherwise.
    void this.newFlow.present(chatId, spec)
      .then(outcome => {
        if (outcome === undefined) return this.reply('新会话配置卡发送失败，请重试 /new。')
        return this.handleNewOutcome(outcome, { cwd, selection })
      })
      .catch(error => {
        this.ctx.logger.warn('dsh-feishu: /new config flow failed: %o', error)
        void this.reply('新会话配置流程出错，请重试 /new。').catch(() => undefined)
      })
  }

  /** The cwd a fresh session starts in: the bound session's cwd, else here. */
  private newSessionCwd(previousId: string | undefined): string {
    let cwd = process.cwd()
    if (previousId !== undefined) {
      const sessions = this.ctx.get('sessions') as
        | { get(id: string): { header?: { cwd?: string } } | undefined }
        | undefined
      const headerCwd = sessions?.get(previousId)?.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd !== '') cwd = headerCwd
    }
    return cwd
  }

  /**
   * Model selection the /new card PRE-FILLS (a bare agents.create has NO
   * provider/model — the first request dies with "agent has no
   * provider/model", Round 0 ❌ in live use). Resolution order:
   * 1. the previous session's own selection incl. reasoning effort
   *    (continuity: same model + effort, fresh context) from its log;
   * 2. the phone's own stored default (provider/model/effort saved by
   *    /model, /think or /profile-switch on the phone) — the operator's
   *    explicit pick beats the settings default;
   * 3. the settings' default model via ctx.agentDefaultModel — the same
   *    fallback the TUI seeds from before creating.
   */
  private newSessionDefaultSelection(previousId: string | undefined): ModelSelection | undefined {
    let selection: ModelSelection | undefined
    if (previousId !== undefined) {
      const sessions = this.ctx.get('sessions') as
        | { get(id: string): { events?: unknown[] } | undefined }
        | undefined
      const events = sessions?.get(previousId)?.events
      if (Array.isArray(events) && events.length > 0) {
        const backfill = backfillRouteFromLog(events as SessionEvent[])
        if (backfill.provider !== undefined && backfill.model !== undefined) {
          selection = {
            provider: backfill.provider,
            model: backfill.model,
            ...(backfill.reasoningEffort === undefined ? {} : { reasoningEffort: backfill.reasoningEffort as ModelSelection['reasoningEffort'] }),
          }
        }
      }
    }
    if (selection === undefined) {
      const phone = this.store.get().phoneModel
      if (phone?.provider !== undefined && phone?.model !== undefined) {
        selection = {
          provider: phone.provider,
          model: phone.model,
          ...(phone.reasoningEffort === undefined ? {} : { reasoningEffort: phone.reasoningEffort as ModelSelection['reasoningEffort'] }),
        }
      }
    }
    if (selection === undefined) {
      const defaultModel = this.ctx.get('agentDefaultModel') as
        | { currentSelection?: () => ModelSelection | undefined }
        | undefined
      const fallback = defaultModel?.currentSelection?.()
      if (fallback?.provider !== undefined && fallback?.model !== undefined) {
        selection = fallback
      }
    }
    return selection
  }

  /**
   * Dropdown sources for the /new config card — every field is best-effort:
   * a source that is absent (no presets service on this profile), fails, or
   * answers nothing just omits its dropdown, and the submit falls back to
   * the default-resolution chain for that key.
   */
  private async buildNewSessionSpec(cwd: string, selection?: ModelSelection): Promise<NewSessionCardSpec> {
    // Mutable build view of the readonly card spec.
    const spec: { -readonly [K in keyof NewSessionCardSpec]: NewSessionCardSpec[K] } = {}
    // Workspaces FIRST: the new session lands in an EXISTING workspace the
    // operator picks — never an invented path. An empty registry means /new
    // is impossible (NA) and no card goes out at all.
    try {
      const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
      if (registry?.list !== undefined) {
        const entities = registry.list()
        const choices = entities
          .filter(workspace => typeof workspace.path === 'string' && workspace.path !== '')
          .map(workspace => ({
            value: workspace.path as string,
            label: clipLine(typeof workspace.title === 'string' && workspace.title !== ''
              ? workspace.title
              : (workspace.path as string).split('/').pop() || (workspace.path as string), 48),
          }))
        // Set even when EMPTY — an empty list from a PRESENT registry is the
        // NA signal (no workspace to land in); only an ABSENT registry leaves
        // the field undefined (legacy fallback cwd).
        spec.workspaces = choices
        if (choices.length > 0) {
          spec.defaultWorkspace = choices.some(choice => choice.value === cwd) ? cwd : choices[0]?.value
        }
      }
    } catch {
      // Registry unavailable — the dropdown is omitted, cwd falls back.
    }
    try {
      // dsh 0.1.7 reimplements the presets service as agent-preset-registry
      // under the SAME context key with a compatible in-process surface —
      // remoteExportList() still answers the roster (id/name/isDefault),
      // minus the removed `trust` dimension (user-authored rows no longer
      // distinguishable, so the label shows the shipped roster only).
      const presets = this.ctx.get('agentPresets') as
        | { remoteExportList?: () => Promise<{ presets: Array<{ id: string; name?: string; isDefault?: boolean; broken?: boolean }> }> }
        | undefined
      if (presets?.remoteExportList !== undefined) {
        const roster = await presets.remoteExportList()
        const choices = roster.presets
          .filter(preset => preset.broken !== true)
          .map(preset => ({
            value: preset.id,
            label: `${preset.name ?? preset.id}${preset.isDefault === true ? ' ★' : ''}`,
          }))
        if (choices.length > 0) {
          spec.presets = choices
          spec.defaultPreset = roster.presets.find(preset => preset.isDefault === true)?.id ?? choices[0]?.value
        }
      }
    } catch {
      // Preset roster unavailable — the dropdown is omitted.
    }
    const llm = this.ctx.get('llm') as
      | {
          listModels?: (provider: string) => Promise<readonly { id: string; name?: string; contextWindow?: number }[]>
          resolveModelInfo?: (provider: string, model: string) => Promise<{ reasoning?: { efforts?: readonly { id: string; name: string }[] } }>
        }
      | undefined
    const provider = selection?.provider
    if (llm?.listModels !== undefined && provider !== undefined) {
      try {
        const models = await llm.listModels(provider)
        const choices = models.map(model => ({
          value: model.id,
          label: model.name === undefined || model.name === model.id ? model.id : `${model.name} (${model.id})`,
        }))
        if (choices.length > 0) {
          spec.models = choices
          spec.defaultModel = selection?.model
        }
      } catch {
        // Model metadata unavailable — the dropdown is omitted.
      }
    }
    if (llm?.resolveModelInfo !== undefined && provider !== undefined && selection?.model !== undefined) {
      try {
        const info = await llm.resolveModelInfo(provider, selection.model)
        const efforts = info.reasoning?.efforts
        if (efforts !== undefined && efforts.length > 0) {
          spec.efforts = [{ value: DEFAULT_EFFORT, label: '默认' }, ...efforts.map(effort => ({ value: effort.id, label: effort.name }))]
          spec.defaultEffort = selection.reasoningEffort ?? DEFAULT_EFFORT
        }
      } catch {
        // Effort metadata unavailable — the dropdown is omitted.
      }
    }
    const contextParts: string[] = []
    if (provider !== undefined) contextParts.push(`provider：${provider}（换 provider 用 /model）`)
    contextParts.push(`cwd：${cwd.split('/').pop() || cwd}`)
    spec.contextLine = contextParts.join(' · ')
    return spec
  }

  /**
   * The operator submitted (or closed) the /new config card. Only a submit
   * mints a session: the picks overlay the resolved defaults, each absent
   * key keeping the default. The preset id goes to the binder verbatim —
   * omitted resolves the deployment default (issue #2 parity).
   */
  private async handleNewOutcome(outcome: NewSessionOutcome, base: { cwd: string; selection?: ModelSelection }): Promise<void> {
    if (outcome.status !== 'submitted') return
    const picks = outcome.picks
    // The picked workspace path IS the new session's cwd; absent (card
    // without the dropdown) falls back to the resolved cwd.
    const cwd = picks.workspace ?? base.cwd
    const provider = base.selection?.provider
    const model = picks.model ?? base.selection?.model
    let selection: ModelSelection | undefined
    if (provider !== undefined && model !== undefined) {
      let reasoningEffort: ModelSelection['reasoningEffort'] | undefined
      if (picks.effort === undefined) reasoningEffort = base.selection?.reasoningEffort
      else if (picks.effort === DEFAULT_EFFORT) reasoningEffort = undefined
      else reasoningEffort = picks.effort as ModelSelection['reasoningEffort']
      selection = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    }
    // Grey out the live card BEFORE resetRunView clears cardMessageId —
    // the original ordering made this patch dead code.
    await this.closeCardAsDetached()
    this.resetRunView()
    try {
      const created = await this.binder.createNew(cwd, selection, picks.preset)
      if (created.model !== undefined) {
        this.selectionRefs.set(created.sessionId, created.model)
      }
      void this.learnPreset(created.sessionId, picks.preset)
      await this.store.update({ boundSessionId: created.sessionId, picker: undefined })
      const rows: NewSummaryRow[] = [
        { field: 'Workspace', value: cwd.split('/').pop() || cwd },
        { field: 'Preset', value: picks.preset ?? '环境默认' },
        { field: 'Model', value: provider !== undefined || model !== undefined ? [provider, model].filter(Boolean).join(' / ') : '环境默认' },
        { field: 'Think', value: picks.effort ?? base.selection?.reasoningEffort ?? DEFAULT_EFFORT },
        { field: 'Session', value: created.sessionId.slice(0, 8) },
      ]
      await this.lark.patchCard(outcome.messageId, buildNewSessionCreatedCard(rows, created.sessionId))
    } catch (error) {
      // Creation failed — ensure we stay cleanly unbound and say why.
      await this.binder.detach()
      await this.store.update({ boundSessionId: undefined })
      this.ctx.logger.warn('dsh-feishu: /new create failed: %o', error)
      const reason = clipLine(String(error instanceof Error ? error.message : error), 200)
      await this.lark.patchCard(outcome.messageId, buildNewSessionFailedCard(reason === '' ? '未知错误' : reason)).catch(() => undefined)
      await this.reply(`新会话创建失败：${reason === '' ? '未知错误' : reason}`)
    }
  }

  // ------------------------------------------------------- mute / unmute --

  /**
   * /mute — stop claiming the bound session's ask/approval requests. Muting
   * is per-session and persisted; until /unmute the requests delegate to the
   * remaining surfaces (GUI/CLI) via next() instead of this phone.
   */
  private async handleMute(): Promise<void> {
    const id = this.boundId()
    if (id === undefined) {
      await this.reply('当前未绑定会话，/mute 仅作用于已绑定的会话。')
      return
    }
    await this.store.muteSession(id)
    await this.reply(`🔕 已屏蔽会话 ${id.slice(0, 8)}：其提问与审批不再发到手机（/unmute 恢复）。`)
  }

  private async handleUnmute(): Promise<void> {
    const id = this.boundId()
    if (id === undefined) {
      await this.reply('当前未绑定会话，/unmute 仅作用于已绑定的会话。')
      return
    }
    // Distinguish "never muted" from "unmuted now" — replying 已解除 for a
    // session that was never on the list misleads the operator into thinking
    // a mute existed (and that asks were being delegated somewhere).
    const wasMuted = (this.store.get().mutedSessions ?? []).includes(id)
    await this.store.unmuteSession(id)
    if (!wasMuted) {
      await this.reply(`会话 ${id.slice(0, 8)} 不在屏蔽名单中，无需解除。`)
      return
    }
    await this.reply(`🔔 已解除屏蔽 ${id.slice(0, 8)}：其提问与审批恢复发到手机。`)
  }

  private async handleStop(): Promise<void> {
    const agent = this.binder.getAgent()
    if (agent === undefined) {
      await this.reply('当前未绑定会话。')
      return
    }
    if (agent.status !== 'running') {
      await this.reply('当前没有正在运行的 turn。')
      return
    }
    // Second-tap guard: one pending confirmation at a time. The flow runs
    // DETACHED — handleStop fires from the inbound drain (fine to await) but
    // also from card-action taps, and presentSelection dead-locks when
    // awaited from inside the card chain.
    if (this.stopConfirmInFlight) {
      await this.reply('停止确认卡已在上面，请在原卡片上操作。')
      return
    }
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) return
    this.stopConfirmInFlight = true
    void this.stopConfirmFlow(chatId)
      .catch(async error => {
        this.ctx.logger.warn('dsh-feishu: stop confirm flow failed: %o', error)
        await this.reply('停止确认流程异常中断。').catch(() => undefined)
      })
      .finally(() => {
        this.stopConfirmInFlight = false
      })
  }

  /** Confirmation card → the actual everything-stop on 确认停止 only. */
  private async stopConfirmFlow(chatId: string): Promise<void> {
    // 60s lifetime via the spec signal: an abort settles the flow cancelled,
    // exactly like the framework's own TTL expiry (silent, card greyed).
    let outcome: SelectorOutcome
    try {
      outcome = await this.presentSelection(chatId, {
        title: '⛔ 确认停止当前 turn？',
        description: '停止会打断正在运行的 agent（排队中的消息保留）。60 秒内未操作自动取消。',
        options: [
          { value: 'stop', label: '⛔ 确认停止' },
          { value: 'back', label: '返回' },
        ],
        mode: 'buttons',
        signal: AbortSignal.timeout(60_000),
      })
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: stop confirm card failed: %o', error)
      await this.reply('停止确认卡发送失败。')
      return
    }
    if (outcome.status !== 'picked' || outcome.value !== 'stop') return
    await this.stopNow()
  }

  /** The everything-stop: phone-side btw calls die too. */
  private async stopNow(): Promise<void> {
    this.btw.cancelAll()
    const agent = this.binder.getAgent()
    if (agent === undefined || agent.status !== 'running') return
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      // Background/continuable children survive the parent cancel (they do
      // not ride the tool call's abort signal) — sweep every live child the
      // run state tracks, the same everything-stop leg the TUI's bridge
      // provides (dsh-tui-pi 2.10.0). keepInbox preserves a continuable
      // child's queued work; this stops the running turn, not the child.
      let stoppedChildren = 0
      const agents = (this.ctx as Context & { agents?: { get(id: string): { cancel(cause: unknown, options?: { keepInbox?: boolean }): void } | undefined } | undefined }).agents
      for (const row of subagentRows(this.runState)) {
        if (row.outcome !== undefined) continue
        try {
          agents?.get(row.childId)?.cancel({ kind: 'user' }, { keepInbox: true })
          stoppedChildren += 1
        } catch {
          // Child not live in this process — nothing to stop.
        }
      }
      await this.reply(stoppedChildren > 0
        ? `已发送停止指令（含 ${stoppedChildren} 个子代理；排队中的消息保留）。`
        : '已发送停止指令（排队中的消息保留）。')
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: stop failed: %o', error)
      await this.reply('停止指令发送失败。')
    }
  }

  /**
   * Round-card quick action: ⛔ 停止 is exactly the /stop path (btw calls die
   * too); ▶️ 继续 nudges the agent with the literal word — a turn that ended
   * mid-work (or an unattended question in text) picks up from there. The
   * injected prompt IS the feedback when it lands (the new turn opens its own
   * card); only the refused paths need a reply.
   */
  private async handleRoundAction(op: RoundActionOp): Promise<void> {
    if (op === 'stop') {
      await this.handleStop()
      return
    }
    const outcome = await this.injectPrompt('继续')
    if (outcome === 'refused') {
      await this.reply(this.binder.isReadOnlyView()
        ? '当前为只读旁观（该会话正由另一进程驱动），无法从这里派活。'
        : '尚未绑定会话。发 /resume 进入一个会话。')
    }
  }

  private async handleSub(n: number): Promise<void> {
    const rows = subagentRows(this.runState)
    if (rows.length === 0) {
      await this.reply('当前 turn 没有子代理活动。')
      return
    }
    if (n < 1 || n > rows.length) {
      await this.reply(`序号超出范围（1–${rows.length}）。`)
      return
    }
    const row = rows[n - 1]!
    const status = row.outcome === undefined ? '运行中' : `已结束（${row.outcome}）`
    const lines = [
      `🧵 ${row.label} · ${status}`,
      `round ${row.rounds}${row.lastTool !== undefined ? ` · 最近工具 ${row.lastTool}` : ''}`,
    ]
    if (row.tail !== undefined) lines.push(`最新输出：${clipLine(row.tail, 500)}`)
    else lines.push('（暂无输出）')
    await this.reply(lines.join('\n'))
  }

  private async handlePassthrough(name: string, line: string): Promise<void> {
    const agent = await this.ensureBoundAgent()
    if (agent === undefined) {
      await this.reply('尚未绑定会话。先发 /resume 进入一个会话。')
      return
    }
    const commands = this.ctx.get('commands') as
      | {
          execute(
            agent: Agent,
            line: string,
            images: readonly unknown[],
            signal: AbortSignal,
          ): Promise<{ result?: { kind?: string; text?: string } } | undefined>
          find?: (agent: Agent, name: string) => unknown
        }
      | undefined
    if (commands === undefined) {
      await this.reply('当前 profile 没有命令服务，无法透传。')
      return
    }
    if (commands.find?.(agent, name) === undefined) {
      await this.reply(`命令 /${name} 在当前环境不可用。`)
      return
    }
    try {
      // alpha.3 signature: execute(agent, line, images, signal) — the images
      // array is mandatory (pass empty for text-only passthrough).
      const execution = commands.execute(agent, line, [], AbortSignal.timeout(30_000))
      const outcome = await execution
      const text = outcome?.result?.text
      if (outcome?.result?.kind === 'error') {
        await this.reply(`/${name} 执行失败：${clipLine(text ?? '未知错误', 500)}`)
      } else if (text !== undefined && text !== '') {
        await this.replyLong(text)
      } else {
        await this.reply(`/${name} 已执行。`)
      }
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: passthrough /%s failed: %o', name, error)
      await this.reply(`/${name} 执行出错。`)
    }
  }

  /**
   * Shared prompt-injection channel (operator messages AND the interactive
   * adapters' skill activation): running turns get steered (join the CURRENT
   * turn's next round), idle sessions open the next turn. 'refused' covers
   * the read-only view and the missing binding — callers word their replies.
   * Content is a block array: text for prompts, text+image for pictures.
   */
  private async injectContent(content: readonly ContentBlock[]): Promise<'steered' | 'opened' | 'refused'> {
    if (content.length === 0) return 'refused'
    if (this.binder.isReadOnlyView()) return 'refused'
    const agent = await this.ensureBoundAgent()
    if (agent === undefined) return 'refused'
    const userMessage = createUserMessage({
      content: [...content],
      source: { kind: 'user' },
    })
    if (agent.status === 'running') {
      // Default steer: mid-turn messages join the CURRENT turn's next round
      // (dsh inbox target next-step) so course corrections land immediately,
      // instead of waiting out the turn as a queued followup.
      agent.steer(userMessage)
      return 'steered'
    }
    agent.followup(userMessage)
    return 'opened'
  }

  private async injectPrompt(text: string): Promise<'steered' | 'opened' | 'refused'> {
    if (text === '') return 'refused'
    return this.injectContent([{ type: 'text', text }])
  }

  /**
   * Issue #26 receipt: when a foreign ask is still pending, tell the operator
   * explicitly that the message they just sent did NOT answer it. Never throws
   * and never blocks the normal delivery path (the main reply already ran).
   *
   * CALL ONLY AFTER A SUCCESSFUL DELIVERY (steered/opened prompt, injected
   * image). On queued/read-only/refused paths the text reply already says the
   * message was not delivered and names the pending ask — a second card here
   * would both contradict that reply and duplicate it (R6).
   */
  private async notifyUndelivered(reason: 'prompt' | 'image' | 'file'): Promise<void> {
    try {
      const state = this.store.get()
      if (state.askSilent === true) return // global ask-card silence — log only
      const asks = this.liveForeignAsks()
      if (asks.length === 0) return
      const chatId = state.lastChatId
      if (chatId === undefined) return
      await this.chain(() => this.lark.sendCard(chatId, buildAnswerUndeliveredCard(asks, reason)))
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: undelivered-answer receipt failed: %o', error)
    }
  }

  private async handlePrompt(message: InboundMessage, text: string): Promise<void> {
    if (text === '') return
    if (this.binder.isReadOnlyView()) {
      // Lockless viewer: never bounce — QUEUE. The promote poll re-binds the
      // moment the other driver releases the lease and fires the registered
      // takeover hook (drain + announce), completing the queue-and-take-over
      // contract the degrade announce promises.
      this.binder.queueRemoteFollowup(text)
      await this.lark.react(message.messageId, EMOJI_SEEN)
      await this.reply(
        `已排队（第 ${this.binder.outboxSize()} 条）：该会话正由另一进程驱动，`
        + '对面释放后自动接管并发出；/resume 或 /new 可切换。',
      )
      // R6: nothing was delivered here — it is QUEUED. The reply above already
      // says so; an "answer not delivered" card would contradict it.
      return
    }
    const outcome = await this.injectPrompt(text)
    if (outcome === 'refused') {
      // Watching can no longer reach here (queued above); refusal means no
      // live binding. #26: point at the still-waiting foreign ask instead of
      // a generic "unbound" line — the operator may be trying to answer it.
      const asks = this.liveForeignAsks()
      const names = asks.map(foreignAskLabel)
      await this.reply(
        names.length > 0
          ? `尚未绑定会话，这条消息没有投递。${names.join('、')} 的提问仍在等待回答，请在电脑端对应会话里回答。`
          : '尚未绑定会话。发 /resume 查看并进入一个会话；/help 查看命令。',
      )
      // R6: the reply above already names the still-waiting ask AND says the
      // message was not delivered. No second card — it used to claim the
      // opposite ("已投递") and duplicate the notice.
      return
    }
    if (outcome === 'opened') {
      // Tie the done-reaction to this message only when OUR prompt opens the
      // next turn; a steered message belongs to a turn we do not own.
      this.turnOriginMessageId = message.messageId
    }
    await this.lark.react(message.messageId, EMOJI_SEEN)
    await this.notifyUndelivered('prompt')
  }

  /**
   * An image message from an operator: download the resource bytes, sniff the
   * media type (Feishu declares none), commit a durable attachment ref, and
   * inject an image-block user message through the shared steer/followup
   * channel. The model route must accept image input (inputModalities) —
   * a route that does not fails the turn visibly, same as the desktop.
   */
  private async handleImage(message: InboundMessage): Promise<void> {
    if (this.binder.isReadOnlyView()) {
      await this.reply('当前为只读旁观（该会话正由另一进程驱动），图片无法注入；发 /resume 切换会话。')
      return
    }
    if (message.imageKey === undefined) {
      await this.reply('图片消息缺少可下载的资源，无法注入。')
      return
    }
    const attachments = this.ctx.get('attachments') as AttachmentsLike | undefined
    if (attachments === undefined || typeof attachments.saveImage !== 'function') {
      await this.reply('当前 profile 没有附件服务，图片无法进会话。')
      return
    }
    const bytes = await this.lark.downloadImage(message.messageId, message.imageKey)
    if (bytes === undefined || bytes.length === 0) {
      await this.reply('图片下载失败，请重发一次。')
      return
    }
    const mediaType = sniffImageMediaType(bytes)
    if (mediaType === undefined) {
      await this.reply('不支持的图片格式（仅 png / jpeg / webp / gif 可进会话）。')
      return
    }
    const limits = attachments.imageLimits
    if (limits !== undefined && typeof limits.maxImageBytes === 'number' && bytes.length > limits.maxImageBytes) {
      await this.reply(`图片超过大小上限（约 ${Math.max(1, Math.round(limits.maxImageBytes / 1024 / 1024))}MB），无法注入。`)
      return
    }
    let ref: ImageAttachmentRef
    try {
      ref = await attachments.saveImage({
        data: bytes,
        mediaType,
        name: `feishu-image.${imageExtensionOf(mediaType)}`,
      }) as ImageAttachmentRef
    } catch (error) {
      const reason = clipLine(String(error instanceof Error ? error.message : error), 200)
      await this.reply(`图片入库失败：${reason === '' ? '未知错误' : reason}`)
      return
    }
    const block: ImageBlock = { type: 'image', attachment: ref }
    const outcome = await this.injectContent([block])
    if (outcome === 'refused') {
      const asks = this.liveForeignAsks()
      const names = asks.map(foreignAskLabel)
      await this.reply(
        names.length > 0
          ? `尚未绑定会话，这张图片没有投递。${names.join('、')} 的提问仍在等待回答，请在电脑端对应会话里回答。`
          : '尚未绑定会话。发 /resume 进入一个会话后再发图。',
      )
      // R6: image was NOT injected — the reply above says so and names the
      // pending ask; a "图片已注入" card here would be false.
      return
    }
    if (outcome === 'opened') {
      // Same reaction tie-in as a text prompt: the picture opened the turn.
      this.turnOriginMessageId = message.messageId
    }
    await this.lark.react(message.messageId, EMOJI_SEEN)
    await this.notifyUndelivered('image')
  }

  /**
   * A file message from an operator (or a folder, which is declined before any
   * download): full guard mirror of handleImage — read-only view, missing
   * resource key, missing attachment service, download failure, unbound
   * refusal — then commit a durable file attachment and inject a file-block
   * user message through the shared steer/followup channel. Files never enter
   * a provider request (no input-modality risk, unlike images), and the host's
   * `saveFile` carries no admission limits, so there is no size-limit guard;
   * the inbound size is unknowable from the message content and a server-side
   * refusal surfaces as the friendly download-failure line (R4).
   */
  private async handleFile(message: InboundMessage): Promise<void> {
    // A folder's file_key can never be fetched through the API (official doc:
    // folders cannot be downloaded by key) — decline it here with a friendly
    // reply instead of a confusing download error. Groups stay silent, same
    // as every other unsupported group type.
    if (message.isFolder || message.messageType === 'folder') {
      if (message.chatType === 'group') return
      await this.reply('文件夹不支持下载，请发送文件夹里的单个文件。')
      return
    }
    if (this.binder.isReadOnlyView()) {
      await this.reply('当前为只读旁观（该会话正由另一进程驱动），文件无法注入；发 /resume 切换会话。')
      return
    }
    if (message.fileKey === undefined) {
      await this.reply('文件消息缺少可下载的资源，无法注入。')
      return
    }
    const attachments = this.ctx.get('attachments') as AttachmentsLike | undefined
    if (attachments === undefined || typeof attachments.saveFile !== 'function') {
      await this.reply('当前 profile 没有附件服务，文件无法进会话。')
      return
    }
    const bytes = await this.lark.downloadFile(message.messageId, message.fileKey)
    if (bytes === undefined || bytes.length === 0) {
      // R4: the inbound size is unknowable up front, so an oversized file and
      // any other download failure are indistinguishable here — one friendly
      // line that names both the retry and the compress escape hatch.
      await this.reply('文件过大或无法下载，请重发或压缩后重试。')
      return
    }
    let ref: FileAttachmentRef
    try {
      ref = await attachments.saveFile({
        data: bytes,
        name: message.fileName ?? 'feishu-file',
      }) as FileAttachmentRef
    } catch (error) {
      const reason = clipLine(String(error instanceof Error ? error.message : error), 200)
      await this.reply(`文件入库失败：${reason === '' ? '未知错误' : reason}`)
      return
    }
    const block: FileBlock = { type: 'file', attachment: ref }
    const outcome = await this.injectContent([block])
    if (outcome === 'refused') {
      const asks = this.liveForeignAsks()
      const names = asks.map(foreignAskLabel)
      await this.reply(
        names.length > 0
          ? `尚未绑定会话，这个文件没有投递。${names.join('、')} 的提问仍在等待回答，请在电脑端对应会话里回答。`
          : '尚未绑定会话。发 /resume 进入一个会话后再发文件。',
      )
      // R6: file was NOT injected — the reply above says so and names the
      // pending ask; a "文件已注入" card here would be false.
      return
    }
    if (outcome === 'opened') {
      // Same reaction tie-in as a text prompt: the file opened the turn.
      this.turnOriginMessageId = message.messageId
    }
    await this.lark.react(message.messageId, EMOJI_SEEN)
    await this.notifyUndelivered('file')
  }

  /**
   * Model route for a COLD resume: the target session's own log route first
   * (sessions created before the route fix have none), then the settings'
   * default model. Without it a resumed agent can come back route-less and
   * every message dies with "agent has no provider/model".
   */
  private async resolveResumeRoute(sessionId: string): Promise<{ provider: string; model: string } | undefined> {
    const persistence = this.ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
    if (persistence !== undefined) {
      try {
        const { events } = await readPersistedSession(persistence, SessionId(sessionId))
        const backfill = backfillRouteFromLog(events)
        if (backfill.provider !== undefined && backfill.model !== undefined) {
          return { provider: backfill.provider, model: backfill.model }
        }
      } catch {
        // unreadable log — fall through to the default model
      }
    }
    const defaultModel = this.ctx.get('agentDefaultModel') as
      | { currentSelection?: () => { provider?: string; model?: string } | undefined }
      | undefined
    const fallback = defaultModel?.currentSelection?.()
    if (fallback?.provider !== undefined && fallback?.model !== undefined) {
      return { provider: fallback.provider, model: fallback.model }
    }
    return undefined
  }

  /** Resolve the bound session to a live agent, resuming it if needed. */
  private async ensureBoundAgent(): Promise<Agent | undefined> {
    const id = this.binder.getSessionId() ?? this.store.get().boundSessionId
    if (id === undefined) return undefined
    const live = this.binder.getAgent()
    if (live !== undefined) return live
    try {
      const bound = await this.binder.bind(id, await this.resolveResumeRoute(id))
      await this.store.update({ boundSessionId: id })
      void this.learnPreset(id)
      this.backfillRoute()
      this.maybeOpenCardForRunningAgent()
      return bound.agent
    } catch {
      return undefined
    }
  }

  // ------------------------------------------------------------ firehose --

  /** Route one live stream frame to the bound-session or child fold. */
  private onStreamFrame(agent: { readonly id: SessionId }, frame: StreamFrame): void {
    if (this.disposed || frame.type !== 'chunk') return
    const sessionId = String(agent.id)
    const boundId = this.binder.getSessionId()
    if (boundId === undefined) return
    if (sessionId === boundId) {
      foldBoundStreamChunk(this.runState, frame.chunk, frame.time ?? 0)
      return
    }
    // Children: frames only refine tails of rows the firehose already
    // discovered; unknown ids would race the descriptor and are ignored —
    // the settlement (`assistant/message`) builds the tail authoritatively.
    if (this.runState.subagents.has(sessionId)) {
      foldChildStreamChunk(this.runState, sessionId, frame.chunk)
    }
  }

  private onSessionEvent(session: Session, event: SessionEvent): void {
    if (this.disposed) return
    const sessionId = String(session.id)
    // The stored session may have become live only now (the desktop opened it
    // after this plugin started). Finish the attach before the pipeline reads
    // the binding below — while unbound this event is otherwise dropped and the
    // phone stays silent until the operator happens to touch the bot.
    if (this.binder.getSessionId() === undefined && this.store.get().boundSessionId === sessionId) {
      void this.attachStoredBindingIfLive('session became live')
    }
    const boundId = this.binder.getSessionId()
    if (boundId !== undefined && sessionId === boundId) {
      foldBoundEvent(this.runState, event)
      if (event.type === 'turn/start') {
        // One card per turn (confirmed design): the previous turn's card is
        // left frozen in chat as its record. The NEW card continues the
        // SESSION-level round counter (beginTurn no longer zeroes it) and its
        // subtitle bumps to `· 卡 N` so the two turns are distinguishable.
        void this.chain(async () => {
          // The very first turn of a binding opens card 1; every later turn
          // (and any turn after a rotation) continues on the next card.
          if (this.cardOpened) this.cardIndex += 1
          this.cardOpened = true
          this.runState.cardRounds = 0
          this.runState.roundReplies = []
          this.cardMessageId = undefined
          this.cardHash = undefined
          await this.openCard()
        })
      } else if (event.type === 'assistant/message') {
        void this.chain(() => this.settleRound())
      } else if (event.type === 'turn/end') {
        void this.chain(() => this.finalizeTurn())
      } else if (String(event.type) === ORCHESTRATOR_ROLE_RECORD) {
        // Same immediate off-beat refresh as the turn-stopping / request-error
        // folds: the role badge and plan todos change the header the operator
        // is staring at, and waiting for the 30s beat (or the next milestone)
        // leaves a stale card for the whole planner/executor stretch.
        // patchCurrentCard is hash-gated and no-ops with no live card.
        this.patchCurrentCard()
      }
      return
    }
    const header = session.header as
      | { parentSession?: string; origin?: string; delegationDepth?: number }
      | undefined
    if (
      boundId !== undefined
      && header?.parentSession !== undefined && String(header.parentSession) === boundId
      && (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0)
    ) {
      const known = this.runState.subagents.has(sessionId)
      foldChildEvent(this.runState, sessionId, event)
      if (!known) this.backfillChild(sessionId)
      return
    }
    // Every other session in the process is background-push territory (the
    // profile-level firehose delivers them all).
    this.trackBackgroundPush(session, sessionId, event)
  }

  /**
   * Background completion push: fold non-bound ROOT sessions' events into a
   * per-session scratch and, at turn/end, push a compact card when the config
   * mode covers the cause. Bound sessions never double-push (their live round
   * cards already flow); subagent children are skipped (their settlement
   * reaches the parent as a subagent-settled notice, which IS pushed).
   */
  private trackBackgroundPush(session: Session, sessionId: string, event: SessionEvent): void {
    if (this.config.backgroundPush === 'off') return
    const header = session.header as { parentSession?: unknown } | undefined
    if (header?.parentSession !== undefined) return
    let track = this.pushTracks.get(sessionId)
    if (track === undefined) {
      track = initialPushTrack()
      this.pushTracks.set(sessionId, track)
      // Bound the scratch: drop the oldest id in insertion order.
      if (this.pushTracks.size > 64) {
        const oldest = this.pushTracks.keys().next().value
        if (oldest !== undefined) this.pushTracks.delete(oldest)
      }
    }
    const cause = foldPushEvent(track, event)
    if (cause === undefined || !shouldPush(this.config.backgroundPush, cause)) return
    const chatId = this.store.get().lastChatId
    this.pushTracks.delete(sessionId)
    if (chatId === undefined) return
    const durationMs = track.turnStartedAt !== undefined && typeof event.time === 'number'
      ? Math.max(0, event.time - track.turnStartedAt)
      : undefined
    const card = buildPushCard({
      cause: pushCauseLabel(cause),
      reason: track.endReason,
      sessionLabel: sessionId.slice(0, 8),
      lastAssistant: track.lastAssistant,
      durationMs,
    })
    void this.chain(() => this.lark.sendCard(chatId, card as Schema2Card)).catch(() => undefined)
  }

  /**
   * Backfill the route facts (provider/model/think level/context window and
   * the cache-hit segment) from the BOUND session's own log. The route events
   * are appended only at session start or on a route change, so a mid-run
   * bind never sees them live — without this the footer shows no model, no
   * think level and a windowless ctx. Runs once per bound session; best-effort.
   */
  private backfillRoute(): void {
    const id = this.binder.getSessionId()
    if (id === undefined || this.routeBackfilledFor === id) return
    // ctx.get (NOT property access): a service not declared in `inject`
    // throws "cannot get property ... without inject" on property access —
    // this bug turned successful binds into failure replies in live use.
    const sessions = this.ctx.get('sessions') as
      | { get(id: string): { events?: unknown[] } | undefined }
      | undefined
    if (sessions === undefined) return
    try {
      const events = sessions.get(id)?.events
      if (!Array.isArray(events) || events.length === 0) return
      applyRouteBackfill(this.runState, backfillRouteFromLog(events as SessionEvent[]))
      this.routeBackfilledFor = id
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: route backfill for %s failed: %o', id, error)
    }
  }

  /**
   * Backfill a newly discovered child row from the child's OWN session log.
   * Discovery can happen long after spawn (mid-turn attach) or with the
   * child's events beating the parent's agent-start — either way the naming
   * events never reach the live firehose, and without this the card shows the
   * bare hash prefix instead of the agent name. Best-effort: no sessions
   * service or an unreadable log just keeps the fallback label.
   */
  private backfillChild(childId: string): void {
    // ctx.get (NOT property access): a service not declared in `inject`
    // throws "cannot get property ... without inject" on property access —
    // this bug turned successful binds into failure replies in live use.
    const sessions = this.ctx.get('sessions') as
      | { get(id: string): { events?: unknown[] } | undefined }
      | undefined
    if (sessions === undefined) return
    try {
      const events = sessions.get(childId)?.events
      if (!Array.isArray(events) || events.length === 0) return
      applyChildBackfill(this.runState, childId, backfillFromChildLog(events as SessionEvent[]))
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: child backfill for %s failed: %o', childId, error)
    }
  }

  // ---------------------------------------------------------- status card --

  private sessionLabel(): string {
    const id = this.binder.getSessionId()
    return id === undefined ? '—' : id.slice(0, 8)
  }

  /**
   * Preset id of the bound session for the stats footer — sync lookup of the
   * cache populated at bind/create time. undefined = never learned (sessions
   * predating preset tracking, query-less profiles); the footer omits it.
   */
  private sessionPreset(): string | undefined {
    const id = this.binder.getSessionId()
    return id === undefined ? undefined : this.presetBySession.get(id)
  }

  /**
   * Learn a session's preset: the operator's explicit /new pick when given,
   * else the host's sessionQuery projection of `agent-preset/selected` (the
   * same record binder.presetOfSession reads for resume rejoins). Best-effort
   * — a missing/failed query leaves the cache untouched, the footer omits
   * the field, and nothing else depends on it.
   */
  private async learnPreset(sessionId: string, picked?: string): Promise<void> {
    if (picked !== undefined) {
      this.presetBySession.set(sessionId, picked)
      return
    }
    try {
      const query = this.ctx.get('sessionQuery') as
        | { observeSession(id: SessionId): Promise<{ projections?: { values?: { agentPreset?: unknown } } } | undefined> }
        | undefined
      const observation = await query?.observeSession(SessionId(sessionId))
      const preset = observation?.projections?.values?.agentPreset
      if (typeof preset === 'string' && preset !== '') this.presetBySession.set(sessionId, preset)
    } catch {
      // Best-effort — footer simply stays without the field.
    }
  }

  /**
   * Round-card quick actions, config-gated: `roundButtons: 'off'` (default)
   * keeps the card inert — no ⛔ 停止 / ▶️ 继续 at all; `/stop` is the stop
   * path either way. Read-only views never get buttons even when enabled.
   */
  private roundActions(op: RoundActionOp): { readonly stop?: boolean; readonly continue?: boolean } | undefined {
    if (this.config.roundButtons !== 'on') return undefined
    if (this.binder.isReadOnlyView()) return undefined
    return op === 'stop' ? { stop: true } : { continue: true }
  }

  /** Open the per-turn card (bound session's agent is mid-turn). */
  private async openCard(): Promise<void> {
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) return // silent-start rule: nowhere to send yet
    const { card, hash } = buildStatusCard(this.runState, {
      sessionLabel: this.sessionLabel(),
      displayThink: this.store.get().displayThink,
      now: this.now(),
      actions: this.roundActions('stop'),
      preset: this.sessionPreset(),
      profileName: this.profileName,
      cardIndex: this.cardIndex,
    })
    const messageId = await this.lark.sendCard(chatId, card)
    if (messageId !== undefined) {
      this.cardMessageId = messageId
      this.cardHash = hash
      this.cardOpened = true
    } else {
      // sendCard swallows the API error; without this warn an open failure is
      // invisible (no card, no beat, finalize skips) — exactly how a rejected
      // card JSON went unnoticed in live use.
      this.ctx.logger.warn('dsh-feishu: turn card send failed — no live card this turn')
    }
  }

  /** A bind landed while the agent is already running — open the card late. */
  private maybeOpenCardForRunningAgent(): void {
    if (this.cardMessageId !== undefined) return
    const agent = this.binder.getAgent()
    if (agent === undefined || agent.status !== 'running') return
    // Mid-turn attach: no turn/start was observed. Synthesize the running
    // baseline so the card opens and the beat patches it; per-turn counters
    // count from the attach moment (no history replay by design).
    if (!this.runState.running) {
      this.runState.running = true
      this.runState.turnStartedAt = this.now()
      this.runState.roundStartedAt = this.now()
    }
    void this.chain(() => this.openCard())
  }

  /** Status beat: patch the open card only when rendered content changed. */
  private beat(): void {
    if (this.cardMessageId === undefined || !this.runState.running) return
    const { card, hash } = buildStatusCard(this.runState, {
      sessionLabel: this.sessionLabel(),
      displayThink: this.store.get().displayThink,
      now: this.now(),
      actions: this.roundActions('stop'),
      preset: this.sessionPreset(),
      profileName: this.profileName,
      cardIndex: this.cardIndex,
    })
    if (hash === this.cardHash) return
    this.cardHash = hash
    void this.chain(() => this.lark.patchCard(this.cardMessageId!, card))
  }

  /**
   * Immediate (off-beat) patch of the live round card — the turn-stopping /
   * request-error handlers call this so the phone reflects the lifecycle
   * change without waiting for the 30s beat. Hash-gated like the beat; a
   * change lands only when the rendered content actually differs.
   */
  private patchCurrentCard(): void {
    if (this.cardMessageId === undefined) return
    const { card, hash } = buildStatusCard(this.runState, {
      sessionLabel: this.sessionLabel(),
      displayThink: this.store.get().displayThink,
      now: this.now(),
      actions: this.roundActions('stop'),
      preset: this.sessionPreset(),
      profileName: this.profileName,
      cardIndex: this.cardIndex,
    })
    if (hash === this.cardHash) return
    this.cardHash = hash
    void this.chain(() => this.lark.patchCard(this.cardMessageId!, card))
  }

  /**
   * Rotate the accumulating card mid-turn: OPEN THE NEW CARD FIRST, then
   * archive the old one grey (`📎 已归档`). The old behaviour froze the old card
   * before the new one existed — the whole in-flight round had no live card,
   * and the grey card still said "已结束" + "生成中", misleading the operator.
   * The new card CONTINUES the turn's round numbering (card 2 starts at Round
   * 11). Triggered by the per-card round cap and by a settled ask on the bound
   * session. Runs on the serial card chain.
   *
   * If the new card cannot be sent, the old card stays LIVE (never archived)
   * and the rotation state is rolled back: any reply folded during the await
   * is carried over, and the next settle retries the rotation at the cap.
   */
  private async rotateCard(): Promise<void> {
    const chatId = this.store.get().lastChatId
    const oldMessageId = this.cardMessageId
    const oldIndex = this.cardIndex
    // Snapshot BEFORE any await. The archived card is built from the pre-card
    // state (so it keeps this card's rounds); the reply/tool snapshots are
    // restored on a failed rotation so a round folded mid-await is not lost.
    const archived = buildStatusCard(this.runState, {
      sessionLabel: this.sessionLabel(),
      displayThink: this.store.get().displayThink,
      now: this.now(),
      preset: this.sessionPreset(),
      profileName: this.profileName,
      cardIndex: oldIndex,
      archivedTo: oldIndex + 1,
    }).card
    const priorReplies = this.runState.roundReplies
    const priorCardRounds = this.runState.cardRounds

    this.cardIndex += 1
    beginCard(this.runState)
    await this.openCard()

    // New card did not land (sendCard swallowed the error): keep the old card
    // live, restore its state, and let the next settle retry. openCard leaves
    // cardMessageId untouched on failure, so an unchanged id means rollback.
    if (this.cardMessageId === undefined || this.cardMessageId === oldMessageId) {
      this.cardIndex = oldIndex
      this.runState.roundReplies = [...priorReplies, ...this.runState.roundReplies]
      this.runState.cardRounds = priorCardRounds + this.runState.cardRounds
      return
    }

    // New card is live — only NOW archive the old one. A failed patch is
    // tolerated: the old card keeps its last live content and is never
    // touched again (exactly the pre-existing freeze-failure behaviour).
    if (chatId !== undefined && oldMessageId !== undefined) {
      await this.lark.patchCard(oldMessageId, archived)
    }
  }

  /**
   * One assistant/message landed = one round settled (the fold already added
   * its reply panel to the accumulating card). Patch that SAME card in place;
   * no per-round card and no standalone reply message on the happy path. If
   * the patch (and its fresh-send rebuild) both fail, the round's body still
   * ships as a segmented body-card so the answer is never lost. Runs on the
   * serial card chain.
   */
  private async settleRound(): Promise<void> {
    if (this.disposed) return
    const chatId = this.store.get().lastChatId
    const roundText = this.runState.lastRoundText
    if (chatId !== undefined) {
      const { card, hash } = buildStatusCard(this.runState, {
        sessionLabel: this.sessionLabel(),
        displayThink: this.store.get().displayThink,
        now: this.now(),
        actions: this.roundActions('stop'),
        preset: this.sessionPreset(),
        profileName: this.profileName,
        cardIndex: this.cardIndex,
      })
      let cardLost = false
      if (this.cardMessageId !== undefined) {
        const ok = await this.lark.patchCard(this.cardMessageId, card)
        if (!ok) {
          const rebuilt = await this.lark.sendCard(chatId, card)
          // The rebuilt card is the live one now — the next settle must patch
          // IT, not the message whose patch just failed.
          if (rebuilt === undefined) cardLost = true
          else this.cardMessageId = rebuilt
        }
      } else {
        const opened = await this.lark.sendCard(chatId, card)
        if (opened === undefined) cardLost = true
        else this.cardMessageId = opened
      }
      if (!cardLost) {
        this.cardHash = hash
      } else if (roundText !== '') {
        // Last-resort degradation: the accumulating card never landed, so
        // ship this round's reply verbatim as segmented body cards.
        await this.replyLong(roundText)
      }
    }
    // Count only LLM REPLIES against the live card — a pure-tool round
    // advanced `rounds` in the fold but produced no panel and must NOT eat a
    // slot of the 10-reply cap. At the cap the card rotates: the new card
    // opens FIRST, then the old one archives grey; round numbers keep rising.
    // Rotation never ends the turn. Counting runs even without a chat so a
    // late-opened card still bounds what it accumulates. beginRound runs
    // before rotation so the fresh card opens free of in-flight markers.
    if (roundText !== '') this.runState.cardRounds += 1
    beginRound(this.runState)
    if (this.runState.cardRounds >= CARD_MAX_REPLIES) await this.rotateCard()
  }

  /** turn/end: settle the process card in its end color (green on success,
   * red on error, pale yellow at the length ceiling, grey otherwise), then
   * send the final card. */
  private async finalizeTurn(): Promise<void> {
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) {
      this.cardMessageId = undefined
      this.cardHash = undefined
      return
    }
    const frozen = buildStatusCard(this.runState, {
      sessionLabel: this.sessionLabel(),
      displayThink: this.store.get().displayThink,
      now: this.now(),
      preset: this.sessionPreset(),
      profileName: this.profileName,
      cardIndex: this.cardIndex,
      frozen: true,
    })
    if (this.cardMessageId !== undefined) {
      const ok = await this.lark.patchCard(this.cardMessageId, frozen.card)
      if (!ok) await this.lark.sendCard(chatId, frozen.card)
    } else {
      // No live card (turn opened before binding, or the open send failed) —
      // still ship the frozen process card instead of losing the turn view.
      await this.lark.sendCard(chatId, frozen.card)
    }
    const final = buildFinalCard(this.runState, {
      sessionLabel: this.sessionLabel(),
      displayThink: this.store.get().displayThink,
      now: this.now(),
      preset: this.sessionPreset(),
      profileName: this.profileName,
      cardIndex: this.cardIndex,
    })
    const finalText = finalReplyText(this.runState)
    const finalSent = await this.lark.sendCard(chatId, final)
    if (finalSent === undefined && finalText.trim() !== '') {
      // sendCard swallows API errors — a lost final card degrades to the
      // verbatim segmented body-card path (never silently vanish).
      await this.replyLong(finalText)
    }
    this.cardMessageId = undefined
    this.cardHash = undefined
    if (this.turnOriginMessageId !== undefined) {
      const origin = this.turnOriginMessageId
      this.turnOriginMessageId = undefined
      await this.lark.react(origin, this.runState.turnEndReason === 'error' ? 'THUMBSDOWN' : EMOJI_DONE)
    }
  }

  /** Patch the open card into a detached state and forget it (/new). */
  private async closeCardAsDetached(): Promise<void> {
    const messageId = this.cardMessageId
    this.cardMessageId = undefined
    this.cardHash = undefined
    if (messageId === undefined) return
    const card: Schema2Card = {
      schema: '2.0',
      config: { width_mode: 'fill' },
      header: {
        title: { tag: 'plain_text', content: `dsh · ${this.sessionLabel()} · 已解绑` },
        template: 'grey',
      },
      body: { elements: [{ tag: 'markdown', content: '⏏️ 会话已解绑（/resume 可重新进入）' }] },
    }
    await this.lark.patchCard(messageId, card)
  }

  /** Clear the run view (new binding / detach) — no history replay. */
  private resetRunView(): void {
    const fresh = initialRunState(this.config.toolDetail)
    Object.assign(this.runState, fresh)
    this.runState.subagents = fresh.subagents
    this.runState.runSeqToChild = fresh.runSeqToChild
    this.cardMessageId = undefined
    this.cardHash = undefined
    this.cardIndex = 1
    this.cardOpened = false
    this.resumeCardMessageId = undefined
    this.modelFlow = undefined
    this.turnOriginMessageId = undefined
    this.routeBackfilledFor = undefined
    // Pending selection cards die with the old view — the new binding must
    // not inherit submits meant for it.
    this.selectors.cancelAll('run view reset')
  }

  // ------------------------------------------------------------- /model --

  /** The llm service surface the model cards need (structural). */
  private llm(): LlmModelSurface | undefined {
    return this.ctx.get('llm') as LlmModelSurface | undefined
  }

  /**
   * Enrich a provider's model list with each model's context window, resolved
   * in bounded-parallel and fail-open (a resolution failure leaves the model
   * without a window rather than failing the picker). The catalog entries from
   * `listModels` carry no context — only `resolveModelInfo` knows it.
   */
  private async enrichModelsWithContext(
    llm: LlmModelSurface,
    provider: string,
    models: readonly ModelInfo[],
  ): Promise<readonly ModelInfo[]> {
    if (typeof llm.resolveModelInfo !== 'function') return models
    const CONCURRENCY = 6
    const out: ModelInfo[] = new Array(models.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < models.length) {
        const index = cursor
        cursor += 1
        const model = models[index]!
        try {
          const info = await llm.resolveModelInfo(provider, model.id)
          const window = info.context?.contextWindow
          out[index] = typeof window === 'number' && Number.isFinite(window) && window > 0
            ? { ...model, contextWindow: window }
            : model
        } catch {
          out[index] = model
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, models.length) }, worker))
    return out
  }

  /** Patch a live /model flow's card(s) grey and forget the flow (#10). */
  private cancelLiveModelFlow(): void {
    const flow = this.modelFlow
    if (flow === undefined) return
    this.modelFlow = undefined
    if (flow.cardMessageId !== undefined) {
      void this.chain(() => this.lark.patchCard(flow.cardMessageId!, buildModelCancelledCard('模型选择已取消')))
    }
    if (flow.providerCardMessageId !== undefined) {
      void this.chain(() => this.lark.patchCard(flow.providerCardMessageId!, buildModelCancelledCard('模型选择已取消')))
    }
  }

  /**
   * /model step 1: list the registered providers (grouped classification —
   * the next step lists the chosen provider's models).
   */
  private async handleModel(): Promise<void> {
    const chatId = this.store.get().lastChatId
    const llm = this.llm()
    if (chatId === undefined || llm === undefined || typeof llm.listProviders !== 'function') {
      await this.reply('当前 profile 没有 llm 服务，无法列出模型。')
      return
    }
    const providers = [...llm.listProviders()].sort((a, b) => a.name.localeCompare(b.name))
    if (providers.length === 0) {
      await this.reply('没有已注册的 provider。')
      return
    }
    // A re-entry while a card is still live must not leave a clickable orphan:
    // grey out the old card(s) before replacing the flow (#10).
    this.cancelLiveModelFlow()
    const flowId = randomUUID()
    this.modelFlow = { id: flowId, provider: undefined, providerCardMessageId: undefined, cardMessageId: undefined }
    const current = this.runState.provider !== undefined && this.runState.model !== undefined
      ? { provider: this.runState.provider, model: this.runState.model }
      : undefined
    const messageId = await this.lark.sendCard(chatId, buildModelProviderCard(providers, flowId, current))
    if (messageId !== undefined) this.modelFlow.providerCardMessageId = messageId
  }

  /** /model step 2: list the chosen provider's models. */
  private async handleModelProviderPicked(parsed: { provider?: string; flowId: string; cancel?: boolean }): Promise<void> {
    if (this.modelFlow === undefined || this.modelFlow.id !== parsed.flowId) return
    if (parsed.cancel === true) {
      this.cancelLiveModelFlow()
      return
    }
    const provider = parsed.provider!
    const llm = this.llm()
    if (llm === undefined || typeof llm.listModels !== 'function') return
    let models: readonly ModelInfo[]
    try {
      models = await llm.listModels(provider)
    } catch (error) {
      await this.reply(`列出模型失败：${clipLine(String(error instanceof Error ? error.message : error), 200)}`)
      return
    }
    if (models.length === 0) {
      await this.reply(`provider ${provider} 没有可用模型。`)
      return
    }
    // Context windows come from resolveModelInfo, not the catalog — enrich
    // best-effort so the picker shows `· 128k ctx` per model when known.
    let enriched: readonly ModelInfo[] = models
    try {
      enriched = await this.enrichModelsWithContext(llm, provider, models)
    } catch {
      // Enrichment is cosmetic — a failure degrades to the plain catalog.
    }
    this.modelFlow.provider = provider
    const chatId = this.store.get().lastChatId
    if (chatId === undefined) return
    const messageId = await this.lark.sendCard(chatId, buildModelPickCard(provider, enriched, parsed.flowId))
    if (this.modelFlow === undefined) return
    // Grey out the provider card — the flow moved on; a stale submit there
    // would otherwise be a silent no-op.
    if (this.modelFlow.providerCardMessageId !== undefined) {
      const providerCardId = this.modelFlow.providerCardMessageId
      void this.chain(() => this.lark.patchCard(providerCardId, buildModelProviderSettledCard(provider)))
      this.modelFlow.providerCardMessageId = undefined
    }
    if (messageId !== undefined) this.modelFlow.cardMessageId = messageId
  }

  /**
   * Shared model-selection apply core — /model submits AND the interactive
   * adapters (/think, /profile-switch) land here so the live-switch and
   * phone-default branches cannot drift apart. Live-switches bot-created
   * sessions through their agent-owned selection surface (an absent effort
   * follows adapter defaults without inheriting a previous one —
   * Model.select's contract, same clear semantics the old mutable ref had);
   * otherwise remembers the pick as the phone default (used by /new,
   * honored on the next live bind).
   */
  private async applyModelSelection(selection: ModelSelectionUpdate): Promise<'live' | 'phone-default'> {
    const bound = this.binder.getSessionId()
    const surface = bound === undefined ? undefined : this.selectionRefs.get(bound)
    if (surface !== undefined) {
      surface.select({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selection.reasoningEffort as ModelSelection['reasoningEffort'] }),
      })
      return 'live'
    }
    await this.store.update({
      phoneModel: selection.reasoningEffort === undefined
        ? { provider: selection.provider, model: selection.model }
        : { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort },
    })
    return 'phone-default'
  }

  /**
   * Best-effort current model selection of the BOUND session — the data
   * source for the interactive /think adapter. Chain (mirrors the /model
   * and cold-resume routes): the bot-owned selection ref, the run view
   * (live route folds + the bind-time log backfill), the persisted log
   * itself, then the settings' default model. Undefined = nothing known.
   */
  private async currentModelSelection(): Promise<CurrentSelection | undefined> {
    const bound = this.binder.getSessionId() ?? this.store.get().boundSessionId
    if (bound !== undefined) {
      const refSelection = this.selectionRefs.get(bound)?.current()
      if (refSelection?.provider !== undefined && refSelection.model !== undefined) {
        return {
          provider: refSelection.provider,
          model: refSelection.model,
          ...(refSelection.reasoningEffort === undefined ? {} : { reasoningEffort: refSelection.reasoningEffort }),
        }
      }
    }
    if (this.runState.provider !== undefined && this.runState.model !== undefined) {
      return {
        provider: this.runState.provider,
        model: this.runState.model,
        ...(this.runState.reasoningEffort === undefined ? {} : { reasoningEffort: this.runState.reasoningEffort }),
      }
    }
    if (bound !== undefined) {
      const persistence = this.ctx.get('sessionPersistence') as SessionPersistenceLike | undefined
      if (persistence !== undefined) {
        try {
          const { events } = await readPersistedSession(persistence, SessionId(bound))
          const backfill = backfillRouteFromLog(events)
          if (backfill.provider !== undefined && backfill.model !== undefined) {
            return {
              provider: backfill.provider,
              model: backfill.model,
              ...(backfill.reasoningEffort === undefined ? {} : { reasoningEffort: backfill.reasoningEffort }),
            }
          }
        } catch {
          // unreadable log — fall through to the default model
        }
      }
      const defaultModel = this.ctx.get('agentDefaultModel') as
        | { currentSelection?: () => ModelSelection | undefined }
        | undefined
      const fallback = defaultModel?.currentSelection?.()
      if (fallback?.provider !== undefined && fallback?.model !== undefined) {
        return { provider: fallback.provider, model: fallback.model }
      }
    }
    return undefined
  }

  /**
   * /model submit: live-switch bot-created sessions through their selection
   * ref; otherwise remember the pick as the phone default (used by /new)
   * and point desktop-driven sessions at the desktop switcher.
   */
  private async handleModelSubmitted(parsed: { flowId: string; model?: string; cancel?: boolean }): Promise<void> {
    const flow = this.modelFlow
    if (flow === undefined || flow.id !== parsed.flowId) return
    // #10: cancel carries no form_value/model — settle the flow grey without
    // applying anything. Must run before the provider guard: a provider-step
    // cancel can arrive while flow.provider is still undefined.
    if (parsed.cancel === true) {
      this.cancelLiveModelFlow()
      return
    }
    if (flow.provider === undefined) return
    const model = parsed.model!
    this.modelFlow = undefined
    const selection: ModelSelectionUpdate = { provider: flow.provider, model }
    const target = await this.applyModelSelection(selection)
    const bound = this.binder.getSessionId()
    const chatId = this.store.get().lastChatId
    if (chatId !== undefined) {
      const note = target === 'live'
        ? undefined
        : bound === undefined
          ? '已存为手机默认模型（/new 的新会话将使用它）。'
          : '已存为手机默认模型；当前会话由桌面驱动，请在电脑端 /model 切换。'
      const cardId = flow.cardMessageId
      if (cardId !== undefined) {
        void this.chain(() => this.lark.patchCard(cardId, buildModelSettledCard(selection.provider, selection.model, note)))
      } else {
        await this.reply(`✅ ${selection.provider} / ${selection.model}${note === undefined ? '' : '\n' + note}`)
      }
    }
  }

  // ---------------------------------------------------------- ask surface --

  /**
   * Register the phone as an ask-user surface. With dsh-ask-router present
   * this registers as one surface among several (first answer wins across
   * surfaces). Without it: a claim-scoped 'user-questions/request' cordis
   * waterfall answerer — answer by returning, delegate unclaimed asks via
   * next(). (alpha.3 removed the rc-era registerProvider slot along with its
   * DUPLICATE_PROVIDER yield protocol; the waterfall is the host's single
   * dispatch.)
   */
  private registerAskSurface(): void {
    const ask = (request: AskRequestLike): Promise<AskUserQuestionAnswer> => this.askViaCard(request)
    const router = this.ctx.get('askSurfaces') as AskSurfacesLike | undefined
    const race = this.config.askRace === true
    // askRouterTakeover is an escape hatch for an UNPATCHED router: only with
    // race on, skip router.register and race ourselves. Never both — the
    // router would send a second card (design doc §4).
    if (router !== undefined && typeof router.register === 'function'
      && !(race && this.config.askRouterTakeover === true)) {
      const dispose = router.register({
        name: 'feishu',
        claim: request => this.shouldClaimAsk(request),
        ask,
        settled: (request, by) => {
          // #26: an ask we could not claim was answered by another surface
          // (downstream answerer / another phone surface). Drop its entry so
          // later messages stop claiming their answer was "not delivered".
          this.foreignAsks.forget(request)
          this.dismissAsk(request, by)
        },
      })
      this.cleanupFns.push(dispose)
      return
    }
    // Standalone path: answerers compose on the Agent-scoped
    // 'user-questions/request' cordis waterfall. The event is not part of the
    // dsh-user-questions type surface this plugin imports, hence the
    // structural cast. `prepend` puts us ahead of the host client bridge
    // answerer that otherwise claims-and-consumes GUI-opened sessions (F2/F5);
    // with askRace off we register exactly as before (no options argument).
    const registerWaterfall = (this.ctx.on as unknown as (
      event: 'user-questions/request',
      listener: (request: AskRequestLike, next: () => Promise<AskUserQuestionAnswer>) => Promise<AskUserQuestionAnswer>,
      options?: { prepend?: boolean },
    ) => () => boolean)
    if (race) {
      this.cleanupFns.push(registerWaterfall('user-questions/request', (request, next) => (
        this.raceAsk(request, next)
      ), { prepend: true }))
      return
    }
    this.cleanupFns.push(registerWaterfall('user-questions/request', async (request, next) => {
      if (this.shouldClaimAsk(request)) return ask(request)
      // #26: same downstream-settle cleanup as the race path (non-race mode).
      const delegated = new Promise<AskUserQuestionAnswer>(resolve => resolve(next()))
      delegated.then(
        () => this.foreignAsks.forget(request),
        () => this.foreignAsks.forget(request),
      )
      return delegated
    }))
  }

  /**
   * Bound-session race (design doc §3.2). Unclaimed requests still delegate
   * verbatim via next() (C4). For claimed ones we fork next() and the card in
   * the same tick and let the arbiter pick the first settle.
   */
  private raceAsk(request: AskRequestLike, next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer> {
    if (!this.shouldClaimAsk(request)) {
      // #26: unclaimed → delegated downstream. When that chain settles the ask
      // is answered (or failed) elsewhere; forget it so no false "undelivered"
      // receipts follow for the next 6 hours.
      const delegated = new Promise<AskUserQuestionAnswer>(resolve => resolve(next()))
      delegated.then(
        () => this.foreignAsks.forget(request),
        () => this.foreignAsks.forget(request),
      )
      return delegated
    }
    // next() starts the downstream chain synchronously; a synchronous throw
    // becomes a rejection via the Promise executor (§3.4.3).
    const downstream = new Promise<AskUserQuestionAnswer>(resolve => resolve(next()))
    let entry: PendingAsk | undefined
    let downstreamWon = false
    const onDownstreamWin = (): void => {
      downstreamWon = true
      if (entry !== undefined) this.dismissAskEntry(entry, 'GUI')
    }
    const card = Promise.resolve().then(() => this.askViaCard(request, created => {
      entry = created
      // Guard the narrow window where downstream won before the card was
      // created (the arbiter settle gate also covers the normal ordering).
      if (downstreamWon) this.dismissAskEntry(created, 'GUI')
    }))
    return raceSurfaces(card, downstream, {
      signal: request.signal,
      onDownstreamWin,
      cardDeathCodes: ['NO_CHAT', 'CARD_SEND_FAILED'],
    })
  }

  /** Whether the bound session is the one asking (claim routing). The read
   * is structural on purpose — ask requests and approval requests share the
   * `agent.session.id` identity but nothing else. */
  private claimsAskSession(request: { readonly agent?: { readonly session?: { readonly id?: unknown } } }): boolean {
    const bound = this.binder.getSessionId()
    if (bound === undefined) return false
    const asking = request.agent?.session?.id
    // null is an absent id (never the phantom string 'null'); '' stays a
    // present-but-empty foreign id (String('') never equals a real id).
    return asking === undefined || asking === null ? true : String(asking) === bound
  }

  /**
   * The unified claim gate applied to a live request (see the module-level
   * pure shouldClaimAsk): resolves the store/binder reads once and delegates.
   * The five registration sites (router claim, waterfall non-race, raceAsk,
   * approval non-race, raceApproval) all ask exactly this — a false answer
   * means delegate via next(), never swallow.
   */
  private shouldClaimAsk(request: { readonly agent?: { readonly session?: { readonly id?: unknown } } }): boolean {
    const state = this.store.get()
    const claimed = shouldClaimAsk({
      askSilent: state.askSilent === true,
      mutedSessions: state.mutedSessions,
      boundSessionId: this.binder.getSessionId(),
      requestSessionId: request.agent?.session?.id,
      foreignAskAnswer: this.config.foreignAskAnswer,
    })
    if (!claimed) this.observeForeignAsk(request)
    return claimed
  }

  /**
   * Issue #26: record an ask the phone cannot claim and, on first sight, send
   * an explicit notice card + warn log. Without this the operator's answer was
   * silently dropped (the ask is open on a DIFFERENT session, so no pending
   * entry exists here). Deliberately a receipt only — no cross-session bridge.
   *
   * Only genuinely foreign asks are tracked: a bound ask delegated because of
   * /mute or ask-off is INTENTIONALLY answered elsewhere, not a dead end.
   * Silent/muted foreign asks are still tracked but produce no card (the
   * operator opted out of phone notifications); the warn log stays.
   */
  private observeForeignAsk(request: { readonly agent?: { readonly session?: { readonly id?: unknown } }, readonly questions?: readonly AskUserQuestionItem[] }): void {
    if (!Array.isArray(request.questions) || request.questions.length === 0) return
    const questions = request.questions
    const foreignRequest: ForeignAskRequestLike = { questions, agent: request.agent }
    const state = this.store.get()
    const bound = this.binder.getSessionId()
    const asking = request.agent?.session?.id
    // A present-but-EMPTY id is a malformed foreign id: shouldClaimAsk treats
    // it as foreign (never the bound id), but existing tests assert that this
    // degenerate path stays silent — no card, no label minted. Keep it that
    // way: only well-formed ids (or a truly absent one on an unbound bot) get
    // a notice.
    if (asking === '') return
    const askingId = asking === undefined || asking === null ? undefined : String(asking)
    // Bound ask skipped by /mute or ask-off is not foreign — it is delegated
    // to the other surfaces by the operator's own choice.
    if (bound !== undefined && bound !== '' && (askingId === undefined || askingId === bound)) return
    const observed = this.foreignAsks.observe(foreignRequest, this.askSourceLabel(request), request)
    if (!observed.isNew) return
    const label = foreignAskLabel(observed.ask)
    this.ctx.logger.warn(
      'dsh-feishu: ask from unbound session %s (%d question(s)) was not claimed — the phone cannot answer it (#26)',
      label,
      observed.ask.headers.length,
    )
    const silent = state.askSilent === true
    const muted = observed.ask.sessionId !== undefined
      && Array.isArray(state.mutedSessions)
      && state.mutedSessions.includes(observed.ask.sessionId)
    if (silent || muted) return
    const chatId = state.lastChatId
    if (chatId === undefined) return
    this.foreignAsks.markNotified(observed.ask)
    void this.chain(() => this.lark.sendCard(chatId, buildForeignAskNoticeCard([observed.ask])))
      .catch(error => this.ctx.logger.warn('dsh-feishu: foreign-ask notice card failed: %o', error))
  }

  /**
   * Live foreign asks after TTL pruning — used by the inbound receipt path.
   * Muted sessions are filtered out: /mute means "no phone notices for this
   * session", which must hold for receipts as well as for the first notice.
   * Global ask silence is checked by the callers (it suppresses every card).
   */
  private liveForeignAsks(): readonly ForeignAsk[] {
    const muted = this.store.get().mutedSessions
    const mutedSet = Array.isArray(muted) ? new Set(muted) : new Set<string>()
    return this.foreignAsks.list().filter(ask => ask.sessionId === undefined || !mutedSet.has(ask.sessionId))
  }

  /**
   * The asking agent session id, resolved: the request's own id when present,
   * else the bound session's (claimsAskSession treats a missing request id —
   * undefined OR null, never the phantom string 'null' — as its own).
   * A present-but-EMPTY '' id does NOT fall back to the bound session: the
   * claim gates rule it foreign, and falling back here would mint the
   * self-contradicting label 「未绑定 · <boundId>」. undefined when neither
   * exists.
   */
  private askSessionId(request: { readonly agent?: { readonly session?: { readonly id?: unknown } } }): string | undefined {
    const asking = request.agent?.session?.id
    const id = asking === '' ? undefined
      : asking === undefined || asking === null ? this.binder.getSessionId()
      : String(asking)
    return id === '' ? undefined : id
  }

  /**
   * Source label for ask/approval cards: `<id 前 8 位>·<cwd 末段>` naming the
   * asking session (cwd from the host sessions registry; missing cwd → the id
   * prefix alone; no id at all → undefined, legacy rendering). Targets that
   * are NOT the bound session carry the 未绑定 prefix, mirroring
   * claimsAskSession.
   */
  private askSourceLabel(request: { readonly agent?: { readonly session?: { readonly id?: unknown } } }): string | undefined {
    const id = this.askSessionId(request)
    if (id === undefined) return undefined
    let base: string | undefined
    try {
      // ctx.get (NOT property access) inside try/catch — same precedent as
      // backfillRoute/backfillChild: a sessions lookup that throws (service
      // not declared in `inject`) must never fail the card; degrade to the
      // bare id prefix without the cwd suffix.
      const sessions = this.ctx.get('sessions') as
        | { get(sessionId: string): { header?: { cwd?: string } } | undefined }
        | undefined
      const cwd = sessions?.get(id)?.header?.cwd
      base = typeof cwd === 'string' && cwd !== ''
        ? cwd.split('/').filter(part => part !== '').at(-1)
        : undefined
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: ask source label for %s failed: %o', id, error)
      base = undefined
    }
    const label = base === undefined ? id.slice(0, 8) : `${id.slice(0, 8)}·${base}`
    return this.claimsAskSession(request) ? label : `未绑定 · ${label}`
  }

  /**
   * Send the interactive ask card and resolve when the operator submits
   * (or reject when the owning turn aborts). The card stays submittable
   * until answered or aborted — no TTL: expiring would fail the agent's
   * tool call just because the phone sat in a pocket.
   */
  /** Issue #26 ③: cancel an ask's watchdog on any settle path. */
  private clearAskTimeout(entry: PendingAsk): void {
    if (entry.timeoutTimer !== undefined) {
      clearTimeout(entry.timeoutTimer)
      entry.timeoutTimer = undefined
    }
  }

  /**
   * The live entry a replayed ask must fold into, when one exists. The host
   * replays an unanswered `user-questions/request` to every newly connected
   * owner (gateway pendingRemoteEvents redelivery); the signature is the same
   * one ForeignAskRegistry dedups by — (session id, question ids) — because a
   * replay re-serializes the SAME pending ask, so the question ids are stable
   * across replays. Only LIVE entries match (pendingAsks membership is the
   * settle-forgot gate: a settled ask was answered, and a later
   * same-signature dispatch is a NEW ask that must send its own card).
   */
  private livePendingAskFor(sessionId: string | undefined, questions: readonly AskUserQuestionItem[]): PendingAsk | undefined {
    for (const entry of this.pendingAsks.values()) {
      if (entry.settled || entry.sessionId !== sessionId) continue
      if (entry.questions.length !== questions.length) continue
      if (entry.questions.every((question, index) => question.id === questions[index].id)) return entry
    }
    return undefined
  }

  /**
   * Fold a duplicate dispatch into an already-live entry: no new card, the
   * entry's existing card stays the single ask surface. The dispatch's
   * resolve/reject ride `entry.linked` — when the entry settles, every
   * attached dispatch settles identically (same answer / same error). The
   * dispatch's own abort signal detaches ONLY itself (a replayed request
   * dying must not kill the ask another live request still owns); a
   * downstream settle of this dispatch (askRequestIds → dismissAsk) dismisses
   * the shared entry — the ask WAS answered elsewhere, one close covers all.
   */
  private attachToPendingAsk(
    entry: PendingAsk,
    request: AskRequestLike,
    onEntry?: (entry: PendingAsk) => void,
  ): Promise<AskUserQuestionAnswer> {
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      const waiter: LinkedAskWaiter = { resolve, reject }
      if (entry.linked === undefined) entry.linked = [waiter]
      else entry.linked.push(waiter)
      this.askRequestIds.set(request, entry.questionId)
      request.signal?.addEventListener('abort', () => {
        const index = entry.linked?.indexOf(waiter) ?? -1
        if (index >= 0) entry.linked!.splice(index, 1)
        reject(new UserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
      }, { once: true })
      // Race mode uses the entry handle to dismiss the card when downstream
      // wins (R-B) — the SHARED entry, same as the original dispatch.
      onEntry?.(entry)
    })
  }

  /** Settle every duplicate dispatch attached to an entry, exactly once. */
  private settleLinkedAsks(entry: PendingAsk, settle: (waiter: LinkedAskWaiter) => void): void {
    const waiters = entry.linked
    if (waiters === undefined || waiters.length === 0) return
    entry.linked = undefined
    for (const waiter of waiters) settle(waiter)
  }

  private askViaCard(
    request: AskRequestLike,
    onEntry?: (entry: PendingAsk) => void,
  ): Promise<AskUserQuestionAnswer> {
    // Replay dedupe (same signature as ForeignAskRegistry): a dispatch whose
    // (session, question ids) already has a LIVE entry attaches to it instead
    // of sending a second card for the same ask.
    const duplicateOf = this.livePendingAskFor(this.askSessionId(request), request.questions)
    if (duplicateOf !== undefined) return this.attachToPendingAsk(duplicateOf, request, onEntry)
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      const chatId = this.store.get().lastChatId
      if (chatId === undefined) {
        reject(new UserQuestionError('ask_user_question has no operator chat on the phone', 'NO_CHAT'))
        return
      }
      const questionId = randomUUID()
      // The source label is resolved ONCE and cached on the entry: the card
      // and its later muted notice must name the session identically (a
      // re-resolution could drift if the sessions registry changed mid-card).
      const sourceLabel = this.askSourceLabel(request)
      const entry: PendingAsk = {
        questionId,
        questions: [...request.questions],
        messageId: undefined,
        resolve,
        reject,
        settled: false,
        sessionId: this.askSessionId(request),
        sourceLabel,
      }
      this.pendingAsks.set(questionId, entry)
      // Issue #26 ③: one-shot watchdog. Fires only while the ask is still
      // pending and unreminded; every settle path clears it. unref so a live
      // ask never keeps the process open on its own.
      const timeoutMs = this.config.askTimeoutMs ?? 0
      if (timeoutMs > 0) {
        const waitSeconds = Math.max(1, Math.round(timeoutMs / 1000))
        entry.timeoutTimer = setTimeout(() => {
          entry.timeoutTimer = undefined
          if (!this.pendingAsks.has(questionId) || entry.reminded === true) return
          entry.reminded = true
          const state = this.store.get()
          if (state.askSilent === true) return
          const chatId = state.lastChatId
          if (chatId === undefined) return
          void this.chain(() => this.lark.sendCard(
            chatId,
            buildAskTimeoutReminderCard(entry.questions, questionId, waitSeconds, entry.sourceLabel),
          )).catch(error => this.ctx.logger.warn('dsh-feishu: ask timeout reminder failed: %o', error))
        }, timeoutMs)
        entry.timeoutTimer.unref?.()
      }
      // Race mode uses the entry handle to dismiss the card when downstream
      // wins (R-B); legacy callers omit it.
      onEntry?.(entry)
      this.askRequestIds.set(request, questionId)
      request.signal?.addEventListener('abort', () => {
        if (!this.pendingAsks.delete(questionId)) return
        this.clearAskTimeout(entry)
        this.closeAskCard(entry, buildAskDismissedCard(entry.questions, 'cancelled', ''))
        this.rotateOnAskSettle(entry)
        const aborted = new UserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
        this.settleLinkedAsks(entry, waiter => waiter.reject(aborted))
        entry.reject(aborted)
      }, { once: true })
      void this.chain(async () => {
        // A THROWING sendCard must land in the same terminal as a resolving-
        // undefined one: logged, then the CARD_SEND_FAILED branch below. Left
        // uncaught it hung the ask forever AND surfaced as an unhandled
        // rejection (probed: the entry never settled, waiters never learned).
        let messageId: string | undefined
        try {
          messageId = await this.lark.sendCard(chatId, buildAskCard(entry.questions, questionId, entry.sourceLabel))
        } catch (error) {
          this.ctx.logger.warn('dsh-feishu: ask card send failed: %o', error)
        }
        if (!this.pendingAsks.has(questionId)) {
          // Settled (abort / dismiss / dispose) while the send was in flight —
          // the messageId only exists NOW. closeAskCard cached the correct
          // terminal card (with the real elsewhere/abort reason); close it
          // using the same recall||patch helper so no stray card is left.
          if (messageId !== undefined) {
            const fallback = buildAskDismissedCard(entry.questions, 'cancelled', '')
            await this.closeCardMessage(messageId, entry.terminalCard ?? fallback)
          }
          return
        }
        if (messageId === undefined) {
          this.pendingAsks.delete(questionId)
          this.clearAskTimeout(entry)
          const sendFailed = new UserQuestionError('the ask card could not be delivered', 'CARD_SEND_FAILED')
          this.settleLinkedAsks(entry, waiter => waiter.reject(sendFailed))
          entry.reject(sendFailed)
          return
        }
        entry.messageId = messageId
      })
    })
  }

  /** Router notification: another surface answered — settle and dismiss. */
  private dismissAsk(request: AskRequestLike, by: string): void {
    const questionId = this.askRequestIds.get(request)
    if (questionId === undefined) return
    const entry = this.pendingAsks.get(questionId)
    if (entry !== undefined) this.dismissAskEntry(entry, by)
  }

  /** Entry-handle form — shared by router settled() and the race's R-B. */
  private dismissAskEntry(entry: PendingAsk, by: string): void {
    if (entry.settled || !this.pendingAsks.delete(entry.questionId)) return
    entry.settled = true
    this.clearAskTimeout(entry)
    this.closeAskCard(entry, buildAskDismissedCard(entry.questions, 'elsewhere', by))
    this.rotateOnAskSettle(entry)
    const elsewhere = new UserQuestionError(`answered on ${by} before the phone submitted`, 'ANSWERED_ELSEWHERE')
    this.settleLinkedAsks(entry, waiter => waiter.reject(elsewhere))
    entry.reject(elsewhere)
  }

  /** A settled ask on the bound session rotates the live card: the operator
   * just answered, and the answer's continuation reads better on a fresh card. */
  private rotateOnAskSettle(entry: PendingAsk): void {
    const bound = this.binder.getSessionId()
    if (entry.sessionId !== undefined && bound !== undefined && entry.sessionId !== bound) return
    if (!this.runState.running || this.cardMessageId === undefined) return
    void this.chain(() => this.rotateCard())
  }

  /**
   * Close a card message for good: recall it first so it stops occupying the
   * bottom of the operator's chat; if the recall is unavailable or refused
   * (expired window / already gone / outage / old gateway), degrade to a
   * terminal patch so the card is left visibly settled and non-interactive.
   * ONE RTT on the success path (no green→gone flicker), never throws into the
   * card chain. Every remote call is independently guarded — a throwing
   * patchCard never skips a pending recall and vice versa.
   */
  private async closeCardMessage(messageId: string, terminalCard: ReturnType<typeof buildAskCard>): Promise<void> {
    if (await this.recallCard(messageId)) return
    try {
      await this.lark.patchCard(messageId, terminalCard)
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: terminal card patch failed for %s: %o', messageId, error)
    }
  }

  /**
   * Close an ask card for good, idempotently: `cardClosed` guards duplicate
   * closes from concurrent settle paths (submit + dismiss + abort + dispose,
   * repeated router settled()). If the card was settled before its send
   * landed (messageId still undefined), cache the terminal card on the entry
   * so the in-flight branch can close it the moment the messageId arrives —
   * without losing the `elsewhere`/`by` reason to a hardcoded 'cancelled'.
   */
  private closeAskCard(entry: PendingAsk, card: ReturnType<typeof buildAskCard>): void {
    if (entry.cardClosed === true) return
    entry.cardClosed = true
    if (entry.messageId === undefined) {
      entry.terminalCard = card
      return
    }
    void this.chain(() => this.closeCardMessage(entry.messageId!, card))
  }

  /**
   * Recall a card only when the gateway exposes the capability (optional
   * LarkGateway.deleteCard; older gateways/mocks degrade to the terminal
   * patch). Never throws; false on refusal or absence.
   */
  private async recallCard(messageId: string): Promise<boolean> {
    if (typeof this.lark.deleteCard !== 'function') return false
    try {
      return await this.lark.deleteCard(messageId)
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: card recall failed for %s: %o', messageId, error)
      return false
    }
  }

  /**
   * 🔕 mute tap on an ask card: persist the mute for the ASKING session and
   * patch the card to the muted notice. This pending ask stays OPEN and
   * submittable — the tap never resolves or drops it; `entry.muted` only
   * guards duplicate card patches on repeated taps. A stale card (entry gone)
   * or an unresolvable asking session answers back instead of staying silent.
   * A terminal settle (submit / dismiss / abort) landing while the mute write
   * is suspended wins: the post-await re-check drops the muted patch so it
   * cannot trail the terminal patch and resurrect a zombie form card — and
   * when it does patch, it patches INLINE (this handler runs as a card-chain
   * task; a second enqueue would queue BEHIND any concurrent terminal patch).
   */
  private async handleAskMuteAction(parsed: ParsedAskMuteAction): Promise<void> {
    const entry = this.pendingAsks.get(parsed.questionId)
    if (entry === undefined) {
      await this.reply('未找到对应的提问（卡片可能已结束），无法屏蔽。')
      return
    }
    if (entry.sessionId === undefined) {
      await this.reply('无法确定该提问的来源会话，暂不能屏蔽；可用 /mute 屏蔽当前绑定的会话。')
      return
    }
    await this.store.muteSession(entry.sessionId)
    // The mute write suspended this chain task — re-check before patching:
    // gone from pendingAsks / settled means a terminal patch already owns the
    // card; muted means the notice is already up (repeated tap, idempotent).
    if (!this.pendingAsks.has(entry.questionId) || entry.settled || entry.muted === true) return
    entry.muted = true
    if (entry.messageId !== undefined) {
      // The FULL cached source label (same as the original card's subtitle),
      // not a bare hash prefix — the notice must not rename the session.
      const label = entry.sourceLabel ?? `${entry.sessionId.slice(0, 8)}`
      await this.lark.patchCard(entry.messageId, buildAskMutedNotice(entry.questions, entry.questionId, label))
    }
  }

  // ------------------------------------------------------- approval surface --

  /**
   * Register the phone as an approval answerer on the host's
   * 'approval/request' cordis waterfall — the same dispatch shape as the ask
   * waterfall (dsh-acp is the host's own reference answerer; the TUI plugin
   * registers none, so the phone is the sole interactive approver). Claiming
   * means the requesting session is the bound one and a delivery chat exists;
   * anything else delegates via next(), which the host treats as
   * 'unavailable' (fail-closed) when no other answerer takes it.
   */
  private registerApprovalSurface(): void {
    const registerWaterfall = (this.ctx.on as unknown as (
      event: 'approval/request',
      listener: (request: ApprovalRequestLike, next: () => Promise<ApprovalOutcomeLike>) => Promise<ApprovalOutcomeLike>,
      options?: { prepend?: boolean },
    ) => () => boolean)
    if (this.config.askRace === true) {
      // Same fix as ask: head registration beats the bridge's claim-and-consume
      // answerer on GUI-opened sessions (design doc §12).
      this.cleanupFns.push(registerWaterfall('approval/request', (request, next) => (
        this.raceApproval(request, next)
      ), { prepend: true }))
      return
    }
    this.cleanupFns.push(registerWaterfall('approval/request', async (request, next) => {
      const chatId = this.store.get().lastChatId
      if (chatId === undefined || !this.shouldClaimAsk(request)) return next()
      return this.approvalViaCard(chatId, request)
    }))
  }

  /**
   * Approval race (design doc §3.2, mapped onto the selector-FW card path).
   * Unclaimed requests delegate via next() verbatim (C4). Claimed ones fork
   * next() and the phone card in the same tick.
   *
   * Approval has no typed error vocabulary: the card settles with an outcome
   * ('allowed-once' / 'rejected' / 'cancelled' / 'unavailable') rather than a
   * UserQuestionError. Mapping to R-A..R-F:
   * - R-A card outcome wins; R-B downstream wins → dismiss the selector flow;
   * - R-D/R-E a dead card (send failure / cancelAll via dispose or rebind),
   *   with signal NOT aborted, is swallowed while downstream is pending;
   * - R-C a request signal abort settles as 'cancelled' (approval's terminal
   *   abort answer, the analogue of ask's ASK_ABORTED);
   * - R-F a dead card followed by a downstream outcome returns downstream.
   * The listener never rejects (fail-closed 'unavailable'), as in legacy.
   */
  private raceApproval(
    request: ApprovalRequestLike,
    next: () => Promise<ApprovalOutcomeLike>,
  ): Promise<ApprovalOutcomeLike> {
    const chatId = this.store.get().lastChatId
    if (chatId === undefined || !this.shouldClaimAsk(request)) return next()
    const downstream = new Promise<ApprovalOutcomeLike>(resolve => resolve(next()))
    let dismiss: (() => void) | undefined
    let downstreamWon = false
    const onDownstreamWin = (): void => {
      downstreamWon = true
      dismiss?.()
    }
    const card = Promise.resolve().then(async () => {
      const result = await this.approvalViaCardTracked(chatId, request, handle => {
        dismiss = handle
        if (downstreamWon) handle()
      })
      if (result.cardDead) {
        throw new UserQuestionError('the approval card could not be delivered', 'CARD_SEND_FAILED')
      }
      return result.outcome
    })
    return raceSurfaces(card, downstream, {
      signal: request.signal,
      onDownstreamWin,
      cardDeathCodes: ['CARD_SEND_FAILED'],
    }).catch(() => (request.signal?.aborted === true ? 'cancelled' : 'unavailable'))
  }

  /** Shared card spec so legacy and race paths render byte-identical cards. */
  private buildApprovalSpec(request: ApprovalRequestLike): SelectorSpec {
    const detail = request.reason === undefined || request.reason === ''
      ? ''
      : `：${clipLine(request.reason, 200)}`
    // Same source line as the ask card subtitle (incl. the 未绑定 prefix);
    // no session id at all → no source line, legacy description verbatim.
    const source = this.askSourceLabel(request)
    const sourceLine = source === undefined ? '' : `\n会话 ${source}`
    // SelectorSpec carries no extra buttons — the mute affordance on approval
    // cards is this one text hint (the ask cards carry a real 🔕 button).
    const muteHint = '\n🔕 不想在此处理？/mute 可屏蔽此会话的后续审批'
    return {
      title: '🔐 权限审批',
      description: `工具 \`${request.toolName}\`${detail}${sourceLine}${muteHint}`,
      mode: 'buttons',
      // 拒绝 = 拒绝一次工具执行，误触成本高 — 取消（拒绝）按钮要求二次确认。
      confirmCancel: true,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      options: [
        { value: 'allow', label: '✅ 允许一次' },
        { value: 'deny', label: '❌ 拒绝' },
      ],
    }
  }

  /**
   * Send the approval card and resolve with the operator's decision. The
   * request's own abort signal cancels the card mid-wait (turn aborted →
   * 'cancelled'); the selector's standard 10-minute TTL bounds an ignored
   * card, whose expiry fails closed as 'unavailable' — never an implicit
   * allow.
   */
  private async approvalViaCard(chatId: string, request: ApprovalRequestLike): Promise<ApprovalOutcomeLike> {
    try {
      const outcome = await this.presentSelection(chatId, this.buildApprovalSpec(request))
      if (outcome.status === 'picked' && outcome.value === 'allow') return 'allowed-once'
      if (outcome.status === 'picked') return 'rejected'
      if (outcome.status === 'cancelled') return 'cancelled'
      return 'unavailable' // expired — fail closed, never an implicit allow
    } catch {
      // The card never went out (send rejected) — a hung turn would be worse
      // than a denied escalation; the host's own audit logs record it.
      return 'unavailable'
    }
  }

  /** Race-mode card path: same card, plus a dismiss handle and card-death flag. */
  private async approvalViaCardTracked(
    chatId: string,
    request: ApprovalRequestLike,
    onPending: (dismiss: () => void) => void,
  ): Promise<{ outcome: ApprovalOutcomeLike; cardDead: boolean }> {
    try {
      const tracked = this.selectors.presentWithDismiss(chatId, this.buildApprovalSpec(request))
      onPending(tracked.dismiss)
      const outcome = await tracked.outcome
      // dispose()/rebind cancelAll() ends our card without an abort of the
      // request — R-E: treat as card death, let downstream decide.
      const cardDead = tracked.cancelledByManager() && request.signal?.aborted !== true
      if (outcome.status === 'picked' && outcome.value === 'allow') return { outcome: 'allowed-once', cardDead }
      if (outcome.status === 'picked') return { outcome: 'rejected', cardDead }
      if (outcome.status === 'cancelled') return { outcome: 'cancelled', cardDead }
      return { outcome: 'unavailable', cardDead }
    } catch {
      return { outcome: 'unavailable', cardDead: true }
    }
  }

  /**
   * card.action.trigger entry (ask-card submits, selector FW submits).
   * Unknown actions and foreign cards are ignored; only allowlisted
   * operators may answer.
   */
  onCardAction(data: unknown): void {
    // Resume / model callbacks gate on the operator allowlist too — same
    // contract as the ask and selector branches below: non-operators (and
    // payloads without an operator) are silent no-ops, never errors.
    const operator = cardOperatorOf(data)
    // Pairing-card taps run BEFORE the operator gate: the tapper is by
    // definition not on the allowlist yet — claiming is the whole point.
    // The event's own open_id (the tapper) becomes the claimed admin.
    if (parsePairingAction(data) !== undefined) {
      if (operator === undefined || operator === '') return
      void this.chain(() => this.handlePairingClaim(operator, pairingActionContextOf(data)))
      return
    }
    const resume = parseResumeAction(data)
    if (resume !== undefined) {
      if (!this.mayOperate(operator)) return
      void this.chain(() => this.handleResumeAction(resume))
      return
    }
    const modelProvider = parseModelProviderAction(data)
    if (modelProvider !== undefined) {
      if (!this.mayOperate(operator)) return
      void this.chain(() => this.handleModelProviderPicked(modelProvider))
      return
    }
    const modelSubmit = parseModelSubmitAction(data)
    if (modelSubmit !== undefined) {
      if (!this.mayOperate(operator)) return
      void this.chain(() => this.handleModelSubmitted(modelSubmit))
      return
    }
    // /new config card: submit mints the session (handleNewOutcome), cancel
    // patches the grey card — both settle the awaiting present() promise.
    const newSession = parseNewSessionAction(data)
    if (newSession !== undefined) {
      if (!this.mayOperate(operator)) return
      this.newFlow.handleAction(newSession)
      return
    }
    // Round-card quick actions (⛔ 停止 / ▶️ 继续) — same operator gate as
    // every interactive surface; taps on stale cards degrade to the /stop
    // path's own "no running turn" reply.
    const roundOp = parseRoundCardAction(data)
    if (roundOp !== undefined) {
      if (!this.mayOperate(operator)) return
      void this.handleRoundAction(roundOp).catch(() => undefined)
      return
    }
    const parsed = parseAskAction(data)
    if (parsed === undefined) {
      // 🔕 mute tap on an ask card — same operator gate as every interactive
      // surface; its value marker is mutually exclusive with the submit and
      // selector markers, and rides BEFORE the (last) selector fallback.
      const mute = parseAskMuteAction(data)
      if (mute !== undefined) {
        if (!this.mayOperate(operator)) return
        void this.chain(() => this.handleAskMuteAction(mute))
        return
      }
      // Selector FW submits ride LAST in the parser chain — the marker is
      // mutually exclusive with every parser above (ask included), so this
      // branch is only reachable for payloads none of them claimed.
      const selector = parseSelectorAction(data)
      if (selector === undefined) return
      this.selectors.handleAction(selector, operator)
      return
    }
    const entry = this.pendingAsks.get(parsed.questionId)
    if (entry === undefined) {
      // Issue #26: a tap on a stale/foreign ask card used to be dropped with
      // zero feedback. Make the non-delivery explicit, but only for real asks
      // (a non-operator's tap is still a silent no-op, per the card contract).
      if (this.mayOperate(operator)) {
        this.ctx.logger.warn('dsh-feishu: stale ask-card submit %s: answer not delivered (#26)', parsed.questionId)
        const state = this.store.get()
        const chatId = state.lastChatId
        if (chatId !== undefined && state.askSilent !== true) {
          void this.chain(() => this.lark.sendCard(chatId, buildStaleAnswerCard()))
            .catch(error => this.ctx.logger.warn('dsh-feishu: stale-answer receipt failed: %o', error))
        }
      }
      return
    }
    if (!this.mayOperate(operator)) return
    const result = parseAskFormValue(entry.questions, parsed.formValue)
    if (result.kind === 'missing') {
      void this.reply(`还有未回答的问题：${result.missing.join('、')}`)
      return
    }
    this.pendingAsks.delete(parsed.questionId)
    this.clearAskTimeout(entry)
    if (entry.cardClosed !== true) {
      entry.cardClosed = true
      if (entry.messageId === undefined) {
        entry.terminalCard = buildAskAnsweredCard(entry.questions, result.answers)
      }
    }
    // Closes the card (recall || terminal answer patch) then resolves and
    // rotates — all on the SAME chain task, so the answer's continuation reads
    // only after the card is gone. closeCardMessage never throws.
    void this.chain(async () => {
      if (entry.messageId !== undefined) {
        await this.closeCardMessage(entry.messageId, entry.terminalCard ?? buildAskAnsweredCard(entry.questions, result.answers))
      }
      // One answer settles the shared entry AND every duplicate dispatch that
      // folded into it — each replayed request gets the same answer back.
      const answer = { answers: result.answers }
      this.settleLinkedAsks(entry, waiter => waiter.resolve(answer))
      entry.resolve(answer)
      // Same-chain rotation (already inside chain — never re-enqueue). Mirror
      // rotateOnAskSettle's bound-session gate: with foreignAskAnswer=on the
      // phone may have just answered a FOREIGN session's ask, which must NOT
      // rotate the bound session's live process card. The old assumption that
      // a phone submit is always the bound session's no longer holds.
      const bound = this.binder.getSessionId()
      const foreign = entry.sessionId !== undefined && bound !== undefined && entry.sessionId !== bound
      if (!foreign && this.runState.running && this.cardMessageId !== undefined) await this.rotateCard()
    })
  }

  // ---------------------------------------------------- selector framework --

  /**
   * Present a generic selection card in a chat and resolve with the
   * operator's outcome (picked / cancelled / expired). Submits arrive via
   * onCardAction → SelectorManager, and resetRunView cancels flows pending
   * on a rebind.
   *
   * INVARIANT: never call from inside a card-chain task (a chain(() => …)
   * callback) — sendCard enqueues a NEW task on that same chain, so awaiting
   * the outcome from within the chain dead-locks. Callers must run at the
   * top level (command dispatch) or on their own async context.
   */
  presentSelection(chatId: string, spec: SelectorSpec): Promise<SelectorOutcome> {
    return this.selectors.present(chatId, spec)
  }

  // -------------------------------------------------- interactive commands --

  /**
   * Run one interactive command adapter (selector-FW consumer). The adapters
   * own their degraded replies; this wrapper only contains an unexpected
   * throw (e.g. a rejected selection card) so the dispatch loop survives.
   */
  private async interactiveCommand(run: (host: InteractiveHost) => Promise<void>): Promise<void> {
    try {
      await run(this.host)
    } catch (error) {
      this.ctx.logger.warn('dsh-feishu: interactive command failed: %o', error)
      await this.reply('交互选择失败，请稍后再试。')
    }
  }

  // --------------------------------------------------------------- /status --

  /** Effective bound id: live binding first, then the stored (not-yet-resumed) one. */
  private boundId(): string | undefined {
    return this.binder.getSessionId() ?? this.store.get().boundSessionId
  }

  private statusText(): string {
    const id = this.binder.getSessionId() ?? this.store.get().boundSessionId
    if (id === undefined) {
      return ['🧷 未绑定会话。发 /resume 查看可进入的会话。', '', helpText(false)].join('\n')
    }
    const agent = this.binder.getAgent()
    const state = this.runState
    const lines = [`🧷 绑定：${id.slice(0, 8)}（${agent === undefined ? '未激活' : agent.status === 'running' ? '运行中' : '空闲'}）`]
    if (state.running || state.turnEndedAt !== undefined) {
      const parts = [`rounds ${state.rounds}`]
      if (state.toolsDone > 0 || state.toolsFailed > 0) parts.push(`tools ✔${state.toolsDone} ✘${state.toolsFailed}`)
      if (state.retries > 0) parts.push(`↻${state.retries}`)
      const live = subagentRows(state).filter(row => row.outcome === undefined).length
      if (live > 0) parts.push(`🧵 ×${live}`)
      lines.push(`▶ 本轮：${parts.join(' · ')}`)
      if (state.lastAssistantLine !== undefined) lines.push(`最后输出：${clipLine(state.lastAssistantLine, 80)}`)
    }
    const orch = state.orchestrator
    if (orch !== undefined) {
      const role = orch.role === 'planner'
        ? (orch.reason === 'review' ? `复核 Round ${orch.reviewRound}/${ORCHESTRATOR_MAX_REVIEW_ROUNDS}` : 'Planner')
        : 'Executor'
      lines.push(`🧠 orchestrator：${role}（${orch.reason || 'active'}）`)
    }
    lines.push(`🖥 think 尾行：${this.store.get().displayThink ? 'on' : 'off'}（/feishu-plugin think on|off）`)
    // askSilent=true means the cards are OFF (silent) — the status line reports
    // the operator-facing 弹卡 state, not the internal flag.
    lines.push(`🔔 ask 弹卡：${this.store.get().askSilent === true ? 'off' : 'on'}（/feishu-plugin ask on|off）`)
    const muted = this.store.get().mutedSessions ?? []
    lines.push(muted.length === 0
      ? '🔕 已屏蔽会话：无（/mute 屏蔽当前会话）'
      : `🔕 已屏蔽会话：${muted.map(id => id.slice(0, 8)).join('、')}（/unmute 解除）`)
    return lines.join('\n')
  }
}
