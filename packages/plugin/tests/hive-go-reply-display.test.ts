import { describe, expect, it } from 'vitest'
import { goAcpHistory, goCodexHistory, goCodexThreadHistory, goTextItem, goUserReplyText } from '../src/hive/history.js'

const wrap = (body: string) => '<send_user_message_question_reply>\n' + body + '\n</send_user_message_question_reply>'
const fields = (answer: string, index = 0) => ({
  questionItemId: JSON.stringify(['request_user_input_async', 'call_example', index]),
  question: 'Synthetic question ' + index,
  answer,
})
const reply = (answer: string) => wrap(JSON.stringify([fields(answer)]))
const content = (text: string) => [{ type: 'text', text: text.slice(0, 11) }, { type: 'text', text: text.slice(11) }]
const thread = (items: unknown[]) => goCodexThreadHistory({ id: 't', cwd: '/work', turns: [{ id: 'turn', items }] }, 't')

describe('Go desktop question replies', () => {
  it('preserves complete questions and answers across the direct and paged Codex readers', () => {
    const second = { ...fields(' second\nline  ', 1), question: ' 多行\n问题 ' }
    const text = '\r\n' + wrap(JSON.stringify([fields('选项甲'), second])) + ' \n'
    const expected = '问　Synthetic question 0\n答　选项甲\n\n问　 多行\n问题 \n答　 second\nline  '
    const user = { type: 'userMessage', id: 'user', input: content(text) }
    const projected = goTextItem(user)
    expect(projected.text).toBe(expected)
    for (const item of [user, projected, { type: 'userMessage', id: 'user', text }]) {
      const history = thread([item])
      expect(history.events[1]).toMatchObject({ type: 'user.message', id: 'user', text: expected })
      expect(history.title).toBe('问 Synthetic question 0')
      expect(JSON.stringify(history)).not.toMatch(/question_reply|questionItemId|call_example/)
    }
    expect(user.input).toEqual(content(text))
  })

  it('decodes only the user side on native fallback pages and preserves assistant text', () => {
    const text = reply('我的答案')
    const message = { id: 'msg', content: content(text) }
    const records = [
      { type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: message } },
      { type: 'event', event: { type: 'assistant/message', seq: 2, time: 2, data: { message } } },
    ]
    const codex = goCodexHistory({ header: { id: 'codex:t', cwd: '/work' }, records, nextTurn: 1, cursor: 2, hasMore: false }, 't')
    const acp = goAcpHistory({ events: records, running: false, hasMore: false }, '/work')
    for (const history of [codex, acp]) {
      expect(history.events[0]).toMatchObject({ type: 'user.message', text: '问　Synthetic question 0\n答　我的答案' })
      expect(history.events[1]).toMatchObject({ type: 'assistant.message', blocks: [{ type: 'text', text }] })
    }
    expect(goTextItem({ type: 'agentMessage', text }).text).toBe(text)
  })

  it('preserves each available field even for partial replies without exposing control data', () => {
    const text = wrap(JSON.stringify([
      { answer: ' 只回答\n第二行' }, { question: '只有问题 ' }, { question: '请确认', answer: '是' },
      { ...fields('答复'), question: '' }, { ...fields(''), answer: ['hidden'] }, { questionItemId: 'hidden' },
    ]))
    expect(goUserReplyText(text)).toBe(
      '答　 只回答\n第二行\n\n问　只有问题 \n\n问　请确认\n答　是\n\n答　答复\n\n问　Synthetic question 0\n\n已回复提问')
  })

  it('retains a long exchange in full even across the replay boundary', () => {
    const question = 'question\n'.repeat(52000)
    const answer = 'answer\n'.repeat(52000)
    const item = goTextItem({ type: 'userMessage', text: wrap(JSON.stringify([{ question, answer }])) })
    const history = goCodexThreadHistory({ id: 't', cwd: '/work', turns: [{ items: [item] }] }, 't', '/work', undefined, true)
    const messages = [...history.earlierEvents!, ...history.events].filter(e => e.type === 'user.message')
    expect(history.hasEarlier).toBe(true)
    expect(messages.map(e => e.text).join('')).toBe('问　' + question + '\n答　' + answer)
  })

  it('hides malformed standalone control data without revealing its payload', () => {
    const valid = fields('sensitive')
    for (const body of [
      '', 'not-json', 'null', '[]', '{}', '[null]', JSON.stringify(valid),
      JSON.stringify([{ questionItemId: 'private' }]), JSON.stringify([{ question: null, answer: ['invalid'] }]),
      JSON.stringify([valid]).slice(0, -1),
    ]) {
      const text = wrap(body)
      expect(goUserReplyText(text)).toBe('已回复提问')
      expect(thread([{ type: 'userMessage', text }]).events[1]?.text).toBe('已回复提问')
    }
  })

  it('does not modify ordinary messages, quotations or source examples', () => {
    const literal = reply('quoted')
    for (const text of [
      'ordinary words', JSON.stringify([fields('hello')]), 'example ' + literal, literal + '\nexplanation',
      literal.slice(0, -1), literal + '\ncompare with\n' + literal,
      '> ' + literal.replaceAll('\n', '\n> '), '~~~xml\n' + literal + '\n~~~',
      '\x60\x60\x60\n' + literal + '\n\x60\x60\x60', '    ' + literal.replaceAll('\n', '\n    '),
    ]) {
      expect(goUserReplyText(text)).toBe(text)
      expect(goTextItem({ type: 'userMessage', text }).text).toBe(text)
    }
  })

  it('never decodes an answer twice when the literal answer is itself an envelope', () => {
    const literal = reply('keep the full example')
    const user = { type: 'userMessage', content: content(reply(literal)) }
    for (const item of [user, goTextItem(user), goTextItem(goTextItem(user))]) {
      expect(thread([item]).events[1]?.text).toBe('问　Synthetic question 0\n答　' + literal)
    }
  })
})
