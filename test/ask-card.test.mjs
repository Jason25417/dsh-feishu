import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ASK_SUBMIT_ACTION,
  buildAskAnsweredCard,
  buildAskCard,
  buildAskDismissedCard,
  buildAskMutedNotice,
  buildAskTimeoutReminderCard,
  parseAskAction,
  parseAskFormValue,
  parseAskMuteAction,
} from '../lib/ask-card.js'

const questions = () => [
  { id: 'q1', question: 'Which fruit?', header: 'Fruit', options: [{ label: 'apple', description: 'red' }, { label: 'banana' }] },
  { id: 'q2', question: 'Anything to add?', header: 'Notes' },
  { id: 'q3', question: 'Pick tools', header: 'Tools', multiSelect: true, options: [{ label: 'bash' }, { label: 'read' }] },
]

function triggerPayload(overrides = {}) {
  return {
    operator: { open_id: 'ou_op' },
    context: { open_chat_id: 'oc_x' },
    action: { tag: 'button', name: 'dsh_feishu_ask_submit_id-123', value: { action: ASK_SUBMIT_ACTION, question_id: 'id-123' }, form_value: {} },
    ...overrides,
  }
}

test('parseAskAction recognizes our submit via the button value marker', () => {
  const parsed = parseAskAction(triggerPayload({
    action: { tag: 'button', name: 'dsh_feishu_ask_submit_id-123', value: { action: ASK_SUBMIT_ACTION, question_id: 'id-123' }, form_value: { q_0: 'apple' } },
  }))
  assert.deepEqual(parsed, { questionId: 'id-123', formValue: { q_0: 'apple' } })
})

test('parseAskAction falls back to the button name when value is stripped', () => {
  const action = { tag: 'button', name: 'dsh_feishu_ask_submit_id-456', form_value: { q_0: 'x' } } // no value
  const parsed = parseAskAction(triggerPayload({ action }))
  assert.deepEqual(parsed, { questionId: 'id-456', formValue: { q_0: 'x' } })
})

test('parseAskAction ignores foreign actions and malformed payloads', () => {
  assert.equal(parseAskAction({ action: { tag: 'button', value: { action: 'something_else' } } }), undefined)
  assert.equal(parseAskAction({ action: { tag: 'button', name: 'other_prefix_1' } }), undefined)
  assert.equal(parseAskAction(null), undefined)
  assert.equal(parseAskAction('nope'), undefined)
  assert.equal(parseAskAction({}), undefined)
})

test('parseAskFormValue maps selects, custom text and multi-selects; blanks land in missing', () => {
  const result = parseAskFormValue(questions(), {
    q_0: 'apple',
    q_1: 'make it spicy',
    q_2: ['bash', 'read'],
  })
  assert.equal(result.kind, 'answers')
  assert.deepEqual(result.answers, [
    { id: 'q1', selected: ['apple'] },
    { id: 'q2', selected: [], custom: 'make it spicy' },
    { id: 'q3', selected: ['bash', 'read'] },
  ])

  const partial = parseAskFormValue(questions(), { q_0: 'banana' })
  assert.equal(partial.kind, 'missing')
  assert.deepEqual(partial.missing, ['Notes', 'Tools'])
})

test('buildAskCard: form container, per-question controls, submit button carries value (200340 guard)', () => {
  const card = buildAskCard(questions(), 'id-9')
  assert.equal(card.schema, '2.0')
  assert.equal(card.header.template, 'blue')
  const form = card.body.elements[0]
  assert.equal(form.tag, 'form')
  const submit = form.elements.at(-1)
  assert.equal(submit.tag, 'button')
  assert.equal(submit.form_action_type, 'submit')
  assert.deepEqual(submit.value, { action: ASK_SUBMIT_ACTION, question_id: 'id-9' })
  assert.equal(submit.name, 'dsh_feishu_ask_submit_id-9')
  // Controls: select for options, input for free text, multi-select flagged.
  const controls = form.elements.filter(e => e.tag === 'select_static' || e.tag === 'input' || e.tag === 'multi_select_static')
  assert.deepEqual(controls.map(c => [c.tag, c.name]), [['select_static', 'q_0'], ['input', 'q_1'], ['multi_select_static', 'q_2']])
  // No note elements anywhere (schema V2 rejects them).
  assert.equal(JSON.stringify(card).includes('"tag":"note"'), false)
})

test('terminal cards: answered green with answers, dismissed grey with a reason', () => {
  const answered = buildAskAnsweredCard(questions(), [{ id: 'q1', selected: ['apple'] }])
  assert.equal(answered.header.template, 'green')
  const body = JSON.stringify(answered)
  assert.ok(body.includes('apple'))

  const elsewhere = buildAskDismissedCard(questions(), 'elsewhere', 'dsh-tui')
  assert.equal(elsewhere.header.template, 'grey')
  assert.ok(JSON.stringify(elsewhere).includes('dsh-tui'))

  const cancelled = buildAskDismissedCard(questions(), 'cancelled', '')
  assert.ok(JSON.stringify(cancelled).includes('取消'))
})

test('buildAskCard subtitle: sourceLabel renders as dsh · 会话 <label> · 共 N 个问题', () => {
  const card = buildAskCard(questions(), 'id-10', 'a1b2c3d4·dsh-feishu')
  assert.equal(card.header.subtitle.content, 'dsh · 会话 a1b2c3d4·dsh-feishu · 共 3 个问题')
  // Unbound prefix arrives pre-composed in the label — the card renders it verbatim.
  const unbound = buildAskCard(questions(), 'id-13', '未绑定 · ffff0000·repo')
  assert.equal(unbound.header.subtitle.content, 'dsh · 会话 未绑定 · ffff0000·repo · 共 3 个问题')
})

test('buildAskCard subtitle: no (or empty) sourceLabel keeps the legacy copy byte-identical', () => {
  const omitted = buildAskCard(questions(), 'id-11')
  assert.equal(omitted.header.subtitle.content, 'dsh · 共 3 个问题')
  const empty = buildAskCard(questions(), 'id-12', '')
  assert.equal(empty.header.subtitle.content, 'dsh · 共 3 个问题')
})

// ------------------------------------------------------------ mute controls --

test('buildAskCard carries the 🔕 mute side button (outside the form, value + name both name the question)', () => {
  const card = buildAskCard(questions(), 'id-77')
  const mute = card.body.elements.filter(e => e.tag === 'button')
  assert.equal(mute.length, 1, 'exactly one non-form sibling button')
  assert.deepEqual(mute[0].value, { action: 'dsh_feishu_ask_mute', question_id: 'id-77' })
  assert.equal(mute[0].name, 'dsh_feishu_ask_mute_id-77')
  assert.match(mute[0].text.content, /屏蔽此会话/)
  // The form is still elements[0] and submittable — the mute button must not
  // disturb the form contract the submit tests above pin.
  assert.equal(card.body.elements[0].tag, 'form')
})

test('parseAskMuteAction recognizes the value marker, falls back to the name prefix', () => {
  const byValue = parseAskMuteAction({
    operator: { open_id: 'ou_op' },
    action: { tag: 'button', name: 'dsh_feishu_ask_mute_id-1', value: { action: 'dsh_feishu_ask_mute', question_id: 'id-1' } },
  })
  assert.deepEqual(byValue, { questionId: 'id-1' })

  const byName = parseAskMuteAction({
    action: { tag: 'button', name: 'dsh_feishu_ask_mute_id-2' }, // no value
  })
  assert.deepEqual(byName, { questionId: 'id-2' })

  // Foreign markers, the submit marker, and malformed payloads never match.
  assert.equal(parseAskMuteAction({ action: { value: { action: ASK_SUBMIT_ACTION, question_id: 'x' } } }), undefined)
  assert.equal(parseAskMuteAction({ action: { value: { action: 'something_else' } } }), undefined)
  assert.equal(parseAskMuteAction({ action: { name: 'other_prefix_1' } }), undefined)
  assert.equal(parseAskMuteAction({ action: { value: { action: 'dsh_feishu_ask_mute', question_id: '' } } }), undefined)
  assert.equal(parseAskMuteAction(null), undefined)
  assert.equal(parseAskMuteAction('nope'), undefined)
  assert.equal(parseAskMuteAction({}), undefined)
})

test('parseAskAction and parseAskMuteAction stay mutually exclusive', () => {
  const mutePayload = { action: { value: { action: 'dsh_feishu_ask_mute', question_id: 'id-9' } } }
  const submitPayload = { action: { value: { action: ASK_SUBMIT_ACTION, question_id: 'id-9' }, form_value: {} } }
  assert.equal(parseAskAction(mutePayload), undefined)
  assert.equal(parseAskMuteAction(submitPayload), undefined)
})

test('issue #26 ③ buildAskTimeoutReminderCard: orange nag with a live, submittable form', () => {
  const card = buildAskTimeoutReminderCard(questions(), 'id-55', 30, '未绑定 · a1b2c3d4·repo')
  assert.equal(card.schema, '2.0')
  assert.equal(card.header.template, 'orange')
  assert.match(card.header.title.content, /仍未回答/)
  // Sub-minute waits render in seconds; the label names the asking session.
  const text = JSON.stringify(card)
  assert.match(text, /30 秒/)
  assert.match(text, /未绑定 · a1b2c3d4·repo/)
  // The form is intact and carries the SAME question id — submitting the nag
  // answers the original ask, not a phantom one.
  const form = card.body.elements.find(e => e.tag === 'form')
  assert.ok(form, 'reminder carries a form')
  const submit = form.elements.at(-1)
  assert.equal(submit.form_action_type, 'submit')
  assert.deepEqual(submit.value, { action: ASK_SUBMIT_ACTION, question_id: 'id-55' })
  assert.equal(card.body.elements.filter(e => e.tag === 'button').length, 0, 'no side buttons on the nag')
})

test('issue #26 ③ buildAskTimeoutReminderCard: minute-scale waits render in minutes', () => {
  const card = buildAskTimeoutReminderCard(questions(), 'id-56', 300)
  assert.match(JSON.stringify(card), /5 分钟/)
  assert.doesNotMatch(JSON.stringify(card), /300 秒/)
})

test('buildAskMutedNotice: grey terminal header, notice line, form intact and submittable', () => {
  const card = buildAskMutedNotice(questions(), 'id-42', 'a1b2c3d4·repo')
  assert.equal(card.schema, '2.0')
  assert.equal(card.header.template, 'grey')
  assert.match(card.header.title.content, /已屏蔽此会话/)
  const notice = card.body.elements[0]
  assert.equal(notice.tag, 'markdown')
  assert.match(notice.content, /\/unmute/)
  const form = card.body.elements.find(e => e.tag === 'form')
  assert.equal(form.name, 'dsh_feishu_ask_form')
  const submit = form.elements.at(-1)
  assert.equal(submit.form_action_type, 'submit')
  assert.deepEqual(submit.value, { action: ASK_SUBMIT_ACTION, question_id: 'id-42' })
  assert.equal(card.body.elements.filter(e => e.tag === 'button').length, 0, 'no mute button on the muted card')
})
