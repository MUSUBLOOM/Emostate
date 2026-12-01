// Host contract for Emostate Core.
// Core depends on this file; only Aurabot adapters may know Aurabot APIs.

export const HOST_EVENTS = Object.freeze([
  'activity.in',
  'activity.out',
  'activity.silent',
  'activity.other',
  'connection',
])

export class HostError extends Error {
  constructor(code, message = code, cause) {
    super(message)
    this.name = 'HostError'
    this.code = code
    if (cause) this.cause = cause
  }
}

export function asHostError(error, fallback = 'HOST_ERROR') {
  if (error instanceof HostError) return error
  const code = error && typeof error.code === 'string' ? error.code : fallback
  return new HostError(code, error && error.message ? error.message : code, error)
}

export function assertHost(host) {
  if (!host || typeof host !== 'object') throw new HostError('HOST_INVALID', 'host must be an object')
  for (const name of ['now', 'dataDir', 'on', 'every', 'onDispose', 'dispose']) {
    if (typeof host[name] !== 'function') throw new HostError('HOST_INVALID', 'host.' + name + ' missing')
  }
  if (!host.model || typeof host.model.ask !== 'function') throw new HostError('HOST_INVALID', 'host.model.ask missing')
  if (!host.memory || typeof host.memory.canAdd !== 'function' || typeof host.memory.canRecall !== 'function' ||
      typeof host.memory.add !== 'function' || typeof host.memory.recall !== 'function') {
    throw new HostError('HOST_INVALID', 'host.memory.canAdd/canRecall/add/recall missing')
  }
  if (!host.prompt || typeof host.prompt.transform !== 'function') {
    throw new HostError('HOST_INVALID', 'host.prompt.transform missing')
  }
  if (typeof host.deliver !== 'function') throw new HostError('HOST_INVALID', 'host.deliver missing')
  if (!host.config || typeof host.config.ownerQQ !== 'function') throw new HostError('HOST_INVALID', 'host.config.ownerQQ missing')
  return host
}

export function activityEvent(e, now = Date.now()) {
  if (!e || typeof e !== 'object') throw new HostError('EVENT_INVALID', 'activity event required')
  return {
    owner: e.owner === true,
    userId: String(e.userId || ''),
    chatId: String(e.chatId || ''),
    messageId: String(e.messageId || ''),
    text: String(e.text || ''),
    kind: String(e.kind || ''),
    nickname: String(e.nickname || ''),
    at: Number.isFinite(Number(e.at)) ? Number(e.at) : now,
  }
}

export function connectionEvent(state, now = Date.now()) {
  return { state: state === 'connected' || state === 'up' ? 'up' : 'down', at: now }
}

export function promptEvent(content, info = {}, now = Date.now()) {
  return { content, info, at: now }
}
