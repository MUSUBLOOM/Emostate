// Standalone HostPort for Emostate Core.
// No Aurabot, DSH, QQ, model, or network dependency.
import fs from 'node:fs'
import path from 'node:path'
import { visibleChatHistory } from '../lib/private-history.mjs'
import { HOST_EVENTS, HostError, assertHost } from './contract.mjs'
import { MemoryStore } from '../lib/memory-store.mjs'

const now = () => Date.now()
const safe = (v) => (v === undefined || v === null ? '' : String(v))
const ensure = (dir) => { fs.mkdirSync(dir, { recursive: true }); return dir }

export function createStandaloneHost(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(process.cwd(), 'emostate-data'))
  ensure(dataDir)
  const logDir = ensure(path.join(dataDir, 'logs'))
  const memoryFile = path.join(dataDir, 'memory.json')
  const chatDir = ensure(path.join(dataDir, 'chatlog'))
  const state = {
    ownerQQ: safe(options.ownerQQ),
    settings: { ...(options.settings || {}) },
    memory: [],
    handlers: new Map(HOST_EVENTS.map((n) => [n, new Set()])),
    prompts: new Set(),
    commands: [],
    tools: [],
    contexts: [],
    rules: [],
    timers: new Set(),
    disposeCallbacks: [],
    disposed: false,
  }
  const memory = new MemoryStore(path.join(dataDir, 'memory.sqlite'))
  // One-time import of the pre-SQLite standalone JSON memory.
  const importMarker = 'legacy_json_imported';
  if (!memory.getMeta(importMarker) && fs.existsSync(memoryFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(memoryFile, 'utf8'))
      if (!Array.isArray(raw)) throw new Error('MEMORY_JSON_NOT_ARRAY')
      let imported = 0
      memory.db.exec('BEGIN IMMEDIATE')
      try {
        for (const item of raw) {
          const r = memory.add(item, { inTransaction: true })
          if (r && !r.duplicate) imported++
        }
        memory.db.exec('COMMIT')
      } catch (error) {
        try { memory.db.exec('ROLLBACK') } catch {}
        throw error
      }
      memory.setMeta(importMarker, JSON.stringify({ imported, total: raw.length, at: now() }))
      console.log('legacy memory.json imported ' + imported + '/' + raw.length)
    } catch (error) {
      console.error('legacy memory.json import failed code=' + safe(error && error.message))
    }
  }
  const pending = new Set()
  const track = (result) => {
    if (typeof result?.then !== 'function') return result
    const task = Promise.resolve(result)
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }
  const drain = async () => {
    while (pending.size) await Promise.allSettled([...pending])
    if (options.drainOnDispose && state.disposed) memory.close()
  }
  const persist = () => true
  const logLine = (level, message) => {
    if (state.disposed && options.drainOnDispose) return
    try {
      const line = new Date().toISOString() + ' ' + level + ' ' + String(message).replace(/[\r\n]+/g, ' ').slice(0, 1000) + '\n'
      fs.appendFileSync(path.join(logDir, 'emostate.log'), line, 'utf8')
    } catch {}
    if (options.consoleLog) try { console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](message) } catch {}
  }
  const log = { info: (m) => logLine('info', m), warn: (m) => logLine('warn', m), error: (m) => logLine('error', m) }
  const emit = (name, payload) => {
    if (state.disposed) return
    for (const fn of [...(state.handlers.get(name) || [])]) {
      try { void Promise.resolve(track(fn(payload))).catch(e => { if (!state.disposed) log.warn("host handler failed " + safe(e?.code)) }) } catch (e) { log.warn('host handler failed ' + safe(e && e.code)) }
    }
  }
  const runPrompt = async (content, info) => {
    if (state.disposed) return content
    let current = content
    for (const fn of [...state.prompts]) {
      try {
        if (state.disposed) break
        const next = await track(fn(current, info))
        if (next === null) return null
        if (next !== undefined) current = next
      } catch (e) { log.warn('prompt handler failed ' + safe(e && e.code)) }
    }
    return current
  }
  const host = {
    now,
    dataDir: () => dataDir,
    log,
    on(name, fn) {
      if (!HOST_EVENTS.includes(name)) throw new HostError('EVENT_UNKNOWN', 'unknown event ' + name)
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'handler must be function')
      if (state.disposed) return () => {}
      state.handlers.get(name).add(fn)
      return () => state.handlers.get(name).delete(fn)
    },
    every(ms, fn) {
      if (state.disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'timer must be function')
      const timer = setInterval(() => { try { void Promise.resolve(track(fn())).catch(e => { if (!state.disposed) log.warn("timer failed " + safe(e?.code)) }) } catch (e) { log.warn('timer failed ' + safe(e && e.code)) } }, Math.max(1, Number(ms) || 1))
      if (timer.unref) timer.unref()
      state.timers.add(timer)
      return () => { clearInterval(timer); state.timers.delete(timer) }
    },
    onDispose(fn) {
      if (state.disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'dispose must be function')
      state.disposeCallbacks.push(fn)
    },
    model: {
      async ask(request) {
        if (state.disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
        if (typeof options.modelAsk !== 'function') throw new HostError('MODEL_UNAVAILABLE', 'standalone model adapter not configured')
        return track(options.modelAsk(request))
      },
    },
    memory: {
      canAdd: () => !state.disposed,
      canRecall: () => true,
      add(entry) {
        if (state.disposed) return false
        try { const r = memory.add(entry); return r.ok } catch (e) { log.warn('memory add failed ' + safe(e && e.message)); return false }
      },
      recall(query, opts = {}) {
        if (state.disposed) return []
        try { return memory.recall(query, { ...opts, chatId: opts.chatId || opts.chat_id || '', owner: opts.owner || '' }) } catch (e) { log.warn('memory recall failed ' + safe(e && e.message)); return [] }
      },
    },
    prompt: {
      transform(fn) {
        if (typeof fn !== 'function') throw new HostError('HANDLER_INVALID', 'prompt handler must be function')
        if (state.disposed) return () => {}
        state.prompts.add(fn)
        return () => state.prompts.delete(fn)
      },
    },
    async deliver(chatId, text) {
      if (state.disposed) throw new HostError('HOST_DISPOSED', 'host disposed')
      if (typeof options.deliver !== 'function') throw new HostError('DELIVERY_UNAVAILABLE', 'standalone delivery adapter not configured')
      const result = await track(options.deliver(chatId, text))
      return { failed: Number(result && result.failed) || 0 }
    },
    config: {
      ownerQQ: () => state.ownerQQ,
      settings: () => ({ ...state.settings }),
    },
    settings: () => ({ ...state.settings }),
    chatLog(day) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
      if (typeof options.chatLogOf === 'function') {
        try { return visibleChatHistory(options.chatLogOf(day), state.ownerQQ) } catch { return null }
      }
      try {
        const file = path.join(chatDir, String(day) + '.jsonl')
        return visibleChatHistory(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse), state.ownerQQ)
      } catch { return null }
    },
    command(def) { state.commands.push(def); return def },
    tool(def) { state.tools.push(def); return def },
    defineTool(def) { return def },
    context(provider) { state.contexts.push(provider); return provider },
    rule(provider) { state.rules.push(provider); return provider },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      for (const fn of state.disposeCallbacks.splice(0)) { try { void Promise.resolve(track(fn())).catch(e => { if (!state.disposed) log.warn("timer failed " + safe(e?.code)) }) } catch (e) { log.warn('dispose failed ' + safe(e && e.code)) } }
      for (const t of state.timers) clearInterval(t)
      state.timers.clear()
      for (const set of state.handlers.values()) set.clear()
      state.prompts.clear()
      for (const collection of [state.commands, state.tools, state.contexts, state.rules]) collection.length = 0
      if (!options.drainOnDispose) memory.close()
    },
  }
  assertHost(host)
  return Object.assign(host, {
    emit, runPrompt, drain,
    start: () => emit('connection', { state: 'up', at: now() }),
    stop: () => host.dispose(),
    appendChatLog(entry) {
      if (state.disposed) return
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(Number(entry.at) || now()))
      fs.appendFileSync(path.join(chatDir, day + '.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
    },
    memoryItems: () => memory.exportAll(),
    memoryStore: memory,
    commands: state.commands, tools: state.tools, contexts: state.contexts, rules: state.rules,
    isDisposed: () => state.disposed,
  })
}

