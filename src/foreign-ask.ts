/**
 * Issue #26: an ask issued by a session the phone is NOT bound to is never
 * claimed by dsh-feishu. Before the fix the operator's later Feishu text was
 * routed to the bound session, and the phone answer to that ask vanished with
 * no receipt at all. This module tracks those "foreign" asks purely in memory
 * and renders the two explicit receipts (first-seen notice + undelivered
 * answer). It deliberately does NOT bridge the answer to the foreign session:
 * that needs a host-side open-state answer RPC, which is out of scope here.
 *
 * The host replays `user-questions/request` to each newly connected owner, so
 * the registry deduplicates by (session id, question ids) and never notifies
 * twice for the same ask. It also prunes on abort and on read (6h TTL) to
 * bound memory usage.
 */

import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { Schema2Card } from './card.ts'

/** One ask the phone observed but cannot answer. */
export interface ForeignAsk {
  /** Asking session id, structurally read (undefined when the host gave none). */
  readonly sessionId: string | undefined
  /** Human label for the session (e.g. `abcd1234·repo`), when resolvable. */
  readonly sourceLabel: string | undefined
  /** Question headers/ids for the receipt card — copied, never holds the request. */
  readonly headers: readonly string[]
  readonly questionIds: readonly string[]
  /** First observation epoch ms (clock seam from the bot, Date.now elsewhere). */
  readonly observedAt: number
  /** Set after the first notice was delivered (or gated) — replay guard. */
  notified: boolean
}

/** Structural view of an ask request — mirrors bot.ts's AskRequestLike. */
export interface ForeignAskRequestLike {
  readonly questions: readonly AskUserQuestionItem[]
  readonly agent?: { readonly session?: { readonly id?: unknown } }
}

/** Dedup key: a replayed ask has the same session and question ids. */
function signatureOf(sessionId: string | undefined, questionIds: readonly string[]): string {
  return `${sessionId ?? ''}\u0000${questionIds.join(',')}`
}

/** Six hours: long enough for a genuinely pending ask, short enough to bound memory. */
export const FOREIGN_ASK_TTL_MS = 6 * 60 * 60 * 1000

export class ForeignAskRegistry {
  private readonly asks = new Map<string, ForeignAsk>()
  private readonly byRequest = new WeakMap<object, string>()
  /** Injectable clock — deterministic tests pass a fixed value. */
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  /** Drop entries older than the TTL. Called on every read, so idle maps stay bounded. */
  prune(): void {
    const cutoff = this.now() - FOREIGN_ASK_TTL_MS
    for (const [key, ask] of this.asks) {
      if (ask.observedAt < cutoff) this.asks.delete(key)
    }
  }

  /**
   * Observe an unclaimed ask. Returns the stored entry plus `isNew` (true only
   * on first observation) and `shouldNotify` (true only on first observation
   * when the notice has not been marked as sent). Replays of the same ask are
   * deduplicated; a request's abort signal removes it so a later replay after
   * cancellation counts fresh again.
   */
  observe(
    request: ForeignAskRequestLike,
    sourceLabel: string | undefined,
    /** Object to key the later forget() by — defaults to `request` itself. */
    identity: object = request,
  ): { ask: ForeignAsk; isNew: boolean } {
    this.prune()
    const asking = request.agent?.session?.id
    const sessionId = asking === undefined || asking === null || asking === ''
      ? undefined
      : String(asking)
    const questionIds = request.questions.map(question => question.id)
    const key = signatureOf(sessionId, questionIds)
    const existing = this.asks.get(key)
    if (existing !== undefined) {
      this.byRequest.set(identity, key)
      return { ask: existing, isNew: false }
    }
    const headers = request.questions.map(question => {
      const header = question.header
      return header !== undefined && header !== '' ? header : question.question
    })
    const ask: ForeignAsk = {
      sessionId,
      sourceLabel,
      headers,
      questionIds,
      observedAt: this.now(),
      notified: false,
    }
    const asks = this.asks
    asks.set(key, ask)
    this.byRequest.set(identity, key)
    const signal = (request as { signal?: unknown }).signal
    if (signal !== null && typeof signal === 'object' && typeof (signal as AbortSignal).addEventListener === 'function') {
      // Captured map: the listener always prunes THIS registry even if a later
      // observe() replaced the internal Map.
      ;(signal as AbortSignal).addEventListener('abort', () => {
        asks.delete(key)
      }, { once: true })
    }
    return { ask, isNew: true }
  }

  /** Mark an entry as having received its one notice. */
  markNotified(ask: ForeignAsk): void {
    ask.notified = true
  }

  /** All live foreign asks (pruned first), oldest first. */
  list(): readonly ForeignAsk[] {
    this.prune()
    return [...this.asks.values()].sort((a, b) => a.observedAt - b.observedAt)
  }

  /** The entry bound to a specific request object, when still live. */
  ofRequest(request: object): ForeignAsk | undefined {
    this.prune()
    const key = this.byRequest.get(request)
    return key === undefined ? undefined : this.asks.get(key)
  }

  /**
   * Forget one request's ask — called when the delegated downstream chain
   * settles (answered or failed elsewhere). Without this a foreign ask answered
   * on the desktop would keep producing "answer not delivered" false alarms on
   * every later phone message until the TTL expired.
   */
  forget(request: object): void {
    const key = this.byRequest.get(request)
    if (key === undefined) return
    this.byRequest.delete(request)
    this.asks.delete(key)
  }

  clear(): void {
    this.asks.clear()
  }
}

/** Human label for a foreign ask, falling back to the id prefix. */
export function foreignAskLabel(ask: ForeignAsk): string {
  if (ask.sourceLabel !== undefined && ask.sourceLabel !== '') return ask.sourceLabel
  return ask.sessionId === undefined ? '未知会话' : ask.sessionId.slice(0, 8)
}

function questionLines(asks: readonly ForeignAsk[], limit = 8): string[] {
  const lines: string[] = []
  for (const ask of asks) {
    const label = foreignAskLabel(ask)
    for (const header of ask.headers.slice(0, limit)) {
      lines.push(`- 会话 **${label}** · ${header}`)
    }
  }
  return lines
}

/** First notification: a foreign session has a live ask the phone cannot answer. */
export function buildForeignAskNoticeCard(asks: readonly ForeignAsk[]): Schema2Card {
  const lines = questionLines(asks)
  const body = [
    { tag: 'markdown', content: '🙋 有一个提问来自**未绑定的会话**。这台手机现在无法代答，请在电脑端对应的会话里回答。' },
    { tag: 'hr' },
    { tag: 'markdown', content: lines.length > 0 ? lines.join('\n') : '- 会话 **未知会话** · （问题详情不可用）' },
    { tag: 'hr' },
    { tag: 'markdown', content: '在这里发的普通消息只会进入当前绑定的会话，**不会**回答上面的问题。', text_size: 'notation' },
  ]
  return {
    schema: '2.0',
    config: { width_mode: 'fill' },
    header: {
      title: { tag: 'plain_text', content: '🙋 待回答的提问（未绑定会话）' },
      subtitle: { tag: 'plain_text', content: `dsh · ${asks.length} 个提问` },
      template: 'yellow',
    },
    body: { elements: body },
  }
}

/** Why a phone-side message could not answer the foreign ask. */
export type UndeliveredReason = 'prompt' | 'image' | 'file'

/**
 * Explicit receipt sent after an operator message that could be mistaken for
 * an answer. `reason` says what the message actually did; the card names the
 * still-waiting foreign session so the user is never left guessing.
 */
export function buildAnswerUndeliveredCard(asks: readonly ForeignAsk[], reason: UndeliveredReason): Schema2Card {
  const delivered = reason === 'image' ? '图片已注入当前会话' : reason === 'file' ? '文件已注入当前会话' : '消息已投递到当前会话'
  const lines = questionLines(asks)
  const body = [
    { tag: 'markdown', content: `⚠️ **回答未投递**：${delivered}，并没有回答下面这个待答提问。` },
    { tag: 'hr' },
    { tag: 'markdown', content: lines.length > 0 ? lines.join('\n') : '- 会话 **未知会话** · （问题详情不可用）' },
    { tag: 'hr' },
    { tag: 'markdown', content: '请到电脑端对应的会话里回答；手机端目前不能代答未绑定会话的提问。', text_size: 'notation' },
  ]
  return {
    schema: '2.0',
    config: { width_mode: 'fill' },
    header: {
      title: { tag: 'plain_text', content: '⚠️ 回答未投递' },
      subtitle: { tag: 'plain_text', content: `dsh · ${asks.length} 个待答提问` },
      template: 'orange',
    },
    body: { elements: body },
  }
}

/** A stale/unknown ask-card submit is not an answer to any live question. */
export function buildStaleAnswerCard(): Schema2Card {
  return {
    schema: '2.0',
    config: { width_mode: 'fill' },
    header: {
      title: { tag: 'plain_text', content: '⚠️ 回答未投递' },
      subtitle: { tag: 'plain_text', content: 'dsh · 提问卡片已失效' },
      template: 'orange',
    },
    body: {
      elements: [
        { tag: 'markdown', content: '这张提问卡片已经失效或不属于本端，回答**未投递**到任何会话。' },
        { tag: 'markdown', content: '请回到电脑端对应的会话回答；如需在手机上处理，先发 `/resume` 绑定那个会话。', text_size: 'notation' },
      ],
    },
  }
}

/** Answers rendered on a settled card, from parsed form values (test helper surface). */
export type { AskUserQuestionAnswerItem }
