// Backups of the player database: accounts, likes, playlists, listening
// history, settings and the library index (music files are not included).
//
// - Automatic: once a day while the player runs, the newest `backupKeep` stay.
// - Restore: the chosen copy is checked and brought up to date next to the live
//   database, then swapped in when the player service restarts (a database
//   cannot be replaced while it is open). The current state is backed up first,
//   and a copy that fails to open is swapped back out.

import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { openPlayerDatabase, checkPlayerDatabase, getSetting, setSetting } from './db.js'
import { ensurePrivateDir } from './paths.js'

const DB_FILE = 'player.db'
const PENDING_FILE = 'restore-pending.db'
const PREVIOUS_FILE = 'restore-previous.db'
const CHECK_FILE = 'restore-check.db'
const SIDE_FILES = ['', '-wal', '-shm', '-journal']
const NAME_RE = /^player-(auto|manual|upload|before-restore)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(\d{3})\.db$/
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
// Copies made around a restore are only a safety net.
const KEEP_SAFETY = 3

export class BackupError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

function removeDatabase(file) {
  for (const suffix of SIDE_FILES) fs.rmSync(file + suffix, { force: true })
}

function moveDatabase(from, to) {
  removeDatabase(to)
  for (const suffix of SIDE_FILES) if (fs.existsSync(from + suffix)) fs.renameSync(from + suffix, to + suffix)
}

/**
 * Opens the player database, first swapping in a copy that is waiting to be
 * restored. If that copy cannot be opened the previous database comes back.
 */
export async function openRestoredDatabase(dataDir, { logger = console } = {}) {
  const at = (name) => path.join(dataDir, name)
  if (fs.existsSync(at(PENDING_FILE))) {
    if (fs.existsSync(at(DB_FILE))) moveDatabase(at(DB_FILE), at(PREVIOUS_FILE))
    moveDatabase(at(PENDING_FILE), at(DB_FILE))
    try {
      const db = await openPlayerDatabase(dataDir)
      removeDatabase(at(PREVIOUS_FILE))
      logger.log?.('🎧 [player] backup restored')
      return db
    } catch (error) {
      logger.error?.(`❌ [player] the backup could not be opened, keeping the previous data: ${error?.message || error}`)
      removeDatabase(at(DB_FILE))
    }
  }
  // Also after a crash in the middle of the swap.
  if (!fs.existsSync(at(DB_FILE)) && fs.existsSync(at(PREVIOUS_FILE))) moveDatabase(at(PREVIOUS_FILE), at(DB_FILE))
  return openPlayerDatabase(dataDir)
}

export function createBackups({ db, dataDir, getConfig, restart = null, logger = console, now = () => Date.now() }) {
  const dir = path.join(dataDir, 'backups')
  let restoring = false

  function fileName(kind) {
    const stamp = new Date(now()).toISOString().replace(/[-:.Z]/g, '').replace('T', '-')
    return `player-${kind}-${stamp}.db`
  }

  function describe(name) {
    const m = NAME_RE.exec(name)
    if (!m) return null
    try {
      const st = fs.lstatSync(path.join(dir, name))
      if (!st.isFile()) return null
      return { name, kind: m[1], size: st.size, createdAt: Date.UTC(m[2], m[3] - 1, m[4], m[5], m[6], m[7], m[8]) }
    } catch { return null }
  }

  function list() {
    let names = []
    try { names = fs.readdirSync(dir) } catch {}
    return names.map(describe).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt)
  }

  function resolve(name) {
    // Only names from our own listing are ever turned into a path.
    const item = list().find((b) => b.name === name)
    if (!item) throw new BackupError('BACKUP_NOT_FOUND', 'Backup not found.', 404)
    return { ...item, file: path.join(dir, item.name) }
  }

  function prune() {
    const keep = { auto: getConfig().backupKeep, upload: KEEP_SAFETY, 'before-restore': KEEP_SAFETY }
    for (const [kind, count] of Object.entries(keep)) {
      if (kind === 'auto' && !count) continue // switched off: keep what is there
      for (const old of list().filter((b) => b.kind === kind).slice(count)) removeDatabase(path.join(dir, old.name))
    }
  }

  // A consistent copy of the open database, written aside and renamed so an
  // interrupted copy is never listed as a backup.
  function create(kind = 'manual') {
    ensurePrivateDir(dir)
    const name = fileName(kind)
    const file = path.join(dir, name)
    const tmp = `${file}.tmp`
    try {
      fs.rmSync(tmp, { force: true })
      db.prepare('VACUUM INTO ?').run(tmp)
      fs.chmodSync(tmp, 0o600)
      fs.renameSync(tmp, file)
    } catch (error) {
      fs.rmSync(tmp, { force: true })
      logger.error?.(`❌ [player] backup failed: ${error?.message || error}`)
      throw new BackupError('BACKUP_FAILED', `The backup could not be written: ${error?.message || error}`, 500)
    }
    prune()
    return describe(name)
  }

  function runDue() {
    if (!getConfig().backupKeep) return null
    const newest = list().find((b) => b.kind === 'auto')
    // A clock that was set back must not stop the backups.
    if (newest && now() - newest.createdAt < DAY_MS && newest.createdAt <= now()) return null
    return create('auto')
  }

  function remove(name) {
    removeDatabase(resolve(name).file)
  }

  // Copies `source` next to the live database, checks it and applies missing
  // migrations there. Returns what is inside; the copy stays at `target`.
  async function prepare(source, target) {
    removeDatabase(target)
    let copy = null
    try {
      await fs.promises.copyFile(source, target)
      await fs.promises.chmod(target, 0o600)
      await checkPlayerDatabase(target)
      copy = await openPlayerDatabase(path.dirname(target), { fileName: path.basename(target) })
      const count = (sql) => Number(copy.prepare(sql).get().n)
      const summary = {
        users: count('SELECT COUNT(*) AS n FROM users'),
        playlists: count('SELECT COUNT(*) AS n FROM playlists'),
        tracks: count('SELECT COUNT(*) AS n FROM tracks'),
        plays: count('SELECT COUNT(*) AS n FROM play_history')
      }
      if (!count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0")) throw new Error('no active administrator')
      return { copy, summary }
    } catch (error) {
      try { copy?.close() } catch {}
      removeDatabase(target)
      throw new BackupError(error?.code === 'BACKUP_TOO_NEW' ? 'BACKUP_TOO_NEW' : 'BACKUP_INVALID', `This file is not a usable Gharmonize Player backup: ${error?.message || error}`, 422)
    }
  }

  // Signing a device out (or deleting it) must survive a restore, and signing
  // in after the backup was made too. Only for a backup of this very install;
  // on a new computer the devices in the backup are kept.
  function carrySessions(copy) {
    const install = getSetting(db, 'artwork_install_id')
    if (!install || install !== getSetting(copy, 'artwork_install_id')) return
    const active = db.prepare('SELECT t.*, u.username FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.revoked_at IS NULL').all()
    const known = new Set(active.map((row) => row.id))
    const revoke = copy.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ?')
    for (const { id } of copy.prepare('SELECT id FROM tokens WHERE revoked_at IS NULL').all()) if (!known.has(id)) revoke.run(now(), id)
    const user = copy.prepare('SELECT 1 FROM users WHERE id = ? AND username = ?')
    const insert = copy.prepare(`INSERT OR IGNORE INTO tokens (id, user_id, kind, name, platform, token_hash, created_at, last_used_at, last_ip, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    for (const t of active) {
      if (user.get(t.user_id, t.username)) insert.run(t.id, t.user_id, t.kind, t.name, t.platform, t.token_hash, t.created_at, t.last_used_at, t.last_ip, t.expires_at)
    }
  }

  async function inspect(name) {
    const { file, ...item } = resolve(name)
    const target = path.join(dataDir, CHECK_FILE)
    const { copy, summary } = await prepare(file, target)
    copy.close()
    removeDatabase(target)
    return { ...item, ...summary }
  }

  // Receives an uploaded backup file and lists it once it has been checked.
  async function receive(stream) {
    ensurePrivateDir(dir)
    const name = fileName('upload')
    const file = path.join(dir, name)
    const tmp = `${file}.tmp`
    let bytes = 0
    const limit = new Transform({
      transform(chunk, _enc, done) {
        bytes += chunk.length
        done(bytes > MAX_UPLOAD_BYTES ? new BackupError('BACKUP_TOO_LARGE', 'The backup file is too large.', 413) : null, chunk)
      }
    })
    try {
      await pipeline(stream, limit, fs.createWriteStream(tmp, { mode: 0o600 }))
      fs.renameSync(tmp, file)
      const info = await inspect(name)
      prune()
      return info
    } catch (error) {
      fs.rmSync(tmp, { force: true })
      removeDatabase(file)
      throw error instanceof BackupError ? error : new BackupError('BACKUP_FAILED', `The backup could not be received: ${error?.message || error}`, 400)
    }
  }

  async function restore(name) {
    if (!restart) throw new BackupError('RESTORE_UNAVAILABLE', 'Backups cannot be restored here.', 409)
    if (restoring) throw new BackupError('RESTORE_RUNNING', 'A backup is already being restored.', 409)
    restoring = true
    try {
      const { file } = resolve(name)
      const target = path.join(dataDir, CHECK_FILE)
      const { copy, summary } = await prepare(file, target)
      try {
        carrySessions(copy)
        // The music may be elsewhere (or not mounted yet) on this computer:
        // the first scan must not drop the songs the playlists are made of.
        setSetting(copy, 'scan_guard', copy.prepare('SELECT id FROM libraries').all().map((row) => row.id))
        copy.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally { copy.close() }
      create('before-restore')
      moveDatabase(target, path.join(dataDir, PENDING_FILE))
      return summary
    } catch (error) {
      restoring = false
      throw error
    }
  }

  return { list, create, remove, resolve, inspect, receive, restore, runDue, restart: () => restart?.() }
}
