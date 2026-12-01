// Offline import of an older items(json) database into a fresh data directory.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { MemoryStore } from '../emostate/lib/memory-store.mjs'
import { validState } from '../emostate/lib/persistence.mjs'
import { resolveOwnerIdentity } from '../emostate/lib/dsh-owner.mjs'

const [oldDir, newDir, option, ...extra] = process.argv.slice(2)
const report = { status: 'MIGRATION_FAILED', stateCopied: false, sourceSha256: '',
  sourceIntegrity: '', sourceRows: 0, parsedRows: 0, migratedRows: 0, unverifiedProvenance: 0, errors: [] }
const fail = code => { throw Object.assign(new Error(code), { migrationCode: code }) }
const sameOrInside = (base, file) => {
  const relative = path.relative(base, file)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}
async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex').toUpperCase()
}
async function memorySnapshot(file) {
  const wal = file + '-wal'
  return { database: await hashFile(file), wal: fs.existsSync(wal) ? await hashFile(wal) : null }
}
function validateTarget(target) {
  const item = fs.lstatSync(target, { throwIfNoEntry: false })
  if (!item) return null
  if (item.isSymbolicLink() || !item.isDirectory() || fs.readdirSync(target).length) fail('MIGRATION_REFUSED_TARGET_EXISTS')
  return item
}

let staging, parent
try {
  if (!oldDir || !newDir || extra.length || (option !== undefined && option !== '--bind-legacy-owner')) fail('MIGRATION_USAGE')
  const source = fs.realpathSync.native(oldDir)
  const targetName = path.basename(path.resolve(newDir))
  const requested = path.resolve(newDir)
  if (!targetName || sameOrInside(source, requested) || sameOrInside(requested, source)) fail('MIGRATION_OVERLAPPING_DIRECTORIES')
  const requestedParent = path.dirname(requested)
  fs.mkdirSync(requestedParent, { recursive: true })
  parent = fs.realpathSync.native(requestedParent)
  const target = path.join(parent, targetName)
  if (sameOrInside(source, target) || sameOrInside(target, source)) fail('MIGRATION_OVERLAPPING_DIRECTORIES')
  validateTarget(target)
  const snapshots = ['state.json', 'modules-data/emostate/state.json', 'emostate/state.json']
    .map(name => path.join(source, name)).filter(file => fs.existsSync(file))
  const memoryFile = ['memory.sqlite', 'data/memory.sqlite'].map(name => path.join(source, name)).find(file => fs.existsSync(file))
  if (!snapshots.length || !memoryFile) fail('MIGRATION_SOURCE_INCOMPLETE')
  let raw, state, stateFile
  for (const file of snapshots) {
    raw = fs.readFileSync(file, 'utf8')
    try { state = JSON.parse(raw) } catch { continue }
    stateFile = file
    break
  }
  if (!stateFile || !validState(state)) fail('MIGRATION_INVALID_STATE')
  if (Object.hasOwn(state, '_r15ObservationOutbox') || fs.existsSync(path.join(path.dirname(stateFile), '.discovery-identity.json'))) {
    fail('MIGRATION_USE_COMPLETE_DISCOVERY_DATA_DIRECTORY')
  }
  const owner = (option || process.env.EMOSTATE_OWNER_QQ) ? resolveOwnerIdentity() : null
  const binding = owner && createHash('sha256').update(owner.mode + '\0' + owner.owner).digest('hex')
  const bound = Object.hasOwn(state, 'ownerBinding')
  if (bound && (!/^[a-f0-9]{64}$/.test(state.ownerBinding) || (owner && binding !== state.ownerBinding))) fail('MIGRATION_OWNER_MISMATCH')
  if (!bound && option !== '--bind-legacy-owner') fail('MIGRATION_LEGACY_OWNER_CONFIRMATION_REQUIRED')

  staging = fs.mkdtempSync(path.join(parent, '.emostate-import-'))
  const before = await memorySnapshot(memoryFile)
  report.sourceSha256 = before.database
  const stagedDb = path.join(staging, 'memory.sqlite')
  const imported = MemoryStore.importLegacy(memoryFile, stagedDb)
  Object.assign(report, { sourceIntegrity: imported.integrity, sourceRows: imported.sourceRows,
    parsedRows: imported.parsed, migratedRows: imported.migrated })
  if (!imported.ok || imported.migrated !== imported.sourceRows || imported.integrity !== 'ok') fail('MIGRATION_LEGACY_ROWS_NOT_PRESERVED')
  const db = new MemoryStore(stagedDb)
  try {
    report.targetIntegrity = db.integrity()
    report.targetRows = db.count()
    report.unverifiedProvenance = db.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE source_message_id='' OR source_message_id IS NULL").get().n
    if (report.targetIntegrity !== 'ok' || report.targetRows !== report.sourceRows) fail('MIGRATION_TARGET_VERIFY_FAILED')
  } finally { db.close() }
  const after = await memorySnapshot(memoryFile)
  if (before.database !== after.database || before.wal !== after.wal || raw !== fs.readFileSync(stateFile, 'utf8')) fail('MIGRATION_SOURCE_CHANGED')
  fs.writeFileSync(path.join(staging, 'state.json'), bound ? raw : JSON.stringify({ ...state, ownerBinding: binding }), { flag: 'wx', mode: 0o600 })
  const emptyTarget = validateTarget(target)
  if (emptyTarget) fs.rmdirSync(target) // OS refuses if another writer added any file.
  try { fs.renameSync(staging, target) }
  catch (error) {
    if (emptyTarget && !fs.existsSync(target)) fs.mkdirSync(target, { mode: emptyTarget.mode & 0o777 })
    throw error
  }
  staging = undefined
  report.stateCopied = true
  report.status = 'MIGRATION_COMPLETE'
} catch (error) {
  const code = error.migrationCode || 'MIGRATION_FAILED'
  if (code === 'MIGRATION_REFUSED_TARGET_EXISTS') report.status = code
  report.errors.push(code)
  process.exitCode = 1
} finally {
  if (staging && path.dirname(staging) === parent && path.basename(staging).startsWith('.emostate-import-')) {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}
console.log(JSON.stringify(report))
