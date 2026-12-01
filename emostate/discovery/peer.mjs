import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { exact, frame, digest, readFrames } from './wire.mjs'
import { isObservationId, validateObservationEvent } from '../lib/observation-event.mjs'

const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url))

// The caller provisions the Ledger directory and supervises a single peer.
// The child inherits only the two point-to-point protocol handles and stderr is discarded.
export function createLedgerPeer({ directory, scope, create = false, timeoutMs = 3000 }) {
  if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/.test(scope) || typeof directory !== 'string' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw Error('INVALID_CONFIG')
  const child = spawn(process.execPath, [worker, directory, scope, create ? 'init' : 'open'], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  const peer = bindLedgerStream({ input: child.stdout, output: child.stdin, timeoutMs,
    terminate: () => { child.stdin.destroy(); child.stdout.destroy(); child.kill() } })
  child.once('error', peer.close)
  child.once('exit', peer.close)
  return { ...peer, closed }
}

export function bindLedgerStream({ input, output, timeoutMs, terminate }) {
  const session = randomBytes(16).toString('hex')
  const pending = new Map()
  let generation = 0, issued = 0, ready = false, stopped = false
  function close(error = Error('PEER_CLOSED')) {
    if (stopped) return
    stopped = true
    ready = false
    stopReading()
    for (const slot of pending.values()) {
      clearTimeout(slot.timer)
      slot.reject(error instanceof Error ? error : Error('PEER_CLOSED'))
    }
    pending.clear()
    terminate()
  }
  const stopReading = readFrames(input, receive, close, timeoutMs)
  input.on('error', close)
  input.once('end', close)
  output.on('error', close)
  function receive(message) {
    if (!exact(message, ['v','session','generation','request','op','ok','result']) ||
        message.v !== 1 || message.session !== session || typeof message.ok !== 'boolean') throw Error('INVALID_REPLY')
    const slot = pending.get(message.request)
    if (!slot || slot.generation !== message.generation || slot.op !== message.op) throw Error('UNMATCHED_REPLY')
    pending.delete(message.request)
    clearTimeout(slot.timer)
    if (slot.generation !== generation) return
    if (!message.ok) { slot.reject(Error('LEDGER_REFUSED')); return }
    try { slot.resolve(slot.accept(message.result)) }
    catch (error) { slot.reject(error); close(error) }
  }
  function send(op, body, accept) {
    if (stopped || pending.size >= 2) throw Error('PEER_UNAVAILABLE')
    const request = issued + 1
    const bytes = frame({ v: 1, session, generation, request, op, body })
    issued = request
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => close(Error('REQUEST_TIMEOUT')), timeoutMs)
      pending.set(request, { op, generation, accept, resolve, reject, timer })
      try { output.write(bytes) } catch (error) { close(error) }
    })
  }
  async function reconcile(checkpoint) {
    if (stopped || [...pending.values()].some(slot => slot.op === 'reconcile') ||
        pending.size >= 2) throw Error('PEER_UNAVAILABLE')
    ready = false
    generation++
    for (const slot of pending.values()) slot.reject(Error('GENERATION_SUPERSEDED'))
    try {
      if (!exact(checkpoint, ['scope','lastSequence','acknowledgedSequence','acknowledgedDigest','pendingDigests']))
        throw Error('INVALID_CHECKPOINT')
      const { scope, lastSequence, acknowledgedSequence, acknowledgedDigest, pendingDigests } = checkpoint
      if (!isObservationId(scope) || !Number.isSafeInteger(lastSequence) || !Number.isSafeInteger(acknowledgedSequence) ||
          acknowledgedSequence < 0 || lastSequence < acknowledgedSequence ||
          !(acknowledgedSequence ? isObservationId(acknowledgedDigest) : acknowledgedDigest === null) ||
          !Array.isArray(pendingDigests) || pendingDigests.length !== lastSequence - acknowledgedSequence ||
          pendingDigests.length > 512) throw Error('INVALID_CHECKPOINT')
      const hashes = []
      for (let i = 0; i < pendingDigests.length; i++) {
        const value = Object.getOwnPropertyDescriptor(pendingDigests, i)?.value
        if (!isObservationId(value)) throw Error('INVALID_CHECKPOINT')
        hashes.push(value)
      }
      const body = { scope, lastSequence, acknowledgedSequence, acknowledgedDigest, pendingDigests: hashes }
      const expected = digest(body)
      return await send('reconcile', body, result => {
        if (!exact(result, ['checkpointDigest']) || result.checkpointDigest !== expected) throw Error('BAD_CHECKPOINT_ACK')
        ready = true
        return true
      })
    } catch (error) {
      // A local encode error may have consumed the generation without writing its frame.
      // End the session instead of risking inconsistent ordering on a subsequent attempt.
      close(error)
      throw error
    }
  }
  async function record(entry, acknowledge) {
    if (!ready || pending.size || stopped) throw Error('PEER_UNAVAILABLE')
    if (acknowledge !== undefined && typeof acknowledge !== 'function') throw Error('INVALID_ACK_CALLBACK')
    if (!exact(entry, ['scope','sequence','event','digest']) || !isObservationId(entry.scope) ||
        !Number.isSafeInteger(entry.sequence) || entry.sequence < 1 || !isObservationId(entry.digest) ||
        !validateObservationEvent(entry.event) || digest(entry.event) !== entry.digest) throw Error('INVALID_ENTRY')
    const { scope, sequence, digest: expected } = entry
    return send('record', entry, result => {
      if (!exact(result, ['scope','sequence','digest']) || result.scope !== scope ||
          result.sequence !== sequence || result.digest !== expected) throw Error('BAD_RECORD_ACK')
      // Synchronous checkpoint mutation at the generation check, for a lifecycle-aware owner.
      if (acknowledge && acknowledge(result) !== true) throw Error('LOCAL_ACK_REJECTED')
      return result
    })
  }
  return { reconcile, record, close }
}
