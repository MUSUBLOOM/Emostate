import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { bindLedgerStream, createLedgerPeer } from '../emostate/discovery/peer.mjs'
import { openObservationLedger } from '../emostate/discovery/ledger.mjs'
import { MAX_BYTES, digest, frame, readFrames } from '../emostate/discovery/wire.mjs'
import { captureObservationProjection, createObservationEvent, validateObservationEvent } from '../emostate/lib/observation-event.mjs'
import { createSnapshotStore } from '../emostate/lib/persistence.mjs'

const scope = digest('synthetic scope')
const projection = captureObservationProjection({near: 20})
const event = createObservationEvent({ at: 100, prior: projection, before: projection, after: projection,
  sources: [{ eventId: digest('synthetic source'), occasionId: digest('synthetic occasion'), slot: 0 }] })
const head = { scope, sequence: 1, event, digest: digest(event) }
const initial = { scope, lastSequence: 1, acknowledgedSequence: 0, acknowledgedDigest: null, pendingDigests: [head.digest] }
const ack = { scope, sequence: 1, digest: head.digest }
const finish = { scope, lastSequence: 1, acknowledgedSequence: 1, acknowledgedDigest: head.digest, pendingDigests: [] }
const reply = (msg, result) => ({ v: 1, session: msg.session, generation: msg.generation, request: msg.request, op: msg.op, ok: true, result })

test('a rejected reconciliation rolls back and the same ledger connection can commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'emostate-ledger-rollback-'))
  let ledger
  try {
    ledger = openObservationLedger(join(dir, 'ledger.sqlite'), scope, { create: true })
    assert.throws(() => ledger.reconcile(finish), /OBSERVATION_LEDGER_BEHIND/)
    assert.equal(ledger.reconcile(initial), true)
    assert.deepEqual(ledger.record(head), ack)
    assert.equal(ledger.reconcile(finish), true)
  } finally {
    ledger?.close()
    await rm(dir, { recursive: true, force: true })
  }
})

function harness(t, timeoutMs = 500) {
  const input = new PassThrough(), output = new PassThrough(), requests = []
  readFrames(output, message => requests.push(message), error => assert.fail(error))
  const peer = bindLedgerStream({input, output, timeoutMs, terminate: () => {} })
  t.after(peer.close)
  return { peer, requests, input, send: (msg, result) => input.write(frame(reply(msg, result))) }
}

test('start times out against silent peer and excludes delivery', async t => {
  const { peer } = harness(t, 40)
  const boot = peer.reconcile(initial)
  await assert.rejects(peer.record(head), /UNAVAILABLE/)
  await assert.rejects(boot, /TIMEOUT/)
  await assert.rejects(peer.record(head), /UNAVAILABLE/)
})

test('reload fences a late exact ACK for the same persisted head', async t => {
  const { peer, requests, send } = harness(t)
  const boot = peer.reconcile(initial)
  send(requests[0], { checkpointDigest: digest(initial) })
  await boot
  let acknowledged = 0
  const old = assert.rejects(peer.record(head, () => { acknowledged++; return true }), /SUPERSEDED/)
  const fresh = peer.reconcile(initial)
  send(requests[1], ack)
  send(requests[2], { checkpointDigest: digest(initial) })
  await Promise.all([old, fresh])
  assert.equal(acknowledged, 0)
  const current = peer.record(head, () => { acknowledged++; return true })
  send(requests[3], ack)
  assert.deepEqual(await current, ack)
  assert.equal(acknowledged, 1)
})

for (const variant of ['wrong sequence', 'wrong scope', 'wrong digest', 'extra field', 'wrong session', 'wrong request', 'stale generation']) {
  test('rejects ' + variant + ' without local ACK', async t => {
    const { peer, requests, input, send } = harness(t)
    const boot = peer.reconcile(initial)
    send(requests[0], {checkpointDigest:digest(initial)})
    await boot
    let acknowledged = 0
    const pending = peer.record(head, () => { acknowledged++; return true })
    const message = reply(requests[1], {...ack})
    if (variant === 'wrong sequence') message.result.sequence++
    if (variant === 'wrong scope') message.result.scope = digest('different')
    if (variant === 'wrong digest') message.result.digest = digest('different')
    if (variant === 'extra field') message.result.extra = 1
    if (variant === 'wrong session') message.session = '0'.repeat(32)
    if (variant === 'wrong request') message.request++
    if (variant === 'stale generation') message.generation--
    input.write(frame(message))
    await assert.rejects(pending, /BAD_RECORD_ACK|INVALID_REPLY|UNMATCHED_REPLY/)
    assert.equal(acknowledged, 0)
  })
}

test('partial and oversized frames are bounded', async t => {
  const a = harness(t, 40)
  const pending = a.peer.reconcile(initial)
  a.input.write(Buffer.from([0,0]))
  await assert.rejects(pending, /TIMEOUT/)
  const b = harness(t)
  const awaiting = b.peer.reconcile(initial)
  const oversize = Buffer.alloc(4)
  oversize.writeUInt32BE(MAX_BYTES + 1)
  b.input.write(oversize)
  await assert.rejects(awaiting, /FRAME_SIZE/)
})

test('invalid projection and checkpoint are rejected before reaching pipe', async t => {
  const bad = harness(t)
  await assert.rejects(bad.peer.reconcile({...initial, prompt: 'private-synthetic'}), /INVALID_CHECKPOINT/)
  assert.equal(bad.requests.length, 0)
  const {peer, requests, send} = harness(t)
  const boot = peer.reconcile(initial)
  send(requests[0], {checkpointDigest:digest(initial)})
  await boot
  await assert.rejects(peer.record({...head, event:{...event, text:'private-synthetic'}}), /INVALID_ENTRY/)
  assert.equal(requests.length, 1)
})

test('committed ACK dropped in transit, SQLite reopens, exact replay retains one row', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'emostate-ledger-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const openProducer = () => createSnapshotStore(join(directory,'core','state.json'), {
    blank: () => ({ near:20 }), ownerBinding:'synthetic-only', observationScope:scope, eventValidate:validateObservationEvent
  })
  const before = openProducer()
  assert.equal(before.save(before.load(), event), true)
  assert.deepEqual(before.observationCheckpoint(), initial)
  const child = spawn(process.execPath, [fileURLToPath(new URL('../emostate/discovery/worker.mjs', import.meta.url)), directory, scope, 'init'], {
    windowsHide: true, stdio: ['pipe','pipe','ignore'] })
  const exited = once(child, 'close')
  const incoming = new PassThrough()
  const peer = bindLedgerStream({ input: incoming, output: child.stdin, timeoutMs: 2000, terminate: () => child.kill() })
  t.after(async () => { peer.close(); await exited })
  let seen
  const committed = new Promise(resolve => { seen = resolve })
  readFrames(child.stdout, msg => {
    if (msg.op === 'record') { assert.deepEqual(msg.result, ack); seen(); return }
    incoming.write(frame(msg))
  }, error => assert.fail(error))
  assert.equal(await peer.reconcile(before.observationCheckpoint()), true)
  let cleared = 0
  const lost = assert.rejects(peer.record(before.nextObservation(), result => {
    cleared++
    return before.acknowledgeObservation(result)
  }), /CLOSED/)
  await committed
  peer.close()
  await Promise.all([lost, exited])
  assert.equal(cleared, 0)
  const after = openProducer()
  assert.deepEqual(after.nextObservation(), head)
  const resumed = createLedgerPeer({directory,scope})
  try {
    assert.equal(await resumed.reconcile(after.observationCheckpoint()), true)
    assert.deepEqual(await resumed.record(after.nextObservation(), result => {
      cleared++
      return after.acknowledgeObservation(result)
    }), ack)
    assert.equal(cleared, 1)
    const restored = openProducer()
    assert.equal(restored.nextObservation(), null)
    assert.deepEqual(restored.observationCheckpoint(), finish)
    assert.equal(await resumed.reconcile(restored.observationCheckpoint()), true)
  } finally { resumed.close(); await resumed.closed }
  const db = new DatabaseSync(join(directory,'ledger.sqlite'), {readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM observations').get().n,1)
    assert.equal(db.prepare('SELECT digest FROM observations').get().digest, head.digest)
  } finally { db.close() }
})
