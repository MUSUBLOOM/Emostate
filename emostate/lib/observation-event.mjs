import { createHash } from 'node:crypto'

const FEATURE_VERSION = 'r14-owner-appraisal-v1'
const STATE_KEYS = ['near', 'bond', 'existence', 'identity', 'command', 'residue', 'anger', 'shame', 'shy', 'seek', 'play', 'disgust']
const INTERNAL_KEYS = ['load', 'trust', 'drive', 'steady']
const EVENT_KEYS = ['schema', 'featureVersion', 'sourceType', 'eventId', 'occasionId', 'sourceOccasionIds', 'sources', 'at', 'decay', 'stimulus', 'internalAfter']

export const isObservationId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const observationDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const finiteOrNull = value => Number.isFinite(value) ? (value === 0 ? 0 : value) : null
const validNumber = value => value === null || Number.isFinite(value)
const validTime = value => Number.isSafeInteger(value) && value >= 0

function exactRecord(value, keys) {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const property = Object.getOwnPropertyDescriptor(value, key)
      return property?.enumerable && Object.hasOwn(property, 'value')
    })
}

function arrayOf(value, length, validate) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length !== length ||
      Reflect.ownKeys(value).length !== length + 1) return false
  for (let index = 0; index < length; index++) {
    const property = Object.getOwnPropertyDescriptor(value, index)
    if (!property?.enumerable || !Object.hasOwn(property, 'value') || !validate(property.value)) return false
  }
  return true
}

function validProjection(value) {
  return exactRecord(value, ['state', 'internal']) && arrayOf(value.state, STATE_KEYS.length, validNumber) &&
    arrayOf(value.internal, INTERNAL_KEYS.length, validNumber)
}

export function captureObservationProjection(state) {
  return {
    state: STATE_KEYS.map(key => finiteOrNull(state?.[key])),
    internal: INTERNAL_KEYS.map(key => finiteOrNull(state?.hormones?.[key])),
  }
}

function difference(start, end) {
  const subtract = (from, to) => from.map((value, index) =>
    value === null || to[index] === null ? null : finiteOrNull(to[index] - value))
  return { state: subtract(start.state, end.state), internal: subtract(start.internal, end.internal) }
}

const eventIdentity = sources => observationDigest(sources.map(({ eventId, slot }) => [eventId, slot]))
const occasionIdentity = occasions => occasions.length === 1 ? occasions[0] : observationDigest(occasions)

function validSource(value, withOccasion) {
  return exactRecord(value, withOccasion ? ['eventId', 'slot', 'occasionId'] : ['eventId', 'slot']) &&
    isObservationId(value.eventId) && validTime(value.slot) && (!withOccasion || isObservationId(value.occasionId))
}

export function createObservationEvent({ sources, at, prior, before, after }) {
  if (!Array.isArray(sources) || sources.length < 1 || !arrayOf(sources, sources.length, source => validSource(source, true))) {
    throw new TypeError('INVALID_OBSERVATION_SOURCE')
  }
  if (!validTime(at) || ![prior, before, after].every(validProjection)) throw new TypeError('INVALID_OBSERVATION_PROJECTION')
  const sourceOccasionIds = [...new Set(sources.map(source => source.occasionId))].sort()
  const sourceSlots = sources.map(({ eventId, slot }) => ({ eventId, slot }))
  return {
    schema: 1,
    featureVersion: FEATURE_VERSION,
    sourceType: 'owner-appraisal',
    eventId: eventIdentity(sourceSlots),
    occasionId: occasionIdentity(sourceOccasionIds),
    sourceOccasionIds,
    sources: sourceSlots,
    at,
    decay: difference(prior, before),
    stimulus: difference(before, after),
    internalAfter: after.internal.map(finiteOrNull),
  }
}

export function validateObservationEvent(event) {
  if (!exactRecord(event, EVENT_KEYS) || event.schema !== 1 || event.featureVersion !== FEATURE_VERSION ||
      event.sourceType !== 'owner-appraisal' || !validTime(event.at) ||
      !Array.isArray(event.sources) || event.sources.length < 1 ||
      !arrayOf(event.sources, event.sources.length, source => validSource(source, false)) ||
      !Array.isArray(event.sourceOccasionIds) || event.sourceOccasionIds.length < 1 ||
      event.sourceOccasionIds.length > event.sources.length ||
      !arrayOf(event.sourceOccasionIds, event.sourceOccasionIds.length, isObservationId) ||
      !validProjection(event.decay) || !validProjection(event.stimulus) ||
      !arrayOf(event.internalAfter, INTERNAL_KEYS.length, validNumber)) return false
  const occasions = event.sourceOccasionIds
  return occasions.every((id, index) => index === 0 || id > occasions[index - 1]) &&
    event.eventId === eventIdentity(event.sources) && event.occasionId === occasionIdentity(occasions)
}
