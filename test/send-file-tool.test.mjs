import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  FEISHU_SEND_FILE_TOOL_NAME,
  buildFeishuSendFileTool,
  describeSendFailure,
  isPermissionDenied,
} from '../lib/send-file-tool.js'
import { FeishuApiError } from '../lib/lark-client.js'
import { OUTBOUND_FILE_MAX_BYTES, OUTBOUND_IMAGE_MAX_BYTES, OutboundMediaError } from '../lib/outbound.js'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 1, 2])
const TEXT_BYTES = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]) // "hello"

/** Fake fs handing back a fixed stat size + bytes, recording call order. */
function fakeFs(calls, { size = 100, bytes = TEXT_BYTES, statThrows } = {}) {
  return {
    stat: async () => {
      calls.push('stat')
      if (statThrows !== undefined) throw statThrows
      return { size }
    },
    readFile: async () => { calls.push('read'); return bytes },
  }
}

/** Fake gateway recording every media call, with optional per-method throws. */
function fakeGateway(calls, throwOn = {}) {
  return {
    async uploadImage(bytes, image) {
      if (throwOn.uploadImage) throw throwOn.uploadImage
      calls.push(['uploadImage', image.mediaType]); return 'img_key_1'
    },
    async uploadFile(bytes, file) {
      if (throwOn.uploadFile) throw throwOn.uploadFile
      calls.push(['uploadFile', file.fileName, file.fileType]); return 'file_key_1'
    },
    async sendImageMessage(chatId, imageKey) {
      if (throwOn.sendImageMessage) throw throwOn.sendImageMessage
      calls.push(['sendImage', chatId, imageKey]); return 'om_img_1'
    },
    async sendFileMessage(chatId, fileKey) {
      if (throwOn.sendFileMessage) throw throwOn.sendFileMessage
      calls.push(['sendFile', chatId, fileKey]); return 'om_file_1'
    },
  }
}

/** Full deps object over shared call-recording state; mirrors index.ts wiring. */
function makeDeps(opts = {}) {
  const {
    size = 100,
    bytes = TEXT_BYTES,
    statThrows,
    gatewayThrows = {},
    readOnly = false,
    gatewayAlive = true,
  } = opts
  // "in" guards: bound/chatId use undefined as a MEANINGFUL value (unbound /
  // no chat yet), so a plain default would swallow the overrides.
  const bound = 'bound' in opts ? opts.bound : 'sess_1'
  const chatId = 'chatId' in opts ? opts.chatId : 'oc_chat_1'
  const calls = []
  const deps = {
    gateway: () => gatewayAlive ? fakeGateway(calls, gatewayThrows) : undefined,
    boundSessionId: () => bound,
    chatId: () => chatId,
    isReadOnlyView: () => readOnly,
    fs: fakeFs(calls, { size, bytes, statThrows }),
  }
  return { calls, deps, tool: buildFeishuSendFileTool(deps) }
}

// ------------------------------------------------------------ registration shape --

test('the tool is named feishu_send_file with a required file_path parameter', () => {
  const { tool } = makeDeps()
  assert.equal(tool.name, FEISHU_SEND_FILE_TOOL_NAME)
  assert.ok(tool.parameters.properties.file_path, 'file_path is declared')
  assert.ok(
    Array.isArray(tool.parameters.required) && tool.parameters.required.includes('file_path'),
    'file_path is the required argument',
  )
  assert.ok(!tool.parameters.required.includes('description'), 'description stays optional')
})

test('the description states the size limits, the image degradation, and the binding requirement', () => {
  const { tool } = makeDeps()
  const description = tool.description
  assert.ok(description.includes('30MB'), 'the 30MB ceiling is stated')
  assert.ok(description.includes('10MB'), 'the 10MB image ceiling is stated')
  assert.ok(/降级|文件卡片/.test(description), 'the >10MB image degradation is stated')
  assert.ok(description.includes('绑定'), 'the bound-session requirement is stated')
})

test('the output schema declares the structured relay value', () => {
  const { tool } = makeDeps()
  const schema = tool.output.schema
  assert.equal(schema.type, 'object')
  assert.ok(schema.properties.ok, 'ok is declared')
  assert.ok(schema.properties.text, 'text is declared')
  assert.ok(schema.properties.channel, 'channel is declared')
  assert.ok(schema.properties.messageId, 'messageId is declared')
  assert.ok(schema.properties.degradedReason, 'degradedReason is declared')
})

// ---------------------------------------------------------------- success paths --

test('a text file goes out upload→send with a structured success result', async () => {
  const { calls, deps, tool } = makeDeps({ bytes: TEXT_BYTES })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, true)
  assert.equal(value.channel, 'file')
  assert.equal(value.messageId, 'om_file_1')
  assert.ok(!('degradedReason' in value), 'genuine files carry no degradation marker')
  assert.ok(value.text.includes('/tmp/report.pdf'), 'the result names the file')
  assert.ok(value.text.includes('oc_chat_1'), 'the result names the target chat')
  assert.deepEqual(calls.filter(c => Array.isArray(c)), [
    ['uploadFile', 'report.pdf', 'pdf'],
    ['sendFile', 'oc_chat_1', 'file_key_1'],
  ])
  // The tool precheck stat + sendMediaFile's own stat, then ONE read.
  assert.deepEqual(calls.filter(c => typeof c === 'string'), ['stat', 'stat', 'read'])
})

test('a small image rides the images channel (uploadImage→sendImageMessage)', async () => {
  const { calls, deps, tool } = makeDeps({ bytes: PNG_BYTES })
  const value = await tool.execute({ file_path: '/tmp/pic.png' }, {})
  assert.equal(value.ok, true)
  assert.equal(value.channel, 'image')
  assert.ok(!('degradedReason' in value))
  assert.deepEqual(calls.filter(c => Array.isArray(c)), [
    ['uploadImage', 'image/png'],
    ['sendImage', 'oc_chat_1', 'img_key_1'],
  ])
})

test('an optional description rides the success text without touching the message', async () => {
  const { tool } = makeDeps()
  const value = await tool.execute({ file_path: '/tmp/report.pdf', description: '季度报表' }, {})
  assert.equal(value.ok, true)
  assert.ok(value.text.includes('季度报表'), 'the description is relayed back')
})

test('an image over 10MB degrades to the file channel with the marker relayed', async () => {
  const { calls, tool } = makeDeps({ bytes: PNG_BYTES, size: OUTBOUND_IMAGE_MAX_BYTES + 1 })
  const value = await tool.execute({ file_path: '/tmp/render' }, {})
  assert.equal(value.ok, true)
  assert.equal(value.channel, 'file')
  assert.equal(value.degradedReason, 'image-over-10mb')
  assert.ok(/降级|文件卡片/.test(value.text), 'the degradation is explained to the agent')
  const gwCalls = calls.filter(c => Array.isArray(c))
  assert.equal(gwCalls[0][0], 'uploadFile', 'uploadFile ran, not uploadImage')
  assert.ok(!gwCalls.some(c => c[0] === 'uploadImage'))
})

// -------------------------------------------------------------------- guards --

test('an unbound session refuses before any fs or gateway work', async () => {
  const { calls, tool } = makeDeps({ bound: undefined })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('绑定'), 'the refusal names the missing binding')
  assert.deepEqual(calls, [], 'nothing touched the fs or the gateway')
})

test('read-only spectating refuses before any fs or gateway work', async () => {
  const { calls, tool } = makeDeps({ readOnly: true })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('只读旁观'), 'the refusal names the spectator mode')
  assert.ok(value.text.includes('/resume'), 'the refusal names the takeover path')
  assert.deepEqual(calls, [], 'nothing touched the fs or the gateway')
})

test('a bound session without a known chat refuses with a readable hint', async () => {
  const { calls, tool } = makeDeps({ chatId: undefined })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('目标'), 'the refusal names the missing target')
  assert.deepEqual(calls, [], 'nothing touched the fs or the gateway')
})

test('a dormant bot refuses before any fs work', async () => {
  const { calls, tool } = makeDeps({ gatewayAlive: false })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('未启动'), 'the refusal names the dormant bot')
  assert.deepEqual(calls, [], 'nothing touched the fs')
})

test('a missing path fails readable at the stat precheck without reading', async () => {
  const statThrows = new Error("ENOENT: no such file or directory, stat '/tmp/gone.pdf'")
  const { calls, tool } = makeDeps({ statThrows })
  const value = await tool.execute({ file_path: '/tmp/gone.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('不存在或不可读'), 'the refusal names the path problem')
  assert.ok(value.text.includes('/tmp/gone.pdf'), 'the refusal names the path')
  assert.deepEqual(calls, ['stat'], 'no read and no gateway call')
})

test('a file over 30MB is refused without reading or uploading', async () => {
  const { calls, tool } = makeDeps({ size: OUTBOUND_FILE_MAX_BYTES + 1 })
  const value = await tool.execute({ file_path: '/tmp/huge.bin' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('30MB'), 'the refusal states the ceiling')
  assert.ok(!calls.includes('read'), 'the file was never read')
  assert.deepEqual(calls.filter(c => Array.isArray(c)), [], 'nothing reached the gateway')
})

// ------------------------------------------------------------- error mapping --

test('the permission code maps to the im:resource guidance', async () => {
  const { tool } = makeDeps({ gatewayThrows: { uploadFile: new FeishuApiError(99991663, '') } })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('im:resource'), 'the guidance names the scope')
  assert.ok(value.text.includes('开放平台'), 'the guidance names where to fix it')
  assert.ok(value.text.includes('发布版本'), 'the guidance names the publish step')
  assert.ok(value.text.includes('99991663'), 'the real Feishu code is kept')
})

test('a permission-shaped message maps to the same guidance even with an unknown code', async () => {
  const { tool } = makeDeps({ gatewayThrows: { uploadFile: new FeishuApiError(230001, 'Permission Denied') } })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('im:resource'), 'the message text classifies the failure')
})

test('a non-permission Feishu error keeps its code without the permission guidance', async () => {
  const { tool } = makeDeps({ gatewayThrows: { uploadFile: new FeishuApiError(234006, 'file too large') } })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('234006'), 'the code survives for diagnosis')
  assert.ok(!value.text.includes('im:resource'), 'no permission guidance for other failures')
})

test('a FeishuApiError at the send stage maps to the same readable guidance', async () => {
  // Upload succeeded; the msg send (uploadFile→sendFileMessage) is what threw.
  const { calls, tool } = makeDeps({ gatewayThrows: { sendFileMessage: new FeishuApiError(99991663, '') } })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('im:resource'), 'the guidance names the scope')
  assert.ok(value.text.includes('开放平台'), 'the guidance names where to fix it')
  assert.ok(value.text.includes('发布版本'), 'the guidance names the publish step')
  assert.ok(value.text.includes('99991663'), 'the real Feishu code is kept')
  assert.deepEqual(
    calls.filter(c => Array.isArray(c)),
    [['uploadFile', 'report.pdf', 'pdf']],
    'the upload completed before the send stage failed',
  )
})

test('a plain gateway failure returns a readable result instead of throwing', async () => {
  const { tool } = makeDeps({ gatewayThrows: { uploadFile: new Error('socket hang up') } })
  const value = await tool.execute({ file_path: '/tmp/report.pdf' }, {})
  assert.equal(value.ok, false)
  assert.ok(value.text.includes('socket hang up'), 'the raw reason is relayed')
})

// ------------------------------------------------------------ mapping helpers --

test('isPermissionDenied/describeSendFailure classify FeishuApiError shapes', () => {
  assert.equal(isPermissionDenied(new FeishuApiError(99991663, '')), true, 'the known permission code')
  assert.equal(isPermissionDenied(new FeishuApiError(99991663, 'no scope')), true)
  assert.equal(isPermissionDenied(new FeishuApiError(99991679, '权限不足')), true, 'message-classified')
  assert.equal(isPermissionDenied(new FeishuApiError(234006, 'file too large')), false)
  assert.equal(isPermissionDenied(new OutboundMediaError('file-too-large', 'big')), false)
  assert.equal(isPermissionDenied(new Error('x')), false)
  const text = describeSendFailure(new OutboundMediaError('file-too-large', 'big'))
  assert.ok(text.includes('30MB'), 'the local size gate gets its own copy')
  assert.ok(!text.includes('im:resource'), 'no permission guidance for the local gate')
})
