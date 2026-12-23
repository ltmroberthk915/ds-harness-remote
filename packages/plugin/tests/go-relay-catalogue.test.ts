import { expect, it } from 'vitest'
import { goRelaySessionList } from '../src/session-list-cache.js'

it('preserves every result, title, search projection, child and cold marker on Relay without mutating the full cache', () => {
  const values = { turnOutline: ['a'], inbox: {}, subagentCatalog: ['child'], modelSelection: 'model' }
  const stats = { tokenUsage: 'x'.repeat(1200), sessionStats: {}, contextPressure: 1, contextBreakdown: [] }
  const full = { sessionId: 'one', title: 'Title', projections: { asOfSeq: 9, values: { ...values, ...stats } } }
  const cold = { sessionId: 'cold', title: 'Local' }
  const updated = { ...full, sessionId: 'other', projections: { values: { title: 'Canonical' } } }
  const items = [full, cold, updated]
  const input = { ok: true as const, value: { items, next: 'more' } }
  const result = goRelaySessionList(input)
  expect(result).toEqual({ ok: true, value: { items: [
    { ...full, projections: { asOfSeq: 9, values: { ...values, title: 'Title' } } }, cold, updated,
  ], next: 'more' } })
  expect(full.projections.values).toEqual({ ...values, ...stats })
  expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify(input).length)
})
