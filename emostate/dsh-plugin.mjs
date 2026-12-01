// Per-turn systemPrompt.context using the DSH Agent context.
import fs from 'node:fs'
import path from 'node:path'
import { resolveOwnerIdentity, bindDataOwner } from './lib/dsh-owner.mjs'
import crypto from 'node:crypto'
import core from './index.mjs'
import { createDshHost } from './host/dsh.mjs'
import { prepareDshDataDir } from './lib/dsh-data-path.mjs'

export const name = 'emostate-dsh'
export const inject = ['systemPrompt', 'agents']
const activeRoots = new Set()
export const SESSION_LIMIT = 256
const textOf = (content) => Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('') : String(content || '')

function retain(map, key, value, limit) {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) map.delete(map.keys().next().value)
}

export async function applyActive(ctx, profile = {}) {
  const prompt = ctx.get('systemPrompt')
  if (typeof prompt?.context !== 'function' || typeof ctx.effect !== 'function' || typeof ctx.on !== 'function') {
    throw new Error('EMOSTATE_DSH_CONTEXT_UNAVAILABLE')
  }
  const agents = ctx.get('agents')
  if (typeof agents?.get !== 'function') throw new Error('EMOSTATE_AGENT_REGISTRY_REQUIRED')
  const identity = resolveOwnerIdentity(ctx, profile)
  const envDir = process.env.EMOSTATE_DATA_DIR?.trim()
  const profileDir = profile.dataDir?.trim()
  if (envDir && profileDir && path.relative(envDir, profileDir) !== '') throw new Error('EMOSTATE_DATA_DIR_CONFLICT')
  const { dataDir, mapPath, hookLog } = prepareDshDataDir(profileDir || envDir, {
    mapPath: process.env.EMOSTATE_IDENTITY_MAP, hookLog: process.env.EMOSTATE_HOOK_LOG,
  })
  const rootKey = process.platform === 'win32' ? dataDir.toLowerCase() : dataDir
  if (activeRoots.has(rootKey)) throw new Error('EMOSTATE_ALREADY_ACTIVE')
  bindDataOwner(dataDir, identity)
  const readMap = () => {
    const info = fs.lstatSync(mapPath)
    if (!info.isFile() || info.nlink !== 1 || path.relative(mapPath, fs.realpathSync.native(mapPath)) !== '') return {}
    const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
  }
  let snapshot = readMap()
  if (!Object.values(snapshot).some(row => identity.permits(row?.owner, row?.chatId))) throw new Error('EMOSTATE_OWNER_SESSION_REQUIRED')
  const authorizeAgent = agent => {
    const sid = agent?.session?.id
    if (!agent || agents.get(sid) !== agent) return false
    if (typeof sid !== 'string' || !sid || !Object.hasOwn(snapshot, sid)) return false
    const initial = snapshot[sid]
    if (!identity.permits(initial?.owner, initial?.chatId)) return false
    try {
      const map = readMap()
      const row = Object.hasOwn(map, sid) && map[sid]
      return identity.permits(row?.owner, row?.chatId)
    } catch { return false }
  }
  const record = event => {
    try { fs.appendFileSync(hookLog, JSON.stringify({ at: Date.now(), ...event }) + '\n') }
    catch (error) { console.warn('Emostate hook log write failed:', error.code || error.message) }
  }
  const rotationChallengePath = path.join(dataDir, 'rotation-challenge.json')
  const rotationApprovalPath = path.join(dataDir, 'session-rotation-approval.json')
  let rotationChallenge = null
  try {
    if (fs.existsSync(rotationChallengePath)) rotationChallenge = JSON.parse(fs.readFileSync(rotationChallengePath, 'utf8'))
    else {
      rotationChallenge = { version: 1, owner: identity.owner, token: crypto.randomBytes(32).toString('hex'), createdAt: Date.now() }
      fs.writeFileSync(rotationChallengePath, JSON.stringify(rotationChallenge, null, 2), { flag: 'wx', mode: 0o600 })
    }
  } catch { rotationChallenge = null }
  const tryRotate = (agent, sid) => {
    if (!rotationChallenge || !sid || agents.get(sid) !== agent) return false
    let a
    try { a = JSON.parse(fs.readFileSync(rotationApprovalPath, 'utf8')) } catch { return false }
    if (a.decision !== 'ROTATE' || a.owner !== identity.owner || a.newSessionId !== sid) return false
    if (!a.oldSessionId || a.token !== rotationChallenge.token) return false
    const before = readMap()
    if (!Object.hasOwn(before, a.oldSessionId) || Object.hasOwn(before, sid)) return false
    const previous = before[a.oldSessionId]
    if (!identity.permits(previous?.owner, previous?.chatId)) return false
    const after = { ...before }
    delete after[a.oldSessionId]
    after[sid] = { owner: identity.owner, chatId: identity.chatId, source: 'LAB_OPERATOR_APPROVED', provenance: 'lab-session-rotation', approvedAt: Date.now(), sessionId: sid }
    const tmp = mapPath + '.rotate-' + crypto.randomBytes(4).toString('hex')
    fs.writeFileSync(tmp, JSON.stringify(after, null, 2), { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, mapPath)
    snapshot = after
    try { fs.unlinkSync(rotationApprovalPath) } catch {}
    record({ type: 'owner-session-rotated', oldSessionId: a.oldSessionId, newSessionId: sid })
    return true
  }

  const currentQuery = new Map()
  const recallCache = new Map()
  const seenMessages = new Map()
  const explicitOwnerFact = (text, sessionId, messageId) => {
    const s = String(text || '')
    if (!/(记住|记一下|记下|请记住|我的偏好|我喜欢|我不喜欢)/.test(s)) return false
    if (/(不记得|别记|不要记住|忘记|删除记忆)/.test(s)) return false
    const id = 'fact-' + crypto.createHash('sha256').update(sessionId + '\0' + messageId).digest('hex').slice(0, 32)
    return {
      id, text: s.slice(0, 500), owner: identity.owner, about: identity.owner,
      subject: identity.owner, speaker: identity.owner, chatId: identity.chatId,
      source: 'emostate-fact', sourceMessageId: messageId, provenance: 'owner-explicit',
      scope: 'OWNER_PRIVATE', importance: 0.7, tags: ['owner-fact'], confidence: 0.9,
    }
  }

  let host, offClaimed, offState, offPrompt, offEffect, disposal, disposed = false

  function dispose() {
    if (disposal) return disposal
    disposed = true
    // Publish a single completion promise before running any reentrant cleanup.
    disposal = Promise.resolve().then(async () => {
      const errors = []
      for (const off of [offClaimed, offPrompt, offState]) {
        try { await off?.() } catch (error) { errors.push(error) }
      }
      offClaimed = offPrompt = null
      try { await host?.drain() } catch (error) { errors.push(error) }
      activeRoots.delete(rootKey)
      host = null
      currentQuery.clear()
      recallCache.clear()
      seenMessages.clear()
      if (errors.length) throw new AggregateError(errors, 'EMOSTATE_DSH_DISPOSE_FAILED')
    })
    // Immediately stop timers and invalidate core task revisions. Async I/O drains above.
    host?.dispose()
    return disposal
  }

  try {
    activeRoots.add(rootKey)
    host = createDshHost(ctx, { dataDir, authorizeAgent, modelRoute: profile.modelRoute, settings: { proactiveEnabled: profile.proactiveEnabled === true }, drainOnDispose: true }, identity)
    await core.setup({ host, discovery: profile.discovery })
    offClaimed = ctx.on('agent/inbox/claimed', payload => {
      if (disposed) return
      const agent = payload?.agent
      const sid = String(agent?.session?.id || '')
      const text = textOf(payload?.message?.content).trim()
      if (!sid) return
      const message = payload.message
      const messageId = typeof message.id === 'string' && message.id.trim()
      let authorized = authorizeAgent(agent)
      if (!authorized) authorized = tryRotate(agent, sid)
      if (!text || !authorized || !messageId || message.role !== 'user' || message.source?.kind !== 'user') {
        currentQuery.delete(sid)
        recallCache.delete(sid)
        record({ type: 'session-memory-fail-closed', reason: 'unverified input', sessionId: sid })
        return
      }
      const key = JSON.stringify([sid, messageId])
      if (messageId && seenMessages.has(key)) return
      const fact = explicitOwnerFact(text, sid, messageId)
      let isNew
      try { isNew = host.claimActivity(sid, messageId, fact) } catch {
        recallCache.delete(sid)
        currentQuery.delete(sid)
        record({ type: 'activity-rejected', reason: 'receipt-write-failed' })
        return
      }
      if (messageId) retain(seenMessages, key, true, 512)
      retain(currentQuery, sid, { text, turn: payload?.turn }, SESSION_LIMIT)
      recallCache.delete(sid)
      record({ type: 'agent-inbox-claimed', sessionId: sid, turn: payload?.turn, queryHash: crypto.createHash('sha256').update(text).digest('hex').toUpperCase(), queryLength: text.length, messageId })
      if (!isNew) return
      record({ type: 'owner-fact', written: Boolean(fact) })
      host.emit('activity.in', { owner: true, userId: identity.owner, chatId: identity.chatId, source: 'dsh.inbox', provenance: 'profile-session-map', sessionId: sid, text, kind: 'in', messageId, at: Date.now() })
      try {
        if (host.activityCommitted(sid, messageId)) return
      } catch { /* An uncertain commit also requires recovery. */ }
      record({ type: 'activity-recovery-required' })
      void dispose().catch(() => console.error('EMOSTATE_DSH_DISPOSE_FAILED'))

    })
    if (typeof offClaimed !== 'function') { offClaimed = null; throw new Error('EMOSTATE_DSH_EVENT_DISPOSER_REQUIRED') }
    offState = prompt.context({
      name: 'emostate-state', order: 905, interpolate: false,
      text: ({ agent } = {}) => !disposed && currentQuery.has(agent?.session?.id) ? host.renderOwnerContext(agent) : '',
    })
    if (typeof offState !== 'function') throw new Error('EMOSTATE_DSH_CONTEXT_DISPOSER_REQUIRED')
    offPrompt = prompt.context({
      name: 'emostate-memory',
      order: 906,
      text(assemblyContext) {
        if (disposed) return ''
        const agent = assemblyContext?.agent
        const sessionId = String(agent?.session?.id || '')
        if (!authorizeAgent(agent)) return ''
        const cur = currentQuery.get(sessionId)
        if (!cur) return ''
        const cached = recallCache.get(sessionId)
        if (cached) return cached.text
        const hits = host.memory.recall(cur.text, { chatId: identity.chatId, owner: identity.owner, limit: 8 })
        const invocationId = 'hook-' + crypto.randomUUID()
        record({ type: 'session-memory-hook', invocationId, sessionId, turn: cur.turn, queryHash: crypto.createHash('sha256').update(cur.text).digest('hex').toUpperCase(), queryLength: cur.text.length, memoryIds: hits.map(m => m.id), injectedChars: hits.reduce((n, m) => n + String(m.text).length, 0) })
        const text = hits.length ? 'Emostate long-term memory (SQLite):\n' + hits.map(m => '- ' + m.text).join('\n') : ''
        retain(recallCache, sessionId, { text }, SESSION_LIMIT)
        return text
      },
      interpolate: false,
    })
    if (typeof offPrompt !== 'function') { offPrompt = null; throw new Error('EMOSTATE_DSH_PROMPT_DISPOSER_REQUIRED') }
    offEffect = ctx.effect(() => dispose, 'emostate-dsh')
    if (typeof offEffect !== 'function') throw new Error('EMOSTATE_DSH_EFFECT_DISPOSER_REQUIRED')
    console.log(JSON.stringify({ status: 'EMOSTATE_DSH_READY', dataDir, identitySource: identity.source, ownerMode: identity.mode, identityMap: mapPath, autoMemory: true, mode: 'per-turn-context' }))
    return () => disposal ?? offEffect()
  } catch (error) {
    try { await dispose() } catch (cleanup) { throw new AggregateError([error, cleanup], 'EMOSTATE_DSH_SETUP_FAILED') }
    throw error
  }
}

export { apply } from './apply-enrollment.mjs'

