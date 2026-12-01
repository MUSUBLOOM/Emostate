import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import nativeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import core from '../emostate/index.mjs'
import { createOneBotHost } from '../emostate/host/onebot.mjs'
import { createAurabotHost } from '../emostate/host/aurabot.mjs'
import { setupWithDiscovery } from '../emostate/discovery/setup.mjs'
import { createSnapshotStore } from '../emostate/lib/persistence.mjs'

const ownerQQ = '700001'
const privateText = 'synthetic private observation fixture'
const modelAsk = async () => JSON.stringify({ d: { bond: 4 }, h: { trust: 3 }, t: 'synthetic', why: 'private model text' })
const openOneBot = dataDir => createOneBotHost({ dataDir, ownerQQ, modelAsk, settings: { proactiveEnabled: false }, drainOnDispose: true })
const oneBotMessage = (id, other = {}) => ({
  post_type: 'message', message_type: 'private', user_id: ownerQQ, message_id: id, raw_message: privateText, ...other,
})
const snapshot = dir => JSON.parse(nativeFs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
const ledgerFile = dir => path.join(dir, 'discovery', 'ledger.sqlite')

async function makeFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'emostate-discovery-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function rows(dir) {
  const db = new DatabaseSync(ledgerFile(dir), { readOnly: true })
  try {
    return db.prepare('SELECT sequence, payload, digest, occasion_duplicate FROM observations ORDER BY sequence').all()
  } finally { db.close() }
}

async function waitForAck(dir, sequence) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const outbox = snapshot(dir)._r15ObservationOutbox
    if (outbox?.acknowledgedSequence === sequence) return outbox
    await delay(35)
  }
  const state = snapshot(dir)
  const log = await fs.readFile(path.join(dir, 'logs', 'emostate.log'), 'utf8').catch(() => '')
  assert.fail('observation was not acknowledged ' + JSON.stringify({
    lastOwnerAt: state.lastOwnerAt, appraisalCount: state.judgeLog?.length,
    lastSequence: state._r15ObservationOutbox?.lastSequence,
    rows: rows(dir).length,
    recentDiagnostics: log.split('\n').filter(line => /model-gate|自评|warn|WARN/.test(line)).slice(-10),
  }))
}

test('OneBot starts normally and keeps the protocol message ID', async t => {
  const host = openOneBot(await makeFixture(t))
  try {
    const ids = []
    let started = false
    host.on('connection', () => { started = true })
    host.on('activity.in', event => ids.push(event.messageId))
    await host.start()
    assert.equal(started, true)
    host.ingest(oneBotMessage(-42))
    host.ingest(oneBotMessage(0, { messageId: 'wrong fallback' }))
    host.ingest(oneBotMessage(undefined, { messageId: 'legacy' }))
    assert.deepEqual(ids, ['-42', '0', 'legacy'])
  } finally {
    host.dispose()
    await host.drain()
  }
})

test('OneBot commits redacted observations and resumes the same ledger after opting out', async t => {
  const dir = await makeFixture(t)
  let host = openOneBot(dir)
  const stop = async () => { host.dispose(); await host.drain() }
  try {
    await setupWithDiscovery(core, host)
    await host.start()
    await assert.rejects(fs.stat(ledgerFile(dir)), { code: 'ENOENT' })
    await stop()

    host = openOneBot(dir)
    await setupWithDiscovery(core, host, { enabled: true })
    await host.start()
    host.ingest(oneBotMessage(-424242))
    const first = await waitForAck(dir, 1)
    assert.deepEqual(first.entries, [])
    const [row] = rows(dir)
    assert.equal(row.digest, first.acknowledgedDigest)
    assert.equal(row.sequence, 1)
    for (const raw of [ownerQQ, privateText, 'private model text', '-424242']) assert.equal(row.payload.includes(raw), false)
    await stop()

    host = openOneBot(dir)
    await setupWithDiscovery(core, host, { enabled: false })
    const expectedAppraisal = Date.now()
    host.ingest(oneBotMessage(-424243))
    const deadline = Date.now() + 10000
    while (Date.now() < deadline && !(Number(snapshot(dir).judgeLog?.at(-1)?.at) >= expectedAppraisal)) await delay(35)
    const disabledState = snapshot(dir)
    assert.ok(Number(disabledState.judgeLog?.at(-1)?.at) >= expectedAppraisal, 'regular appraisal persisted after disabling Discovery')
    assert.equal(disabledState._r15ObservationOutbox.lastSequence, 1)
    assert.equal(rows(dir).length, 1)
    await stop()

    host = openOneBot(dir)
    await setupWithDiscovery(core, host, { enabled: true })
    host.ingest(oneBotMessage(-424242))
    const duplicate = await waitForAck(dir, 2)
    assert.equal(duplicate.entries.length, 0)
    const second = rows(dir)[1]
    assert.equal(rows(dir).length, 2)
    assert.equal(second.occasion_duplicate, 1)
    assert.deepEqual(JSON.parse(second.payload).sourceOccasionIds, JSON.parse(row.payload).sourceOccasionIds)
  } finally { await stop() }
})

test('Aurabot uses its existing settings and lifecycle to activate the local receiver', async t => {
  const dir = await makeFixture(t)
  const disposers = []
  const listeners = new Map()
  const api = {
    core: { getConfig: () => ({ ownerQQ }) },
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
    onDispose(fn) { disposers.push(fn) },
    every() {},
    settings: () => ({ discoveryEnabled: true, proactiveEnabled: false }),
    dataDir: () => dir,
    think: modelAsk,
  }
  try {
    await core.setup(api)
    listeners.get('activity')({ kind: 'in', owner: true, userId: ownerQQ, chatId: 'private:' + ownerQQ, text: privateText, messageId: 'synthetic-aurabot-1' })
    const outbox = await waitForAck(dir, 1)
    assert.equal(rows(dir)[0].digest, outbox.acknowledgedDigest)
  } finally {
    await Promise.all(disposers.map(fn => fn()))
  }
  assert.equal(listeners.size, 0)
})

for (const ownerMode of ['default', 'enabled']) {
  test(`the ${ownerMode} writer excludes the other mode and releases ownership on process exit`, async t => {
    const dir = await makeFixture(t)
    const child = fork(new URL('./fixtures/discovery-writer.mjs', import.meta.url), [dir, ownerMode], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const closed = once(child, 'close')
    try {
      await Promise.race([
        once(child, 'message').then(([message]) => assert.equal(message, 'ready')),
        closed.then(([code]) => assert.fail('writer exited before startup: ' + code)),
      ])
      const contender = openOneBot(dir)
      const discovery = { enabled: ownerMode === 'default' }
      try {
        await assert.rejects(core.setup({ host: contender, discovery }), /OBSERVATION_WRITER_UNAVAILABLE/)
        if (ownerMode === 'default') {
          assert.equal(nativeFs.existsSync(path.join(dir, 'discovery')), false)
          assert.equal(nativeFs.existsSync(path.join(dir, '.discovery-identity.json')), false)
        }
        child.send(oneBotMessage(-2121))
        if (ownerMode === 'enabled') await waitForAck(dir, 1)
        else {
          const deadline = Date.now() + 10000
          while (Date.now() < deadline && !snapshot(dir).lastOwnerAt) await delay(30)
          assert.ok(snapshot(dir).lastOwnerAt, 'the original writer persisted activity')
        }
        // Exit without a host disposer. The OS must free the reservation.
        child.kill()
        await closed
        await core.setup({ host: contender, discovery })
        if (ownerMode === 'enabled') assert.equal(snapshot(dir)._r15ObservationOutbox.acknowledgedSequence, 1)
        else assert.equal(rows(dir).length, 0)
      } finally {
        contender.dispose()
        await contender.drain()
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
  })
}

test('initialization failure releases the snapshot writer for the next default host', async t => {
  const dir = await makeFixture(t)
  const broken = openOneBot(dir)
  try {
    await assert.rejects(core.setup({ host: broken, observationOutbox: {} }), /INVALID_OBSERVATION_OUTBOX_CONFIG/)
  } finally {
    broken.dispose()
    await broken.drain()
  }
  const replacement = openOneBot(dir)
  try { await core.setup({ host: replacement }) }
  finally { replacement.dispose(); await replacement.drain() }
})

test('explicit disposal of a default Aurabot adapter releases its writer', async t => {
  const dir = await makeFixture(t)
  const adapter = createAurabotHost({
    core: { getConfig: () => ({ ownerQQ }) }, dataDir: () => dir,
    on() {}, every() {}, settings: () => ({}), think: modelAsk,
  })
  const replacement = openOneBot(dir)
  try {
    await core.setup({ host: adapter })
    await assert.rejects(core.setup({ host: replacement, discovery: { enabled: true } }), /OBSERVATION_WRITER_UNAVAILABLE/)
    await adapter.dispose()
    await core.setup({ host: replacement, discovery: { enabled: true } })
    assert.equal(rows(dir).length, 0)
  } finally {
    await adapter.dispose()
    replacement.dispose()
    await replacement.drain()
  }
})

test('Windows snapshot replace retries a sharing conflict and preserves external edits', {
  skip: process.platform !== 'win32',
}, async t => {
  const file = path.join(await makeFixture(t), 'state.json')
  nativeFs.writeFileSync(file, '{"ownerMsgsToday":0}')
  let attempts = 0
  let changed = false
  const io = {
    ...nativeFs,
    renameSync(from, to) {
      if (++attempts === 1) {
        if (changed) nativeFs.writeFileSync(to, '{"ownerMsgsToday":3}')
        throw Object.assign(Error('fixture sharing conflict'), { code: 'EPERM' })
      }
      nativeFs.renameSync(from, to)
    },
  }
  const store = createSnapshotStore(file, { blank: () => ({}), io })
  assert.equal(store.save({ ownerMsgsToday: 1 }), true)
  assert.equal(attempts, 2)
  assert.equal(JSON.parse(nativeFs.readFileSync(file, 'utf8')).ownerMsgsToday, 1)
  attempts = 0
  changed = true
  assert.equal(store.save({ ownerMsgsToday: 2 }), false)
  assert.equal(attempts, 1)
  assert.equal(JSON.parse(nativeFs.readFileSync(file, 'utf8')).ownerMsgsToday, 3)
})
