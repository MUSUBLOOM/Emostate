// Independent Emostate long-term memory store.
// SQLite is authoritative; no Aurabot or DSH dependency.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const sha = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').toUpperCase()
const now = () => Date.now()

export class MemoryStore {
  constructor(file, options = {}) {
    this.file = path.resolve(file)
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    this.db = new DatabaseSync(this.file)
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY;')
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memory (
          id TEXT PRIMARY KEY,
          text TEXT NOT NULL,
          owner TEXT NOT NULL DEFAULT '',
          subject TEXT NOT NULL DEFAULT '',
          speaker TEXT NOT NULL DEFAULT '',
          chat_id TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '',
          source_message_id TEXT NOT NULL DEFAULT '',
          provenance TEXT NOT NULL DEFAULT 'legacy-unverified',
          scope TEXT NOT NULL DEFAULT 'LEGACY_QUARANTINED',
          at INTEGER NOT NULL,
          importance REAL NOT NULL DEFAULT 0.5,
          tags TEXT NOT NULL DEFAULT '[]',
          hash TEXT NOT NULL,
          valid_from INTEGER,
          valid_until INTEGER,
          meta TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS memory_chat ON memory(chat_id, at);
        CREATE INDEX IF NOT EXISTS memory_source ON memory(source_message_id);
        CREATE UNIQUE INDEX IF NOT EXISTS memory_source_unique
          ON memory(chat_id, source_message_id) WHERE source_message_id <> '';
      `)
      const cols = this.db.prepare('PRAGMA table_info(memory)').all().map((c) => c.name)
      if (!cols.includes('scope')) this.db.exec("ALTER TABLE memory ADD COLUMN scope TEXT NOT NULL DEFAULT 'LEGACY_QUARANTINED'")
      this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('schema', '2')
      this.insert = this.db.prepare(`INSERT INTO memory
        (id,text,owner,subject,speaker,chat_id,source,source_message_id,provenance,scope,at,importance,tags,hash,valid_from,valid_until,meta)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    } catch (error) {
      this.close()
      throw error
    }
  }

  getMeta(key, { strict = false } = {}) {
    try { return this.db.prepare('SELECT value FROM meta WHERE key=?').get(String(key))?.value ?? null }
    catch (error) { if (strict) throw error; return null }
  }
  setMeta(key, value) { this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(String(key), String(value)); return true }
  compareMeta(key, expected, value) {
    if (expected == null) {
      return this.db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING')
        .run(key, value).changes === 1
    }
    return this.db.prepare('UPDATE meta SET value=? WHERE key=? AND value=?')
      .run(value, key, expected).changes === 1
  }
  close() { if (!this.closed) { this.db.close(); this.closed = true } }
  integrity() {
    try { return this.db.prepare('PRAGMA integrity_check').get().integrity_check } catch (error) { return 'failed: ' + error.message }
  }
  count() { return this.db.prepare('SELECT count(*) AS n FROM memory').get().n }

  add(entry = {}, opts = {}) {
    const text = String(entry.text || '').trim()
    if (!text) throw new Error('MEMORY_TEXT_REQUIRED')
    const chatId = String(entry.chatId || entry.chat_id || '')
    const sourceMessageId = String(entry.sourceMessageId || entry.source_message_id || '')
    if (sourceMessageId) {
      const old = this.db.prepare('SELECT id FROM memory WHERE chat_id=? AND source_message_id=?').get(chatId, sourceMessageId)
      if (old) return { ok: true, id: old.id, duplicate: true }
    }
    const id = String(entry.id || 'm-' + crypto.randomUUID().replaceAll('-', '').slice(0, 16))
    const at = Number(entry.at) || now()
    const scope = String(entry.scope || (String(entry.owner || entry.about || '') ? 'OWNER_PRIVATE' : 'LEGACY_QUARANTINED'))
    if (!['OWNER_PRIVATE', 'CHAT_SHARED', 'EXPLICIT_GLOBAL', 'LEGACY_QUARANTINED'].includes(scope)) throw new Error('MEMORY_SCOPE_INVALID')
    const tags = Array.isArray(entry.tags) ? entry.tags.slice(0, 20).map(String) : []
    const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {}
    if (!opts.inTransaction) this.db.exec('BEGIN IMMEDIATE')
    try {
      this.insert.run(id, text, String(entry.owner || entry.about || ''), String(entry.subject || entry.about || ''), String(entry.speaker || ''),
        chatId, String(entry.source || 'standalone'), sourceMessageId, String(entry.provenance || (sourceMessageId ? 'verified' : 'standalone')), scope,
        at, Math.max(0, Math.min(1, Number(entry.importance) || 0.5)), JSON.stringify(tags), sha(text),
        entry.validFrom ? Number(entry.validFrom) : null, entry.validUntil ? Number(entry.validUntil) : null, JSON.stringify(meta))
      if (!opts.inTransaction) this.db.exec('COMMIT')
      return { ok: true, id, duplicate: false }
    } catch (error) {
      if (!opts.inTransaction) try { this.db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  recall(query = '', options = {}) {
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 8))
    const chatId = String(options.chatId || options.chat_id || '')
    const owner = String(options.owner || '')
    const q = String(query || '').trim()
    const args = []
    let where = 'WHERE 1=1'
    // Scope is explicit. Empty owner/chat never means global access.
    const scopeFilter = []
    if (options.privateChatOnly) {
      if (!owner || chatId !== 'private:' + owner) return []
      scopeFilter.push("scope IN ('OWNER_PRIVATE','CHAT_SHARED') AND owner=? AND chat_id=?")
      args.push(owner, chatId)
    } else {
      if (owner) { scopeFilter.push("(scope='OWNER_PRIVATE' AND owner=?)"); args.push(owner) }
      if (chatId) { scopeFilter.push("(scope='CHAT_SHARED' AND chat_id=?)"); args.push(chatId) }
      if (options.includeGlobal === true) scopeFilter.push("scope='EXPLICIT_GLOBAL'")
    }
    if (!scopeFilter.length) return []
    where += ' AND (' + scopeFilter.join(' OR ') + ')'
    where += ' AND (valid_from IS NULL OR valid_from<=?) AND (valid_until IS NULL OR valid_until>=?)'
    args.push(now(), now())
    // Keep older relevant rows eligible and use a stable ID tie-breaker.
    const rows = this.db.prepare(`SELECT * FROM memory ${where} ORDER BY at DESC, id ASC ${q ? "" : "LIMIT " + limit}`).iterate(...args)
    const compact = String(q).replace(/\s+/g, '')
    const qgrams = []
    if (compact.length === 1) qgrams.push(compact)
    else for (let i = 0; i + 1 < compact.length; i++) qgrams.push(compact.slice(i, i + 2))
    const uniqueGrams = new Set(qgrams)
    const score = (r) => {
      const text = String(r.text || '')
      let s = q && text.includes(q) ? 100 : 0
      for (const g of uniqueGrams) if (text.includes(g)) s += 5
      if (s > 0 && r.chat_id && r.chat_id === chatId) s += 2
      return s
    }
    const compare = (a, b) => (b.score - a.score) || (b.row.at - a.row.at) ||
      (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0)
    const best = []
    for (const row of rows) {
      const relevance = score(row)
      if (q && relevance <= 0) continue
      const candidate = { row, score: relevance }
      if (best.length === limit && compare(candidate, best.at(-1)) >= 0) continue
      best.push(candidate)
      best.sort(compare)
      if (best.length > limit) best.pop()
    }
    return best.map(({ row }) => ({
      ...row,
      tags: JSON.parse(row.tags || '[]'),
      meta: (() => { try { return JSON.parse(row.meta || '{}') } catch { return {} } })(),
    }))
  }

  revise(id, patch = {}) {
    const old = this.db.prepare('SELECT * FROM memory WHERE id=?').get(id)
    if (!old) return { ok: false, code: 'NOT_FOUND' }
    const norm = { ...patch }
    if (norm.chatId !== undefined && norm.chat_id === undefined) norm.chat_id = norm.chatId
    if (norm.sourceMessageId !== undefined && norm.source_message_id === undefined) norm.source_message_id = norm.sourceMessageId
    if (norm.validFrom !== undefined && norm.valid_from === undefined) norm.valid_from = norm.validFrom
    if (norm.validUntil !== undefined && norm.valid_until === undefined) norm.valid_until = norm.validUntil
    const next = { ...old, ...norm }
    const text = String(next.text || '').trim()
    if (!text) throw new Error('MEMORY_TEXT_REQUIRED')
    this.db.prepare(`UPDATE memory SET text=?, owner=?, subject=?, speaker=?, chat_id=?, source=?, source_message_id=?,
      provenance=?, importance=?, tags=?, hash=?, valid_from=?, valid_until=?, meta=? WHERE id=?`).run(
      text, String(next.owner || ''), String(next.subject || ''), String(next.speaker || ''), String(next.chat_id || ''),
      String(next.source || ''), String(next.source_message_id || ''), String(next.provenance || 'legacy-unverified'),
      Math.max(0, Math.min(1, Number(next.importance) || 0.5)), JSON.stringify(Array.isArray(next.tags) ? next.tags : JSON.parse(next.tags || '[]')),
      sha(text), next.valid_from ? Number(next.valid_from) : null, next.valid_until ? Number(next.valid_until) : null,
      JSON.stringify((() => { try { return typeof next.meta === 'string' ? JSON.parse(next.meta) : (next.meta || {}) } catch { return {} } })()), id)
    return { ok: true, id }
  }

  remove(id) { return { ok: this.db.prepare('DELETE FROM memory WHERE id=?').run(id).changes > 0, id } }

  exportAll() {
    return this.db.prepare('SELECT * FROM memory ORDER BY at').all()
  }

  // Import legacy `items(json)` SQLite. Read-only; no silent drops.
  static importLegacy(sourceFile, targetFile) {
    const report = {
      ok: false, status: 'MIGRATION_FAILED', sourceRows: 0, parsed: 0,
      inserted: 0, migrated: 0, skipped: 0, failed: 0, targetBefore: null,
      targetAfter: null, integrity: null, targetIntegrity: null, ids: [], errors: [],
    }
    let src, target, targetPath, transaction = false
    try {
      const sourcePath = fs.realpathSync.native(sourceFile)
      targetPath = fs.existsSync(targetFile) ? fs.realpathSync.native(targetFile) : path.resolve(targetFile)
      const same = process.platform === 'win32' ? sourcePath.toLowerCase() === targetPath.toLowerCase() : sourcePath === targetPath
      const sourceStat = fs.statSync(sourcePath, { bigint: true })
      const targetStat = fs.statSync(targetPath, { bigint: true, throwIfNoEntry: false })
      if (same || (targetStat && sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino)) {
        throw new Error('MIGRATION_SOURCE_EQUALS_TARGET')
      }
      src = new DatabaseSync(sourcePath, { readOnly: true })
      src.exec('BEGIN')
      report.integrity = src.prepare('PRAGMA integrity_check').get().integrity_check
      if (report.integrity !== 'ok') {
        report.status = 'MIGRATION_SOURCE_INTEGRITY_FAILED'
        throw new Error('source integrity: ' + report.integrity)
      }
      const rows = src.prepare('SELECT rowid, json FROM items ORDER BY rowid').all()
      report.sourceRows = rows.length
      const parsed = []
      for (const row of rows) {
        try {
          const value = JSON.parse(row.json)
          if (typeof value?.text !== 'string' || !value.text.trim()) throw new Error('empty or missing text')
          parsed.push({ rowid: row.rowid, value })
        } catch (error) {
          report.errors.push({ rowid: row.rowid, error: error.message })
        }
      }
      report.parsed = parsed.length
      if (report.errors.length) {
        // A rejected source must never initialize or modify the target.
        try {
          if (!fs.existsSync(targetPath)) report.targetBefore = report.targetAfter = 0
          else {
            const existing = new DatabaseSync(targetPath, { readOnly: true })
            try {
              report.targetBefore = report.targetAfter = existing.prepare('SELECT count(*) AS n FROM memory').get().n
            } finally { existing.close() }
          }
        } catch (error) {
          report.errors.push({ error: 'unable to count untouched target: ' + error.message })
        }
        report.failed = report.sourceRows - report.parsed
        return report
      }

      target = new MemoryStore(targetPath)
      target.db.exec('BEGIN IMMEDIATE')
      transaction = true
      report.targetBefore = target.count()
      const byId = target.db.prepare('SELECT text, owner, chat_id, source_message_id FROM memory WHERE id=?')
      const ids = []
      let skipped = 0
      for (const { rowid, value } of parsed) {
        const id = String(value.id || ('legacy-' + sha(JSON.stringify(value)).slice(0, 16).toLowerCase()))
        const old = byId.get(id)
        if (old) {
          if (old.text !== value.text.trim() || old.owner !== String(value.about || '') ||
              old.chat_id !== String(value.chatId || '') || old.source_message_id !== String(value.sourceMessageId || '')) {
            throw new Error('MIGRATION_STABLE_ID_CONFLICT row ' + rowid)
          }
          skipped++
          continue
        }
        const result = target.add({
          ...value, id, owner: value.about || '', subject: value.about || '',
          speaker: value.speaker || '', chatId: value.chatId || '', source: value.source || 'legacy',
          sourceMessageId: value.sourceMessageId || '', provenance: 'legacy-unverified',
          scope: 'LEGACY_QUARANTINED', at: value.saidAt || value.at,
          meta: { ...(value.meta && typeof value.meta === 'object' ? value.meta : {}), legacyRowId: rowid },
        }, { inTransaction: true })
        if (result.duplicate) {
          const existing = byId.get(result.id)
          if (existing.text !== value.text.trim() || existing.owner !== String(value.about || '')) {
            throw new Error('MIGRATION_SOURCE_MESSAGE_CONFLICT row ' + rowid)
          }
          skipped++
        } else ids.push(result.id)
      }
      report.targetIntegrity = target.integrity()
      const targetAfter = target.count()
      if (report.targetIntegrity !== 'ok' || ids.length + skipped !== report.sourceRows ||
          targetAfter - report.targetBefore !== ids.length) throw new Error('MIGRATION_TRANSACTION_VERIFICATION_FAILED')
      target.db.exec('COMMIT')
      transaction = false
      return Object.assign(report, {
        ok: true, status: 'MIGRATION_COMPLETE', inserted: ids.length, migrated: ids.length,
        skipped, failed: 0, targetAfter, ids,
      })
    } catch (error) {
      report.errors.push({ error: error.message })
      if (transaction) {
        try { target.db.exec('ROLLBACK'); report.targetAfter = target.count() }
        catch (rollbackError) { report.errors.push({ error: 'rollback: ' + rollbackError.message }) }
      }
      report.failed = report.sourceRows
      return report
    } finally {
      try { target?.close() } finally { src?.close() }
    }
  }
}