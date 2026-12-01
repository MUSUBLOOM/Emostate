// Deterministic fake host for Core tests.
// No filesystem, network, Aurabot, or QQ dependency.

import { HOST_EVENTS, HostError, assertHost } from './contract.mjs'

export function createFakeHost(options = {}) {
  const handlers = new Map(HOST_EVENTS.map((name) => [name, new Set()]))
  const promptHandlers = new Set()
  const timers = new Set()
  const disposeCallbacks = []
  const modelCalls = []
  const deliveries = []
  const commands = []
  const tools = []
  const contexts = []
  const rules = []
  let clock = Number(options.now) || 0
  let ownerQQ = String(options.ownerQQ || '')
  let disposed = false
  let seq = 0
  let modelResponder = options.model || null
  let deliveryResult = options.deliveryResult || { failed: 0 }

  const emit = (name, payload) => {
    if (disposed) return
    const set = handlers.get(name)
    if (!set) return
    for (const fn of [...set]) {
      try { fn(payload) } catch {}
    }
  }

  const runPrompt = async (content, info) => {
    if (disposed) return content
    let current = content
    for (const fn of [...promptHandlers]) {
      try {
        const next = await fn(current, info)
        if (next === null) return null
        if (next !== undefined) current = next
      } catch {}
    }
    return current
  }

  const runDue = () => {
    if (disposed) return
    while (true) {
      const due = [...timers].filter((t) => t.next <= clock).sort((a, b) => a.next - b.next || a.id - b.id)
      if (!due.length) break
      const timer = due[0]
      if (!timers.has(timer)) continue
      timer.next += timer.ms
      try { timer.fn() } catch {}
    }
  }

  const host = {
    now: () => clock,
    dataDir: () => String(options.dataDir || 'C:/fake/emostate'),
    log: { info() {}, warn() {}, error() {} },
    on(name, fn) {
      if (!HOST_EVENTS.includes(name)) throw new HostError('EVENT_UNKNOWN', 'unknown host event: ' + name)
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'handler must be a function')
      if (disposed) return () => {}
      handlers.get(name).add(fn)
      return () => handlers.get(name).delete(fn)
    },
    every(ms, fn) {
      if (disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'timer callback must be a function')
      const timer = { id: ++seq, ms: Math.max(1, Number(ms) || 1), next: clock + Math.max(1, Number(ms) || 1), fn }
      timers.add(timer)
      return () => timers.delete(timer)
    },
    onDispose(fn) {
      if (disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'dispose callback must be a function')
      disposeCallbacks.push(fn)
      return undefined
    },
    model: {
      async ask(request) {
        if (disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
        modelCalls.push(request)
        if (typeof modelResponder === 'function') return modelResponder(request, modelCalls.length)
        if (Array.isArray(modelResponder)) {
          const next = modelResponder.length > 1 ? modelResponder.shift() : modelResponder[0]
          return typeof next === 'function' ? next(request) : String(next ?? '')
        }
        if (modelResponder instanceof Error) throw modelResponder
        return String(modelResponder ?? '')
      },
    },
    memory: {
      canAdd() { return true },
      canRecall() { return true },
      add(entry) { (options.memory ||= []).push(entry); return true },
      recall(query, opts = {}) {
        const all = options.memory || []
        const q = String(query || '')
        return all.filter((x) => !q || String(x.text || '').includes(q)).slice(0, Number(opts.limit) || 8)
      },
    },
    prompt: {
      transform(handler) {
        if (typeof handler !== 'function') throw new HostError('HANDLER_INVALID', 'prompt handler must be a function')
        if (disposed) return () => {}
        promptHandlers.add(handler)
        return () => promptHandlers.delete(handler)
      },
    },
    async deliver(chatId, text) {
      deliveries.push({ chatId, text })
      return { ...deliveryResult }
    },
    config: {
      ownerQQ: () => ownerQQ,
      settings: () => ({ ...(options.settings || {}) }),
    },
    settings: () => ({ ...(options.settings || {}) }),
    chatLog: () => [],
    defineTool(definition) { return definition },
    command(definition) { commands.push(definition); return definition },
    tool(definition) { tools.push(definition); return definition },
    context(provider) { contexts.push(provider); return provider },
    rule(provider) { rules.push(provider); return provider },
    dispose() {
      if (disposed) return
      disposed = true
      for (const fn of disposeCallbacks.splice(0)) {
        try { fn() } catch {}
      }
      for (const set of handlers.values()) set.clear()
      promptHandlers.clear()
      timers.clear()
    },
  }

  assertHost(host)
  return Object.assign(host, {
    emit,
    runPrompt,
    advance(ms) { clock += Math.max(0, Number(ms) || 0); runDue(); return clock },
    setOwnerQQ(value) { ownerQQ = String(value || '') },
    setModelResponder(value) { modelResponder = value },
    setDeliveryResult(value) { deliveryResult = value || { failed: 0 } },
    modelCalls,
    deliveries,
    commands,
    tools,
    contexts,
    rules,
    isDisposed: () => disposed,
  })
}
