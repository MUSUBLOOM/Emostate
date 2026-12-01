import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { validSelfModel, validIntents, validProactiveAttempts } from './agency.mjs'

const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const numeric = (obj, keys) => keys.every((key) => !(key in obj) || (typeof obj[key] === 'number' && Number.isFinite(obj[key])))
const numbers = ['at', 'lastOwnerAt', 'ownerMsgsToday', 'near', 'density', 'exclusive', 'command', 'corrected', 'initiative', 'existence', 'identity', 'bond', 'residue', 'residueAt', 'gaps', 'gapMin', 'echoStrength', 'lastSoloAt', 'soloCount', 'lastWeekAt', 'decayAt']

// Validate the fields we consume; retain unknown fields for forward compatibility.
export function validState(value) {
  if (!record(value) || !numeric(value, numbers)) return false
  if ('proactiveAttempts' in value && !validProactiveAttempts(value.proactiveAttempts)) return false
  if ('selfModel' in value && !validSelfModel(value.selfModel)) return false
  if ('intents' in value && !validIntents(value.intents)) return false
  if ('people' in value && (!record(value.people) || !Object.entries(value.people).every(([id, p]) =>
    /^\d+$/.test(id) && record(p) && ['bond', 'trust', 'disgust', 'lastAt'].every((k) => typeof p[k] === 'number' && Number.isFinite(p[k]))))) return false
  for (const key of ['day', 'digestDay', 'soloDay', 'lastText', 'weekText']) {
    if (key in value && typeof value[key] !== 'string') return false
  }
  for (const key of ['events', 'history', 'thoughts', 'weeks']) {
    if (!(key in value)) continue
    if (!Array.isArray(value[key]) || !value[key].every((x) => record(x) && numeric(x, ['at', 'n', 'b', 'e', 'i', 'r', 'w']) &&
      (!('text' in x) || typeof x.text === 'string') && (!('k' in x) || typeof x.k === 'string'))) return false
  }
  if ('cues' in value && (!record(value.cues) || !Object.values(value.cues).every((x) =>
    record(x) && numeric(x, ['n', 's', 'at']) && (!('k' in x) || typeof x.k === 'string')))) return false
  if ('lastMem' in value && (!record(value.lastMem) || !Object.values(value.lastMem).every((x) => typeof x === 'number' && Number.isFinite(x)))) return false
  for (const key of ['echo', 'mt', 'soloLine']) {
    if (!(key in value) || value[key] === null) continue
    const x = value[key]
    if (!record(x) || !numeric(x, ['at', 'w']) || ('text' in x && typeof x.text !== 'string') || ('k' in x && typeof x.k !== 'string')) return false
  }
  return true
}

const OUTBOX = '_r15ObservationOutbox'
const renameRetryWait = process.platform === 'win32' ? new Int32Array(new SharedArrayBuffer(4)) : null
const checksum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const counter = value => Number.isSafeInteger(value) && value >= 0
const validScope = value => typeof value === 'string' && value.length > 0 && value.length <= 200
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

// Both production modes own state.json. SQLite releases the reservation on process exit.
export async function acquireSnapshotWriter(directory, { canonicalRoot = false } = {}) {
  const { DatabaseSync } = await import('node:sqlite')
  fs.mkdirSync(directory, { recursive: true })
  if (canonicalRoot && path.relative(directory, fs.realpathSync.native(directory)) !== '') {
    throw Error('OBSERVATION_DIRECTORY_UNSAFE')
  }
  const lease = new DatabaseSync(path.join(directory, '.r15-outbox-writer.sqlite'))
  try {
    lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
  } catch (error) {
    lease.close()
    throw new Error('OBSERVATION_WRITER_UNAVAILABLE', { cause: error })
  }
  let closed = false
  return () => {
    if (closed) return
    lease.close()
    closed = true
  }
}

const seal = queue => ({ ...queue, digest: checksum([queue.version, queue.scope, queue.lastSequence,
  queue.acknowledgedSequence, ...(queue.version === 2 ? [queue.acknowledgedDigest] : []), queue.entries]) })
function validQueue(queue) {
  const keys = ['version', 'scope', 'lastSequence', 'acknowledgedSequence', 'entries', 'digest']
  if (queue?.version === 2) keys.push('acknowledgedDigest')
  if (!exact(queue, keys) || ![1, 2].includes(queue.version) || !validScope(queue.scope) || !counter(queue.lastSequence) ||
      !counter(queue.acknowledgedSequence) || !Array.isArray(queue.entries) ||
      queue.lastSequence - queue.acknowledgedSequence !== queue.entries.length ||
      (queue.version === 2 && !(queue.acknowledgedSequence === 0 ? queue.acknowledgedDigest === null : validDigest(queue.acknowledgedDigest)))) return false
  return queue.entries.every((entry, i) => exact(entry, ['sequence', 'event', 'digest']) &&
    entry.sequence === queue.acknowledgedSequence + i + 1 && record(entry.event) &&
    checksum(entry.event) === entry.digest) && seal(queue).digest === queue.digest
}

// One process owns the in-memory state. Disk is a recoverable snapshot, never
// silently reloaded between callbacks. External edits require explicit reload.
export function createSnapshotStore(file, { blank, ownerBinding, onIssue = () => {}, io = fs, observationScope, observationCapacity = 512, eventValidate = record }) {
  if (observationScope !== undefined && !validScope(observationScope)) throw Error('INVALID_OBSERVATION_SCOPE')
  if (!Number.isSafeInteger(observationCapacity) || observationCapacity < 1) throw Error('INVALID_OBSERVATION_CAPACITY')
  if (typeof eventValidate !== 'function') throw Error('INVALID_EVENT_VALIDATOR')
  const validateEvent = event => {
    try { return record(event) && eventValidate(event) === true } catch { return false }
  }
  let queue = null
  let loaded = false
  let blocked = false
  let cached = null
  let snapshot = null
  let hadFile = false
  let lastIssue = ''

  function fail(code) {
    blocked = true
    if (code !== lastIssue) {
      lastIssue = code
      try { onIssue(code) } catch {}
    }
    return null
  }

  function read() {
    try { return io.readFileSync(file, 'utf8') }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  function reload() {
    loaded = true
    let raw
    try { raw = read() } catch { return fail('state_read_failed') }
    if (raw === null && hadFile) return fail('state_missing')
    if (raw !== null) hadFile = true
    let data
    try { data = raw === null ? {} : JSON.parse(raw) } catch { return fail('state_invalid_json') }
    if (!validState(data)) return fail('state_invalid_shape')
    if (ownerBinding && raw !== null && data.ownerBinding !== ownerBinding) return fail('state_owner_mismatch')
    const storedQueue = data[OUTBOX]
    if (OUTBOX in data && (!validQueue(storedQueue) ||
      (observationScope && storedQueue.scope !== observationScope))) return fail('state_outbox_invalid')
    if (storedQueue && !storedQueue.entries.every(entry => validateEvent(entry.event))) return fail('state_observation_invalid')
    delete data[OUTBOX]
    const merged = { ...blank(), ...data, ...(ownerBinding ? { ownerBinding } : {}) }
    if (!validState(merged)) return fail('state_invalid_shape')
    queue = storedQueue ?? null
    cached = merged
    snapshot = raw
    hadFile = raw !== null
    blocked = false
    lastIssue = ''
    return cached
  }

  function load() { return loaded ? (blocked ? null : cached) : reload() }

  function unchanged() {
    try {
      if (read() !== snapshot) { fail('state_external_change'); return false }
      return true
    } catch { fail('state_read_failed'); return false }
  }

  function writeSnapshot(raw) {
    if (!unchanged()) return false
    let temp = ''
    let fd
    try {
      io.mkdirSync(path.dirname(file), { recursive: true })
      temp = file + '.tmp-' + randomUUID()
      fd = io.openSync(temp, 'wx', 0o600)
      io.writeFileSync(fd, raw, 'utf8')
      io.fsyncSync(fd)
      io.closeSync(fd)
      fd = undefined
      for (let delay = 10; ; delay *= 2) {
        // Recheck before each replace, including after a Windows sharing conflict.
        if (!unchanged()) return false
        try {
          io.renameSync(temp, file)
          break
        } catch (error) {
          if (!renameRetryWait || error.code !== 'EPERM' || delay > 80) throw error
          Atomics.wait(renameRetryWait, 0, 0, delay)
        }
      }
      temp = ''
      snapshot = raw
      hadFile = true
      return true
    } catch { fail('state_write_failed'); return false }
    finally {
      if (fd !== undefined) { try { io.closeSync(fd) } catch {} }
      if (temp) { try { io.unlinkSync(temp) } catch {} }
    }
  }

  function canEnqueueObservation() {
    if (!loaded) load()
    return Boolean(observationScope && !blocked && (queue?.entries.length ?? 0) < observationCapacity &&
      (queue?.lastSequence ?? 0) < Number.MAX_SAFE_INTEGER)
  }

  function save(state, event) {
    if (!loaded) load()
    if (blocked) return false
    if (!validState(state) || OUTBOX in state) { fail('state_invalid_shape'); return false }
    let next = queue
    let raw
    try {
      if (event !== undefined) {
        if (!canEnqueueObservation()) return false
        const copy = JSON.parse(JSON.stringify(event))
        if (!validateEvent(copy)) { fail('state_observation_invalid'); return false }
        const current = queue ?? { version: 2, scope: observationScope, lastSequence: 0,
          acknowledgedSequence: 0, acknowledgedDigest: null, entries: [] }
        const entry = { sequence: current.lastSequence + 1, event: copy, digest: checksum(copy) }
        next = seal({ ...current, lastSequence: entry.sequence, entries: [...current.entries, entry] })
      }
      raw = JSON.stringify(next ? { ...state, [OUTBOX]: next } : state)
    } catch { fail('state_write_failed'); return false }
    if (!writeSnapshot(raw)) return false
    queue = next
    cached = state
    return true
  }

  function nextObservation() {
    if (!loaded) load()
    if (!observationScope || blocked || !queue?.entries.length) return null
    return { scope: queue.scope, ...structuredClone(queue.entries[0]) }
  }

  function observationCheckpoint() {
    if (!loaded) load()
    return {
      scope: observationScope,
      lastSequence: queue?.lastSequence ?? 0,
      acknowledgedSequence: queue?.acknowledgedSequence ?? 0,
      acknowledgedDigest: queue?.acknowledgedDigest ?? null,
      pendingDigests: queue?.entries.map(entry => entry.digest) ?? [],
    }
  }

  function acknowledgeObservation(receipt) {
    const head = nextObservation()
    if (!head || !exact(receipt, ['scope', 'sequence', 'digest']) || receipt.scope !== queue.scope ||
        receipt.sequence !== head.sequence || receipt.digest !== head.digest) return false
    const next = seal({ ...queue, version: 2, entries: queue.entries.slice(1), acknowledgedSequence: head.sequence,
      acknowledgedDigest: head.digest })
    // ACK uses the committed image so mutable caller state cannot leak into disk.
    const state = JSON.parse(snapshot)
    state[OUTBOX] = next
    if (!writeSnapshot(JSON.stringify(state))) return false
    queue = next
    return true
  }

  return { load, reload, save, nextObservation, observationCheckpoint,
    acknowledgeObservation, canEnqueueObservation, isBlocked: () => blocked }
}
