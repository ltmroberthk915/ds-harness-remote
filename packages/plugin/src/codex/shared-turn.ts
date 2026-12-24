import { array, record } from '../virtual-harness-core.js'
import { liveTurnPatch, type TurnPick } from '../hive/go-tuning.js'
import { SharedRejection, withSharedProxy } from './shared-proxy.js'
import { parseCodexCall } from './method-policy.js'
import { mapCodexImageInputs } from './sanitizers.js'

export type SharedTarget = {
  threadId: string; turnId: string; cwd: string; path: string; model: string
}

export type TurnReceipt = 'applied' | 'unavailable' | 'unknown'

export function applySharedTurn(
  binary: string, target: SharedTarget, pick: TurnPick, current: () => boolean,
  connect = withSharedProxy,
): Promise<TurnReceipt> {
  return mutateSharedTurn(binary, target, { pick }, current, connect)
}

export async function steerSharedTurn(
  binary: string, target: SharedTarget, input: unknown[], current: () => boolean,
  connect = withSharedProxy,
): Promise<TurnReceipt> {
  let blocks: Record<string, unknown>[]
  try {
    const parsed = parseCodexCall('turn/steer', { threadId: target.threadId, expectedTurnId: target.turnId, input })
    blocks = mapCodexImageInputs(parsed.params).input as Record<string, unknown>[]
  } catch { return 'unavailable' }
  const normalized = blocks.map(block => block.type === 'text'
    ? { type: 'text', text: block.text, text_elements: [] }
    : { type: 'image', url: block.url })
  return mutateSharedTurn(binary, target, { input: normalized }, current, connect)
}

// A second client on the owner's local daemon, never the history reader.
// No resume, subscriptions, queue writes, new turns or thread-wide settings.
async function mutateSharedTurn(
  binary: string, target: SharedTarget, action: { pick: TurnPick } | { input: unknown[] },
  current: () => boolean, connect: typeof withSharedProxy,
): Promise<TurnReceipt> {
  let sent = false
  const { threadId, turnId, cwd, path, model } = target
  try {
    if (!current()) return 'unavailable'
    return await connect<TurnReceipt>(binary, async call => {
      if (!current()) return 'unavailable'
      let cursor: string | undefined
      for (let i = 0; ; i++) {
        const page = record(await call('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) }))
        if (!current()) return 'unavailable'
        if (array(page.data).includes(threadId)) break
        if (i >= 9 || typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor === cursor) return 'unavailable'
        cursor = page.nextCursor
      }
      const patch = 'pick' in action
        ? liveTurnPatch(await call('model/list', { limit: 100, includeHidden: false }), model, action.pick)
        : undefined
      if (('pick' in action && !patch) || !current()) return 'unavailable'
      const row = record(record(await call('thread/read', { threadId, includeTurns: false })).thread)
      const status = record(row.status)
      if (!current() || row.id !== threadId || row.cwd !== cwd || row.path !== path || row.model !== model ||
        row.archived === true || row.readOnly === true || row.historyOnly === true || row.canAcceptDirectInput === false ||
        status.type !== 'active' || !Array.isArray(status.activeFlags) || status.activeFlags.length) return 'unavailable'
      const recent = record(await call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' }))
      const latest = record(array(recent.data)[0])
      if (!current() || latest.id !== turnId || latest.status !== 'inProgress') return 'unavailable'
      sent = true
      if ('input' in action) {
        const result = record(await call('turn/steer', { threadId, expectedTurnId: turnId, input: action.input }))
        return result.turnId === turnId && current() ? 'applied' : 'unknown'
      }
      const result = record(await call('turn/settings/update', { threadId, turnId, ...patch }))
      if (result.status === 'targetUnavailable') return 'unavailable'
      return result.status === 'applied' && current() ? 'applied' : 'unknown'
    })
  } catch (error) {
    if (error instanceof SharedRejection) return 'unavailable'
    // Losing the receipt after dispatch is ambiguous. Do not replay.
    return sent ? 'unknown' : 'unavailable'
  }
}
