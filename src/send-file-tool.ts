/**
 * The `feishu_send_file` model-facing tool: hand a local file to the user by
 * uploading it through the Feishu media endpoints and sending it into the
 * currently bound chat (design §1b — option ①, the agent-invoked tool).
 *
 * Why a tool (not a deliverables/presented listener): that session event
 * cannot tell WHO drove the turn, so a desktop-driven present would wrongly
 * forward to the Feishu user; an explicit tool call IS the delivery intent.
 * Image-vs-file routing is deliberately NOT an argument — the classifier in
 * outbound.ts decides by magic bytes, so the agent never guesses formats.
 *
 * Guard sequence, cheapest and most semantic first (design §1b/§3):
 *   no bound session → read-only spectator (another process drives the
 *   session) → no known target chat → bot dormant → path stat (missing or
 *   unreadable) → the 30MB precheck inside sendMediaFile (stat before read).
 * Every failure is returned as a structured `{ ok: false, text }` result the
 * agent can relay verbatim — nothing here throws past the tool executor,
 * and Feishu permission failures name the exact fix (grant im:resource on
 * the open platform and publish the version).
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { stat as fsStat, readFile as fsReadFile } from 'node:fs/promises'
import { FeishuApiError } from './lark-client.ts'
import {
  OUTBOUND_FILE_MAX_BYTES,
  OutboundMediaError,
  sendMediaFile,
  type MediaSendGateway,
  type OutboundFs,
  type OutboundSendResult,
} from './outbound.ts'

/** The global tool name — mirrors the design doc's single-tool decision. */
export const FEISHU_SEND_FILE_TOOL_NAME = 'feishu_send_file'

/**
 * Feishu business codes that mean "the app lacks the scope for this media
 * call" (99991663 is the permission-denied code the upload endpoints return
 * when im:resource is not granted). Everything else is classified by the
 * error message so renamed/expanded codes still map to the actionable copy.
 */
const PERMISSION_FEISHU_CODES = new Set([99991663])

/** Permission-shaped Feishu failure → the actionable im:resource guidance. */
export function isPermissionDenied(error: unknown): boolean {
  if (!(error instanceof FeishuApiError)) return false
  if (PERMISSION_FEISHU_CODES.has(error.feishuCode)) return true
  return /permission|forbidden|权限/i.test(error.msg)
}

/** Clip a raw error into a one-line reason for the relay text. */
function oneLineReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat
}

/**
 * Map any upload/send failure into the agent-relayable Chinese text. Feishu
 * permission failures get the exact remediation (grant im:resource, publish
 * a version); other Feishu errors keep their code; local failures describe
 * themselves. Never throws — an unknown failure is still a readable line.
 */
export function describeSendFailure(error: unknown): string {
  if (error instanceof OutboundMediaError) {
    return `发送失败：文件超过飞书单文件 ${Math.round(OUTBOUND_FILE_MAX_BYTES / 1024 / 1024)}MB 上传上限，`
      + `未读取文件内容。请压缩、拆分后再发送，或改用其他方式分享。`
  }
  if (isPermissionDenied(error)) {
    const api = error as FeishuApiError
    return `发送失败：飞书返回权限错误（code=${api.feishuCode}${api.msg === '' ? '' : ` ${api.msg}`}）。`
      + `请在飞书开放平台为应用开通 im:resource 权限并发布版本，然后重试。`
  }
  if (error instanceof FeishuApiError) {
    return `发送失败：飞书接口错误（code=${error.feishuCode}${error.msg === '' ? '' : ` ${error.msg}`}）。`
      + `请稍后重试；若持续失败请检查文件类型与网络。`
  }
  return `发送失败：${oneLineReason(error)}`
}

/**
 * What the tool reads at CALL time — every accessor is a closure over the
 * apply() scope, so reconnects (gateway swap), rebinds and watch-mode flips
 * are visible without re-registering the tool (mirrors the dsh-tui-pi board
 * tool's runtime-source pattern).
 */
export interface SendFileToolDeps {
  /** The live gateway (LarkClient); undefined while the bot is dormant. */
  gateway(): MediaSendGateway | undefined
  /** The persisted bound session id (state store), undefined when unbound. */
  boundSessionId(): string | undefined
  /** The chat the bound session talks from; undefined before any message. */
  chatId(): string | undefined
  /** True while the binder only watches a remotely-driven session. */
  isReadOnlyView(): boolean
  /** Structural fs subset; defaults to node:fs/promises (tests inject fakes). */
  fs?: OutboundFs
}

/** The node fs subset the orchestrator needs, as a default dependency. */
const nodeFs: OutboundFs = {
  stat: path => fsStat(path),
  readFile: path => fsReadFile(path),
}

/**
 * Build the tool definition. `parameters` mirrors the design's single-tool
 * signature: file_path required, description optional (relayed back in the
 * result text; Feishu file messages carry no caption field).
 */
export function buildFeishuSendFileTool(deps: SendFileToolDeps) {
  return defineTool({
    name: FEISHU_SEND_FILE_TOOL_NAME,
    description:
      '把本机文件发送到当前绑定的飞书会话（用户在飞书里直接收到）。'
      + '限制：文件不得超过 30MB；图片文件 ≤10MB 以图片消息内联发送，>10MB 自动降级为文件卡片消息（工具结果会注明）。'
      + '要求飞书会话已绑定且本端可驱动：未绑定会话或只读旁观（会话正由另一进程驱动）时调用会返回错误。'
      + 'file_path 必须是本机上可读的文件绝对路径；description 是可选说明，会随发送结果回传，不进入飞书消息。',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description: '要发送的本地文件的绝对路径（本机可读；最大 30MB）。',
      },
      description: {
        type: 'string',
        description: '可选的一句话说明（如文件用途），仅随工具结果回传给会话，不影响飞书消息内容。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
          channel: { type: 'string' },
          messageId: { type: 'string' },
          degradedReason: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const text = (value as { readonly text?: unknown }).text
        return [{ type: 'text', text: typeof text === 'string' ? text : 'feishu_send_file 结果不可用' }]
      },
    },
    async execute(args: { file_path: string; description?: string }) {
      const filePath = args.file_path
      // Guard 1: an unbound session has nowhere to deliver — say so instead
      // of uploading bytes that would then have to be discarded.
      if (deps.boundSessionId() === undefined) {
        return {
          ok: false,
          text: '当前没有已绑定的飞书会话，无法发送文件。请先在飞书里绑定会话（对机器人发送 /resume 或 /new）后再试。',
        }
      }
      // Guard 2: read-only spectating — uploading would pretend this end can
      // drive the session when it cannot (another process owns the lease).
      if (deps.isReadOnlyView()) {
        return {
          ok: false,
          text: '当前为只读旁观（该会话正由另一进程驱动），无法发送文件；请在飞书侧发送 /resume 接管会话后再试。',
        }
      }
      // Guard 3: the bound chat id only exists after the operator's first
      // message (it is the bot's canonical reply target).
      const chatId = deps.chatId()
      if (chatId === undefined || chatId === '') {
        return {
          ok: false,
          text: '已绑定会话但还没有已知的飞书会话目标（尚未收到该会话的消息）；请让用户先在飞书里发一条消息。',
        }
      }
      // Guard 4: dormant bot — no WS client, nothing can upload.
      const gateway = deps.gateway()
      if (gateway === undefined) {
        return { ok: false, text: '飞书机器人未启动（插件休眠），无法发送文件。' }
      }
      // Guard 5: stat BEFORE any read — sendMediaFile runs the same stat and
      // its 30MB gate, so a missing path surfaces as a readable stat failure
      // and an oversized file never reaches the buffer.
      const fs = deps.fs ?? nodeFs
      try {
        await fs.stat(filePath)
      } catch (statError: unknown) {
        const reason = oneLineReason(statError)
        return { ok: false, text: `发送失败：文件不存在或不可读：${filePath}（${reason}）` }
      }
      let result: OutboundSendResult
      try {
        result = await sendMediaFile(gateway, fs, chatId, filePath)
      } catch (error: unknown) {
        return { ok: false, text: describeSendFailure(error) }
      }
      const channelText = result.channel === 'image'
        ? '已作为图片消息发送'
        : result.degradedReason === 'image-over-10mb'
          ? '图片超过 10MB，已降级为文件卡片消息发送'
          : '已作为文件消息发送'
      const text = `${channelText}（chat=${chatId}${result.messageId === undefined ? '' : `, message_id=${result.messageId}`}）`
        + `：${filePath}`
        + (args.description === undefined || args.description === '' ? '' : `；说明：${args.description}`)
      return {
        ok: true,
        text,
        ...(result.channel !== undefined ? { channel: result.channel } : {}),
        ...(result.messageId !== undefined ? { messageId: result.messageId } : {}),
        ...(result.degradedReason !== undefined ? { degradedReason: result.degradedReason } : {}),
      }
    },
  })
}
