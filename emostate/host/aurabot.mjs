// Aurabot -> HostPort adapter.
// This is the only host file allowed to know Aurabot's API shape.

import { visibleChatHistory } from '../lib/private-history.mjs'
import { resolveOwnerIdentity } from '../lib/dsh-owner.mjs'
import { HOST_EVENTS, HostError, activityEvent, connectionEvent, asHostError, assertHost } from './contract.mjs'

const now = () => Date.now()
const safeString = (v) => (v === undefined || v === null ? '' : String(v))

function loggerOf(api) {
  try {
    return api.log || api.core.logger.child('emostate')
  } catch {
    return { info() {}, warn() {}, error() {} }
  }
}

export function createAurabotHost(api) {
  if (!api || !api.core) throw new HostError('HOST_INVALID', 'Aurabot api required')
  const log = loggerOf(api)
  const ownerId = resolveOwnerIdentity(null, { ownerQQ: api.core.getConfig?.()?.ownerQQ }, typeof process === 'undefined' ? {} : process.env).owner
  const privateOwner = chat => !!ownerId && chat?.kind === 'private' &&
    safeString(chat.userId) === ownerId && chat.chatId === 'private:' + ownerId
  const handlers = new Map(HOST_EVENTS.map((name) => [name, new Set()]))
  const promptHandlers = new Set()
  const rawUnsubs = []
  const raw = { activity: false, connection: false, prompt: false }
  const timerGuards = new Set()
  const disposeCallbacks = new Set()
  let disposed = false
  let drain

  const emit = (name, payload) => {
    if (disposed) return
    const set = handlers.get(name)
    if (!set) return
    for (const fn of [...set]) {
      try { fn(payload) } catch (error) { log.warn('host handler failed event=' + name + ' code=' + (error && error.code || 'HANDLER_ERROR')) }
    }
  }

  const on = (name, fn) => {
    if (!HOST_EVENTS.includes(name)) throw new HostError('EVENT_UNKNOWN', 'unknown host event: ' + name)
    if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'handler must be a function')
    if (disposed) return () => {}
    handlers.get(name).add(fn)
    if (name === 'activity.in' || name === 'activity.out') ensureActivity()
    if (name === 'connection') ensureConnection()
    return () => handlers.get(name).delete(fn)
  }

  const transformPrompt = async (content, info) => {
    if (disposed) return content
    let current = content
    for (const fn of [...promptHandlers]) {
      try {
        const next = await fn(current, info)
        if (next === null) return null
        if (next !== undefined) current = next
      } catch (error) {
        log.warn('host prompt handler failed code=' + (error && error.code || 'PROMPT_HANDLER_ERROR'))
      }
    }
    return current
  }

  // Raw subscriptions are lazy: register them at the same point where the
  // first host handler is registered, preserving listener order relative to
  // other modules as closely as the old direct api.on calls did.
  const ensureActivity = () => {
    if (raw.activity) return
    raw.activity = true
    if (typeof api.on !== 'function') return
    const off = api.on('activity', (e) => {
      if (!e) return
      const payload = activityEvent(e, now())
      if (e.kind === 'in') emit('activity.in', payload)
      else if (e.kind === 'out') emit('activity.out', payload)
      else if (e.kind === 'silent') emit('activity.silent', payload)
      else emit('activity.other', payload)
    })
    if (typeof off === 'function') rawUnsubs.push(off)
  }
  const ensureConnection = () => {
    if (raw.connection) return
    raw.connection = true
    if (typeof api.on !== 'function') return
    const off = api.on('onebot/state', (state) => emit('connection', connectionEvent(state, now())))
    if (typeof off === 'function') rawUnsubs.push(off)
  }
  const ensurePrompt = () => {
    if (raw.prompt) return
    raw.prompt = true
    if (typeof api.on !== 'function') return
    const off = api.on('prompt', transformPrompt)
    if (typeof off === 'function') rawUnsubs.push(off)
  }

  const host = {
    now,
    dataDir: () => {
      if (typeof api.dataDir !== 'function') throw new HostError('DATA_DIR_UNAVAILABLE', 'Aurabot api.dataDir missing')
      return api.dataDir()
    },
    log,
    on,
    every(ms, fn) {
      if (disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'timer callback must be a function')
      if (typeof api.every !== 'function') throw new HostError('SCHEDULER_UNAVAILABLE', 'Aurabot api.every missing')
      const guard = { active: true }
      timerGuards.add(guard)
      const wrapped = () => {
        if (disposed || !guard.active) return undefined
        try {
          const result = fn()
          if (result && typeof result.then === 'function') {
            return result.catch((error) => log.warn('host timer failed code=' + (error && error.code || 'TIMER_ERROR')))
          }
          return result
        } catch (error) {
          log.warn('host timer failed code=' + (error && error.code || 'TIMER_ERROR'))
          return undefined
        }
      }
      api.every(ms, wrapped)
      return () => { guard.active = false; timerGuards.delete(guard) }
    },
    onDispose(fn) {
      if (disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'dispose callback must be a function')
      const run = () => {
        if (disposeCallbacks.delete(run)) return fn()
      }
      disposeCallbacks.add(run)
      try {
        if (typeof api.onDispose === 'function') api.onDispose(run)
      } catch (error) {
        disposeCallbacks.delete(run)
        throw error
      }
    },
    model: {
      async ask({ system = '', text = '', maxTokens, temperature, title = 'emostate', timeoutMs = 60000, fallbackSystem = system, thinkOnly = false } = {}) {
        try {
          if (typeof api.think === 'function') {
            const prompt = (system ? system + '\n\n' : '') + safeString(text)
            const out = await api.think(prompt, { title, timeoutMs, maxTokens })
            return safeString(out)
          }
          if (typeof api.ask === 'function' && !thinkOnly) {
            const out = await api.ask({ system: fallbackSystem, text: safeString(text), maxTokens, temperature })
            return safeString(out)
          }
          throw new HostError('MODEL_UNAVAILABLE', 'Aurabot has neither think nor ask')
        } catch (error) {
          const code = error && error.code
          if (code === 'MODEL_BUSY' || code === 'MODEL_COOLDOWN' || code === 'MODEL_TRANSPORT') throw asHostError(error, code)
          if (error instanceof HostError) throw error
          throw asHostError(error, 'MODEL_ERROR')
        }
      },
    },
    memory: {
      canAdd() {
        try {
          const memory = typeof api.lazy === 'function' ? api.lazy('memory') : null
          return !!(memory && typeof memory.add === 'function')
        } catch {
          return false
        }
      },
      canRecall() {
        try {
          const memory = typeof api.lazy === 'function' ? api.lazy('memory') : null
          return !!(memory && typeof memory.recall === 'function')
        } catch {
          return false
        }
      },
      // Keep these synchronous: the 0.9.16 call sites use memory.add/recall
      // without awaiting, and recall's result is consumed immediately.
      add(entry) {
        try {
          const memory = typeof api.lazy === 'function' ? api.lazy('memory') : null
          if (!memory || typeof memory.add !== 'function') return false
          const result = memory.add(entry)
          return result !== false && result?.ok !== false
        } catch (error) {
          log.warn('host memory add failed code=' + (error && error.code || 'MEMORY_ERROR'))
          return false
        }
      },
      recall(query, options = {}) {
        try {
          const memory = typeof api.lazy === 'function' ? api.lazy('memory') : null
          if (!memory || typeof memory.recall !== 'function') return []
          const out = memory.recall(query, options)
          return Array.isArray(out) ? out : []
        } catch (error) {
          log.warn('host memory recall failed code=' + (error && error.code || 'MEMORY_ERROR'))
          return []
        }
      },
    },
    prompt: {
      transform(handler) {
        if (typeof handler !== 'function') throw new HostError('HANDLER_INVALID', 'prompt handler must be a function')
        if (disposed) return () => {}
        promptHandlers.add(handler)
        ensurePrompt()
        return () => promptHandlers.delete(handler)
      },
    },
    async deliver(chatId, text) {
      const hub = api.core && api.core.hub
      if (!hub || typeof hub.deliver !== 'function') throw new HostError('DELIVERY_UNAVAILABLE', 'Aurabot hub.deliver missing')
      const result = await hub.deliver(chatId, text)
      if (!result || typeof result !== 'object') throw new HostError('DELIVERY_INVALID', 'delivery result missing')
      return { failed: Number(result.failed) || 0 }
    },
    config: {
      ownerQQ: () => ownerId,
      settings: () => { try { return api.settings ? api.settings() : {} } catch { return {} } },
    },
    settings() { try { return api.settings ? api.settings() : {} } catch { return {} } },
    chatLog(day) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
      try {
        if (api.core && typeof api.core.chatLogOf === 'function') return visibleChatHistory(api.core.chatLogOf(day), ownerId)
        if (api.core && api.core.hub && typeof api.core.hub.chatLogOf === 'function') return visibleChatHistory(api.core.hub.chatLogOf(day), ownerId)
      } catch {}
      return null
    },
    defineTool(definition) { return typeof api.defineTool === 'function' ? api.defineTool(definition) : definition },
    command(definition) {
      if (typeof api.command === 'function') return api.command({ ...definition, run: (arg, msg) =>
        privateOwner(msg) ? definition.run(arg, msg) : 'EMOSTATE_OWNER_DENIED' })
      return undefined
    },
    tool(definition) {
      if (typeof api.tool === 'function') return api.tool(where => privateOwner(where?.chat) ? definition : [])
      return undefined
    },
    context(provider) {
      if (typeof api.context === 'function') return api.context(provider)
      return undefined
    },
    rule(provider) {
      if (typeof api.rule === 'function') return api.rule(provider)
      return undefined
    },
    dispose() {
      if (disposed) return drain
      disposed = true
      for (const off of rawUnsubs.splice(0)) {
        try { off() } catch {}
      }
      for (const set of handlers.values()) set.clear()
      promptHandlers.clear()
      for (const guard of timerGuards) guard.active = false
      timerGuards.clear()
      const pending = []
      for (const run of disposeCallbacks) {
        try { pending.push(run()) }
        catch (error) { log.warn('host disposal failed code=' + (error?.code || 'DISPOSE_ERROR')) }
      }
      drain = Promise.allSettled(pending)
      return drain
    },
  }

  assertHost(host)
  return host
}
