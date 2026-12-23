import type { TypertRpcResult } from './typert-gateway-contract.js'
import { isRecord } from './virtual-harness-core.js'

// Stock Go renders a fallback when the optional inline image is absent.
// Never touch plugin details, actions, ordinary Host responses or gateway data.
export function relayPluginInventory(endpoint: string, result: TypertRpcResult, relay: boolean): TypertRpcResult {
  if (!relay || !result.ok || !Array.isArray(result.value) ||
    (endpoint !== 'pluginManager/listPlugins' && endpoint !== 'pluginManager/listBundles')) return result
  const bundles = endpoint === 'pluginManager/listBundles'
  function icon(entry: unknown) {
    if (!isRecord(entry) || !isRecord(entry.meta)) return
    const value = entry.meta.icon
    if (typeof value === 'string' && value.startsWith('data:image/')) return value
  }
  let bytes = 0
  for (const entry of result.value) {
    bytes += icon(entry)?.length ?? 0
    if (bundles && isRecord(entry) && Array.isArray(entry.rows)) {
      for (const row of entry.rows) bytes += icon(row)?.length ?? 0
    }
    if (bytes >= 128 * 1024) break
  }
  if (bytes < 128 * 1024) return result
  const trim = (entry: unknown) => {
    if (!isRecord(entry) || !isRecord(entry.meta) || !icon(entry)) return entry
    const meta = { ...entry.meta }
    delete meta.icon
    return { ...entry, meta }
  }
  return { ...result, value: result.value.map(entry => {
    const bundle = trim(entry)
    if (!bundles || !isRecord(bundle) || !Array.isArray(bundle.rows)) return bundle
    return { ...bundle, rows: bundle.rows.map(trim) }
  }) }
}
