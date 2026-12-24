import { expect, it, vi } from 'vitest'
import { applySharedTurn } from '../src/codex/shared-turn.js'
import { SharedRejection } from '../src/codex/shared-proxy.js'
import { GoChoices, GoTuning, type TurnPick } from '../src/hive/go-tuning.js'

const target = { threadId: 'thread', turnId: 'turn', cwd: '/project', path: '/history/thread', model: 'model' }
const row = { ...target, id: 'thread', status: { type: 'active', activeFlags: [] } }
const latest = { id: 'turn', status: 'inProgress' }
const catalog = { data: [{ model: 'model', defaultReasoningEffort: 'low', supportedReasoningEfforts: [
  { reasoningEffort: 'low' }, { reasoningEffort: 'high' },
], serviceTiers: [{ id: 'priority' }] }] }

async function exercise(pick: TurnPick, opts: {
  loaded?: string[]; row?: object; turn?: object; reply?: unknown; invalidate?: string
} = {}) {
  const writes: unknown[] = []
  let current = true
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (opts.invalidate === method) current = false
    switch (method) {
      case 'thread/loaded/list': return params.cursor === 'page2' ? { data: opts.loaded ?? ['thread'] }
        : { data: ['other'], nextCursor: 'page2' }
      case 'model/list': return catalog
      case 'thread/read': return { thread: opts.row ?? row }
      case 'thread/turns/list': return { data: [opts.turn ?? latest] }
      case 'turn/settings/update':
        writes.push(params)
        if (opts.reply instanceof Error) throw opts.reply
        return opts.reply ?? { status: 'applied' }
      default: throw new Error('unexpected method')
    }
  })
  const outcome = await applySharedTurn('codex', target, pick, () => current, async (_, run) => run(call))
  return { outcome, writes }
}

it('keeps speed and effort independent and sends a null tier for standard', async () => {
  for (const [pick, expected] of [
    [{ model: 'model@priority' }, { serviceTier: 'priority' }],
    [{ model: 'model@default' }, { serviceTier: null }],
    [{ effort: 'high' }, { effort: 'high' }],
  ] as const) {
    expect(await exercise(pick)).toEqual({ outcome: 'applied', writes: [{ threadId: 'thread', turnId: 'turn', ...expected }] })
  }
})

it('never writes on a mismatched, archived, paused or stale target or unsupported choice', async () => {
  for (const opts of [
    { loaded: ['other'] }, { row: { ...row, id: 'different' } }, { row: { ...row, cwd: '/' } },
    { row: { ...row, path: '/another' } }, { row: { ...row, model: 'another' } }, { row: { ...row, archived: true } },
    { row: { ...row, status: { type: 'active', activeFlags: ['waitingOnApproval'] } } },
    { row: { ...row, status: { type: 'notLoaded' } } }, { turn: { ...latest, id: 'other' } },
    { turn: { ...latest, status: 'completed' } }, { invalidate: 'thread/turns/list' },
  ]) expect(await exercise({ effort: 'high' }, opts)).toEqual({ outcome: 'unavailable', writes: [] })
  for (const pick of [{ model: 'other@default' }, { model: 'model@ultrafast' }, { effort: 'max' }]) {
    expect((await exercise(pick)).writes).toEqual([])
  }
})

it('does not replay a lost or negative receipt or treat a new turn as success', async () => {
  for (const reply of [new Error('disconnect'), {}, { status: 'targetUnavailable' }, new SharedRejection()]) {
    const { outcome, writes } = await exercise({ effort: 'high' }, { reply })
    expect(writes).toHaveLength(1)
    expect(outcome).toBe(reply instanceof SharedRejection || 'status' in reply ? 'unavailable' : 'unknown')
  }
  expect((await exercise({ effort: 'high' }, { invalidate: 'turn/settings/update' })).outcome).toBe('unknown')
})

it('clears live indicators upon completion without changing the next prompt or replaying a mutation', async () => {
  const tuning = new GoTuning(async () => catalog, new GoChoices(), 'device')
  tuning.remember('k', 'turn', { model: 'model@priority' })
  tuning.remember('k', 'turn', { effort: 'high' })
  expect(tuning.turnEvents('k', 'turn', undefined, true)).toEqual([
    { type: 'model.changed', model: 'model@priority' }, { type: 'effort.changed', effort: 'high' },
  ])
  expect(tuning.turnEvents('k', undefined, 'turn', false)).toEqual([
    { type: 'model.changed', model: 'follow' }, { type: 'effort.changed', effort: null },
  ])
  expect(tuning.turnEvents('k', undefined, 'turn', false)).toEqual([])
  expect(await tuning.params('k')).toEqual({})
})
