/**
 * Outbound media routing — pure byte/size arithmetic plus the upload/send
 * orchestration, no dsh or Lark imports.
 *
 * The agent's files arrive with unreliable extensions (generated scripts
 * produce suffix-less or mis-suffixed names), so the image-vs-file decision
 * comes from magic bytes, not the name. This mirrors the INBOUND sniffer
 * (image.ts) in style but is deliberately a separate table: the inbound
 * sniffer is an admission-critical check (the attachment service verifies the
 * declared media type against the bytes and rejects mismatches), while this
 * one only ROUTES — a misclassification here costs a different Feishu channel
 * (file card instead of inline image), never data integrity.
 *
 * Routing gates (design §1c):
 * - stat precheck >30MB → typed error BEFORE reading a byte (im/v1/files is
 *   Feishu's hard ceiling; there is no chunked upload API to fall back to);
 * - ≤10MB AND an image by magic bytes → im/v1/images + msg_type=image;
 * - >10MB image → im/v1/files + msg_type=file, flagged with a degradation
 *   reason (Feishu documents the file channel as the sanctioned detour for
 *   oversized images);
 * - non-image (any size) → im/v1/files.
 *
 * Every upload/send goes through LarkGateway, so failures surface as
 * FeishuApiError with the real Feishu code — this layer adds machine-readable
 * codes for its LOCAL prechecks only; human-facing copy lives in the tool
 * layer that consumes these results.
 */

import { basename } from 'node:path'

/**
 * Media types the Feishu images endpoint accepts (PNG/JPEG/WEBP/GIF/BMP/ICO/
 * TIFF/HEIC — TIFF and HEIC are converted to JPG server-side, which needs no
 * local handling). Superset of the inbound attachment path's four.
 */
export type OutboundImageMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'image/bmp'
  | 'image/x-icon'
  | 'image/tiff'
  | 'image/heic'

/**
 * Sniff one of the Feishu image formats from magic bytes; undefined for
 * anything else (text, truncated payloads, unknown binaries). Routing-only:
 * the weak two-byte BMP magic means an ASCII file starting with "BM" routes
 * to the image channel — acceptable, because the server, not the attachment
 * admission, is the authority on this side.
 */
export function sniffOutboundImageMediaType(bytes: Uint8Array): OutboundImageMediaType | undefined {
  // PNG: fixed 8-byte signature.
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  // JPEG: FF D8 FF (the third byte varies by marker; SOI + SOS prefix is fixed).
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  // GIF: 'GIF8' (87a/89a both start with it).
  if (bytes.length >= 4
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  // WEBP: 'RIFF' .... 'WEBP'.
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  // BMP: 'BM' — two bytes only, hence the false-positive tolerance noted above.
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp'
  }
  // ICO: reserved word 0x0000 then type word 0x0001 (little-endian).
  if (bytes.length >= 4
    && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon'
  }
  // TIFF: 'II' 0x2A 0x00 (little-endian) or 'MM' 0x00 0x2A (big-endian).
  if (bytes.length >= 4
    && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
      || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) {
    return 'image/tiff'
  }
  // HEIC/HEIX: ISO BMFF `ftyp` box with the matching brand at bytes 8-11.
  if (bytes.length >= 12
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
    && (isBrand(bytes, 8, 0x68, 0x65, 0x69, 0x63) || isBrand(bytes, 8, 0x68, 0x65, 0x69, 0x78))) {
    return 'image/heic'
  }
  return undefined
}

/** The four bytes at `at` spell `brand` (a helper keeps the ftyp check flat). */
function isBrand(bytes: Uint8Array, at: number, a: number, b: number, c: number, d: number): boolean {
  return bytes[at] === a && bytes[at + 1] === b && bytes[at + 2] === c && bytes[at + 3] === d
}

/** The `file_type` enum of the im/v1/files upload endpoint. */
export type OutboundFileType = 'pdf' | 'doc' | 'xls' | 'ppt' | 'mp4' | 'opus' | 'stream'

/** Extension → file_type for the enum's real formats; everything else stream. */
const EXTENSION_FILE_TYPES: Readonly<Record<string, Exclude<OutboundFileType, 'stream'>>> = {
  pdf: 'pdf',
  doc: 'doc',
  xls: 'xls',
  ppt: 'ppt',
  mp4: 'mp4',
  opus: 'opus',
}

/**
 * Map a file NAME to the upload endpoint's file_type. The type only steers
 * Feishu's display icon — a mislabel never corrupts data — but values outside
 * the enum are rejected server-side, so every other extension (docx/xlsx/
 * pptx/tar/…) and suffix-less names fall back to 'stream'.
 */
export function outboundFileTypeOf(fileName: string): OutboundFileType {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return 'stream'
  return EXTENSION_FILE_TYPES[fileName.slice(dot + 1).toLowerCase()] ?? 'stream'
}

/**
 * Feishu images endpoint ceiling: uploads over 10MB must use the file channel.
 * Feishu docs state plain "MB" without defining the base; we assume 2^20
 * (1024*1024). If the server actually judges by 10^6, a payload in the
 * 10^6..2^20 gap routes to the image channel and gets a server-side rejection —
 * a readable FeishuApiError via the tool's failure mapping, never a silent drop.
 */
export const OUTBOUND_IMAGE_MAX_BYTES = 10 * 1024 * 1024
/**
 * Feishu files endpoint hard ceiling: nothing larger uploads, by any route.
 * Same base assumption as OUTBOUND_IMAGE_MAX_BYTES (2^20); a 10^6-based server
 * verdict on the 30*10^6..30*2^20 gap surfaces as the same readable rejection.
 */
export const OUTBOUND_FILE_MAX_BYTES = 30 * 1024 * 1024

/** Machine-readable failure codes for THIS layer's local prechecks. */
export type OutboundMediaErrorCode = 'file-too-large'

/**
 * Local (pre-flight) media failure. The tool layer maps `code` to human
 * copy; API-side failures surface as FeishuApiError instead.
 */
export class OutboundMediaError extends Error {
  readonly code: OutboundMediaErrorCode

  constructor(code: OutboundMediaErrorCode, message: string) {
    super(message)
    this.name = 'OutboundMediaError'
    this.code = code
  }
}

/**
 * The upload/send media surface (structural subset of LarkGateway — the
 * orchestrator needs exactly these four; LarkClient implements them and the
 * bot-level fakes extend them).
 *
 * Unlike the card-flow sends, these THROW on failure instead of degrading to
 * undefined: they are tool-driven (the agent asked for this delivery), so the
 * caller must see the actual FeishuApiError to map it into an answer.
 */
export interface MediaSendGateway {
  /** Upload ≤10MB image bytes; resolves the image_key, rejects on failure. */
  uploadImage(bytes: Uint8Array, image: { mediaType: OutboundImageMediaType }): Promise<string>
  /** Upload ≤30MB file bytes; resolves the file_key, rejects on failure. */
  uploadFile(bytes: Uint8Array, file: { fileName: string; fileType: OutboundFileType }): Promise<string>
  /** Send msg_type=image to a chat; resolves the message_id. */
  sendImageMessage(chatId: string, imageKey: string): Promise<string | undefined>
  /** Send msg_type=file to a chat; resolves the message_id. */
  sendFileMessage(chatId: string, fileKey: string): Promise<string | undefined>
}

/** Structural fs subset the orchestrator needs (Node's fs.promises fits). */
export interface OutboundFs {
  stat(filePath: string): Promise<{ size: number }>
  readFile(filePath: string): Promise<Uint8Array>
}

/** How a file reached the chat, with the degradation marker when detoured. */
export interface OutboundSendResult {
  /** 'image' = inline image message; 'file' = file-card message. */
  channel: 'image' | 'file'
  /** message_id of the delivery (undefined if Feishu omitted it). */
  messageId: string | undefined
  /** Set when an image was routed through the file channel because it exceeds the images ceiling. */
  degradedReason?: 'image-over-10mb'
}

/**
 * Route one local file to a Feishu chat: stat precheck → read once → magic-
 * byte classification → images channel or files channel. Throws
 * OutboundMediaError('file-too-large') for >30MB — before the read via the
 * stat gate, and again after the read against `bytes.length` (the stat can go
 * stale if the file grows in between; TOCTOU) — and propagates gateway
 * failures (FeishuApiError) to the caller.
 */
export async function sendMediaFile(
  gateway: MediaSendGateway,
  fs: OutboundFs,
  chatId: string,
  filePath: string,
): Promise<OutboundSendResult> {
  // Size gate BEFORE the read: a 100MB payload must never hit the wire or
  // even the buffer, and the files endpoint has no larger-mode fallback.
  const { size } = await fs.stat(filePath)
  if (size > OUTBOUND_FILE_MAX_BYTES) {
    throw new OutboundMediaError(
      'file-too-large',
      `file exceeds the ${OUTBOUND_FILE_MAX_BYTES} byte Feishu upload limit (${size} bytes)`,
    )
  }
  const bytes = await fs.readFile(filePath)
  // Post-read recheck against the bytes actually read: the stat→read window is
  // a TOCTOU gap — a file that grew in between would otherwise ride the stale
  // (passing) size onto the wire and fail server-side. Fail locally instead,
  // through the same file-too-large path.
  if (bytes.length > OUTBOUND_FILE_MAX_BYTES) {
    throw new OutboundMediaError(
      'file-too-large',
      `file grew past the ${OUTBOUND_FILE_MAX_BYTES} byte Feishu upload limit between stat and read (${bytes.length} bytes)`,
    )
  }
  const mediaType = sniffOutboundImageMediaType(bytes)
  if (mediaType !== undefined && size <= OUTBOUND_IMAGE_MAX_BYTES) {
    const imageKey = await gateway.uploadImage(bytes, { mediaType })
    return { channel: 'image', messageId: await gateway.sendImageMessage(chatId, imageKey) }
  }
  const fileName = basename(filePath)
  const fileKey = await gateway.uploadFile(bytes, { fileName, fileType: outboundFileTypeOf(fileName) })
  const result: OutboundSendResult = {
    channel: 'file',
    messageId: await gateway.sendFileMessage(chatId, fileKey),
  }
  // An image over the images ceiling lands here deliberately — flag it so the
  // result can tell the agent the delivery is a file card, not inline.
  if (mediaType !== undefined) result.degradedReason = 'image-over-10mb'
  return result
}
