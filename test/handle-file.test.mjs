/**
 * T3: file inbound capability — the handleFile guard chain (a step-by-step
 * mirror of the handleImage guards), the process() file/folder routing, the
 * group-file exception in groupGate, the folder decline, and the success-path
 * FileBlock injection. Gateway seam fakes LarkGateway; the attachment seam
 * fakes dsh-attachment's saveFile.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FeishuBot } from '../lib/bot.js'
import { buildAnswerUndeliveredCard, ForeignAskRegistry } from '../lib/foreign-ask.js'

const tick = (ms = 8) => new Promise(resolve => setTimeout(resolve, ms))

/** One inbound file/folder message in the parsed InboundMessage shape. */
const fileMsg = (opts = {}) => ({
  openId: 'ou_op', chatId: 'oc_chat', chatType: 'p2p', messageId: 'om_file',
  messageType: 'file', text: undefined, imageKey: undefined,
  fileKey: 'file_k', fileName: 'report.pdf', isFolder: false, mentions: [],
  ...opts,
})

function recordGateway() {
  const rec = { cards: [], texts: [], reactions: [], downloads: [] }
  return {
    rec,
    gateway: {
      async start() {}, close() {},
      async sendCard(_chatId, card) { rec.cards.push(card); return 'om_1' },
      async patchCard() { return true },
      async sendText(_chatId, text) { rec.texts.push(text); return 'om_text_1' },
      async react(_messageId, emoji) { rec.reactions.push(emoji) },
      async downloadImage() {},
      async downloadFile(_messageId, fileKey) { rec.downloads.push(fileKey); return new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
      async fetchBotOpenId() {},
    },
  }
}

function makeBot({ state = {}, bindId = 's1', lark, attachments } = {}) {
  const storeState = { lastChatId: 'oc_chat', askSilent: false, mutedSessions: [], boundSessionId: bindId, ...state }
  const bot = new FeishuBot({
    ctx: {
      logger: { info() {}, warn() {}, error() {} },
      get: key => key === 'attachments' ? attachments : undefined,
      on() { return () => true },
    },
    config: { statusIntervalMs: 60000, bodySegmentChars: 3500, askRace: true, askRouterTakeover: true },
    lark: lark,
    binder: {
      getSessionId: () => bindId,
      isReadOnlyView: () => false,
      dispose: async () => {},
      getAgent: () => undefined,
    },
    store: { ready: async () => {}, get: () => storeState, async update(patch) { Object.assign(storeState, patch) } },
    allowlist: new Set(['ou_op']),
    now: () => 1000,
  })
  return { bot, storeState }
}

/** A bound idle agent that records followups/steers. */
function liveAgent(bot, { status = 'idle' } = {}) {
  const calls = { followups: [], steers: [] }
  bot.binder.getAgent = () => ({
    status,
    followup(message) { calls.followups.push(message) },
    steer(message) { calls.steers.push(message) },
    session: { id: 's1' },
  })
  return calls
}

// ------------------------------------------------------- guard chain (mirror) --

test('handleFile: read-only viewer is refused before any download', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway })
  bot.binder.isReadOnlyView = () => true
  await bot.handleFile(fileMsg())
  assert.deepEqual(rec.downloads, [], 'no download attempted')
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /只读旁观/)
  assert.match(JSON.stringify(rec.cards[0]), /文件无法注入/)
})

test('handleFile: a file message without a usable key declines before the attachment seam', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway })
  await bot.handleFile(fileMsg({ fileKey: undefined }))
  assert.deepEqual(rec.downloads, [], 'no download attempted')
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /缺少可下载的资源/)
})

test('handleFile: a profile without the attachment service declines before download', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway, attachments: undefined })
  await bot.handleFile(fileMsg())
  assert.deepEqual(rec.downloads, [], 'no download attempted')
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /没有附件服务/)
})

test('handleFile: a failed download answers the friendly oversize-or-retry line (R4)', async () => {
  const { rec, gateway } = recordGateway()
  gateway.downloadFile = async () => undefined
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  await bot.handleFile(fileMsg())
  assert.equal(rec.cards.length, 1)
  const text = JSON.stringify(rec.cards[0])
  assert.match(text, /文件过大或无法下载/)
  assert.match(text, /压缩后重试/)
})

test('handleFile: an empty download is treated as a failure too', async () => {
  const { rec, gateway } = recordGateway()
  gateway.downloadFile = async () => new Uint8Array(0)
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  await bot.handleFile(fileMsg())
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /文件过大或无法下载/)
})

test('handleFile: a saveFile rejection reports the commit failure with the reason', async () => {
  const { rec, gateway } = recordGateway()
  const attachments = { async saveFile() { throw new Error('boom') } }
  const { bot } = makeBot({ lark: gateway, attachments })
  await bot.handleFile(fileMsg())
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /文件入库失败/)
  assert.match(JSON.stringify(rec.cards[0]), /boom/)
})

test('handleFile: unbound refusal names the resume path and never reacts', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  // binder.getAgent stays undefined and bind is absent → ensureBoundAgent refuses.
  await bot.handleFile(fileMsg())
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /尚未绑定会话/)
  assert.match(JSON.stringify(rec.cards[0]), /\/resume/)
  assert.deepEqual(rec.reactions, [], 'no seen reaction on the refused path')
})

// ------------------------------------------------------------------ success path --

test('handleFile: success commits saveFile, injects a FileBlock via followup and reacts seen', async () => {
  const { rec, gateway } = recordGateway()
  const saved = []
  const attachments = {
    async saveFile(input) { saved.push(input); return { attachmentId: 'att_1', name: 'report.pdf', bytes: 4 } },
  }
  const { bot } = makeBot({ lark: gateway, attachments })
  const calls = liveAgent(bot)
  await bot.handleFile(fileMsg())
  assert.deepEqual(rec.downloads, ['file_k'])
  assert.equal(saved.length, 1)
  assert.equal(saved[0].name, 'report.pdf')
  assert.equal(saved[0].data.length, 4)
  assert.equal(calls.followups.length, 1, 'idle session opens the next turn')
  const block = calls.followups[0].content[0]
  assert.equal(block.type, 'file')
  assert.deepEqual(block.attachment, { attachmentId: 'att_1', name: 'report.pdf', bytes: 4 })
  assert.deepEqual(rec.reactions, ['EYES'], 'seen reaction on the delivered file')
  assert.equal(rec.cards.length, 0, 'no error card on the success path')
})

test('handleFile: a running session is steered, not followuped', async () => {
  const { rec, gateway } = recordGateway()
  const attachments = {
    async saveFile() { return { attachmentId: 'att_1', name: 'report.pdf', bytes: 4 } },
  }
  const { bot } = makeBot({ lark: gateway, attachments })
  const calls = liveAgent(bot, { status: 'running' })
  await bot.handleFile(fileMsg())
  assert.equal(calls.steers.length, 1)
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.steers[0].content[0].type, 'file')
  assert.deepEqual(rec.reactions, ['EYES'])
})

test('handleFile: a file without a parsed name still commits under a fallback name', async () => {
  const { gateway } = recordGateway()
  const saved = []
  const attachments = {
    async saveFile(input) { saved.push(input); return { attachmentId: 'att_2', name: 'feishu-file', bytes: 4 } },
  }
  const { bot } = makeBot({ lark: gateway, attachments })
  liveAgent(bot)
  await bot.handleFile(fileMsg({ fileName: undefined }))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].name, 'feishu-file')
})

// ------------------------------------------------------- folder decline --

test('handleFile: a p2p folder is declined with a friendly line and never downloaded', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  await bot.handleFile(fileMsg({ messageType: 'folder', isFolder: true, fileKey: undefined, fileName: 'folder' }))
  assert.deepEqual(rec.downloads, [], 'folder key is never fetched')
  assert.equal(rec.cards.length, 1)
  assert.match(JSON.stringify(rec.cards[0]), /文件夹不支持下载/)
})

test('handleFile: a folder in a group stays silent (unsupported-type policy)', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  await bot.handleFile(fileMsg({
    chatType: 'group', mentions: [{ openId: 'ou_bot' }],
    messageType: 'folder', isFolder: true, fileKey: undefined, fileName: 'folder',
  }))
  assert.deepEqual(rec.downloads, [])
  assert.equal(rec.cards.length, 0, 'group folder is silent')
})

// ------------------------------------------------------------- process routing --

test('process: a p2p file routes into the file chain (download → saveFile → inject → react)', async () => {
  const { rec, gateway } = recordGateway()
  const saved = []
  const attachments = {
    async saveFile(input) { saved.push(input); return { attachmentId: 'att_1', name: 'report.pdf', bytes: 4 } },
  }
  const { bot } = makeBot({ lark: gateway, attachments })
  const calls = liveAgent(bot)
  await bot.process(fileMsg())
  await tick()
  assert.deepEqual(rec.downloads, ['file_k'])
  assert.equal(saved.length, 1)
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.followups[0].content[0].type, 'file')
  assert.deepEqual(rec.reactions, ['EYES'])
})

test('process: p2p audio and media keep the unsupported-type reply with no download', async () => {
  for (const messageType of ['audio', 'media']) {
    const { rec, gateway } = recordGateway()
    const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
    await bot.process(fileMsg({ messageType, fileKey: undefined, fileName: undefined }))
    await tick()
    assert.deepEqual(rec.downloads, [], `${messageType} is never downloaded`)
    assert.equal(rec.cards.length, 1, `${messageType} earns the p2p pointer`)
    assert.match(JSON.stringify(rec.cards[0]), /目前仅支持文本和图片消息/)
  }
})

// ------------------------------------------------------------ group gate exception --

test('process: a group file on the current dispatch surface is injected (group-file exception)', async () => {
  const { rec, gateway } = recordGateway()
  const saved = []
  const attachments = {
    async saveFile(input) { saved.push(input); return { attachmentId: 'att_1', name: 'doc.txt', bytes: 4 } },
  }
  const { bot } = makeBot({ lark: gateway, attachments })
  const calls = liveAgent(bot)
  // No mentions at all: the file exception requires THIS chat to be the
  // dispatch surface (lastChatId === chatId) and a bound session.
  await bot.process(fileMsg({ chatType: 'group', messageId: 'om_gfile' }))
  await tick()
  assert.deepEqual(rec.downloads, ['file_k'], 'group file passed the gate')
  assert.equal(saved.length, 1)
  assert.equal(calls.followups.length, 1)
  assert.deepEqual(rec.reactions, ['EYES'])
})

test('process: a group file on a foreign chat stays silent (never the dispatch surface)', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  const calls = liveAgent(bot)
  await bot.process(fileMsg({ chatType: 'group', chatId: 'oc_other', mentions: [] }))
  await tick()
  assert.deepEqual(rec.downloads, [], 'gate dropped the group file')
  assert.equal(calls.followups.length, 0)
  assert.equal(rec.cards.length, 0)
})

test('process: a group folder is silent even when it rides a bot mention', async () => {
  const { rec, gateway } = recordGateway()
  const { bot } = makeBot({ lark: gateway, attachments: { async saveFile() {} } })
  // botOpenId is unresolvable in the fixture → any mention passes the gate;
  // handleFile must still silence the folder in a group.
  await bot.process(fileMsg({
    chatType: 'group', messageType: 'folder', isFolder: true, fileKey: undefined,
    fileName: 'folder', mentions: [{ openId: 'ou_anyone' }],
  }))
  await tick()
  assert.deepEqual(rec.downloads, [])
  assert.equal(rec.cards.length, 0)
})

// ------------------------------------------------- foreign-ask receipt (file) --

test('bot: a file while a foreign ask is pending is injected + gets a file undelivered receipt', async () => {
  // Card-level check first: the file wording is distinct from prompt/image.
  const registry = new ForeignAskRegistry(() => 1000)
  const { ask } = registry.observe({
    questions: [{ id: 'q1', question: '选择方案?', header: '方案', options: [{ label: 'A' }] }],
    agent: { session: { id: 'foreign-9999' } },
  }, 'foreign-·repo')
  const card = buildAnswerUndeliveredCard([ask], 'file')
  const text = JSON.stringify(card)
  assert.match(text, /文件已注入当前会话/)
  assert.doesNotMatch(text, /图片已注入当前会话/)
  assert.doesNotMatch(text, /消息已投递到当前会话/)

  // Bot-level: a delivered file while an ask is pending emits that receipt.
  const { rec, gateway } = recordGateway()
  const attachments = {
    async saveFile() { return { attachmentId: 'att_1', name: 'report.pdf', bytes: 4 } },
  }
  const { bot } = makeBot({ lark: gateway, attachments })
  const calls = liveAgent(bot)
  const receipt = []
  bot.notifyUndelivered = async reason => { receipt.push(reason) }
  await bot.handleFile(fileMsg())
  await tick()
  assert.equal(calls.followups.length, 1, 'file was injected')
  assert.deepEqual(receipt, ['file'], 'the file receipt reason rides through')
  assert.equal(rec.cards.length, 0)
})
