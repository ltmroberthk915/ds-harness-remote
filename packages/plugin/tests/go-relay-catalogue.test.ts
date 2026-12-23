import { expect, it } from 'vitest'
import { goRelaySessionList } from '../src/session-list-cache.js'

it('keeps the full ordered search corpus, pending messages, model overrides and lineage in a compact Relay directory', () => {
  const inboxItem = { id: 'queued', source: { kind: 'user-rpc' }, content: [{ type: 'text', text: '完整搜索内容' }] }
  const lastUsed = { model: 'model', provider: 'provider', reasoningEffort: 'high' }
  const subagent = { parentSessionId: 'root', mode: 'continuable' }
  const outline = [
    { prompt: '  first\n', response: 'original answer', turn: 1, turnId: 'a', startedAt: 100 },
    { prompt: '  first\n', response: 'second answer', turnId: 'b', completedAt: 300 },
    { opaque: true },
  ]
  const items = Array.from({ length: 300 }, (_, index) => ({
    sessionId: String(index), updatedAt: index, parentSessionId: 'root', origin: 'subagent',
    projections: { kind: 'sequenced', asOfSeq: 42, values: {
      sessionListMetadata: { title: 'Title ' + index, blank: false }, subagent,
      turnOutline: outline, inbox: { 'next-step': [], 'next-turn': [inboxItem] },
      modelSelection: { lastUsed, next: { ...lastUsed, reasoningEffort: index ? 'high' : 'max' } },
    } },
  }))
  const original = JSON.stringify(items)
  const result = goRelaySessionList({ ok: true, value: { items } })
  if (!result.ok) throw new Error('catalogue failed')
  const rows = (result.value as { items: typeof items }).items
  expect(rows).toHaveLength(items.length)
  expect(rows[0].projections.values.modelSelection.next.reasoningEffort).toBe('max')
  expect(rows.at(-1)).toMatchObject({ sessionId: '299', origin: 'subagent', parentSessionId: 'root',
    projections: { kind: 'sequenced', asOfSeq: 42, values: {
      title: 'Title 299', subagent, sessionListMetadata: { blank: false }, modelSelection: { lastUsed },
      turnOutline: [{ prompt: '  first\n', response: 'original answer', turn: 1, turnId: 'a' }, { prompt: '  first\n', response: 'second answer', turnId: 'b' }, { opaque: true }],
      inbox: { 'next-turn': [inboxItem] },
    } } })
  expect(JSON.stringify(rows).length).toBeLessThan(original.length * 0.85)
  expect(JSON.stringify(items)).toBe(original)
})

it('sends only list fields for large Relay accounts while preserving each user and child row', () => {
  const items = Array.from({ length: 1900 }, (_, i) => ({
    sessionId: String(i), cwd: 'workspace', parentSessionId: i ? '0' : null, updatedAt: i,
    title: 'Session ' + i, running: false, blank: false, origin: 'local',
    projections: { kind: 'sequenced', asOfSeq: i, values: {
      turnOutline: [{ prompt: 'prompt' }], inbox: {}, subagentCatalog: ['child'], modelSelection: 'ok',
      largeEditorState: 'x'.repeat(2048),
    } },
  }))
  const result = goRelaySessionList({ ok: true, value: { items } })
  if (!result.ok) throw new Error('catalogue failed')
  const rows = (result.value as { items: typeof items }).items
  expect(rows.map(row => row.sessionId)).toEqual(items.map(row => row.sessionId))
  expect(rows.at(-1)).toMatchObject({ updatedAt: 1899, parentSessionId: '0', cwd: 'workspace',
    projections: { kind: 'sequenced', asOfSeq: 1899, values: { title: 'Session 1899',
      turnOutline: [{ prompt: 'prompt' }], inbox: {}, subagentCatalog: ['child'], modelSelection: 'ok' } } })
  expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify(items).length / 3)
})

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
