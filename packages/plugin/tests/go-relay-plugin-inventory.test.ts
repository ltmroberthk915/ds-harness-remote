import { expect, it } from 'vitest'
import { relayPluginInventory } from '../src/relay-plugin-inventory.js'

const icon = 'data:image/png;base64,' + 'a'.repeat(600 * 1024)
const row = { id: 'a', version: '3', enabled: true, meta: { icon, label: '扩展' } }
const external = { ...row, id: 'b', meta: { icon: 'icon.png' } }
const bundle = { name: 'x', meta: { icon }, rows: [row, external], readOnlyReason: 'required' }

it('omits only optional embedded images on a large Go Relay inventory without mutating cached data', () => {
  const original = { ok: true as const, value: [bundle] }
  const output = relayPluginInventory('pluginManager/listBundles', original, true)
  expect(output).toEqual({ ok: true, value: [{ ...bundle, meta: {}, rows: [
    { ...row, meta: { label: '扩展' } }, external,
  ] }] })
  expect(JSON.stringify(output).length).toBeLessThan(1024)
  expect(original.value[0]?.meta.icon).toBe(icon)
  expect(row.meta.icon).toBe(icon)
  expect(relayPluginInventory('pluginManager/listPlugins', { ok: true, value: [row] }, true))
    .toEqual({ ok: true, value: [{ ...row, meta: { label: '扩展' } }] })
})

it('keeps small inventories, direct responses and unrelated projections unchanged', () => {
  const result = { ok: true as const, value: [bundle] }
  const small = { ok: true as const, value: [{ meta: { icon: 'data:image/png;base64,abcd' } }] }
  expect(relayPluginInventory('pluginManager/listBundles', result, false)).toBe(result)
  expect(relayPluginInventory('pluginManager/listBundles', small, true)).toBe(small)
  for (const endpoint of ['pluginManager/readBundleDetail', 'session/list', 'session/control']) {
    expect(relayPluginInventory(endpoint, result, true)).toBe(result)
  }
})
