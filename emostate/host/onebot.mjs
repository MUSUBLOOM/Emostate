// Independent OneBot v11 adapter. No Aurabot code.
import { createStandaloneHost } from './standalone.mjs'

const textOf = (event) => {
  const parts = Array.isArray(event?.message) ? event.message : []
  return parts.filter((p) => p?.type === 'text').map((p) => p.data?.text || '').join('') || String(event?.raw_message || '')
}
const safe = (v) => (v === undefined || v === null ? '' : String(v))

export function createOneBotHost(options = {}) {
  const base = String(options.baseUrl || 'http://127.0.0.1:3000').replace(/\/$/, '')
  const token = String(options.token || '')
  const selfId = safe(options.selfId)
  const ownerQQ = safe(options.ownerQQ)
  const host = createStandaloneHost({ ...options, ownerQQ })
  const call = async (action, params) => {
    if (typeof options.fetch !== 'function' && typeof fetch !== 'function') throw new Error('ONEBOT_FETCH_UNAVAILABLE')
    const f = options.fetch || fetch
    const headers = { 'content-type': 'application/json' }
    if (token) headers.authorization = 'Bearer ' + token
    const res = await f(base + '/' + action, { method: 'POST', headers, body: JSON.stringify(params) })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || (body.status && body.status !== 'ok') || (body.retcode !== undefined && body.retcode !== 0)) {
      throw new Error('ONEBOT_API_FAILED ' + action + ' ' + (body.message || res.status))
    }
    return body
  }
  const deliverOriginal = host.deliver
  const baseDispose = host.dispose.bind(host)
  const baseStart = host.start.bind(host)
  host.deliver = async (chatId, text) => {
    const id = String(chatId || '')
    const m = id.match(/^(private|group):(.+)$/)
    if (!m) throw new Error('ONEBOT_TARGET_INVALID')
    try {
      if (m[1] === 'private') await call('send_private_msg', { user_id: Number(m[2]), message: String(text) })
      else await call('send_group_msg', { group_id: Number(m[2]), message: String(text) })
      return { failed: 0 }
    } catch (error) {
      if (options.onDeliveryError) options.onDeliveryError(error)
      return { failed: 1 }
    }
  }
  const ingest = (event) => {
    if (!event || event.post_type !== 'message') return false
    const uid = safe(event.user_id)
    if (!uid || uid === selfId) return false
    const text = textOf(event)
    if (!text) return false
    const kind = event.message_type === 'group' ? 'group' : 'private'
    const chatId = kind === 'group' ? 'group:' + safe(event.group_id) : 'private:' + uid
    const sourceId = event.message_id ?? event.messageId
    const messageId = typeof sourceId === 'string' || Number.isSafeInteger(sourceId) ? safe(sourceId) : ''
    host.emit('activity.in', { owner: uid === ownerQQ, userId: uid, chatId, text, kind: 'in', nickname: safe(event.sender?.nickname), messageId, at: Date.now() })
    return true
  }
  let socket
  const start = async () => {
    baseStart()
    if (!options.wsUrl) return
    const ws = new WebSocket(options.wsUrl + (token ? '?access_token=' + encodeURIComponent(token) : ''))
    socket = ws
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }) })
    ws.addEventListener('message', (ev) => { try { ingest(JSON.parse(ev.data)) } catch {} })
  }
  const dispose = () => { try { socket?.close() } catch {}; baseDispose() }
  return Object.assign(host, { deliver: host.deliver, deliverOriginal, ingest, start, dispose, oneBotCall: call })
}
