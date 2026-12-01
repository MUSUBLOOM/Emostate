import { createHmac } from 'node:crypto'
export { acquireSnapshotWriter as acquireOutboxWriter } from './persistence.mjs'

const id = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512
const stableMessageId = value => id(value) && value.trim() === value &&
  !/^[+-]?0+$/.test(value) && !/[\u0000-\u001f\u007f]/.test(value)

export function configureObservationOutbox(options) {
  if (!options || !/^[0-9a-f]{64}$/.test(options.scope) ||
      !(options.key instanceof Uint8Array) || options.key.length !== 32 ||
      (options.record !== undefined && typeof options.record !== 'function') ||
      (options.reconcile !== undefined && typeof options.reconcile !== 'function') ||
      (options.refreshCheckpoint !== undefined && (!options.reconcile || typeof options.refreshCheckpoint !== 'function')) ||
      (options.record === undefined) !== (options.reconcile === undefined) ||
      (options.capacity !== undefined && (!Number.isSafeInteger(options.capacity) || options.capacity < 1 || options.capacity > 512))) {
    throw new TypeError('INVALID_OBSERVATION_OUTBOX_CONFIG')
  }
  const key = Buffer.from(options.key)
  const hash = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex')
  const scope = hash('emostate-observation-scope-v1', options.scope)
  return {
    scope, capacity: options.capacity, record: options.record, reconcile: options.reconcile,
    refreshCheckpoint: options.refreshCheckpoint,
    source(activity, slot) {
      if (activity?.owner !== true || !id(activity.chatId) || !id(activity.userId) || !stableMessageId(activity.messageId)) return null
      const occasionId = hash('owner-appraisal-occasion', scope, activity.userId, activity.chatId, activity.messageId)
      return { eventId: hash('owner-appraisal-source', occasionId), occasionId, slot }
    },
  }
}

export function reconcileObservationOutbox(store, observer) {
  const checkpoint = store.observationCheckpoint()
  if (checkpoint.acknowledgedSequence && !checkpoint.acknowledgedDigest) {
    throw Error('OBSERVATION_LEGACY_ACK_UNVERIFIED')
  }
  if (!observer.reconcile) {
    if (checkpoint.acknowledgedSequence) throw Error('OBSERVATION_LEDGER_REQUIRED')
    return
  }
  if (observer.reconcile(checkpoint) !== true) throw Error('OBSERVATION_RECONCILIATION_UNVERIFIED')
}

export function startOutboxDelivery({ store, observer, active, diagnostics, onSpace }) {
  let timer = null, running = false, failures = 0
  function kick() {
    if (!observer.record || running || timer !== null || !active() || !store.nextObservation()) return
    timer = diagnostics.timeout(() => {
      timer = null
      return deliver()
    }, failures ? Math.min(5000, 100 * 2 ** Math.min(failures, 6)) : 0, 'observation-outbox')
  }
  async function deliver() {
    if (!active()) return
    const head = store.nextObservation()
    if (!head) return
    running = true
    try {
      const receipt = await observer.record(head)
      if (!active()) return
      if (!store.acknowledgeObservation(receipt)) throw new Error('OBSERVATION_ACK_REJECTED')
      failures = 0
      diagnostics.success('observation-ack')
      onSpace()
    } catch {
      if (!active()) return
      failures++
      diagnostics.failure('observation-delivery', new Error('OBSERVATION_DELIVERY_FAILED'))
    } finally {
      running = false
      kick()
    }
  }
  return kick
}
