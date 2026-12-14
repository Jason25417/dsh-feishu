import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseReceiveEvent } from '../lib/inbound.js'

function payload(overrides = {}) {
  return {
    sender: { sender_id: { open_id: 'ou_op' }, sender_type: 'user' },
    message: {
      message_id: 'om_1',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: ' hello ' }),
      ...overrides,
    },
  }
}

test('parses a p2p text message', () => {
  const message = parseReceiveEvent(payload())
  assert.equal(message.openId, 'ou_op')
  assert.equal(message.chatId, 'oc_1')
  assert.equal(message.chatType, 'p2p')
  assert.equal(message.messageId, 'om_1')
  // Text is trimmed at parse (mention stripping requires it anyway); the
  // prompt channel always sent trimmed text, so p2p semantics are unchanged.
  assert.equal(message.text, 'hello')
})

test('non-text messages parse with text undefined', () => {
  const message = parseReceiveEvent(payload({ message_type: 'image', content: '{}' }))
  assert.equal(message.messageType, 'image')
  assert.equal(message.text, undefined)
})

test('image messages parse their image_key', () => {
  const message = parseReceiveEvent(payload({
    message_type: 'image',
    content: JSON.stringify({ image_key: 'img_v2_abc' }),
  }))
  assert.equal(message.imageKey, 'img_v2_abc')
  assert.equal(message.text, undefined)
})

test('image messages without a usable key degrade to undefined', () => {
  assert.equal(parseReceiveEvent(payload({ message_type: 'image', content: '{}' })).imageKey, undefined)
  assert.equal(parseReceiveEvent(payload({ message_type: 'image', content: 'not-json' })).imageKey, undefined)
})

test('file messages parse their file_key and file_name', () => {
  const message = parseReceiveEvent(payload({
    message_type: 'file',
    content: JSON.stringify({ file_key: '75235e0c-4f92-430a-a99b-8446610223cg', file_name: 'test.txt' }),
  }))
  assert.equal(message.fileKey, '75235e0c-4f92-430a-a99b-8446610223cg')
  assert.equal(message.fileName, 'test.txt')
  assert.equal(message.isFolder, false)
  assert.equal(message.text, undefined)
})

test('folder messages are flagged and never surface a downloadable key', () => {
  // Official message-content doc: a folder carries its own msg_type with the
  // file envelope (file_name literally "folder") and its key cannot be
  // downloaded via API — the bot layer must decline it, not download it.
  const message = parseReceiveEvent(payload({
    message_type: 'folder',
    content: JSON.stringify({ file_key: '75235e0c-4f92-430a-a99b-8446610223cg', file_name: 'folder' }),
  }))
  assert.equal(message.messageType, 'folder')
  assert.equal(message.isFolder, true)
  assert.equal(message.fileName, 'folder')
  assert.equal(message.fileKey, undefined)
})

test('a file whose name is the folder signature is flagged as a folder too', () => {
  const message = parseReceiveEvent(payload({
    message_type: 'file',
    content: JSON.stringify({ file_key: '75235e0c-4f92-430a-a99b-8446610223cg', file_name: 'folder' }),
  }))
  assert.equal(message.isFolder, true)
  assert.equal(message.fileKey, undefined)
  assert.equal(message.fileName, 'folder')
})

test('file messages without a usable key degrade to undefined', () => {
  const missing = parseReceiveEvent(payload({
    message_type: 'file',
    content: JSON.stringify({ file_name: 'test.txt' }),
  }))
  assert.equal(missing.fileKey, undefined)
  assert.equal(parseReceiveEvent(payload({ message_type: 'file', content: '{}' })).fileKey, undefined)
  assert.equal(parseReceiveEvent(payload({ message_type: 'file', content: '{}' })).fileName, undefined)
})

test('file messages with malformed content degrade to unsupported', () => {
  const message = parseReceiveEvent(payload({ message_type: 'file', content: 'not-json' }))
  assert.equal(message.fileKey, undefined)
  assert.equal(message.fileName, undefined)
  assert.equal(message.isFolder, false)
})

test('audio and media still parse as unsupported', () => {
  const audio = parseReceiveEvent(payload({
    message_type: 'audio',
    content: JSON.stringify({ file_key: '75235e0c-4f92-430a-a99b-8446610223cg', duration: 2000 }),
  }))
  assert.equal(audio.messageType, 'audio')
  assert.equal(audio.fileKey, undefined)
  assert.equal(audio.fileName, undefined)
  assert.equal(audio.isFolder, false)
  assert.equal(audio.text, undefined)
  const media = parseReceiveEvent(payload({
    message_type: 'media',
    content: JSON.stringify({ file_key: '75235e0c-4f92-430a-a99b-8446610223cg', image_key: 'img_v2_abc', duration: 2000 }),
  }))
  assert.equal(media.messageType, 'media')
  assert.equal(media.fileKey, undefined)
  assert.equal(media.imageKey, undefined)
  assert.equal(media.isFolder, false)
})

test('group text strips mention placeholders and collects mention ids', () => {
  const message = parseReceiveEvent(payload({
    chat_type: 'group',
    content: JSON.stringify({ text: '@_user_1 帮我跑一下测试' }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'dsh' },
      { key: '@_user_2', id: { open_id: 'ou_peer' }, name: 'peer' },
    ],
  }))
  assert.equal(message.text, '帮我跑一下测试')
  assert.deepEqual(message.mentions.map(m => m.openId), ['ou_bot', 'ou_peer'])
})

test('group mention ids arrive as bare strings too (older payloads)', () => {
  const message = parseReceiveEvent(payload({
    chat_type: 'group',
    content: JSON.stringify({ text: '@_user_1 hi' }),
    mentions: [{ key: '@_user_1', id: 'ou_bot' }],
  }))
  assert.deepEqual(message.mentions.map(m => m.openId), ['ou_bot'])
  assert.equal(message.text, 'hi')
})

test('p2p messages carry no mentions', () => {
  const message = parseReceiveEvent(payload())
  assert.deepEqual(message.mentions, [])
})

test('malformed JSON content degrades to the raw string', () => {
  const message = parseReceiveEvent(payload({ content: 'plain' }))
  assert.equal(message.text, 'plain')
})

test('missing sender/chat/message-id yields undefined', () => {
  assert.equal(parseReceiveEvent(null), undefined)
  assert.equal(parseReceiveEvent({}), undefined)
  assert.equal(parseReceiveEvent(payload({ chat_id: '' })), undefined)
  assert.equal(
    parseReceiveEvent({ sender: { sender_id: {} }, message: { message_id: 'om_1', chat_id: 'oc_1' } }),
    undefined,
  )
})
