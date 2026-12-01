import { join } from 'node:path'
import { openObservationLedger } from './ledger.mjs'
import { digest, exact, frame, readFrames } from './wire.mjs'

const [directory, scope, create] = process.argv.slice(2)
const ledger = openObservationLedger(join(directory, 'ledger.sqlite'), scope, { create: create === 'init' })
let generation = 0, request = 0, session = null, ready = false, blocked = false
function end(code) { ledger.close(); process.exit(code) }
process.stdout.on('error', () => end(1))
process.stdin.on('error', () => end(1))
process.stdin.on('end', () => end(0))
readFrames(process.stdin, message => {
  if (blocked || !exact(message, ['v','session','generation','request','op','body']) || message.v !== 1 ||
      typeof message.session !== 'string' || !/^[a-f0-9]{32}$/.test(message.session) ||
      (session && session !== message.session) || message.request !== ++request ||
      !Number.isSafeInteger(message.generation) || message.generation < 1) throw Error('BAD_REQUEST')
  session = message.session
  const { op, body } = message
  let result, ok = false
  try {
    if (op === 'reconcile') {
      if (message.generation !== generation + 1) throw Error('WRONG_GENERATION')
      generation = message.generation
      ready = false
      if (!exact(body, ['scope','lastSequence','acknowledgedSequence','acknowledgedDigest','pendingDigests']) ||
          !Array.isArray(body.pendingDigests) || body.pendingDigests.length > 512) throw Error('INVALID_CHECKPOINT')
      ready = ledger.reconcile(body) === true
      if (!ready) throw Error('RECONCILE_FAILED')
      result = { checkpointDigest: digest(body) }
    } else if (op === 'record' && ready && message.generation === generation &&
               exact(body, ['scope','sequence','event','digest'])) {
      result = ledger.record(body)
    } else throw Error('UNAVAILABLE')
    ok = true
  } catch { result = null }
  const response = frame({ v: 1, session, generation: message.generation, request, op, ok, result })
  if (!process.stdout.write(response)) {
    blocked = true
    process.stdin.pause()
    process.stdout.once('drain', () => { blocked = false; process.stdin.resume() })
  }
}, () => end(2))
