import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { bindDataOwner } from './dsh-owner.mjs'

const MODE = 'LAB_OPERATOR_APPROVED'
const challengeName = '.emostate-enroll.json'
const mapName = 'identities.json'
const markerName = '.emostate-owner-v1'
const validOwner = (v) => typeof v === 'string' && /^[1-9]\d{4,11}$/.test(v.trim())

function secureFile(file) {
  try { const s = fs.lstatSync(file); return s.isFile() && s.nlink === 1 && path.relative(file, fs.realpathSync.native(file)) === '' } catch { return false }
}
function atomicJson(file, value, exclusive = false) {
  const tmp = file + `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  let renamed = false
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
    if (exclusive) fs.linkSync(tmp, file)
    else { fs.renameSync(tmp, file); renamed = true }
  } finally {
    if (!renamed) fs.rmSync(tmp, { force: true })
  }
}
export function createChallenge(dataDir, ownerQQ, ttlMs = 10 * 60 * 1000, now = Date.now()) {
  if (!validOwner(ownerQQ)) throw new Error('EMOSTATE_OWNER_INVALID')
  const dir = path.resolve(dataDir); fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, challengeName)
  if (fs.lstatSync(file + '.committing', { throwIfNoEntry: false })) throw new Error('ENROLLMENT_RECOVERY_REQUIRED')
  if (fs.existsSync(file)) throw new Error('ENROLLMENT_PENDING')
  const token = crypto.randomBytes(32).toString('hex')
  atomicJson(file, { version: 1, state: 'ENROLLMENT_PENDING', mode: MODE, owner: ownerQQ.trim(), token, createdAt: now, expiresAt: now + ttlMs }, true)
  return { file, token }
}
export function approveEnrollment({ dataDir, sessionId, token, agent, registry, ownerQQ, now = Date.now() }) {
  if (!validOwner(ownerQQ)) throw new Error('EMOSTATE_OWNER_INVALID')
  const dir = path.resolve(dataDir); const file = path.join(dir, challengeName)
  if (!secureFile(file)) throw new Error('ENROLLMENT_CHALLENGE_UNSAFE')
  const original = fs.readFileSync(file, 'utf8')
  const c = JSON.parse(original)
  if (c.state !== 'ENROLLMENT_PENDING' || c.mode !== MODE) throw new Error('ENROLLMENT_STATE_INVALID')
  if (c.owner !== ownerQQ.trim()) throw new Error('EMOSTATE_OWNER_CONFLICT')
  if (now > c.expiresAt) throw new Error('ENROLLMENT_EXPIRED')
  const a = Buffer.from(String(token)); const b = Buffer.from(c.token)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('ENROLLMENT_TOKEN_INVALID')
  if (!sessionId || typeof sessionId !== 'string' || sessionId === '__proto__') throw new Error('ENROLLMENT_SESSION_INVALID')
  if (!agent || typeof agent !== 'object' || typeof registry?.get !== 'function' || registry.get(sessionId) !== agent) throw new Error('ENROLLMENT_AGENT_UNTRUSTED')
  // Exclusive claim serializes approvals; an interrupted claim requires offline inspection.
  const held = file + '.committing'
  fs.linkSync(file, held)
  let recoveryRequired = false
  try {
    if (fs.readFileSync(held, 'utf8') !== original) throw new Error('ENROLLMENT_CHALLENGE_CHANGED')
    return commitEnrollment()
  } finally {
    if (!recoveryRequired) fs.unlinkSync(held)
  }
  function commitEnrollment() {
    const mapPath = path.join(dir, mapName)
    if (fs.lstatSync(mapPath, { throwIfNoEntry: false }) && !secureFile(mapPath)) throw new Error('ENROLLMENT_MAP_UNSAFE')
    let map = {}
    if (fs.existsSync(mapPath)) { try { map = JSON.parse(fs.readFileSync(mapPath, 'utf8')) } catch { throw new Error('ENROLLMENT_MAP_INVALID') } }
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('ENROLLMENT_MAP_INVALID')
    if (Object.hasOwn(map, sessionId)) throw new Error('ENROLLMENT_SESSION_ALREADY_BOUND')
    const owner = ownerQQ.trim(); const chatId = 'private:' + owner
    map[sessionId] = { owner, chatId, source: MODE, provenance: 'lab-enrollment', approvedAt: now, sessionId }
    const digest = crypto.createHash('sha256').update('SINGLE_OWNER_MODE\0' + owner).digest('hex') + '\n'
    const marker = path.join(dir, markerName)
    if (fs.lstatSync(marker, { throwIfNoEntry: false })) {
      if (!secureFile(marker)) throw new Error('ENROLLMENT_MARKER_UNSAFE')
      bindDataOwner(dir, { owner, mode: 'SINGLE_OWNER_MODE' })
    } else {
      const bootstrap = new Set([challengeName, challengeName + '.committing', mapName,
        '.emostate-dsh-data-v1', 'enrollment-candidates.ndjson', 'enrollment-approval.json'])
      if (fs.readdirSync(dir).some(name => !bootstrap.has(name))) throw new Error('EMOSTATE_LEGACY_OWNER_UNVERIFIED')
      atomicJson(marker, { version: 1, mode: 'SINGLE_OWNER_MODE', owner, source: MODE, environment: 'LAB', digest }, true)
    }
    // Nothing after this atomic rename may re-enable the consumed challenge.
    fs.unlinkSync(file)
    try {
      atomicJson(mapPath, map)
    } catch (error) {
      try { fs.linkSync(held, file) }
      catch (restore) {
        recoveryRequired = true
        throw new AggregateError([error, restore], 'ENROLLMENT_RECOVERY_REQUIRED')
      }
      throw error
    }
    return { sessionId, owner, chatId, source: MODE, mapPath }
  }
}

