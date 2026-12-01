import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { configureObservationOutbox } from '../lib/observation-outbox.mjs'
import { isObservationId, validateObservationEvent } from '../lib/observation-event.mjs'
import { createSnapshotStore } from '../lib/persistence.mjs'
import { createLedgerPeer } from './peer.mjs'

export function setupWithDiscovery(core, host, options) {
  return core.setup({ host, discovery: options })
}

function regularFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) throw Error('OBSERVATION_FILE_UNSAFE')
  return Boolean(info)
}

function loadIdentity(file, canCreate) {
  if (!regularFile(file)) {
    if (!canCreate) throw Error('OBSERVATION_IDENTITY_MISSING')
    const identity = { scope: randomBytes(32).toString('hex'), key: randomBytes(32).toString('hex') }
    let fd
    try {
      fd = fs.openSync(file, 'wx', 0o600)
      fs.writeFileSync(fd, JSON.stringify(identity), 'utf8')
      fs.fsyncSync(fd)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }
  regularFile(file)
  let identity
  try { identity = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { throw Error('OBSERVATION_IDENTITY_INVALID') }
  if (!isObservationId(identity?.scope) || !isObservationId(identity?.key)) throw Error('OBSERVATION_IDENTITY_INVALID')
  return { scope: identity.scope, key: Buffer.from(identity.key, 'hex') }
}

export async function createLocalObservationOutbox(host, root = host.dataDir()) {
  const override = process.env.EMOSTATE_DATA_DIR
  if (typeof root !== 'string' || !path.isAbsolute(root) ||
      (override && (!path.isAbsolute(override) || path.relative(root, override) !== ''))) {
    throw Error('OBSERVATION_DATA_ROOT_MISMATCH')
  }
  fs.mkdirSync(root, { recursive: true })
  const rootInode = fs.lstatSync(root, { bigint: true }).ino
  const directory = path.join(root, 'discovery')
  const snapshot = path.join(root, 'state.json')
  const ledger = path.join(directory, 'ledger.sqlite')
  function verifyDirectory(file) {
    const info = fs.lstatSync(file, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || path.relative(file, fs.realpathSync.native(file)) !== '' ||
        (file === root && (path.relative(root, host.dataDir()) !== '' || info.ino !== rootInode))) {
      throw Error('OBSERVATION_DIRECTORY_UNSAFE')
    }
  }
  function readCheckpoint(scope) {
    verifyDirectory(root)
    regularFile(snapshot)
    const store = createSnapshotStore(snapshot, { blank: () => ({}), observationScope: scope, eventValidate: validateObservationEvent })
    if (!store.load()) throw Error('OBSERVATION_SNAPSHOT_UNVERIFIED')
    return store.observationCheckpoint()
  }

  const original = readCheckpoint()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  verifyDirectory(directory)
  const options = loadIdentity(path.join(root, '.discovery-identity.json'), !original.lastSequence && !regularFile(ledger))
  const { scope } = configureObservationOutbox(options)
  let peer, closing, recording, verifiedCheckpoint, disposed = false
  function closePeer() {
    const previous = peer
    peer = undefined
    previous?.close()
    if (previous) closing = previous.closed
    return closing
  }
  function dispose() {
    disposed = true
    return closePeer()
  }
  host.onDispose(dispose)
  async function openPeer(entry) {
    if (disposed) throw Error('OBSERVATION_STARTUP_CANCELLED')
    const checkpoint = readCheckpoint(scope)
    if (entry && (entry.scope !== scope || entry.sequence !== checkpoint.acknowledgedSequence + 1 ||
        entry.digest !== checkpoint.pendingDigests[0])) throw Error('OBSERVATION_REPLAY_HEAD_CHANGED')
    verifyDirectory(directory)
    const exists = regularFile(ledger)
    if (!exists && checkpoint.lastSequence) throw Error('OBSERVATION_LEDGER_MISSING')
    if (!peer) peer = createLedgerPeer({ directory, scope, create: !exists })
    if (await peer.reconcile(checkpoint) !== true) throw Error('OBSERVATION_RECONCILIATION_UNVERIFIED')
    if (disposed) throw Error('OBSERVATION_STARTUP_CANCELLED')
    verifyDirectory(directory)
    if (!isDeepStrictEqual(readCheckpoint(scope), checkpoint)) throw Error('OBSERVATION_REPLAY_CHECKPOINT_CHANGED')
    verifiedCheckpoint = checkpoint
  }
  async function refreshCheckpoint() {
    if (recording) await recording.catch(() => {})
    try { await openPeer() }
    catch (error) {
      await closePeer()
      throw error
    }
  }
  async function record(entry) {
    try {
      if (!peer) await openPeer(entry)
      if (disposed) throw Error('OBSERVATION_STARTUP_CANCELLED')
      return await peer.record(entry)
    } catch (error) {
      await closePeer()
      throw error
    }
  }
  await refreshCheckpoint()
  return {
    dispose,
    options: {
      ...options,
      reconcile: actual => !disposed && !!peer && isDeepStrictEqual(actual, verifiedCheckpoint),
      refreshCheckpoint,
      record(entry) {
        recording = record(entry).finally(() => { recording = undefined })
        return recording
      },
    },
  }
}
