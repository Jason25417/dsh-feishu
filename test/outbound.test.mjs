import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  OUTBOUND_FILE_MAX_BYTES,
  OUTBOUND_IMAGE_MAX_BYTES,
  OutboundMediaError,
  outboundFileTypeOf,
  sendMediaFile,
  sniffOutboundImageMediaType,
} from '../lib/outbound.js'

// -------------------------------------------------- outbound magic-byte table --

test('PNG/JPEG/GIF/WEBP magic bytes sniff to their media types', () => {
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xdb])), 'image/jpeg')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])), 'image/gif')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50])), 'image/webp')
})

test('BMP/ICO/TIFF/HEIC magic bytes sniff to their media types', () => {
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x42, 0x4d, 1, 2, 3, 4])), 'image/bmp')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x00, 0x00, 0x01, 0x00, 1, 2])), 'image/x-icon')
  // TIFF: 'II' 2A 00 little-endian and 'MM' 00 2A big-endian byte orders.
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 8, 0])), 'image/tiff')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0, 8])), 'image/tiff')
  // HEIC/HEIX: ISO BMFF ftyp box with the brand at bytes 8-11.
  const ftyp = [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([...ftyp, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0])), 'image/heic')
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([...ftyp, 0x68, 0x65, 0x69, 0x78, 0, 0, 0, 0])), 'image/heic')
  // An ftyp box with a non-HEIC brand (mp42) is NOT an image for routing.
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([...ftyp, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0])), undefined)
})

test('text false positives and truncated payloads degrade to non-image', () => {
  // The two-byte BMP magic is weak by design: ASCII starting with "BM" routes
  // to the image channel — routing-only, the server decides, no admission.
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x42, 0x4d, 0x20, 0x69, 0x73])), 'image/bmp')
  // Ordinary text matches nothing.
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f])), undefined)
  // Truncated payloads below each signature length yield undefined.
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x89, 0x50]), ), undefined)
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0x00, 0x00, 0x01])), undefined)
  assert.equal(sniffOutboundImageMediaType(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65])), undefined)
  assert.equal(sniffOutboundImageMediaType(new Uint8Array(0)), undefined)
})

// ------------------------------------------------------------ file_type map --

test('outboundFileTypeOf maps the enum extensions and falls back to stream', () => {
  assert.equal(outboundFileTypeOf('report.pdf'), 'pdf')
  assert.equal(outboundFileTypeOf('legacy.doc'), 'doc')
  assert.equal(outboundFileTypeOf('sheet.xls'), 'xls')
  assert.equal(outboundFileTypeOf('deck.ppt'), 'ppt')
  assert.equal(outboundFileTypeOf('clip.mp4'), 'mp4')
  assert.equal(outboundFileTypeOf('memo.opus'), 'opus')
  // Outside the enum → stream (docx is a different container than doc).
  assert.equal(outboundFileTypeOf('modern.docx'), 'stream')
  assert.equal(outboundFileTypeOf('archive.tar'), 'stream')
  assert.equal(outboundFileTypeOf('noext'), 'stream')
  assert.equal(outboundFileTypeOf('trailing.'), 'stream')
  assert.equal(outboundFileTypeOf('UPPER.PDF'), 'pdf')
})

// --------------------------------------------------------------- sendMediaFile --

/** Fake fs handing back a fixed stat size + bytes, recording call order. */
function fakeFs(size, bytes) {
  const calls = []
  return {
    calls,
    stat: async () => { calls.push('stat'); return { size } },
    readFile: async () => { calls.push('read'); return bytes },
  }
}

/** Fake gateway recording every media call with its arguments. */
function fakeGateway() {
  const calls = []
  return {
    calls,
    async uploadImage(bytes, image) { calls.push(['uploadImage', image.mediaType, bytes]); return 'img_key_1' },
    async uploadFile(bytes, file) { calls.push(['uploadFile', file.fileName, file.fileType, bytes]); return 'file_key_1' },
    async sendImageMessage(chatId, imageKey) { calls.push(['sendImage', chatId, imageKey]); return 'om_img_1' },
    async sendFileMessage(chatId, fileKey) { calls.push(['sendFile', chatId, fileKey]); return 'om_file_1' },
  }
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 1, 2])
const TEXT_BYTES = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]) // "hello"

test('a small image goes out through the images channel (upload+send)', async () => {
  const gateway = fakeGateway()
  const fs = fakeFs(PNG_BYTES.length, PNG_BYTES)
  const result = await sendMediaFile(gateway, fs, 'oc_chat', '/tmp/pic.png')
  assert.deepEqual(result, { channel: 'image', messageId: 'om_img_1' })
  assert.deepEqual(gateway.calls, [
    ['uploadImage', 'image/png', PNG_BYTES],
    ['sendImage', 'oc_chat', 'img_key_1'],
  ])
  // stat BEFORE the read (size gate first), exactly one read.
  assert.deepEqual(fs.calls, ['stat', 'read'])
})

test('a suffix-less image still routes by magic bytes, not the name', async () => {
  const gateway = fakeGateway()
  const fs = fakeFs(PNG_BYTES.length, PNG_BYTES)
  const result = await sendMediaFile(gateway, fs, 'oc_chat', '/tmp/render')
  assert.equal(result.channel, 'image')
  assert.deepEqual(gateway.calls.map(c => c[0]), ['uploadImage', 'sendImage'])
})

test('an image at the 10MB ceiling stays on the images channel', async () => {
  const gateway = fakeGateway()
  const fs = fakeFs(OUTBOUND_IMAGE_MAX_BYTES, PNG_BYTES)
  const result = await sendMediaFile(gateway, fs, 'oc_chat', '/tmp/big.png')
  assert.equal(result.channel, 'image')
  assert.deepEqual(gateway.calls.map(c => c[0]), ['uploadImage', 'sendImage'])
})

test('an image over 10MB degrades to the file channel with the reason set', async () => {
  const gateway = fakeGateway()
  const fs = fakeFs(OUTBOUND_IMAGE_MAX_BYTES + 1, PNG_BYTES)
  const result = await sendMediaFile(gateway, fs, 'oc_chat', '/tmp/huge_render')
  assert.deepEqual(result, { channel: 'file', messageId: 'om_file_1', degradedReason: 'image-over-10mb' })
  // The degradation assertion: uploadFile ran, uploadImage did NOT.
  assert.equal(gateway.calls[0][0], 'uploadFile')
  assert.ok(!gateway.calls.some(c => c[0] === 'uploadImage'))
  assert.deepEqual(gateway.calls[0].slice(1, 3), ['huge_render', 'stream']) // suffix-less → stream
})

test('a non-image file goes to the file channel with the extension-mapped type', async () => {
  const gateway = fakeGateway()
  const fs = fakeFs(TEXT_BYTES.length, TEXT_BYTES)
  const result = await sendMediaFile(gateway, fs, 'oc_chat', '/tmp/report.pdf')
  assert.deepEqual(result, { channel: 'file', messageId: 'om_file_1' })
  assert.ok(!('degradedReason' in result), 'no degradation marker for genuine files')
  assert.deepEqual(gateway.calls[0].slice(1, 3), ['report.pdf', 'pdf'])
  assert.deepEqual(gateway.calls[1], ['sendFile', 'oc_chat', 'file_key_1'])
})

test('a file over 30MB is rejected by the stat precheck without reading', async () => {
  const gateway = fakeGateway()
  const fs = fakeFs(OUTBOUND_FILE_MAX_BYTES + 1, new Uint8Array(0))
  await assert.rejects(
    sendMediaFile(gateway, fs, 'oc_chat', '/tmp/over.ppt'),
    error => {
      assert.ok(error instanceof OutboundMediaError)
      assert.equal(error.code, 'file-too-large')
      assert.match(error.message, /31457280/) // 30 * 1024 * 1024
      return true
    },
  )
  // The read (and the wire) never happened.
  assert.deepEqual(fs.calls, ['stat'])
  assert.deepEqual(gateway.calls, [])
})

test('a file at exactly 30MB (= OUTBOUND_FILE_MAX_BYTES) sends through the file channel', async () => {
  const gateway = fakeGateway()
  // The > (not >=) boundary: stat size equal to the ceiling passes the gate.
  const fs = fakeFs(OUTBOUND_FILE_MAX_BYTES, TEXT_BYTES)
  const result = await sendMediaFile(gateway, fs, 'oc_chat', '/tmp/exact.bin')
  assert.deepEqual(result, { channel: 'file', messageId: 'om_file_1' })
  assert.deepEqual(gateway.calls.map(c => c[0]), ['uploadFile', 'sendFile'])
})

test('a file that grew past 30MB between stat and read is rechecked against the bytes', async () => {
  const gateway = fakeGateway()
  // TOCTOU shape: the stat size passes the gate, but the bytes actually read
  // exceed the ceiling — the post-read recheck must catch it before upload.
  const fs = fakeFs(TEXT_BYTES.length, new Uint8Array(OUTBOUND_FILE_MAX_BYTES + 1))
  await assert.rejects(
    sendMediaFile(gateway, fs, 'oc_chat', '/tmp/grew.bin'),
    error => {
      assert.ok(error instanceof OutboundMediaError)
      assert.equal(error.code, 'file-too-large')
      assert.match(error.message, /31457280/) // 30 * 1024 * 1024
      return true
    },
  )
  // Both gates ran; nothing reached the gateway.
  assert.deepEqual(fs.calls, ['stat', 'read'])
  assert.deepEqual(gateway.calls, [])
})
