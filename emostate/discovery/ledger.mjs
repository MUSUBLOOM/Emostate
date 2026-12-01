import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isObservationId, validateObservationEvent } from '../lib/observation-event.mjs'

const SCHEMA = 1
const isSequence = value => Number.isSafeInteger(value) && value > 0
const digestPayload = payload => createHash('sha256').update(payload).digest('hex')

function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // BEGIN succeeded. SQLite may already have rolled back an I/O error.
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

export function openObservationLedger(file, scope, { create = false } = {}) {
  if (!isObservationId(scope)) throw new TypeError('INVALID_OBSERVATION_SCOPE')
  if (!create && !existsSync(file)) throw Error('OBSERVATION_LEDGER_MISSING')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL')
    transaction(db, () => {
      const mode = db.prepare('PRAGMA journal_mode').get().journal_mode
      if (!['delete', 'truncate', 'persist', 'wal'].includes(mode)) throw Error('UNSAFE_OBSERVATION_JOURNAL')
      const version = db.prepare('PRAGMA user_version').get().user_version
      if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        if (!create) throw Error('OBSERVATION_LEDGER_UNINITIALIZED')
        db.exec(`CREATE TABLE ledger_identity (
          id INTEGER PRIMARY KEY CHECK(id = 1), scope TEXT NOT NULL
        ) STRICT;
        CREATE TABLE observations (
          sequence INTEGER PRIMARY KEY CHECK(sequence > 0), event_id TEXT NOT NULL,
          digest TEXT NOT NULL, payload TEXT NOT NULL,
          occasion_duplicate INTEGER NOT NULL CHECK(occasion_duplicate IN (0, 1))
        ) STRICT;
        CREATE INDEX observations_by_event ON observations(event_id, sequence);
        CREATE TABLE source_occasions (
          occasion_id TEXT PRIMARY KEY, first_sequence INTEGER NOT NULL REFERENCES observations(sequence)
        ) STRICT;
        PRAGMA user_version=${SCHEMA}`)
        db.prepare('INSERT INTO ledger_identity VALUES (1, ?)').run(scope)
      } else if (version !== SCHEMA) {
        throw Error('UNSUPPORTED_OBSERVATION_LEDGER')
      }
      if (db.prepare('SELECT scope FROM ledger_identity WHERE id = 1').get()?.scope !== scope) {
        throw Error('OBSERVATION_SCOPE_MISMATCH')
      }
      const { count, sequence } = db.prepare('SELECT count(*) AS count, COALESCE(max(sequence), 0) AS sequence FROM observations').get()
      if (count !== sequence || !Number.isSafeInteger(sequence)) throw Error('OBSERVATION_SEQUENCE_GAP')
    })

    const bySequence = db.prepare('SELECT digest, payload, occasion_duplicate FROM observations WHERE sequence = ?')
    const byEvent = db.prepare('SELECT payload FROM observations WHERE event_id = ? ORDER BY sequence LIMIT 1')
    const currentSequence = db.prepare('SELECT COALESCE(max(sequence), 0) AS sequence FROM observations')
    const findOccasion = db.prepare('SELECT first_sequence FROM source_occasions WHERE occasion_id = ?')
    const insertEvent = db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?)')
    const insertOccasion = db.prepare('INSERT INTO source_occasions VALUES (?, ?) ON CONFLICT(occasion_id) DO NOTHING')
    const statusRow = db.prepare(`SELECT COALESCE(max(sequence), 0) AS sequence,
      COALESCE(sum(occasion_duplicate), 0) AS occasionDuplicates FROM observations`)

    const frontier = db.prepare('SELECT count(*) AS count, COALESCE(max(sequence), 0) AS sequence FROM observations')

    function reconcile({ scope: producerScope, lastSequence, acknowledgedSequence, acknowledgedDigest, pendingDigests }) {
      if (producerScope !== scope) throw Error('OBSERVATION_SCOPE_MISMATCH')
      if (!Number.isSafeInteger(lastSequence) || !Number.isSafeInteger(acknowledgedSequence) ||
          acknowledgedSequence < 0 || acknowledgedSequence > lastSequence ||
          !(acknowledgedSequence ? isObservationId(acknowledgedDigest) : acknowledgedDigest === null) ||
          !Array.isArray(pendingDigests) || pendingDigests.length !== lastSequence - acknowledgedSequence ||
          !pendingDigests.every(isObservationId)) throw Error('OBSERVATION_INVALID_CHECKPOINT')
      return transaction(db, () => {
        const { count, sequence } = frontier.get()
        if (count !== sequence || !Number.isSafeInteger(sequence)) throw Error('OBSERVATION_SEQUENCE_GAP')
        if (sequence < acknowledgedSequence) throw Error('OBSERVATION_LEDGER_BEHIND')
        if (sequence > lastSequence) throw Error('OBSERVATION_LEDGER_AHEAD')
        if (acknowledgedSequence && read(acknowledgedSequence)?.digest !== acknowledgedDigest) {
          throw Error('OBSERVATION_ACK_DIGEST_MISMATCH')
        }
        for (let seq = acknowledgedSequence + 1; seq <= sequence; seq++) {
          if (read(seq)?.digest !== pendingDigests[seq - acknowledgedSequence - 1]) {
            throw Error('OBSERVATION_PENDING_DIGEST_MISMATCH')
          }
        }
        return true
      })
    }

    function record(entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('INVALID_OBSERVATION_ENTRY')
      if (entry.scope !== scope) throw Error('OBSERVATION_SCOPE_MISMATCH')
      const { sequence, event, digest } = entry
      if (!isSequence(sequence) || !isObservationId(digest) || !validateObservationEvent(event)) {
        throw new TypeError('INVALID_OBSERVATION_ENTRY')
      }
      const payload = JSON.stringify(event)
      if (digestPayload(payload) !== digest) throw new TypeError('OBSERVATION_DIGEST_MISMATCH')
      return transaction(db, () => {
        const receipt = { scope, sequence, digest }
        const existing = bySequence.get(sequence)
        if (existing) {
          if (existing.digest !== digest || existing.payload !== payload) throw Error('OBSERVATION_SEQUENCE_CONFLICT')
          return receipt
        }
        if (sequence !== currentSequence.get().sequence + 1) throw Error('OBSERVATION_SEQUENCE_GAP')

        const previous = byEvent.get(event.eventId)
        if (previous) {
          const original = JSON.parse(previous.payload)
          const tuples = sources => sources.map(({ eventId, slot }) => [eventId, slot])
          if (JSON.stringify(tuples(original.sources)) !== JSON.stringify(tuples(event.sources)) ||
              JSON.stringify(original.sourceOccasionIds) !== JSON.stringify(event.sourceOccasionIds)) {
            throw Error('OBSERVATION_SOURCE_CONFLICT')
          }
        }
        // Preserve every producer sequence. Overlap excludes support without suppressing delivery.
        const duplicate = Boolean(previous) || event.sourceOccasionIds.some(id => findOccasion.get(id))
        const inserted = insertEvent.run(sequence, event.eventId, digest, payload, Number(duplicate))
        if (inserted.changes !== 1) throw Error('OBSERVATION_WRITE_FAILED')
        for (const id of event.sourceOccasionIds) {
          insertOccasion.run(id, sequence)
          if (!findOccasion.get(id)) throw Error('OBSERVATION_WRITE_FAILED')
        }
        return receipt
      })
    }

    function read(sequence) {
      if (!isSequence(sequence)) throw new TypeError('INVALID_OBSERVATION_SEQUENCE')
      const row = bySequence.get(sequence)
      if (!row) return null
      const event = JSON.parse(row.payload)
      if (!validateObservationEvent(event) || digestPayload(row.payload) !== row.digest) throw Error('CORRUPT_OBSERVATION_ENTRY')
      return { scope, sequence, event, digest: row.digest, occasionDuplicate: row.occasion_duplicate === 1 }
    }

    let closed = false
    return {
      record,
      read,
      reconcile,
      status: () => ({ scope, ...statusRow.get() }),
      close() {
        if (closed) return
        db.close()
        closed = true
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
