import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const windows = process.platform === 'win32'
const key = value => windows ? value.toLowerCase() : value
const contains = (root, file) => {
  const relative = path.relative(key(root), key(file))
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

function checkedPath(input) {
  const value = String(input || '').trim()
  if (!value) throw new Error('EMOSTATE_DATA_DIR_REQUIRED')
  if (!path.isAbsolute(value) || (windows && !/^[a-z]:[\\/]/i.test(value))) {
    throw new Error('EMOSTATE_ABSOLUTE_LOCAL_PATH_REQUIRED')
  }
  const root = path.parse(value).root
  const parts = value.slice(root.length).split(windows ? /[\\/]/ : '/').filter(Boolean)
  if (parts.some(part => part === '.' || part === '..' ||
      (windows && (/[. ]$|[:~]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) {
    throw new Error('EMOSTATE_UNSAFE_PATH_COMPONENT')
  }
  return path.resolve(value)
}

function inspect(file) {
  const root = path.parse(file).root
  if (windows && /^c:/i.test(root)) throw new Error('EMOSTATE_DATA_DIR_C_REFUSED')
  for (let cursor = file;; cursor = path.dirname(cursor)) {
    const info = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (info && (info.isSymbolicLink() || key(fs.realpathSync.native(cursor)) !== key(cursor) ||
        (cursor !== file && !info.isDirectory()) || (info.isFile() && info.nlink !== 1))) {
      throw new Error('EMOSTATE_PATH_LINK_REFUSED: ' + cursor)
    }
    if (cursor === root) break
  }
  return fs.lstatSync(file, { throwIfNoEntry: false })
}

export function prepareDshDataDir(input, overrides = {}) {
  const root = checkedPath(input)
  const protectedRoots = String(process.env.EMOSTATE_PROTECTED_DATA_ROOTS || '').split(path.delimiter).filter(Boolean).map(checkedPath)
  if (root === path.parse(root).root ||
      root.split(path.sep).some(part => /^(?:dsh-home|aurabot-data|modules-data|dsh-install)$/i.test(part)) ||
      protectedRoots.some(protectedRoot => contains(protectedRoot, root) || contains(root, protectedRoot))) {
    throw new Error('EMOSTATE_PROTECTED_DATA_PATH')
  }
  inspect(root)
  fs.mkdirSync(root, { recursive: true })
  if (!inspect(root)?.isDirectory()) throw new Error('EMOSTATE_DATA_DIR_NOT_DIRECTORY')

  const marker = path.join(root, '.emostate-dsh-data-v1')
  const existingMarker = inspect(marker)
  if (existingMarker) {
    if (!fs.lstatSync(marker).isFile() || fs.readFileSync(marker, 'utf8') !== 'emostate-dsh-data-v1\n') {
      throw new Error('EMOSTATE_INVALID_DATA_MARKER')
    }
  } else {
    // A pre-existing, unclaimed data set may be production. Never adopt it implicitly.
    const bootstrap = ['identities.json']
    if (fs.readdirSync(root).some(name => !bootstrap.includes(name))) {
      throw new Error('EMOSTATE_UNCLAIMED_DATA_DIRECTORY')
    }
  }

  const localFile = (override, name) => {
    const file = override ? checkedPath(override) : path.join(root, name)
    if (!contains(root, file) || file === root) throw new Error('EMOSTATE_FILE_OUTSIDE_DATA_DIR')
    const info = inspect(file)
    if (info && !info.isFile()) throw new Error('EMOSTATE_EXPECTED_REGULAR_FILE')
    return file
  }
  const mapPath = localFile(overrides.mapPath, 'identities.json')
  const hookLog = localFile(overrides.hookLog, 'dsh-hook.ndjson')
  const outputs = ['memory.sqlite', 'memory.sqlite-wal', 'memory.sqlite-shm', 'memory.json', 'state.json',
    '.emostate-owner-v1', 'state.json.tmp', 'state.json.bak'].map(name => localFile('', name))
  if (key(mapPath) === key(hookLog) || [mapPath, hookLog].some(file =>
    [...outputs, marker].some(reserved => key(file) === key(reserved)))) throw new Error('EMOSTATE_DATA_FILE_COLLISION')
  // Existing state, logs, chatlogs and their children must also stay inside the owned tree.
  const verifyTree = directory => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name)
      const info = inspect(file)
      if (info.isDirectory()) verifyTree(file)
      else if (!info.isFile()) throw new Error('EMOSTATE_UNSAFE_DATA_ENTRY')
    }
  }
  verifyTree(root)
  const probe = path.join(root, '.write-' + randomUUID())
  fs.closeSync(fs.openSync(probe, 'wx'))
  fs.unlinkSync(probe)
  if (!existingMarker) fs.writeFileSync(marker, 'emostate-dsh-data-v1\n', { flag: 'wx' })
  return { dataDir: root, mapPath, hookLog }
}

