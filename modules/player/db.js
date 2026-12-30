import crypto from 'node:crypto'
import path from 'node:path'
import { ensurePrivateDir } from './paths.js'

let DatabaseSyncCtor = null

// node:sqlite prints an ExperimentalWarning on Node 22. It is only loaded once
// the player is enabled, and only that specific warning is silenced.
async function loadSqlite() {
  if (DatabaseSyncCtor) return DatabaseSyncCtor
  const originalEmit = process.emitWarning
  process.emitWarning = function patchedEmitWarning(warning, ...rest) {
    const message = typeof warning === 'string' ? warning : warning?.message
    if (/SQLite is an experimental feature/i.test(String(message || ''))) return
    return originalEmit.call(this, warning, ...rest)
  }
  try {
    const mod = await import('node:sqlite')
    DatabaseSyncCtor = mod.DatabaseSync
  } finally {
    process.emitWarning = originalEmit
  }
  return DatabaseSyncCtor
}

const MIGRATIONS = [
  // v1: library index, multi-user accounts, devices, personal data.
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE libraries (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_scan_at INTEGER,
    last_scan_status TEXT,
    last_scan_error TEXT,
    track_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE artists (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE albums (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    year INTEGER,
    genre TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (title_key, artist_id)
  );

  CREATE TABLE tracks (
    id INTEGER PRIMARY KEY,
    library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    title TEXT NOT NULL,
    artist_id INTEGER REFERENCES artists(id) ON DELETE SET NULL,
    artist_name TEXT,
    album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
    album_title TEXT,
    album_artist TEXT,
    track_no INTEGER,
    disc_no INTEGER,
    year INTEGER,
    genre TEXT,
    duration REAL,
    bitrate INTEGER,
    sample_rate INTEGER,
    bit_depth INTEGER,
    channels INTEGER,
    codec TEXT,
    container TEXT,
    lossless INTEGER NOT NULL DEFAULT 0,
    has_embedded_art INTEGER NOT NULL DEFAULT 0,
    has_lyrics INTEGER NOT NULL DEFAULT 0,
    isrc TEXT,
    rg_track_gain REAL,
    rg_album_gain REAL,
    bpm REAL,
    added_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (library_id, rel_path)
  );
  CREATE INDEX tracks_album_idx ON tracks(album_id, disc_no, track_no);
  CREATE INDEX tracks_artist_idx ON tracks(artist_id);
  CREATE INDEX tracks_added_idx ON tracks(added_at DESC);
  CREATE INDEX tracks_genre_idx ON tracks(genre);
  CREATE INDEX tracks_isrc_idx ON tracks(isrc);

  CREATE VIRTUAL TABLE tracks_fts USING fts5(
    title, artist, album, album_artist, genre,
    tokenize = 'unicode61 remove_diacritics 2'
  );

  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE tokens (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('session', 'device')),
    name TEXT,
    platform TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    last_ip TEXT,
    expires_at INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX tokens_user_idx ON tokens(user_id);

  CREATE TABLE pairing_codes (
    code_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );

  CREATE TABLE favorites (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_type TEXT NOT NULL CHECK (item_type IN ('track', 'album', 'artist')),
    item_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_type, item_id)
  );

  CREATE TABLE playlists (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_public INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX playlists_user_idx ON playlists(user_id);

  CREATE TABLE playlist_tracks (
    id INTEGER PRIMARY KEY,
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    added_at INTEGER NOT NULL
  );
  CREATE INDEX playlist_tracks_idx ON playlist_tracks(playlist_id, position);

  CREATE TABLE play_history (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    played_at INTEGER NOT NULL,
    played_ms INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    context TEXT,
    device_id TEXT
  );
  CREATE INDEX play_history_user_idx ON play_history(user_id, played_at DESC);

  CREATE TABLE play_stats (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    play_count INTEGER NOT NULL DEFAULT 0,
    skip_count INTEGER NOT NULL DEFAULT 0,
    last_played_at INTEGER,
    PRIMARY KEY (user_id, track_id)
  );
  CREATE INDEX play_stats_count_idx ON play_stats(user_id, play_count DESC);
  `,
  // v2: download bridge. Survives restarts; one row per user request.
  `
  CREATE TABLE downloads (
    id TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('track', 'album', 'playlist')),
    provider TEXT NOT NULL,
    source_url TEXT NOT NULL,
    requested_url TEXT,
    title TEXT,
    artist TEXT,
    album TEXT,
    artwork_url TEXT,
    isrc TEXT,
    duration REAL,
    expected_tracks INTEGER,
    status TEXT NOT NULL CHECK (status IN ('queued', 'resolving', 'downloading', 'indexing', 'completed', 'exists', 'failed', 'canceled')),
    progress REAL NOT NULL DEFAULT 0,
    phase TEXT,
    job_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    error_code TEXT,
    error TEXT,
    result_track_ids TEXT NOT NULL DEFAULT '[]',
    playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX downloads_status_idx ON downloads(status);
  CREATE INDEX downloads_user_idx ON downloads(user_id, created_at DESC);
  CREATE INDEX downloads_source_idx ON downloads(source_url);
  CREATE INDEX downloads_requested_idx ON downloads(requested_url);
  `,
  // v3: persistent cache for online discovery (charts, artist data ...).
  `
  CREATE TABLE online_cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX online_cache_fetched_idx ON online_cache(fetched_at);
  `,
  // v4: per-user permissions — library access grants and download right.
  `
  ALTER TABLE users ADD COLUMN can_download INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN all_libraries INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE user_libraries (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, library_id)
  );
  CREATE INDEX user_libraries_library_idx ON user_libraries(library_id);
  `,
  // v5: use the embedded source link to match downloaded YouTube tracks.
  `
  ALTER TABLE tracks ADD COLUMN source_key TEXT;
  CREATE INDEX tracks_source_key_idx ON tracks(source_key);
  UPDATE tracks SET mtime_ms = 0;
  `,
  // v6: artist lookups go through albums.artist_id (album artists, matching).
  `
  CREATE INDEX albums_artist_idx ON albums(artist_id);
  `,
  // v7: a download whose source was unavailable remembers the original link
  // after switching to a substitute upload (only one switch per download).
  `
  ALTER TABLE downloads ADD COLUMN alternate_of TEXT;
  `,
  // v8: followed online playlists, kept in sync with a player playlist.
  `
  CREATE TABLE followed_playlists (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    source_key TEXT NOT NULL,
    source_id TEXT,
    source_url TEXT,
    title TEXT NOT NULL,
    artwork_url TEXT,
    playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL,
    known TEXT NOT NULL DEFAULT '[]',
    last_sync_at INTEGER,
    last_added INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, source_key)
  );
  CREATE INDEX followed_playlists_sync_idx ON followed_playlists(last_sync_at);
  `,
  // v9: new releases of followed artists, and per-user notifications.
  `
  CREATE TABLE artist_watch (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artist_id INTEGER NOT NULL,
    deezer_id TEXT,
    known TEXT NOT NULL DEFAULT '[]',
    checked_at INTEGER,
    PRIMARY KEY (user_id, artist_id)
  );
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    artwork_url TEXT,
    link TEXT,
    data TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX notifications_user_idx ON notifications(user_id, created_at);
  `,
  // v10: keep track IDs stable across deletion, including IDs retained in
  // download history and queues outside the database.
  `
  CREATE TABLE track_id_sequence (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    last_id INTEGER NOT NULL
  );
  INSERT INTO track_id_sequence VALUES (1, MAX(
    COALESCE((SELECT MAX(id) FROM tracks), 0),
    COALESCE((SELECT MAX(result.value) FROM downloads AS job,
      json_each(CASE WHEN json_valid(job.result_track_ids) THEN job.result_track_ids ELSE '[]' END) AS result
      WHERE result.type = 'integer'), 0)
  ));
  CREATE TRIGGER track_id_sequence_advance AFTER INSERT ON tracks
  BEGIN
    UPDATE track_id_sequence SET last_id = NEW.id WHERE singleton = 1 AND last_id < NEW.id;
  END;
  `,
  // v11: legacy quality override. Downloads now use the configured preset.
  `
  ALTER TABLE downloads ADD COLUMN quality_upgrade INTEGER NOT NULL DEFAULT 0;
  `,
  // v12: library health downloads have a folder and a recoverable output path.
  `
  ALTER TABLE downloads ADD COLUMN upgrade_target TEXT;
  ALTER TABLE downloads ADD COLUMN upgrade_output TEXT;
  `,
  // v13: an album or playlist download can ask for only some of its songs
  // (the ones missing from the library).
  `
  ALTER TABLE downloads ADD COLUMN only_tracks TEXT;
  `,
  // v14: each user's search history (search texts and picked results),
  // shared by all their devices.
  `
  CREATE TABLE search_history (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('query', 'item')),
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (user_id, type, key)
  );
  CREATE INDEX search_history_user_idx ON search_history(user_id, type, updated_at);
  `,
  // v15: every artist of a song ("A, B" → A and B), so each has their own
  // page, photo and online data; tracks.artist_id is the first of them.
  `
  -- role 0: the song's artists, role 1: its album's artists.
  CREATE TABLE track_artists (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    role INTEGER NOT NULL DEFAULT 0,
    artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (track_id, role, artist_id)
  );
  CREATE INDEX track_artists_artist_idx ON track_artists(artist_id);
  `,
  // v16: many songs picked at once are one download group (one entry with its
  // progress); songs over the per-user queue limit wait in the group and are
  // queued as earlier ones finish. "steps": the song counts of an album or
  // playlist job ({ total, downloaded, converted }).
  `
  CREATE TABLE download_groups (
    id TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    title TEXT,
    artwork_url TEXT,
    playlist_id INTEGER,
    total INTEGER NOT NULL DEFAULT 0,
    pending TEXT NOT NULL DEFAULT '[]',
    skipped TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'canceled')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX download_groups_user_idx ON download_groups(user_id, created_at DESC);
  ALTER TABLE downloads ADD COLUMN group_id TEXT;
  ALTER TABLE downloads ADD COLUMN steps TEXT;
  CREATE INDEX downloads_group_idx ON downloads(group_id);
  `,
  // v17: "download anyway" requests skip the library checks made when a
  // queued download starts (the same song may be asked for on another release).
  `
  ALTER TABLE downloads ADD COLUMN forced INTEGER NOT NULL DEFAULT 0;
  `,
  // v18–v21: never released, but test builds used these numbers; skipped so
  // their databases get the next step too.
  'SELECT 1', 'SELECT 1', 'SELECT 1', 'SELECT 1',
  // v22: artists who share a name (see namesakes.js). Each has a row of their
  // own: the first keeps the plain name_key, the others "<name_key>\x1f<n>".
  // artist_rules says whose a record label / release / Deezer profile is, and
  // artist_releases remembers the labels of the releases listed under a name.
  `
  ALTER TABLE artists ADD COLUMN note TEXT;
  ALTER TABLE artists ADD COLUMN deezer_id TEXT;
  -- The photo on the shared store profile is somebody else's.
  ALTER TABLE artists ADD COLUMN no_photo INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tracks ADD COLUMN label TEXT;
  ALTER TABLE tracks ADD COLUMN artist_profile TEXT;
  CREATE TABLE artist_rules (
    name_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('label', 'release', 'profile')),
    value TEXT NOT NULL,
    artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    PRIMARY KEY (name_key, kind, value)
  );
  CREATE INDEX artist_rules_artist_idx ON artist_rules(artist_id);
  CREATE TABLE artist_releases (
    provider TEXT NOT NULL,
    release_id TEXT NOT NULL,
    name_key TEXT NOT NULL,
    title_key TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (provider, release_id)
  );
  CREATE INDEX artist_releases_title_idx ON artist_releases(name_key, title_key);
  `  ,
  // v23: what the automatic division of a shared name is made from (`info`:
  // titles, people, genres) and whose a release of an unknown label seems to be.
  `
  ALTER TABLE artist_releases ADD COLUMN info TEXT;
  ALTER TABLE artist_releases ADD COLUMN guess INTEGER;
  `,
  // v24: smart playlists (smartPlaylists.js): the rules as JSON, NULL for a
  // playlist filled by hand.
  `
  ALTER TABLE playlists ADD COLUMN rules TEXT;
  `,
  // v25: Last.fm / ListenBrainz accounts of the users and the songs that wait
  // to be sent (scrobble.js).
  `
  CREATE TABLE IF NOT EXISTS scrobble_accounts (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service TEXT NOT NULL,
    username TEXT NOT NULL,
    secret TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, service)
  );
  CREATE TABLE IF NOT EXISTS scrobble_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service TEXT NOT NULL,
    song TEXT NOT NULL,
    listened_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS scrobble_queue_account_idx ON scrobble_queue(user_id, service, listened_at);
  `,
  // v26: passwords for Subsonic apps (subsonic.js) and the queue they save.
  `
  CREATE TABLE IF NOT EXISTS subsonic_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    password TEXT NOT NULL UNIQUE,
    client TEXT NOT NULL DEFAULT '',
    queue TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `
]

export async function openPlayerDatabase(dataDir, { fileName = 'player.db' } = {}) {
  const DatabaseSync = await loadSqlite()
  const file = fileName === ':memory:' ? ':memory:' : path.join(ensurePrivateDir(dataDir), fileName)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

// Before a foreign file (an uploaded backup) is opened for real: it must be an
// intact player database that is not newer than this version, without any
// trigger or view of its own (they would run with the first statement).
export async function checkPlayerDatabase(file) {
  const DatabaseSync = await loadSqlite()
  const reference = new DatabaseSync(':memory:')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    migrate(reference)
    const version = Number(db.prepare('PRAGMA user_version').get().user_version || 0)
    if (version > MIGRATIONS.length) throw Object.assign(new Error('made by a newer Gharmonize version'), { code: 'BACKUP_TOO_NEW' })
    if (version < 1) throw new Error('not a player database')
    const code = "SELECT name, sql FROM sqlite_master WHERE type IN ('trigger', 'view')"
    const known = new Map(reference.prepare(code).all().map((row) => [row.name, row.sql]))
    for (const row of db.prepare(code).all()) if (known.get(row.name) !== row.sql) throw new Error(`unexpected ${row.name}`)
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    for (const name of ['users', 'tokens', 'libraries', 'tracks', 'playlists', 'favorites', 'play_history', 'settings']) {
      if (!tables.has(name)) throw new Error(`${name} is missing`)
    }
    const state = db.prepare('PRAGMA quick_check(1)').get()
    if (Object.values(state)[0] !== 'ok') throw new Error('the file is damaged')
  } finally {
    reference.close()
    db.close()
  }
}

function migrate(db) {
  const current = Number(db.prepare('PRAGMA user_version').get().user_version || 0)
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version])
      db.exec(`PRAGMA user_version = ${version + 1}`)
    })
  }
}

export function transaction(db, fn, { durable = false } = {}) {
  const synchronous = durable ? db.prepare('PRAGMA synchronous').get().synchronous : null
  if (durable) db.exec('PRAGMA synchronous = FULL')
  try { return runTransaction(db, fn) } finally {
    if (durable) db.exec(`PRAGMA synchronous = ${synchronous}`)
  }
}

function runTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  if (!row) return fallback
  try { return JSON.parse(row.value) } catch { return fallback }
}

// Each player database gets its own random id. It is part of artwork URLs and
// waveform ETags, so two installs on the same address (Docker and the desktop
// package, say) never share browser-cached media even though both number
// their rows from 1.
const installIds = new WeakMap()
export function getInstallId(db) {
  const known = installIds.get(db)
  if (known) return known
  let id = getSetting(db, 'artwork_install_id')
  if (typeof id !== 'string' || !/^[0-9a-f]{16,64}$/.test(id)) {
    id = crypto.randomBytes(16).toString('hex')
    setSetting(db, 'artwork_install_id', id)
  }
  installIds.set(db, id)
  return id
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}
