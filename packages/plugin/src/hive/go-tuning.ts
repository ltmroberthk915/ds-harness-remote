import { array, record, type JsonRecord } from '../virtual-harness-core.js'

const strengths = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const labels: Record<string, string> = {
  none: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: 'Max', ultra: 'Ultra',
}
interface Choice { model?: string; effort?: string }
interface Route {
  id: string; label: string; description: string
  model: string; tier: string | null; levels: string[]; defaultEffort?: string
}
type Current = { model?: string; effort?: string }

// Preferences belong to a paired device and thread, never to the global
// Codex config or an account. Only retain explicit choices across reconnects.
export class GoChoices {
  private readonly saved = new Map<string, Choice>()
  read(device: string, key: string): Choice {
    return this.saved.get(JSON.stringify([device, key])) ?? {}
  }
  write(device: string, key: string, value: Choice) {
    const id = JSON.stringify([device, key])
    if (!value.model && !value.effort) this.saved.delete(id)
    else {
      if (!this.saved.has(id) && this.saved.size >= 512) return false
      this.saved.set(id, value)
    }
    return true
  }
}

function routes(raw: unknown) {
  const options = new Map<string, Route>()
  let primary: string | undefined
  for (const row of array(record(raw).data).slice(0, 100)) {
    const m = record(row)
    const model = m.model
    if (m.hidden === true || typeof model !== 'string' || !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(model)) continue
    const supported = array(m.supportedReasoningEfforts).map(v => record(v).reasoningEffort)
    const levels = strengths.filter(id => supported.includes(id))
    const defaultEffort = typeof m.defaultReasoningEffort === 'string' && levels.includes(m.defaultReasoningEffort)
      ? m.defaultReasoningEffort : undefined
    const name = typeof m.displayName === 'string' && m.displayName ? m.displayName.slice(0, 64) : model
    if (m.isDefault === true) primary = model
    const add = (tier: string | null, speed: string) => {
      const id = model + '@' + (tier ?? 'default')
      if (options.has(id)) return
      const hint = levels.includes('ultra') ? '支持 Ultra' : levels.includes('max') ? '最高 Max' : '按模型选择强度'
      options.set(id, { id, model, tier, levels, defaultEffort, label: name + ' · ' + speed,
        description: (tier ? '加速消耗更多额度' : '标准速度') + ' · ' + hint })
    }
    add(null, '标准')
    for (const entry of array(m.serviceTiers).slice(0, 8)) {
      const tier = record(entry).id
      if (tier === 'priority') add(tier, '快速')
      if (tier === 'ultrafast') add(tier, '极速')
    }
  }
  return { options, primary }
}

// The stock APK has a model grid and one independent effort selector.
// Encode speed in the model option. Never accept raw fields as RPC options.
export class GoTuning {
  private cache?: { until: number; value: ReturnType<typeof routes> }
  private pending?: Promise<ReturnType<typeof routes> | undefined>
  private readonly observed = new Map<string, Current>()
  constructor(private readonly list: () => Promise<unknown>, private readonly choices: GoChoices, private readonly device: string) {}

  observe(key: string, source: JsonRecord) {
    const { model, reasoningEffort: effort } = source
    if (typeof model !== 'string') return
    this.observed.delete(key)
    this.observed.set(key, { model, effort: typeof effort === 'string' && strengths.includes(effort) ? effort : undefined })
    if (this.observed.size > 32) this.observed.delete(this.observed.keys().next().value!)
  }

  async load() {
    if (this.cache && this.cache.until > Date.now()) return this.cache.value
    // A slow/unavailable catalog must never hold up the conversation.
    this.pending ??= Promise.resolve().then(this.list).then(raw => {
      const value = routes(raw)
      this.cache = { value, until: Date.now() + (value.options.size ? 60_000 : 5000) }
      return value
    }).catch(() => undefined).finally(() => { this.pending = undefined })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([this.pending, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 900)
      })])
    } finally { clearTimeout(timer) }
  }

  private effective(key: string, choice: Choice, menu: ReturnType<typeof routes>) {
    const model = this.observed.get(key)?.model ?? menu.primary
    return menu.options.get(choice.model ?? (model + '@default'))
  }

  async view(key: string) {
    const menu = await this.load()
    if (!menu?.options.size) return {}
    const choice = this.choices.read(this.device, key)
    const current = this.observed.get(key)
    const native = current?.model && menu.options.get(current.model + '@default')
    const label = native ? native.model + (current?.effort ? ' · ' + labels[current.effort] : '') : '会话设置'
    const follow = { id: 'follow', label: '跟随 ' + label, description: '跟随会话。桌面排队请同时选默认强度' }
    const options = Array.from(menu.options.values(), ({ id, label, description }) => ({ id, label, description }))
    // The client's effort list is static until the next attachment. Always
    // recheck the combination on changes and before dispatch.
    const levels = strengths.filter(id => Array.from(menu.options.values()).some(r => r.levels.includes(id)))
      .map(id => ({ id, label: labels[id] }))
    return { models: { current: choice.model ?? 'follow', options: [follow, ...options] },
      effort: { current: choice.effort ?? null, levels } }
  }

  async change(key: string, patch: Choice, current: () => boolean) {
    const menu = await this.load()
    if (!current()) return false
    const next = { ...this.choices.read(this.device, key), ...patch }
    if (next.model || next.effort) {
      if (!menu) return false
      const selected = this.effective(key, next, menu)
      if (!selected || (next.effort && !selected.levels.includes(next.effort))) return false
    }
    return this.choices.write(this.device, key, next)
  }

  customized(key: string) {
    const choice = this.choices.read(this.device, key)
    return !!(choice.model || choice.effort)
  }

  async params(key: string) {
    if (!this.customized(key)) return {}
    const menu = await this.load()
    const choice = this.choices.read(this.device, key)
    const route = menu && this.effective(key, choice, menu)
    if (!route || (choice.effort && !route.levels.includes(choice.effort))) return
    const effort = choice.effort ?? route.defaultEffort
    return { ...(choice.model ? { model: route.model, serviceTier: route.tier } : {}), ...(effort ? { effort } : {}) }
  }
}
