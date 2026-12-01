// Independent Emostate agent loop. No Aurabot, DSH, QQ, or model SDK dependency.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const textOf = (v) => Array.isArray(v) ? v.filter((x) => x?.type === 'text').map((x) => x.text || '').join('') : String(v || '')

export function createHttpModel({ url, apiKey = '', model = 'local', timeoutMs = 10000 } = {}) {
  if (!url) throw new Error('MODEL_URL_REQUIRED')
  return async (request) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}) },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: String(request.system || '') }, { role: 'user', content: String(request.text || request.prompt || '') }] }),
        signal: controller.signal,
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error('MODEL_HTTP_' + res.status)
      const text = body?.choices?.[0]?.message?.content ?? body?.content ?? body?.text
      if (typeof text !== 'string' || !text.trim()) throw new Error('MODEL_EMPTY_RESPONSE')
      return text
    } finally { clearTimeout(timer) }
  }
}

export function createAgent(host, {
  modelAsk, journalPath, maxMemory = 8, maxMemoryChars = 2000,
  maxAttempts = 3, retryDelayMs = 250, maxInFlight = 32, messageLimit = 2048,
} = {}) {
  if (!host) throw new Error('AGENT_HOST_REQUIRED')
  if (typeof modelAsk !== 'function') throw new Error('AGENT_MODEL_REQUIRED')
  for (const [name, value, minimum, maximum] of [
    ['maxAttempts', maxAttempts, 1, 10],
    ['retryDelayMs', retryDelayMs, 0, 60000],
    ['maxInFlight', maxInFlight, 1, 256],
    ['messageLimit', messageLimit, 1, 100000],
  ]) {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new RangeError('Invalid agent option: ' + name)
    }
  }
  const entries = new Map()
  const inFlight = new Set()
  const journal = journalPath || path.join(host.dataDir(), 'journal.jsonl')
  const durable = typeof host.memoryStore?.getMeta === 'function' && typeof host.memoryStore?.setMeta === 'function'
    ? host.memoryStore : null
  const record = event => {
    try { fs.appendFileSync(journal, JSON.stringify({ at: Date.now(), ...event }) + '\n', 'utf8') }
    catch (error) { host.log?.warn?.('agent journal write failed ' + error.code) }
  }
  const memoryLimit = Math.max(0, Math.min(50, Math.floor(Number(maxMemory) || 0)))
  const budget = Math.max(0, Math.floor(Number(maxMemoryChars) || 0))
  const prefix = '相关长期记忆：\n'
  let off = null
  let accepting = true
  let running = false

  const metaKey = key => 'agent-message-v1:' + createHash('sha256').update(key).digest('hex')
  function read(key) {
    if (entries.get(key)?.status === 'STATE_UNCERTAIN') return entries.get(key)
    if (!durable) return entries.get(key)
    const saved = durable.getMeta(metaKey(key), { strict: true })
    return saved == null ? undefined : JSON.parse(saved)
  }
  function save(key, state) {
    if (!key) return
    if (durable) durable.setMeta(metaKey(key), JSON.stringify(state))
    entries.delete(key)
    entries.set(key, state)
  }
  function reserve(key) {
    if (!key || entries.has(key) || entries.size < messageLimit) return true
    for (const [id, state] of entries) {
      if (['PROCESSING', 'DELIVERY_PENDING', 'STATE_UNCERTAIN'].includes(state.status) || (!durable && state.status === 'RETRYABLE')) continue
      entries.delete(id)
      return true
    }
    return false
  }
  function selectMemories(query, chatId, owner) {
    if (!memoryLimit || budget <= prefix.length) return { memories: [], text: '' }
    const privateChat = chatId === 'private:' + owner
    const opts = { limit: memoryLimit, chatId, owner: privateChat ? owner : '', privateChatOnly: privateChat }
    const relevant = host.memory.recall(query, { ...opts, limit: Math.min(memoryLimit * 3, 50) })
    const recent = host.memory.recall('', opts)
    const ids = new Set()
    const texts = new Set()
    const memories = []
    const lines = []
    let used = prefix.length
    for (const memory of [...relevant, ...recent]) {
      const text = String(memory.text || '').trim()
      const normalized = text.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase()
      if (!text || ids.has(memory.id) || texts.has(normalized)) continue
      const line = '- ' + text
      const length = line.length + Number(lines.length > 0)
      if (used + length > budget) continue
      used += length
      ids.add(memory.id)
      texts.add(normalized)
      memories.push(memory)
      lines.push(line)
      if (lines.length >= memoryLimit) break
    }
    return { memories, text: lines.length ? prefix + lines.join('\n') : '' }
  }

  async function run(event, query, chatId, owner, key, attempt) {
    // Once delivery is attempted, an error is ambiguous. Never resend or rerun a
    // completed model call unless the transport has an explicit idempotency protocol.
    let deliveryStarted = false
    let delivered = false
    try {
      const { memories, text } = selectMemories(query, chatId, owner)
      const info = {
        chat: { kind: chatId.startsWith('group:') ? 'group' : 'private', userId: owner, chatId }, senderId: owner,
      }
      const content = await host.runPrompt([{ type: 'text', text: query }], info)
      const stateContext = []
      if (chatId === 'private:' + owner && Array.isArray(host.contexts)) {
        for (const provider of host.contexts) {
          const value = await provider(info)
          if (typeof value === 'string' && value.trim()) stateContext.push(value)
        }
      }
      if (!accepting) throw new Error('AGENT_STOPPED')
      const prompt = [text, ...stateContext, textOf(content)].filter(Boolean).join('\n\n')
      const reply = String(await modelAsk({
        system: '你是一个有长期记忆的独立对话核心。只回复本轮内容。', text: prompt, chatId,
      }) ?? '').trim()
      if (!reply) throw new Error('AGENT_EMPTY_REPLY')
      if (!accepting) throw new Error('AGENT_STOPPED')
      save(key, { status: 'DELIVERY_PENDING', attempt })
      deliveryStarted = true
      const sent = await host.deliver(chatId, reply)
      if (sent?.failed) throw new Error('AGENT_DELIVERY_FAILED')
      delivered = true
      const sourceMessageId = String(event.messageId || '')
      if (host.memory.add({
        text: '用户说：' + query.slice(0, 200), owner, chatId, sourceMessageId,
        source: 'agent', importance: 0.5,
      }) === false) throw new Error('AGENT_MEMORY_WRITE_FAILED')
      save(key, { status: 'SUCCEEDED', attempt })
      record({ type: 'turn', replyLength: reply.length, recalledMemories: memories.length })
      return reply
    } catch (error) {
      const status = deliveryStarted ? (delivered ? 'DELIVERED_WITH_ERROR' : 'DELIVERY_UNCERTAIN')
        : attempt >= maxAttempts ? 'FAILED' : 'RETRYABLE'
      try {
        save(key, { status, attempt, nextAt: Date.now() + retryDelayMs * 2 ** (attempt - 1) })
      } catch (stateError) {
        // Keep the most conservative in-process record when the durable write fails.
        if (key) entries.set(key, { status: 'STATE_UNCERTAIN', attempt })
        throw new AggregateError([error, stateError], 'AGENT_MESSAGE_STATE_WRITE_FAILED')
      }
      throw error
    }
  }

  function keyOf(event, chatId, owner) {
    return event.messageId ? JSON.stringify([chatId, owner, String(event.messageId)]) : ''
  }
  async function handle(event) {
    const query = String(event?.text || '').trim()
    const owner = String(event?.userId || '')
    if (!accepting || event?.owner !== true || String(host.config?.ownerQQ?.() || '') !== owner || !owner || !query) return
    const chatId = String(event.chatId || '')
    if (chatId !== 'private:' + owner && !/^group:[^:]+$/.test(chatId)) return
    const key = keyOf(event, chatId, owner)
    const prior = key ? read(key) : undefined
    if (prior && (prior.status !== 'RETRYABLE' || Date.now() < prior.nextAt)) return
    if (inFlight.size >= maxInFlight || !reserve(key)) throw new Error('AGENT_AT_CAPACITY')
    const attempt = (prior?.attempt || 0) + 1
    const processing = { status: 'PROCESSING', attempt }
    if (key && typeof durable?.compareMeta === 'function') {
      if (!durable.compareMeta(metaKey(key), prior ? JSON.stringify(prior) : null, JSON.stringify(processing))) return
      entries.set(key, processing)
    } else save(key, processing)
    const task = run(event, query, chatId, owner, key, attempt)
    inFlight.add(task)
    try { return await task } finally { inFlight.delete(task) }
  }

  return {
    start() {
      if (running) return
      if (inFlight.size) throw new Error('AGENT_DRAIN_IN_PROGRESS')
      accepting = running = true
      off = host.on('activity.in', event => handle(event).catch(() => record({ type: 'error', code: 'AGENT_TURN_FAILED' })))
    },
    async stop() {
      accepting = running = false
      const unregister = off
      off = null
      try { unregister?.() } finally { await Promise.allSettled([...inFlight]) }
    },
    handle,
    messageStatus(event) {
      const owner = String(event?.userId || '')
      const key = keyOf(event, String(event.chatId || 'private:' + owner), owner)
      return key ? read(key)?.status : undefined
    },
    journalPath: journal,
  }
}
