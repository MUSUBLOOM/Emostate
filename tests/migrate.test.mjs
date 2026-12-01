import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MemoryStore } from '../emostate/lib/memory-store.mjs'
import { createSnapshotStore } from '../emostate/lib/persistence.mjs'

const entry = fileURLToPath(new URL('../standalone/migrate.mjs', import.meta.url))
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const bind = owner => createHash('sha256').update('SINGLE_OWNER_MODE\0' + owner).digest('hex')
const names = ['memory.sqlite', 'state.json']

function fixture(t, { bound = true, nested = false, rows, modern = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emostate-migrate-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'source'), target = path.join(root, 'target')
  const owner = String(randomInt(100000000, 999999999))
  const statePath = path.join(source, nested ? 'modules-data/emostate/state.json' : 'state.json')
  const dbPath = path.join(source, nested ? 'data/memory.sqlite' : 'memory.sqlite')
  const state = { near: 0.4, extension: randomUUID(), ...(bound ? { ownerBinding: bind(owner) } : {}) }
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n')
  const item = { id: randomUUID(), text: randomUUID(), about: owner }
  if (modern) {
    const db = new MemoryStore(dbPath)
    try { db.add({ ...item, owner }) } finally { db.close() }
  } else {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('CREATE TABLE items(json TEXT NOT NULL)')
      const insert = db.prepare('INSERT INTO items VALUES (?)')
      for (const row of rows ? rows(item) : [JSON.stringify(item)]) insert.run(row)
    } finally { db.close() }
  }
  return { root, source, target, statePath, dbPath, owner, state, item }
}

function migrate(f, { owner, args = [] } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^EMOSTATE_|^NODE_OPTIONS$/i.test(name)))
  if (owner) env.EMOSTATE_OWNER_QQ = owner
  const result = spawnSync(process.execPath, [entry, f.source, f.target, ...args], { env, encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  assert.equal(result.signal, null, result.stderr)
  return { exit: result.status, ...JSON.parse(result.stdout) }
}

function rejected(f, code, options) {
  const before = [sha(f.statePath), sha(f.dbPath)]
  const result = migrate(f, options)
  assert.equal(result.exit, 1)
  assert.equal(result.stateCopied, false)
  assert.deepEqual(result.errors, [code])
  assert.deepEqual([sha(f.statePath), sha(f.dbPath)], before)
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('.emostate-import-')), false)
}

test('nested legacy input publishes both verified outputs and preserves the source and target on rerun', t => {
  const f = fixture(t, { nested: true })
  const before = [sha(f.statePath), sha(f.dbPath)]
  fs.mkdirSync(f.target)
  const result = migrate(f, { owner: f.owner })
  assert.equal(result.exit, 0)
  assert.equal(result.status, 'MIGRATION_COMPLETE')
  assert.equal(result.stateCopied, true)
  assert.equal(result.sourceSha256, before[1].toUpperCase())
  assert.equal(result.targetIntegrity, 'ok')
  assert.equal(result.targetRows, 1)
  assert.equal(result.unverifiedProvenance, 1)
  assert.deepEqual(fs.readdirSync(f.target).sort(), names)
  assert.deepEqual([sha(f.statePath), sha(f.dbPath)], before)
  assert.equal(sha(path.join(f.target, 'state.json')), before[0])
  const database = new DatabaseSync(path.join(f.target, 'memory.sqlite'), { readOnly: true })
  try {
    const row = database.prepare('SELECT id, text FROM memory').get()
    assert.equal(row.id, f.item.id)
    assert.equal(row.text, f.item.text)
  } finally { database.close() }
  const published = names.map(name => sha(path.join(f.target, name)))
  rejected(f, 'MIGRATION_REFUSED_TARGET_EXISTS', { owner: f.owner })
  assert.deepEqual(names.map(name => sha(path.join(f.target, name))), published)
})

for (const collision of names) {
  test('migration preserves a target containing only ' + collision, t => {
    const f = fixture(t)
    fs.mkdirSync(f.target)
    const data = randomUUID()
    fs.writeFileSync(path.join(f.target, collision), data)
    rejected(f, 'MIGRATION_REFUSED_TARGET_EXISTS')
    assert.deepEqual(fs.readdirSync(f.target), [collision])
    assert.equal(fs.readFileSync(path.join(f.target, collision), 'utf8'), data)
  })
}

test('bound source rejects a different owner without publishing either output', t => {
  const f = fixture(t)
  const another = String(Number(f.owner) + 1)
  rejected(f, 'MIGRATION_OWNER_MISMATCH', { owner: another })
  assert.equal(fs.existsSync(f.target), false)
  const result = migrate(f)
  assert.equal(result.exit, 0)
  assert.equal(sha(path.join(f.target, 'state.json')), sha(f.statePath))
})

test('legacy state requires explicit binding with a selected owner and loads after migration', t => {
  const f = fixture(t, { bound: false })
  rejected(f, 'MIGRATION_LEGACY_OWNER_CONFIRMATION_REQUIRED', { owner: f.owner })
  assert.equal(fs.existsSync(f.target), false)
  const before = sha(f.statePath)
  const result = migrate(f, { owner: f.owner, args: ['--bind-legacy-owner'] })
  assert.equal(result.exit, 0)
  const store = createSnapshotStore(path.join(f.target, 'state.json'), {
    blank: () => ({}), ownerBinding: bind(f.owner),
  })
  assert.deepEqual(store.load(), { ...f.state, ownerBinding: bind(f.owner) })
  assert.equal(sha(f.statePath), before)
})

for (const marker of ['outbox', 'identity file']) {
  test('Discovery ' + marker + ' requires keeping the complete data directory', t => {
    const f = fixture(t)
    if (marker === 'outbox') {
      const producer = createSnapshotStore(f.statePath, {
        blank: () => ({}), ownerBinding: bind(f.owner), observationScope: randomUUID(),
      })
      assert.equal(producer.save(producer.load(), { testId: randomUUID() }), true)
    } else {
      fs.writeFileSync(path.join(f.source, '.discovery-identity.json'), '{}')
    }
    rejected(f, 'MIGRATION_USE_COMPLETE_DISCOVERY_DATA_DIRECTORY', { owner: f.owner })
    assert.equal(fs.existsSync(f.target), false)
  })
}

test('malformed and wrong-shape state are rejected before either file is published', t => {
  const f = fixture(t)
  for (const state of ['{', JSON.stringify({ near: 'invalid' })]) {
    fs.writeFileSync(f.statePath, state)
    rejected(f, 'MIGRATION_INVALID_STATE')
    assert.equal(fs.existsSync(f.target), false)
  }
})

test('unparseable primary state falls back to nested state, but an invalid shape does not', t => {
  const f = fixture(t, { nested: true })
  const primary = path.join(f.source, 'state.json')
  fs.writeFileSync(primary, '[]')
  rejected(f, 'MIGRATION_INVALID_STATE')
  assert.equal(fs.existsSync(f.target), false)
  fs.writeFileSync(primary, '{')
  const primaryHash = sha(primary)
  const result = migrate(f, { owner: f.owner })
  assert.equal(result.exit, 0)
  assert.equal(sha(primary), primaryHash)
  assert.equal(sha(path.join(f.target, 'state.json')), sha(f.statePath))
})

for (const [label, options] of [
  ['malformed legacy row', { rows: item => [JSON.stringify(item), '{'] }],
  ['conflicting legacy IDs', { rows: item => [JSON.stringify(item), JSON.stringify({ ...item, text: randomUUID() })] }],
  ['modern SQLite schema', { modern: true }],
]) {
  test('migration of ' + label + ' leaves an empty pre-existing target intact', t => {
    const f = fixture(t, options)
    fs.mkdirSync(f.target)
    rejected(f, 'MIGRATION_LEGACY_ROWS_NOT_PRESERVED')
    assert.deepEqual(fs.readdirSync(f.target), [])
  })
}

test('an incomplete input does not create either file', t => {
  const f = fixture(t)
  fs.unlinkSync(f.dbPath)
  const before = sha(f.statePath)
  const result = migrate(f)
  assert.equal(result.exit, 1)
  assert.deepEqual(result.errors, ['MIGRATION_SOURCE_INCOMPLETE'])
  assert.equal(fs.existsSync(f.target), false)
  assert.equal(sha(f.statePath), before)
})
