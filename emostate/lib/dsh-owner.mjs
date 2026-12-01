import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const ownerMode = 'SINGLE_OWNER_MODE'

// QQ is a canonical decimal identifier. Objects, arrays and booleans are never identities.
export function resolveOwnerIdentity(ctx, profile = {}, env = process.env) {
  const service = ctx?.get?.('config')
  const supplied = typeof service?.ownerQQ === 'function' ? service.ownerQQ() : service?.ownerQQ
  const sources = [
    ['profile', profile.ownerQQ], ['config', supplied], ['environment', env.EMOSTATE_OWNER_QQ],
  ]
  let owner = ''
  const names = []
  for (const [name, value] of sources) {
    if (value == null || (typeof value === 'string' && !value.trim())) continue
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) throw new Error('EMOSTATE_OWNER_INVALID')
    const normalized = String(value).trim()
    if (!/^[1-9]\d{4,11}$/.test(normalized)) throw new Error('EMOSTATE_OWNER_INVALID')
    if (owner && owner !== normalized) throw new Error('EMOSTATE_OWNER_CONFLICT')
    owner = normalized
    names.push(name)
  }
  if (!owner) throw new Error('EMOSTATE_OWNER_REQUIRED')
  const chatId = 'private:' + owner
  return Object.freeze({
    owner, chatId, source: names.join('+'), mode: ownerMode,
    permits(user, chat) { return user === owner && chat === chatId },
  })
}

export function bindDataOwner(root, identity) {
  const file = path.join(root, '.emostate-owner-v1')
  const digest = createHash('sha256').update(identity.mode + '\0' + identity.owner).digest('hex') + '\n'
  if (!fs.existsSync(file)) {
    // R12.1 has no trustworthy owner binding. Adopting an existing state requires migration.
    const bootstrap = new Set(['.emostate-dsh-data-v1', 'identities.json'])
    if (fs.readdirSync(root).some(name => !bootstrap.has(name))) throw new Error('EMOSTATE_LEGACY_OWNER_UNVERIFIED')
    fs.writeFileSync(file, digest, { flag: 'wx', mode: 0o600 })
  }
  const raw = fs.readFileSync(file, 'utf8')
  if (raw.trim().startsWith('{')) { const m = JSON.parse(raw); const expected=createHash('sha256').update(identity.mode + '\0' + identity.owner).digest('hex') + '\n'; if (m.version !== 1 || m.mode !== identity.mode || m.owner !== identity.owner || m.source !== 'LAB_OPERATOR_APPROVED' || m.environment !== 'LAB' || m.digest !== expected) throw new Error('EMOSTATE_DATA_OWNER_MISMATCH') } else if (raw !== digest) throw new Error('EMOSTATE_DATA_OWNER_MISMATCH')
}

export function privateRecordMatches(entry, identity) {
  return entry?.owner === identity.owner && identity.permits(entry.uid, entry.chatId) &&
    typeof entry.messageId === 'string' && !!entry.messageId && Number.isFinite(entry.at) &&
    typeof entry.sessionId === 'string' && !!entry.sessionId && entry.source === 'dsh.inbox' && entry.provenance === 'profile-session-map' && entry.who === 'owner'
}
