import { expect, it } from 'vitest'
import { steerSharedTurn } from '../src/codex/shared-turn.js'
import { SharedRejection } from '../src/codex/shared-proxy.js'

const target = { threadId: 'thread', turnId: 'turn', cwd: '/project', path: '/history/thread', model: 'model' }
const input = [{ type: 'text', text: 'hi' }, { type: 'image', mediaType: 'image/png', data: 'AQID' }]

async function check(blocks: unknown[] = input, reply: unknown = { turnId: 'turn' }, stale = '') {
  let current = true
  const calls: string[] = []
  const sent: unknown[] = []
  const call = async (method: string, params: Record<string, unknown>) => {
    calls.push(method)
    if (method === stale) current = false
    switch (method) {
      case 'thread/loaded/list': return { data: ['thread'] }
      case 'thread/read': return { thread: { ...target, id: 'thread', status: { type: 'active', activeFlags: [] } } }
      case 'thread/turns/list': return { data: [{ id: 'turn', status: 'inProgress' }] }
      case 'turn/steer':
        sent.push(params)
        if (reply instanceof Error) throw reply
        return reply
      default: throw new Error('unexpected method')
    }
  }
  const result = await steerSharedTurn('codex', target, blocks, () => current, async (_, run) => run(call))
  return { result, sent, calls }
}

it('steers only the live target with inline images and no queue mutations', async () => {
  expect(await check()).toEqual({
    result: 'applied', calls: ['thread/loaded/list', 'thread/read', 'thread/turns/list', 'turn/steer'],
    sent: [{ threadId: 'thread', expectedTurnId: 'turn', input: [
      { type: 'text', text: 'hi', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AQID' },
    ] }],
  })
})

it('rejects invalid input before opening the shared connection or dispatching a stale turn', async () => {
  for (const bad of [[], [{ type: 'localImage', path: '/private' }], [{ type: 'image', url: 'file:///private' }],
    [{ type: 'text', text: 'hi', expectedTurnId: 'forged' }], [{ ...input[1], data: 'invalid' }]]) {
    expect(await check(bad)).toEqual({ result: 'unavailable', calls: [], sent: [] })
  }
  expect(await check(input, undefined, 'thread/turns/list')).toMatchObject({ result: 'unavailable', sent: [] })
})

it('never replays unconfirmed writes or accepts a receipt for a different turn', async () => {
  for (const reply of [{ turnId: 'other' }, { status: 'applied' }, new Error('timeout')]) {
    const { result, sent } = await check(input, reply)
    expect(result).toBe('unknown')
    expect(sent).toHaveLength(1)
  }
  expect((await check(input, undefined, 'turn/steer')).result).toBe('unknown')
  expect((await check(input, new SharedRejection())).result).toBe('unavailable')
})
