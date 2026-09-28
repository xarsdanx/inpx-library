import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { appendIndexDiaryLine } from './services/file-log.js';
import { hashPassword } from './auth.js';

function deriveEncKey() {
  return crypto.scryptSync(config.sessionSecret, 'smtp-enc-salt', 32);
}

export function encryptValue(plaintext) {
  if (!plaintext) return '';
  const key = deriveEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc.toString('hex');
}

export function decryptValue(stored) {
  if (!stored || !stored.includes(':')) return stored;
  const parts = stored.split(':');
  if (parts.length !== 3) return stored;
  try {
    const [ivHex, tagHex, encHex] = parts;
    const key = deriveEncKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return decipher.update(Buffer.from(encHex, 'hex'), undefined, 'utf8') + decipher.final('utf8');
  } catch {
    console.warn('[WARN] Failed to decrypt a stored value — session secret may have changed. Re-enter the value in admin panel.');
    return '';
  }
}

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(config.dbPath, { timeout: 30000 });

db.function('lower_unicode', { deterministic: true }, (text) => String(text || '').toLowerCase());
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 30000');
const appliedTimeout = db.pragma('busy_timeout', { simple: true });
if (appliedTimeout !== 30000) {
  throw new Error(`[db] CRITICAL: busy_timeout could not be set (requested 30000, got ${appliedTimeout})`);
}
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('wal_autocheckpoint = 1000');
const _cacheSizeKb = config.sqliteCacheSizeMb * 1024;
const _mmapSize = config.sqliteMmapSizeMb * 1024 * 1024;
db.pragma(`cache_size = -${_cacheSizeKb}`);        // configurable page cache
db.pragma(`mmap_size = ${_mmapSize}`);              // configurable memory-mapped I/O
db.pragma('temp_store = MEMORY');       // temp tables in RAM

// Enable incremental auto-vacuum so deleted pages can be reclaimed
// without a full VACUUM (which can't truncate the file while mmap is active).
{
  const av = db.pragma('auto_vacuum', { simple: true });
  if (av === 0) {
    // Switching from NONE to INCREMENTAL requires a one-time VACUUM.
    // Temporarily release mmap so the file can be truncated.
    db.pragma('mmap_size = 0');
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    db.pragma(`mmap_size = ${_mmapSize}`);
    console.log('[db] auto_vacuum switched to INCREMENTAL (one-time VACUUM)');
  }
}

// Force WAL checkpoint on startup to clear stale locks from crashed processes
try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore if locked briefly */ }

console.log('[db] integrity check skipped (startup optimization)');


function ensureUsersSchema() {
  const columns = db.prepare(`PRAGMA table_info(users)`).all();
  const hasPasswordHash = columns.some((column) => column.name === 'password_hash');
  const hasRole = columns.some((column) => column.name === 'role');

  if (!hasPasswordHash) {
    db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`);
  }

  if (!hasRole) {
    db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'`);
  }

  const hasEreaderEmail = columns.some((column) => column.name === 'ereader_email');
  if (!hasEreaderEmail) {
    db.exec(`ALTER TABLE users ADD COLUMN ereader_email TEXT DEFAULT ''`);
  }

  const hasSessionGen = columns.some((column) => column.name === 'session_gen');
  if (!hasSessionGen) {
    db.exec(`ALTER TABLE users ADD COLUMN session_gen INTEGER NOT NULL DEFAULT 0`);
  }

  const hasBlocked = columns.some((column) => column.name === 'blocked');
  if (!hasBlocked) {
    db.exec(`ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0`);
  }
}

function ensureBooksSchema() {
  const columns = db.prepare(`PRAGMA table_info(books)`).all();
  const initialColumnNames = new Set(columns.map((column) => column.name));

  if (!initialColumnNames.has('title_sort')) {
    db.exec(`ALTER TABLE books ADD COLUMN title_sort TEXT`);
  }

  if (!initialColumnNames.has('author_sort')) {
    db.exec(`ALTER TABLE books ADD COLUMN author_sort TEXT`);
  }

  if (!initialColumnNames.has('series_sort')) {
    db.exec(`ALTER TABLE books ADD COLUMN series_sort TEXT`);
  }

  if (!initialColumnNames.has('series_index')) {
    db.exec(`ALTER TABLE books ADD COLUMN series_index INTEGER DEFAULT 0`);
  }

  if (!initialColumnNames.has('title_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN title_search TEXT`);
  }

  if (!initialColumnNames.has('authors_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN authors_search TEXT`);
  }

  if (!initialColumnNames.has('series_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN series_search TEXT`);
  }

  if (!initialColumnNames.has('genres_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN genres_search TEXT`);
  }

  if (!initialColumnNames.has('keywords_search')) {
    db.exec(`ALTER TABLE books ADD COLUMN keywords_search TEXT`);
  }

  if (!initialColumnNames.has('imported_at')) {
    db.exec(`ALTER TABLE books ADD COLUMN imported_at TEXT`);
  }

  if (!initialColumnNames.has('source_id')) {
    db.exec(`ALTER TABLE books ADD COLUMN source_id INTEGER REFERENCES sources(id) ON DELETE CASCADE`);
  }

  const detailsCols = db.prepare(`PRAGMA table_info(book_details_cache)`).all();
  const detailsNames = new Set(detailsCols.map((c) => c.name));
  if (!detailsNames.has('annotation_is_html')) {
    db.exec(`ALTER TABLE book_details_cache ADD COLUMN annotation_is_html INTEGER NOT NULL DEFAULT 0`);
  }

  const backfillManagedColumns = [
    'title_sort',
    'author_sort',
    'series_sort',
    'series_index',
    'title_search',
    'authors_search',
    'series_search',
    'genres_search',
    'keywords_search',
    'imported_at'
  ];
  const addedManagedColumn = backfillManagedColumns.some((c) => !initialColumnNames.has(c));
  const nullProbeSql = `
    SELECT 1 FROM books WHERE
      title_sort IS NULL OR author_sort IS NULL OR series_sort IS NULL OR series_index IS NULL OR
      title_search IS NULL OR authors_search IS NULL OR series_search IS NULL OR
      genres_search IS NULL OR keywords_search IS NULL OR imported_at IS NULL
    LIMIT 1
  `;
  const hasNulls = Boolean(db.prepare(nullProbeSql).get());

  if (addedManagedColumn || hasNulls) {
    db.exec(`
      UPDATE books SET
        title_sort = COALESCE(title_sort, ''),
        author_sort = COALESCE(author_sort, ''),
        series_sort = COALESCE(series_sort, ''),
        series_index = COALESCE(series_index, 0),
        title_search = COALESCE(title_search, ''),
        authors_search = COALESCE(authors_search, ''),
        series_search = COALESCE(series_search, ''),
        genres_search = COALESCE(genres_search, ''),
        keywords_search = COALESCE(keywords_search, ''),
        imported_at = COALESCE(imported_at, created_at, CURRENT_TIMESTAMP)
      WHERE
        title_sort IS NULL OR author_sort IS NULL OR series_sort IS NULL OR series_index IS NULL OR
        title_search IS NULL OR authors_search IS NULL OR series_search IS NULL OR
        genres_search IS NULL OR keywords_search IS NULL OR imported_at IS NULL
    `);
  }

  // Migrate books_fts to index normalized search columns
  const ftsCols = db.prepare(`PRAGMA table_info(books_fts)`).all();
  const ftsNames = new Set(ftsCols.map((c) => c.name));
  if (ftsNames.has('title') || !ftsNames.has('title_search')) {
    db.exec(`DROP TABLE IF EXISTS books_fts;`);
    db.exec(`CREATE VIRTUAL TABLE books_fts USING fts5(
      id UNINDEXED,
      title_search,
      authors_search,
      genres_search,
      series_search,
      keywords_search,
      content='books',
      content_rowid='rowid'
    );`);
    setMeta('books_fts_dirty', '1');
  }
}

function migrateBookReviewsLazySchema() {
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='book_reviews'`).get()) {
    return;
  }
  const cols = db.prepare(`PRAGMA table_info(book_reviews)`).all();
  const names = new Set(cols.map((c) => c.name));
  if (names.has('review_shard')) return;

  db.pragma('foreign_keys = OFF');
  try {
    db.exec(`
      CREATE TABLE book_reviews_new (
        book_id TEXT PRIMARY KEY,
        source_id INTEGER,
        body TEXT,
        review_shard TEXT,
        entry_key TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      );
    `);
    db.exec(`
      INSERT INTO book_reviews_new (book_id, source_id, body, review_shard, entry_key, updated_at)
      SELECT book_id, source_id, body, NULL, NULL, updated_at FROM book_reviews;
    `);
    db.exec(`DROP TABLE book_reviews`);
    db.exec(`ALTER TABLE book_reviews_new RENAME TO book_reviews`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_book_reviews_source_id ON book_reviews(source_id);`);
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function ensureFlibustaSidecarSchema() {
  const srcCols = db.prepare(`PRAGMA table_info(sources)`).all();
  if (!srcCols.some((c) => c.name === 'flibusta_sidecar')) {
    db.exec(`ALTER TABLE sources ADD COLUMN flibusta_sidecar INTEGER NOT NULL DEFAULT 0`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS book_reviews (
      book_id TEXT PRIMARY KEY,
      source_id INTEGER,
      body TEXT,
      review_shard TEXT,
      entry_key TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_book_reviews_source_id ON book_reviews(source_id);

    CREATE TABLE IF NOT EXISTS flibusta_author_shard (
      author_key TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      shard_name TEXT NOT NULL,
      entry_path TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (author_key, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_flibusta_author_shard_source ON flibusta_author_shard(source_id);

    CREATE TABLE IF NOT EXISTS flibusta_author_portrait (
      author_key TEXT PRIMARY KEY,
      zip_name TEXT NOT NULL,
      entry_path TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  migrateBookReviewsLazySchema();

  const tbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='flibusta_author_bio'`).get();
  if (tbl) {
    db.exec('DROP TABLE flibusta_author_bio');
  }
}

const ALLOWED_CATALOG_TABLES = new Set(['authors', 'series_catalog', 'genres_catalog']);

function ensureCatalogSchema(tableName) {
  if (!ALLOWED_CATALOG_TABLES.has(tableName)) {
    throw new Error(`Invalid catalog table: ${tableName}`);
  }
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const columnNames = new Set(columns.map((column) => column.name));

  if (!columnNames.has('display_name')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN display_name TEXT`);
  }

  if (!columnNames.has('sort_name')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN sort_name TEXT`);
  }

  if (!columnNames.has('search_name')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN search_name TEXT`);
  }

  const needsBackfill = !columnNames.has('display_name') || !columnNames.has('sort_name') || !columnNames.has('search_name');
  if (needsBackfill) {
    db.exec(`UPDATE ${tableName} SET display_name = COALESCE(display_name, name) WHERE display_name IS NULL`);
    db.exec(`UPDATE ${tableName} SET sort_name = COALESCE(sort_name, LOWER(name)) WHERE sort_name IS NULL`);
    db.exec(`UPDATE ${tableName} SET search_name = COALESCE(search_name, LOWER(name)) WHERE search_name IS NULL`);
  }
}

function queueAuthorCatalogBackfillIfNeeded() {
  try {
    const pending = db.prepare('SELECT 1 AS ok FROM authors WHERE search_name IS NULL LIMIT 1').get();
    if (pending && getMeta('catalog_normalization_v1') === 'done') {
      setMeta('catalog_normalization_v1', '');
    }
  } catch (_) {
    /* ignore during init edge cases */
  }
}

function seedDefaultAdmin() {
  const DEFAULT_ADMIN_USERNAME = 'admin';
  const DEFAULT_ADMIN_PASSWORD = 'admin';

  const adminCount = db.prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'`).get().cnt;
  if (adminCount > 0) {
    return;
  }

  const existing = db.prepare(`SELECT username, password_hash AS passwordHash, role FROM users WHERE username = ?`).get(DEFAULT_ADMIN_USERNAME);
  if (!existing) {
    db.prepare(`
      INSERT INTO users(username, password_hash, role)
      VALUES(?, ?, 'admin')
    `).run(DEFAULT_ADMIN_USERNAME, hashPassword(DEFAULT_ADMIN_PASSWORD));
    console.log(`[init] Admin user created: ${DEFAULT_ADMIN_USERNAME} / ${DEFAULT_ADMIN_PASSWORD}`);
    console.warn('[security] WARNING: Смените пароль admin в профиле после первого входа.');
    return;
  }

  if (!existing.passwordHash) {
    db.prepare(`
      UPDATE users
      SET password_hash = ?, role = 'admin'
      WHERE username = ?
    `).run(hashPassword(DEFAULT_ADMIN_PASSWORD), DEFAULT_ADMIN_USERNAME);
    console.log(`[init] Admin password reset to default.`);
    return;
  }

  if (existing.role !== 'admin') {
    db.prepare(`UPDATE users SET role = 'admin' WHERE username = ?`).run(DEFAULT_ADMIN_USERNAME);
  }
}

let _stmtGetUser = null;
export function getUserByUsername(username) {
  _stmtGetUser ??= db.prepare(`
    SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
           COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked
    FROM users
    WHERE username = ?
  `);
  return _stmtGetUser.get(username);
}

let _stmtListUsers = null;
export function listUsers() {
  _stmtListUsers ??= db.prepare(`
    SELECT u.username, u.role, u.created_at AS createdAt,
      COALESCE(u.blocked, 0) AS blocked,
      (SELECT COUNT(*) FROM reading_history rh WHERE rh.username = u.username) AS readingCount,
      (SELECT MAX(rh.last_opened_at) FROM reading_history rh WHERE rh.username = u.username) AS lastReadAt
    FROM users u
    ORDER BY role DESC, username ASC
  `);
  return _stmtListUsers.all();
}

let _stmtCountAdmins = null;
export function hasAdminUser() {
  _stmtCountAdmins ??= db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
  const row = _stmtCountAdmins.get();
  return Number(row?.count || 0) > 0;
}

export function countAdminUsers() {
  _stmtCountAdmins ??= db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
  const row = _stmtCountAdmins.get();
  return Number(row?.count || 0);
}

export function upsertUser({ username, password, role = 'user' }) {
  const normalizedUsername = String(username || '').trim();
  const normalizedRole = role === 'admin' ? 'admin' : 'user';
  if (!normalizedUsername) {
    throw new Error('Username is required');
  }
  if (normalizedUsername.length > 50) throw new Error('Логин не должен быть длиннее 50 символов');
  if (!/^[a-zA-Z0-9_.-]+$/.test(normalizedUsername)) throw new Error('Логин может содержать только латинские буквы, цифры, точку, дефис и подчёркивание');

  const normalizedPassword = String(password || '');
  validatePassword(normalizedPassword);
  const passwordHash = hashPassword(normalizedPassword);
  db.prepare(`
    INSERT INTO users(username, password_hash, role)
    VALUES(?, ?, ?)
    ON CONFLICT(username) DO UPDATE SET
      password_hash = excluded.password_hash,
      role = excluded.role
  `).run(normalizedUsername, passwordHash, normalizedRole);

  return getUserByUsername(normalizedUsername);
}

export function updateUser({ username, password = '', role = 'user' }) {
  const normalizedUsername = String(username || '').trim();
  const normalizedRole = role === 'admin' ? 'admin' : 'user';
  const existing = getUserByUsername(normalizedUsername);
  if (!existing) {
    throw new Error('User not found');
  }

  if (existing.role === 'admin' && normalizedRole !== 'admin' && countAdminUsers() <= 1) {
    throw new Error('Cannot remove the last admin');
  }

  if (String(password || '')) {
    validatePassword(password);
    db.prepare(`
      UPDATE users
      SET password_hash = ?, role = ?, session_gen = COALESCE(session_gen, 0) + 1
      WHERE username = ?
    `).run(hashPassword(password), normalizedRole, normalizedUsername);
  } else {
    db.prepare(`
      UPDATE users
      SET role = ?
      WHERE username = ?
    `).run(normalizedRole, normalizedUsername);
  }

  return getUserByUsername(normalizedUsername);
}

export function deleteUser(username) {
  const normalizedUsername = String(username || '').trim();
  return db.transaction(() => {
    const existing = getUserByUsername(normalizedUsername);
    if (!existing) {
      return 0;
    }

    if (existing.role === 'admin' && countAdminUsers() <= 1) {
      throw new Error('Cannot delete the last admin');
    }

    db.prepare(`DELETE FROM reader_bookmarks WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM reading_positions WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM bookmarks WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM reading_history WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM favorite_authors WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM favorite_series WHERE username = ?`).run(normalizedUsername);
    db.prepare(`DELETE FROM shelf_books WHERE shelf_id IN (SELECT id FROM shelves WHERE username = ?)`).run(normalizedUsername);
    db.prepare(`DELETE FROM shelves WHERE username = ?`).run(normalizedUsername);
    return db.prepare(`DELETE FROM users WHERE username = ?`).run(normalizedUsername).changes;
  })();
}

let _stmtBlockUser = null;
export function blockUser(username) {
  _stmtBlockUser ??= db.prepare(`UPDATE users SET blocked = 1 WHERE username = ?`);
  _stmtBlockUser.run(String(username || '').trim());
}

let _stmtUnblockUser = null;
export function unblockUser(username) {
  _stmtUnblockUser ??= db.prepare(`UPDATE users SET blocked = 0 WHERE username = ?`);
  _stmtUnblockUser.run(String(username || '').trim());
}

/** Триггеры синхронизации fts5 (content='books') с таблицей books. */
const BOOKS_FTS_TRIGGERS_SQL = `
  CREATE TRIGGER IF NOT EXISTS books_ai AFTER INSERT ON books BEGIN
    INSERT INTO books_fts(rowid) VALUES (new.rowid);
  END;
  CREATE TRIGGER IF NOT EXISTS books_ad AFTER DELETE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid) VALUES('delete', old.rowid);
  END;
  CREATE TRIGGER IF NOT EXISTS books_au AFTER UPDATE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid) VALUES('delete', old.rowid);
    INSERT INTO books_fts(rowid) VALUES (new.rowid);
  END;
`;

export function ensureBooksFtsTriggers() {
  db.exec(BOOKS_FTS_TRIGGERS_SQL);
}

export function dropBooksFtsTriggers() {
  db.exec('DROP TRIGGER IF EXISTS books_ai');
  db.exec('DROP TRIGGER IF EXISTS books_au');
  db.exec('DROP TRIGGER IF EXISTS books_ad');
}

let fastSqliteImportDepth = 0;
let savedSynchronousLevel = null;
let savedBusyTimeoutMs = null;

/* ── Exclusive operation lock: prevents simultaneous indexing + deletion ── */
let _activeOperation = null; // 'indexing' | 'deleting' | null

export function beginExclusiveOperation(opName) {
  if (_activeOperation && _activeOperation !== opName) {
    throw new Error(`Cannot start ${opName}: ${_activeOperation} is already in progress`);
  }
  _activeOperation = opName;
}

export function endExclusiveOperation(opName) {
  if (_activeOperation === opName) {
    _activeOperation = null;
  }
}

export function getActiveOperation() {
  return _activeOperation;
}

/**
 * На время массового импорта: synchronous=OFF (быстрее, при сбое питания возможна порча БД).
 * wal_autocheckpoint не трогаем: завышенное значение откладывает checkpoint в «одну огромную»
 * операцию и даёт минутные паузы; при нормальных 1000 страницах паузы короче и предсказуемее.
 * busy_timeout увеличиваем: при конкурирующих читателях (HTTP) не ронять писатель коротким 5 с.
 * Вызывать парно с endFastSqliteImport() из finally; допускается вложенность (refcount).
 */
export function beginFastSqliteImport() {
  if (fastSqliteImportDepth === 0) {
    const cur = db.pragma('synchronous', { simple: true });
    savedSynchronousLevel = typeof cur === 'number' ? cur : 1;
    db.pragma('synchronous = NORMAL');

    const bt = db.pragma('busy_timeout', { simple: true });
    savedBusyTimeoutMs = typeof bt === 'number' ? bt : 5000;
    db.pragma('busy_timeout = 120000');
  }
  fastSqliteImportDepth += 1;
}

export function endFastSqliteImport() {
  if (fastSqliteImportDepth <= 0) return;
  fastSqliteImportDepth -= 1;
  if (fastSqliteImportDepth === 0) {
    if (savedSynchronousLevel !== null) {
      db.pragma(`synchronous = ${savedSynchronousLevel}`);
      savedSynchronousLevel = null;
    }
    if (savedBusyTimeoutMs !== null) {
      db.pragma(`busy_timeout = ${savedBusyTimeoutMs}`);
      savedBusyTimeoutMs = null;
    }
  }
}

let _savedBulkImportIndexes = [];

/** Удалить все пользовательские индексы на таблицах массового импорта.
 *  Сохраняет CREATE-выражения для ensureBulkImportIndexes().
 *  Автоматические индексы (sql IS NULL) и внутренние FTS-индексы игнорируются.
 */
export function dropBulkImportIndexes() {
  _savedBulkImportIndexes = db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index'
      AND tbl_name IN ('books', 'book_authors', 'book_genres', 'book_series', 'authors', 'series_catalog', 'genres_catalog')
      AND sql IS NOT NULL
      AND name NOT LIKE 'sqlite_%'
  `).all();
  for (const idx of _savedBulkImportIndexes) {
    db.exec(`DROP INDEX IF EXISTS ${idx.name}`);
  }
}

/** Восстановить индексы, удалённые dropBulkImportIndexes(). */
export function ensureBulkImportIndexes() {
  for (const idx of _savedBulkImportIndexes) {
    if (idx.sql) {
      db.exec(idx.sql);
    }
  }
  _savedBulkImportIndexes = [];
}

let _savedBooksIndexes = [];

/** Удалить пользовательские индексы только на таблице books.
 *  Оставляет junction-индексы (book_authors и т.д.) — они нужны для FK CASCADE.
 */
export function dropBooksTableIndexes() {
  _savedBooksIndexes = db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type = 'index' AND tbl_name = 'books'
      AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
  `).all();
  for (const idx of _savedBooksIndexes) {
    db.exec(`DROP INDEX IF EXISTS ${idx.name}`);
  }
}

/** Восстановить индексы таблицы books, удалённые dropBooksTableIndexes(). */
export function ensureBooksTableIndexes() {
  for (const idx of _savedBooksIndexes) {
    if (idx.sql) {
      db.exec(idx.sql);
    }
  }
  _savedBooksIndexes = [];
}

/**
 * Полная пересборка FTS после массового импорта без триггеров.
 * Одна команда VALUES('rebuild') блокирует event loop на минуты при сотнях тысяч книг;
 * поэтому по умолчанию: delete-all + батчи INSERT с уступкой циклу; при сбое — классический rebuild.
 */
const FTS_REBUILD_PROGRESS_KEY = 'fts_rebuild_last_rowid';

export async function rebuildBooksFtsFromContent(options = {}) {
  const { onProgress } = options;
  try {
    // Check for saved progress from a previous interrupted rebuild
    const savedProgress = db.prepare('SELECT value FROM meta WHERE key = ?').get(FTS_REBUILD_PROGRESS_KEY);
    let lastRowid = savedProgress ? Number(savedProgress.value) : 0;
    const resuming = lastRowid > 0;

    await new Promise((resolve) => setImmediate(resolve));

    if (!resuming) {
      // Fresh rebuild — delete all FTS content first
      appendIndexDiaryLine('FTS: команда delete-all (может занять до нескольких минут на огромной БД)…');
      console.log('[index] FTS: delete-all…');
      const tDel0 = Date.now();
      db.exec(`INSERT INTO books_fts(books_fts) VALUES('delete-all')`);
      console.log(`[index] FTS: delete-all готово за ${((Date.now() - tDel0) / 1000).toFixed(1)} с`);
      appendIndexDiaryLine(`FTS: delete-all завершён за ${Date.now() - tDel0} ms`);
    } else {
      console.log(`[index] FTS: resuming rebuild from rowid ${lastRowid}`);
      appendIndexDiaryLine(`FTS: resuming rebuild from rowid ${lastRowid}`);
    }

    const total = db.prepare('SELECT COUNT(*) AS c FROM books').get()?.c ?? 0;
    // Адаптивный размер батча: меньше для крупных библиотек, чтобы не блокировать HTTP
    const BATCH = total > 500_000 ? 1000 : 2000;
    const sel = db.prepare(`
      SELECT rowid FROM books
      WHERE rowid > ? ORDER BY rowid LIMIT ?
    `);
    const ins = db.prepare(`
      INSERT INTO books_fts(rowid) VALUES (?)
    `);
    let done = resuming ? db.prepare('SELECT COUNT(*) AS c FROM books WHERE rowid <= ?').get(lastRowid)?.c ?? 0 : 0;
    let batchNum = 0;
    const saveProgress = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    for (;;) {
      const rows = sel.all(lastRowid, BATCH);
      if (!rows.length) break;
      lastRowid = rows[rows.length - 1].rowid;
      db.transaction(() => {
        for (const r of rows) {
          ins.run(r.rowid);
        }
        saveProgress.run(FTS_REBUILD_PROGRESS_KEY, String(lastRowid));
      })();
      done += rows.length;
      batchNum += 1;
      if (typeof onProgress === 'function') {
        try {
          onProgress({ done: Math.min(done, total), total });
        } catch {
          /* ignore */
        }
      }
      if (batchNum === 1 || batchNum % 20 === 0 || done >= total) {
        console.log(`[index] FTS: батч ${batchNum}, в индексе ~${done}/${total} строк`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Rebuild complete — remove progress marker
    db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY);
    console.log(`[index] FTS: поэтапная сборка завершена (${done} документов)`);
  } catch (err) {
    console.warn('[index] FTS: поэтапная пересборка не удалась, одна команда rebuild:', err?.message || err);
    db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
    // Clean up progress marker after fallback full rebuild
    try { db.prepare('DELETE FROM meta WHERE key = ?').run(FTS_REBUILD_PROGRESS_KEY); } catch {}
  }
}

export function runIntegrityCheck() {
  try {
    const result = db.pragma('integrity_check(100)');
    return { ok: result[0]?.integrity_check === 'ok', details: result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Синхронный полный rebuild — только если нужен явный fallback (тесты, скрипты). */
export function rebuildBooksFtsFromContentSync() {
  db.exec(`INSERT INTO books_fts(books_fts) VALUES('rebuild')`);
}

function migrateBookSeriesJunction() {
  const cols = db.prepare(`PRAGMA table_info(book_series)`).all();
  const pkCols = cols.filter((c) => c.pk > 0).map((c) => c.name);
  if (pkCols.length > 1 || !pkCols.includes('book_id') || pkCols.includes('series_id')) {
    return;
  }
  console.log('[db] Миграция book_series: смена PRIMARY KEY на (book_id, series_id)...');
  db.pragma('foreign_keys = OFF');
  try {
    db.exec(`
      CREATE TABLE book_series_new (
        book_id TEXT NOT NULL,
        series_id INTEGER NOT NULL,
        series_no TEXT,
        PRIMARY KEY (book_id, series_id),
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
        FOREIGN KEY (series_id) REFERENCES series_catalog(id) ON DELETE CASCADE
      );
      INSERT OR IGNORE INTO book_series_new SELECT book_id, series_id, series_no FROM book_series;
      DROP TABLE book_series;
      ALTER TABLE book_series_new RENAME TO book_series;
      CREATE INDEX IF NOT EXISTS idx_book_series_series_id ON book_series(series_id);
      CREATE INDEX IF NOT EXISTS idx_book_series_book_id ON book_series(book_id);
    `);
    console.log('[db] Миграция book_series завершена. Для восстановления множественных серий выполните полную переиндексацию.');
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function ensureBookSeriesNoColumn() {
  const cols = db.pragma('table_info(book_series)').map((c) => c.name);
  if (!cols.includes('series_no')) {
    db.exec('ALTER TABLE book_series ADD COLUMN series_no TEXT');
    console.log('[db] Добавлена колонка series_no в book_series');
  }
}

function ensureLibRateColumn() {
  const cols = db.pragma('table_info(books)').map((c) => c.name);
  if (!cols.includes('lib_rate')) {
    db.exec('ALTER TABLE books ADD COLUMN lib_rate INTEGER');
    console.log('[db] Добавлена колонка lib_rate в books');
  }
}

export function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      authors TEXT,
      genres TEXT,
      series TEXT,
      series_no TEXT,
      title_sort TEXT,
      author_sort TEXT,
      series_sort TEXT,
      series_index INTEGER DEFAULT 0,
      title_search TEXT,
      authors_search TEXT,
      series_search TEXT,
      genres_search TEXT,
      keywords_search TEXT,
      file_name TEXT,
      archive_name TEXT,
      size INTEGER,
      lib_id TEXT,
      deleted INTEGER DEFAULT 0,
      ext TEXT,
      date TEXT,
      lang TEXT,
      keywords TEXT,
      lib_rate INTEGER,
      imported_at TEXT DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(
      id UNINDEXED,
      title_search,
      authors_search,
      genres_search,
      series_search,
      keywords_search,
      content='books',
      content_rowid='rowid'
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS bookmarks (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS read_books (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

/* Retroactively mark books with 95%+ reading progress as read */
INSERT OR IGNORE INTO read_books(username, book_id, created_at)
SELECT rp.username, rp.book_id, rp.updated_at
FROM reading_positions rp
WHERE rp.progress >= 99
  AND NOT EXISTS (SELECT 1 FROM read_books rb WHERE rb.username = rp.username AND rb.book_id = rp.book_id);

    CREATE TABLE IF NOT EXISTS book_ratings (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS book_details_cache (
      book_id TEXT PRIMARY KEY,
      title TEXT,
      annotation TEXT,
      cover_content_type TEXT,
      cover_data BLOB,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS authors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      sort_name TEXT,
      search_name TEXT
    );

    CREATE TABLE IF NOT EXISTS series_catalog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      sort_name TEXT,
      search_name TEXT
    );

    CREATE TABLE IF NOT EXISTS genres_catalog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      sort_name TEXT,
      search_name TEXT
    );

    CREATE TABLE IF NOT EXISTS book_authors (
      book_id TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      PRIMARY KEY (book_id, author_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS book_series (
      book_id TEXT NOT NULL,
      series_id INTEGER NOT NULL,
      series_no TEXT,
      PRIMARY KEY (book_id, series_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (series_id) REFERENCES series_catalog(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS book_genres (
      book_id TEXT NOT NULL,
      genre_id INTEGER NOT NULL,
      PRIMARY KEY (book_id, genre_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (genre_id) REFERENCES genres_catalog(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reading_history (
      username TEXT NOT NULL,
      book_id TEXT NOT NULL,
      last_opened_at TEXT DEFAULT CURRENT_TIMESTAMP,
      open_count INTEGER DEFAULT 1,
      PRIMARY KEY (username, book_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS favorite_authors (
      username TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, author_id),
      FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS favorite_series (
      username TEXT NOT NULL,
      series_id INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (username, series_id),
      FOREIGN KEY (series_id) REFERENCES series_catalog(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS system_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS shelves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(username, name)
    );

    CREATE TABLE IF NOT EXISTS shelf_books (
      shelf_id INTEGER NOT NULL,
      book_id TEXT NOT NULL,
      added_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (shelf_id, book_id),
      FOREIGN KEY (shelf_id) REFERENCES shelves(id) ON DELETE CASCADE,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS suppressed_books (
      book_id TEXT PRIMARY KEY,
      title TEXT DEFAULT '',
      authors TEXT DEFAULT '',
      reason TEXT DEFAULT 'user',
      suppressed_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    /* Лог запусков планировщика сканирования. Храним последние ~50 записей,
       обрезаем при вставке. Используется чисто для отображения админу. */
    CREATE TABLE IF NOT EXISTS scan_schedule_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      mode TEXT NOT NULL DEFAULT '',
      full INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'started',
      message TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_scan_schedule_log_ran ON scan_schedule_log(ran_at DESC);

    CREATE TABLE IF NOT EXISTS excluded_filters (
      type TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (type, value)
    );

    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_indexed_at TEXT,
      book_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS oauth_users (
      provider TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      email TEXT DEFAULT '',
      display_name TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (provider, provider_user_id),
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_users_username ON oauth_users(username);

    /* ── Visit statistics ───────────────────────────────────────
     * Один ряд = уникальный визит (IP + день + тип страницы).
     * Дедупликация на уровне UNIQUE constraint, чтобы повторные
     * загрузки той же страницы тем же IP в тот же день не
     * плодили дубликаты. Лёгкая таблица, пишем батчами.
     */
    CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT NOT NULL,
      visit_date TEXT NOT NULL,
      path TEXT NOT NULL,
      page_kind TEXT NOT NULL DEFAULT 'page',
      user_agent TEXT DEFAULT '',
      username TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_visits_date ON visits(visit_date DESC);
    CREATE INDEX IF NOT EXISTS idx_visits_ip_date ON visits(ip, visit_date);
    CREATE INDEX IF NOT EXISTS idx_visits_path ON visits(path);
    CREATE INDEX IF NOT EXISTS idx_visits_kind_date ON visits(page_kind, visit_date);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS visitor_profiles (
      visitor_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      crawler TEXT NOT NULL DEFAULT '',
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      sessions INTEGER NOT NULL DEFAULT 0,
      hits INTEGER NOT NULL DEFAULT 0,
      last_ip TEXT NOT NULL DEFAULT '',
      last_path TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS visit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      visitor_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      crawler TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '/',
      username TEXT NOT NULL DEFAULT '',
      is_new_visitor INTEGER NOT NULL DEFAULT 0,
      is_new_session INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_visit_events_day_kind ON visit_events(day, kind);
    CREATE INDEX IF NOT EXISTS idx_visit_events_visitor ON visit_events(visitor_key, ts);

    CREATE TABLE IF NOT EXISTS visitor_dwell (
      visitor_key TEXT NOT NULL,
      day TEXT NOT NULL,
      dwell_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (visitor_key, day)
    );
  `);


  ensureUsersSchema();
  ensureBooksSchema();
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_dedup_projection (
      dedup_key TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      title_sort TEXT,
      author_sort TEXT,
      series_sort TEXT,
      series_index REAL,
      sort_date TEXT
    );
  `);
  ensureCatalogSchema('authors');
  ensureCatalogSchema('series_catalog');
  ensureCatalogSchema('genres_catalog');
  queueAuthorCatalogBackfillIfNeeded();
  ensureFlibustaSidecarSchema();
  migrateBookSeriesJunction();
  ensureBookSeriesNoColumn();
  ensureLibRateColumn();

  // Add book_count column to catalog tables (idempotent, must run before index creation).
  for (const tbl of ['authors', 'series_catalog', 'genres_catalog']) {
    const cols = db.pragma(`table_info(${tbl})`).map(c => c.name);
    if (!cols.includes('book_count')) {
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN book_count INTEGER NOT NULL DEFAULT 0`);
    }
  }

  // Add book_count column to sources table (migration for existing DBs).
  {
    const cols = db.pragma('table_info(sources)').map(c => c.name);
    if (!cols.includes('book_count')) {
      db.exec(`ALTER TABLE sources ADD COLUMN book_count INTEGER NOT NULL DEFAULT 0`);
    }
  }

  const SCHEMA_BOOT_KEY = 'schema_bootstrap_v6';
  const schemaBootDone = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(SCHEMA_BOOT_KEY)?.value === '1';
  if (!schemaBootDone) {
    db.exec(`DROP VIEW IF EXISTS active_books`);
    db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)`);
    db.prepare(`
      INSERT INTO meta(key, value) VALUES(?, '1')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(SCHEMA_BOOT_KEY);
  }
  // Fast path: recreate view only if unexpectedly missing.
  const hasActiveBooksView = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'active_books'`).get()
  );
  if (!hasActiveBooksView) {
    db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)`);
  }

  ensureBooksFtsTriggers();

  // Recovery: if a previous indexing crashed after dropping FTS triggers,
  // the books_fts index is stale. Detect and schedule a synchronous rebuild.
  const ftsDirty = db.prepare(`SELECT value FROM meta WHERE key = 'books_fts_dirty'`).get();
  if (ftsDirty?.value === '1') {
    console.warn('[boot] FTS index marked dirty from previous crash — rebuilding synchronously…');
    try {
      rebuildBooksFtsFromContentSync();
      db.prepare(`INSERT INTO meta(key, value) VALUES('books_fts_dirty', '0') ON CONFLICT(key) DO UPDATE SET value = '0'`).run();
      console.log('[boot] FTS index rebuilt successfully after crash recovery.');
    } catch (err) {
      console.error('[boot] FTS crash recovery rebuild failed:', err.message);
    }
  }

  seedDefaultAdmin();
  migrateInpxToSources();
  try {
    pruneVisitEventsOlderThan(400);
  } catch (err) {
    console.warn('[visits] prune failed:', err.message);
  }
}

/**
 * Создаёт индексы схемы по одному с уступкой event loop — предотвращает
 * многосекундную блокировку HTTP-сервера при старте на большой БД.
 */
export function ensureSchemaIndexes() {
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_book_authors_author_id ON book_authors(author_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_authors_book_id ON book_authors(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_genres_genre_id ON book_genres(genre_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_genres_book_id ON book_genres(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_series_series_id ON book_series(series_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_series_book_id ON book_series(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_books_title_sort ON books(title_sort)',
    'CREATE INDEX IF NOT EXISTS idx_books_author_sort ON books(author_sort)',
    'CREATE INDEX IF NOT EXISTS idx_books_series_sort_series_index ON books(series_sort, series_index)',
    'CREATE INDEX IF NOT EXISTS idx_books_imported_at ON books(imported_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_date_imported_at ON books(date DESC, imported_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_title_search ON books(title_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_authors_search ON books(authors_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_series_search ON books(series_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_genres_search ON books(genres_search)',
    'CREATE INDEX IF NOT EXISTS idx_books_keywords_search ON books(keywords_search)',
    'CREATE INDEX IF NOT EXISTS idx_authors_sort_name ON authors(sort_name)',
    'CREATE INDEX IF NOT EXISTS idx_authors_search_name ON authors(search_name)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_sort_name ON series_catalog(sort_name)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_search_name ON series_catalog(search_name)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_sort_name ON genres_catalog(sort_name)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_search_name ON genres_catalog(search_name)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_username_opened ON reading_history(username, last_opened_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_system_events_created_at ON system_events(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_source_id ON books(source_id)',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted ON books(deleted)',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_source ON books(deleted, source_id)',
    'CREATE INDEX IF NOT EXISTS idx_books_lang ON books(lang)',
    'CREATE INDEX IF NOT EXISTS idx_books_ext ON books(ext)',
    "CREATE INDEX IF NOT EXISTS idx_books_lang_norm ON books(COALESCE(NULLIF(lang, ''), 'unknown'))",
    'CREATE INDEX IF NOT EXISTS idx_books_series_index_title ON books(series_index, title_sort, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_bookmarks_username ON bookmarks(username)',
    'CREATE INDEX IF NOT EXISTS idx_bookmarks_book_id ON bookmarks(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_bookmarks_username_book_id ON bookmarks(username, book_id)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_book_id ON reading_history(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_book_user_open ON reading_history(book_id, username, last_opened_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_reading_history_username_book ON reading_history(username, book_id, last_opened_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_reader_bookmarks_username ON reader_bookmarks(username)',
    'CREATE INDEX IF NOT EXISTS idx_shelf_books_book_id ON shelf_books(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_shelf_books_shelf_id ON shelf_books(shelf_id)',
    'CREATE INDEX IF NOT EXISTS idx_read_books_username ON read_books(username, book_id)',
    'CREATE INDEX IF NOT EXISTS idx_favorite_authors_username ON favorite_authors(username)',
    'CREATE INDEX IF NOT EXISTS idx_favorite_series_username ON favorite_series(username)',
    'CREATE INDEX IF NOT EXISTS idx_shelves_username ON shelves(username)',
    'CREATE INDEX IF NOT EXISTS idx_sources_enabled ON sources(enabled)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_sort_date ON library_dedup_projection(sort_date DESC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_title ON library_dedup_projection(title_sort ASC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_author_title ON library_dedup_projection(author_sort ASC, title_sort ASC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_dedup_projection_series ON library_dedup_projection(series_sort ASC, series_index ASC, title_sort ASC, book_id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_deleted0 ON books(deleted) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_lang ON books(deleted, lang) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_books_deleted_ext ON books(deleted, ext) WHERE deleted = 0',
    'CREATE INDEX IF NOT EXISTS idx_book_details_cache_book_id ON book_details_cache(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_authors_book_count ON authors(book_count DESC)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_book_count ON series_catalog(book_count DESC)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_book_count ON genres_catalog(book_count DESC)',
    'CREATE INDEX IF NOT EXISTS idx_book_ratings_book ON book_ratings(book_id)',
    'CREATE INDEX IF NOT EXISTS idx_book_ratings_user_book ON book_ratings(username, book_id)',
    // Expression indexes для facet-запросов
    "CREATE INDEX IF NOT EXISTS idx_books_recent_sort ON books(COALESCE(NULLIF(date, ''), imported_at) DESC, imported_at DESC, id DESC)",
    'CREATE INDEX IF NOT EXISTS idx_books_author_title_id ON books(author_sort ASC, title_sort ASC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_series_full ON books(series_sort ASC, series_index ASC, title_sort ASC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_books_rating ON books(lib_rate DESC, title_sort ASC, id DESC)',
    // Критические индексы для facet-запросов
    'CREATE INDEX IF NOT EXISTS idx_authors_name ON authors(name)',
    'CREATE INDEX IF NOT EXISTS idx_series_catalog_name ON series_catalog(name)',
    'CREATE INDEX IF NOT EXISTS idx_genres_catalog_name ON genres_catalog(name)',
    'CREATE INDEX IF NOT EXISTS idx_flibusta_author_shard_key ON flibusta_author_shard(author_key COLLATE NOCASE)',
  ];

  let i = 0;
  function step() {
    if (i >= indexes.length) {
      console.log('[boot] Индексы созданы — запускаем ANALYZE в фоне…');
      analyzeDatabaseYielding()
        .then(() => console.log('[boot] ANALYZE завершён после создания индексов.'))
        .catch((err) => console.warn('[boot] ANALYZE после индексов не удался:', err.message));
      return;
    }
    try {
      db.exec(indexes[i]);
    } catch (err) {
      console.warn('[boot] skip index:', err.message);
    }
    i += 1;
    setImmediate(step);
  }
  step();
}

// --- Sources CRUD ---

let _stmtGetSources = null;
export function getSources() {
  _stmtGetSources ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar
    FROM sources
    ORDER BY created_at ASC
  `);
  return _stmtGetSources.all();
}

let _stmtGetEnabledSources = null;
export function getEnabledSources() {
  _stmtGetEnabledSources ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar
    FROM sources
    WHERE enabled = 1
    ORDER BY created_at ASC
  `);
  return _stmtGetEnabledSources.all();
}

let _stmtGetSourceById = null;
export function getSourceById(id) {
  _stmtGetSourceById ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar
    FROM sources
    WHERE id = ?
  `);
  return _stmtGetSourceById.get(id) || null;
}

let _stmtGetSourceByPath = null;
export function getSourceByPath(sourcePath) {
  _stmtGetSourceByPath ??= db.prepare(`
    SELECT id, name, type, path, enabled, last_indexed_at AS lastIndexedAt,
           book_count AS bookCount, created_at AS createdAt,
           flibusta_sidecar AS flibustaSidecar
    FROM sources
    WHERE path = ?
  `);
  return _stmtGetSourceByPath.get(sourcePath) || null;
}

let _stmtAddSource = null;
export function addSource({ name, type, path: sourcePath }) {
  const trimmedName = String(name || '').trim();
  const trimmedPath = String(sourcePath || '').trim();
  const normalizedType = type === 'inpx' ? 'inpx' : 'folder';
  if (!trimmedName) throw new Error('Название источника не указано');
  if (!trimmedPath) throw new Error('Путь к источнику не указан');
  const existing = getSourceByPath(trimmedPath);
  if (existing) throw new Error('Источник с таким путём уже существует');
  _stmtAddSource ??= db.prepare(`
    INSERT INTO sources(name, type, path) VALUES(?, ?, ?)
  `);
  const result = _stmtAddSource.run(trimmedName, normalizedType, trimmedPath);
  return getSourceById(result.lastInsertRowid);
}

export function updateSource(id, { name, enabled, path: sourcePath }) {
  const parts = [];
  const params = [];
  if (name !== undefined) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('Название источника не указано');
    parts.push('name = ?');
    params.push(trimmed);
  }
  if (enabled !== undefined) {
    parts.push('enabled = ?');
    params.push(enabled ? 1 : 0);
  }
  if (sourcePath !== undefined) {
    const trimmed = String(sourcePath || '').trim();
    if (!trimmed) throw new Error('Путь к источнику не указан');
    const existing = getSourceByPath(trimmed);
    if (existing && existing.id !== id) throw new Error('Источник с таким путём уже существует');
    parts.push('path = ?');
    params.push(trimmed);
  }
  if (!parts.length) return getSourceById(id);
  params.push(id);
  db.prepare(`UPDATE sources SET ${parts.join(', ')} WHERE id = ?`).run(...params);
  return getSourceById(id);
}

/**
 * Удаляет orphan-записи из authors, series_catalog, genres_catalog —
 * записи, на которые больше ни одна книга не ссылается через junction-таблицы.
 */
async function cleanupOrphanedCatalogs() {
  db.transaction(() => {
    db.exec(`DELETE FROM authors WHERE NOT EXISTS (SELECT 1 FROM book_authors WHERE author_id = authors.id)`);
    db.exec(`DELETE FROM series_catalog WHERE NOT EXISTS (SELECT 1 FROM book_series WHERE series_id = series_catalog.id)`);
    db.exec(`DELETE FROM genres_catalog WHERE NOT EXISTS (SELECT 1 FROM book_genres WHERE genre_id = genres_catalog.id)`);
  })();
  await new Promise(r => setImmediate(r));  // Single yield after all cleanup
}

export async function deleteSourceProgressive(
  id,
  {
    onProgress = null,
    deleteSourceRow = true
  } = {}
) {
  // Wait for post-index maintenance (ANALYZE) to finish before modifying the DB
  try {
    const { waitForPostIndexMaintenance } = await import('./server.js');
    await waitForPostIndexMaintenance(60_000);
  } catch { /* server.js not available in worker context */ }

  const sid = Number(id);
  if (!Number.isFinite(sid)) {
    throw new Error('Некорректный id источника');
  }

  try {
    beginExclusiveOperation('deleting');
    beginFastSqliteImport();
    onProgress?.({ deleted: 0, total: 0, stage: 'prepare' });

    const total = db.prepare('SELECT COUNT(*) AS c FROM books WHERE source_id = ?').get(sid)?.c ?? 0;

    // Cleanup tables without FK CASCADE before deleting books.
    onProgress?.({ deleted: 0, total, stage: 'cleanup' });
    db.prepare('DELETE FROM flibusta_author_shard WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM book_reviews WHERE source_id = ?').run(sid);
    db.prepare('DELETE FROM book_details_cache WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
    db.exec(`DELETE FROM reading_positions WHERE book_id IN (SELECT id FROM books WHERE source_id = ${sid})`);
    db.exec(`DELETE FROM reader_bookmarks WHERE book_id IN (SELECT id FROM books WHERE source_id = ${sid})`);
    await new Promise(r => setImmediate(r));

    // Drop books indexes and FTS triggers for fast bulk DELETE.
    dropBooksFtsTriggers();
    dropBooksTableIndexes();
    let deleted = 0;
    try {
      db.transaction(() => {
        db.prepare('DELETE FROM book_authors WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
        db.prepare('DELETE FROM book_series  WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
        db.prepare('DELETE FROM book_genres  WHERE book_id IN (SELECT id FROM books WHERE source_id = ?)').run(sid);
        deleted = db.prepare('DELETE FROM books WHERE source_id = ?').run(sid).changes;
      })();
      onProgress?.({ deleted, total, stage: 'books' });
    } finally {
      ensureBooksTableIndexes();
      ensureBooksFtsTriggers();
    }

    // Rebuild FTS once instead of per-row deletes.
    try {
      rebuildBooksFtsFromContentSync();
    } catch (err) {
      console.warn('[db] FTS rebuild after source delete failed:', err.message);
    }

    const sourceDeleted = deleteSourceRow
      ? db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes
      : 0;

    onProgress?.({ deleted, total, stage: 'catalogs' });
    try { await cleanupOrphanedCatalogs(); } catch {}
    await new Promise(r => setImmediate(r));

    // Reclaim disk space after mass deletion.
    onProgress?.({ deleted, total, stage: 'vacuum' });
    try {
      db.pragma('mmap_size = 0');
      const freed = db.pragma('freelist_count', { simple: true });
      if (freed > 0) {
        db.pragma(`incremental_vacuum(${freed})`);
        console.log(`[db] incremental_vacuum released ${freed} pages after source delete`);
      } else {
        console.log('[db] no free pages to reclaim after source delete');
      }
      let checkpointed = false;
      for (const mode of ['TRUNCATE', 'RESTART', 'PASSIVE']) {
        try {
          const result = db.pragma(`wal_checkpoint(${mode})`);
          const info = result[0] || result;
          if (info.busy === 0 || mode === 'PASSIVE') {
            checkpointed = true;
            console.log(`[db] WAL checkpoint ${mode} succeeded`);
            break;
          }
          console.warn(`[db] WAL checkpoint ${mode} partially completed, trying less aggressive mode`);
        } catch (err) {
          console.warn(`[db] WAL checkpoint ${mode} failed: ${err.message}`);
        }
      }
      if (!checkpointed) {
        console.error('[db] WAL checkpoint failed in all modes — WAL file may be large');
      }
      const lastCkpt = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
      if (lastCkpt.busy === 0) {
        db.pragma(`mmap_size = ${_mmapSize}`);
      } else {
        console.warn(`[db] skipping mmap re-enable: ${lastCkpt.busy} busy pages remain after checkpoint`);
      }
    } catch (vacErr) {
      console.warn('[db] incremental_vacuum after source delete failed:', vacErr.message);
      try {
        const recoverCkpt = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
        if (recoverCkpt.busy === 0) {
          db.pragma(`mmap_size = ${_mmapSize}`);
        } else {
          console.warn(`[db] skipping mmap re-enable in recovery: ${recoverCkpt.busy} busy pages remain`);
        }
      } catch {}
    }

    onProgress?.({ deleted, total, stage: 'done' });
    return { sourceDeleted, deletedBooks: deleted, totalBooks: total };
  } catch (err) {
    const m = String(err?.message || err);
    if (/database disk image is malformed|SQLITE_CORRUPT|malformed/i.test(m)) {
      const hint =
        ' Остановите сервер, сохраните копию data/library.db, проверьте: sqlite3 library.db "PRAGMA integrity_check;"';
      throw new Error(`database disk image is malformed${hint}`);
    }
    throw err;
  } finally {
    endFastSqliteImport();
    endExclusiveOperation('deleting');
  }
}

export function detachSource(id) {
  const sid = Number(id);
  if (!Number.isFinite(sid)) {
    throw new Error('Некорректный id источника');
  }
  return db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes;
}

/**
 * Аварийное удаление: сначала пытаемся удалить книги-сироты, затем удаляем строку источника.
 * Если удаление книг не удаётся (повреждённый FTS/индексы) — удаляем только строку источника.
 * Книги-сироты скрыты через active_books (view проверяет существование источника).
 */
export function forceDetachSourceRowUnsafe(id) {
  const sid = Number(id);
  if (!Number.isFinite(sid)) {
    throw new Error('Некорректный id источника');
  }

  try {
    try {
      db.exec(`DELETE FROM reading_positions WHERE book_id IN (SELECT id FROM books WHERE source_id = ${sid})`);
      db.exec(`DELETE FROM reader_bookmarks WHERE book_id IN (SELECT id FROM books WHERE source_id = ${sid})`);
    } catch { /* best-effort */ }

    dropBooksFtsTriggers();
    try {
      db.prepare('DELETE FROM books WHERE source_id = ?').run(sid);
    } catch {
      // книги останутся сиротами, но будут скрыты через active_books
    } finally {
      ensureBooksFtsTriggers();
    }

    try { cleanupOrphanedCatalogs().catch(() => {}); } catch {}
  } catch {
    // при любой ошибке всё равно удаляем строку источника
  }

  const fkPrev = db.pragma('foreign_keys', { simple: true });
  try {
    db.pragma('foreign_keys = OFF');
    const result = db.prepare('DELETE FROM sources WHERE id = ?').run(sid).changes;
    try { rebuildBooksFtsFromContentSync(); } catch {}
    return result;
  } finally {
    db.pragma(`foreign_keys = ${Number(fkPrev) ? 'ON' : 'OFF'}`);
  }
}

export function updateSourceBookCount(id) {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM books WHERE source_id = ?').get(id)?.cnt || 0;
  db.prepare('UPDATE sources SET book_count = ? WHERE id = ?').run(count, id);
  return count;
}

export function updateSourceIndexedAt(id) {
  db.prepare('UPDATE sources SET last_indexed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}

export function updateSourceFlibustaSidecar(id, enabled) {
  db.prepare('UPDATE sources SET flibusta_sidecar = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

/** Запись отзыва: legacy body и/или указатель на 7z (как в FLibrary). */
export function getBookReviewRecord(bookId) {
  return db.prepare(`
    SELECT body, review_shard, entry_key FROM book_reviews WHERE book_id = ?
  `).get(bookId);
}

/** Указатель на etc/reviews (заполняется при индексации sidecar). Legacy body не затираем. */
export function upsertBookReviewPointer(bookId, sourceId, reviewShard, entryKey) {
  db.prepare(`
    INSERT INTO book_reviews (book_id, source_id, body, review_shard, entry_key, updated_at)
    VALUES (?, ?, NULL, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(book_id) DO UPDATE SET
      source_id = excluded.source_id,
      review_shard = excluded.review_shard,
      entry_key = excluded.entry_key,
      body = COALESCE(book_reviews.body, excluded.body),
      updated_at = CURRENT_TIMESTAMP
  `).run(bookId, sourceId, reviewShard, entryKey);
}

/** Батчи, иначе одна транзакция на сотни тысяч строк блокирует БД и «подвешивает» HTTP на минуты. */
const SIDEcar_INDEX_DB_BATCH = 4000;

/** Книги источника для построения указателей на отзывы (листинг архивов, без тел JSON). */
export function getBookRowsForReviewPointerBuild(sourceId) {
  return db
    .prepare(
      `
    SELECT id, archive_name AS archiveName, file_name AS fileName
    FROM books
    WHERE source_id = ? AND deleted = 0
      AND archive_name IS NOT NULL AND TRIM(archive_name) != ''
      AND file_name IS NOT NULL AND TRIM(file_name) != ''
  `
    )
    .all(sourceId);
}

/**
 * @param {number} sourceId
 * @param {{ bookId: string, reviewShard: string, entryKey: string }[]} rows
 */
export async function replaceBookReviewPointersForSource(sourceId, rows) {
  const delPointersOnly = db.prepare(`
    DELETE FROM book_reviews
    WHERE source_id = ?
      AND (body IS NULL OR TRIM(COALESCE(body, '')) = '')
  `);
  const upsert = db.prepare(`
    INSERT INTO book_reviews (book_id, source_id, body, review_shard, entry_key, updated_at)
    VALUES (?, ?, NULL, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(book_id) DO UPDATE SET
      source_id = excluded.source_id,
      review_shard = excluded.review_shard,
      entry_key = excluded.entry_key,
      body = COALESCE(book_reviews.body, excluded.body),
      updated_at = CURRENT_TIMESTAMP
  `);
  delPointersOnly.run(sourceId);
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; i += SIDEcar_INDEX_DB_BATCH) {
    const part = list.slice(i, i + SIDEcar_INDEX_DB_BATCH);
    db.transaction(() => {
      for (const r of part) {
        upsert.run(r.bookId, sourceId, r.reviewShard, r.entryKey);
      }
    })();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * @param {number} sourceId
 * @param {{ authorKey: string, shardName: string, entryPath: string }[]} rows
 */
export async function replaceFlibustaAuthorShardsForSource(sourceId, rows) {
  const del = db.prepare('DELETE FROM flibusta_author_shard WHERE source_id = ?');
  const ins = db.prepare(`
    INSERT INTO flibusta_author_shard (author_key, source_id, shard_name, entry_path, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);
  del.run(sourceId);
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; i += SIDEcar_INDEX_DB_BATCH) {
    const part = list.slice(i, i + SIDEcar_INDEX_DB_BATCH);
    db.transaction(() => {
      for (const r of part) {
        ins.run(r.authorKey, sourceId, r.shardName, r.entryPath);
      }
    })();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function getFlibustaAuthorShardRow(authorKey, sourceId) {
  return db.prepare(`
    SELECT shard_name, entry_path FROM flibusta_author_shard
    WHERE LOWER(author_key) = LOWER(?) AND source_id = ?
  `).get(authorKey, sourceId);
}

export function upsertFlibustaAuthorPortrait(key, zipName, entryPath) {
  db.prepare(`
    INSERT INTO flibusta_author_portrait (author_key, zip_name, entry_path, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(author_key) DO UPDATE SET
      zip_name = excluded.zip_name,
      entry_path = excluded.entry_path,
      updated_at = CURRENT_TIMESTAMP
  `).run(key, zipName, entryPath);
}

export function getFlibustaAuthorPortrait(key) {
  return db.prepare('SELECT zip_name, entry_path FROM flibusta_author_portrait WHERE author_key = ?').get(key) || null;
}

export function migrateInpxToSources() {
  const sourcesCount = db.prepare('SELECT COUNT(*) AS cnt FROM sources').get().cnt;
  if (sourcesCount > 0) return;

  const inpxPath = db.prepare("SELECT value FROM meta WHERE key = 'inpx_file'").get()?.value;
  if (!inpxPath) return;

  const trimmed = String(inpxPath).trim();
  if (!trimmed) return;

  const result = db.prepare(`
    INSERT INTO sources(name, type, path) VALUES(?, 'inpx', ?)
  `).run('INPX Library', trimmed);
  const sourceId = result.lastInsertRowid;
  db.prepare('UPDATE books SET source_id = ? WHERE source_id IS NULL').run(sourceId);
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM books WHERE source_id = ?').get(sourceId)?.cnt || 0;
  db.prepare('UPDATE sources SET book_count = ? WHERE id = ?').run(count, sourceId);
}

let _stmtGetMeta = null;
export function getMeta(key) {
  _stmtGetMeta ??= db.prepare('SELECT value FROM meta WHERE key = ?');
  const row = _stmtGetMeta.get(key);
  return row?.value ?? null;
}

let _stmtSetMeta = null;
export function setMeta(key, value) {
  _stmtSetMeta ??= db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  _stmtSetMeta.run(key, value);
}

let _stmtGetUserShelves = null;
export function getUserShelves(username) {
  _stmtGetUserShelves ??= db.prepare(`
    SELECT s.id, s.name, s.description, s.created_at AS createdAt,
           (SELECT COUNT(*) FROM shelf_books sb WHERE sb.shelf_id = s.id) AS bookCount,
           (SELECT GROUP_CONCAT(sb2.book_id, '|') FROM (
              SELECT sb2.book_id FROM shelf_books sb2
              JOIN active_books b ON b.id = sb2.book_id
              WHERE sb2.shelf_id = s.id
              ORDER BY sb2.added_at DESC LIMIT 20
           ) sb2) AS previewBookIds
    FROM shelves s
    WHERE s.username = ?
    ORDER BY s.name COLLATE NOCASE
  `);
  const rows = _stmtGetUserShelves.all(username);
  for (const row of rows) {
    row.previewBookIds = row.previewBookIds ? row.previewBookIds.split('|') : [];
  }
  return rows;
}

let _stmtGetShelfById = null;
export function getShelfById(shelfId, username) {
  _stmtGetShelfById ??= db.prepare(`
    SELECT id, username, name, description, created_at AS createdAt
    FROM shelves WHERE id = ? AND username = ?
  `);
  return _stmtGetShelfById.get(shelfId, username);
}

let _stmtCreateShelfDup = null;
let _stmtCreateShelfInsert = null;
export function createShelf(username, name, description = '') {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('Название полки не указано');
  _stmtCreateShelfDup ??= db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ?');
  const existing = _stmtCreateShelfDup.get(username, trimmed);
  if (existing) throw new Error('Полка с таким названием уже существует');
  _stmtCreateShelfInsert ??= db.prepare('INSERT INTO shelves(username, name, description) VALUES(?, ?, ?)');
  const result = _stmtCreateShelfInsert.run(username, trimmed, String(description || '').trim());
  return result.lastInsertRowid;
}

let _stmtUpdateShelfDup = null;
let _stmtUpdateShelf = null;
export function updateShelf(shelfId, username, name, description) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('Название полки не указано');
  _stmtUpdateShelfDup ??= db.prepare('SELECT id FROM shelves WHERE username = ? AND name = ? AND id != ?');
  const dup = _stmtUpdateShelfDup.get(username, trimmed, shelfId);
  if (dup) throw new Error('Полка с таким названием уже существует');
  _stmtUpdateShelf ??= db.prepare('UPDATE shelves SET name = ?, description = ? WHERE id = ? AND username = ?');
  return _stmtUpdateShelf.run(trimmed, String(description || '').trim(), shelfId, username).changes;
}

let _stmtDeleteShelf = null;
export function deleteShelf(shelfId, username) {
  _stmtDeleteShelf ??= db.prepare('DELETE FROM shelves WHERE id = ? AND username = ?');
  return _stmtDeleteShelf.run(shelfId, username).changes;
}

let _stmtAddBookToShelf = null;
export function addBookToShelf(shelfId, bookId) {
  _stmtAddBookToShelf ??= db.prepare('INSERT OR IGNORE INTO shelf_books(shelf_id, book_id) VALUES(?, ?)');
  _stmtAddBookToShelf.run(shelfId, bookId);
}

let _stmtRemoveBookFromShelf = null;
export function removeBookFromShelf(shelfId, bookId) {
  _stmtRemoveBookFromShelf ??= db.prepare('DELETE FROM shelf_books WHERE shelf_id = ? AND book_id = ?');
  return _stmtRemoveBookFromShelf.run(shelfId, bookId).changes;
}

let _stmtGetShelfBooks = null;
export function getShelfBooks(shelfId, username) {
  _stmtGetShelfBooks ??= db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo, b.ext, b.lang,
           b.archive_name AS archiveName, sb.added_at AS addedAt
    FROM shelf_books sb
    JOIN active_books b ON b.id = sb.book_id
    JOIN shelves s ON s.id = sb.shelf_id AND s.username = ?
    WHERE sb.shelf_id = ?
    ORDER BY sb.added_at DESC
  `);
  return _stmtGetShelfBooks.all(username, shelfId);
}

db.exec(`CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
)`);

const _settingCache = new Map();

let _stmtGetSetting = null;
export function getSetting(key) {
  const cached = _settingCache.get(key);
  if (cached !== undefined) return cached;
  _stmtGetSetting ??= db.prepare('SELECT value FROM settings WHERE key = ?');
  const row = _stmtGetSetting.get(key);
  const value = row?.value || '';
  _settingCache.set(key, value);
  return value;
}

let _stmtSetSetting = null;
export function setSetting(key, value) {
  _stmtSetSetting ??= db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  _stmtSetSetting.run(key, String(value ?? ''));
  _settingCache.delete(key);
}

/**
 * Список всех уникальных языков из таблицы books (включая удалённые/отключённые),
 * чтобы админ видел полную картину.
 */
let _stmtDistinctLanguagesDb = null;
export function getDistinctLanguages() {
  _stmtDistinctLanguagesDb ??= db.prepare(`
    SELECT COALESCE(NULLIF(lang, ''), 'unknown') AS code, COUNT(*) AS bookCount
    FROM books WHERE deleted = 0
    GROUP BY COALESCE(NULLIF(lang, ''), 'unknown')
    ORDER BY bookCount DESC
  `);
  return _stmtDistinctLanguagesDb.all();
}

/**
 * Все жанры с количеством книг (из raw books, не active_books),
 * чтобы админ видел полную картину.
 */
let _stmtDistinctGenresDb = null;
export function getDistinctGenres() {
  _stmtDistinctGenresDb ??= db.prepare(`
    SELECT g.name AS code, COALESCE(g.display_name, g.name) AS displayName,
           COUNT(bg.book_id) AS bookCount
    FROM genres_catalog g
    JOIN book_genres bg ON bg.genre_id = g.id
    JOIN books b ON b.id = bg.book_id AND b.deleted = 0
    GROUP BY g.id
    ORDER BY bookCount DESC
  `);
  return _stmtDistinctGenresDb.all();
}

/* ── Prepared statement reset (called after active_books VIEW rebuild) ── */
const _viewResetCallbacks = [];

/**
 * Register a callback to be called when the active_books VIEW is rebuilt.
 * Used by other modules (e.g. inpx.js) to reset their cached prepared statements.
 */
export function onViewRebuild(cb) { _viewResetCallbacks.push(cb); }

/**
 * Reset all cached prepared statements in db.js.
 * Must be called after DROP/CREATE VIEW active_books to avoid stale statement handles.
 */
export function resetDbPreparedStatements() {
  _stmtGetSetting = null;
  _stmtSetSetting = null;
  _stmtGetUser = null;
  _stmtCountAdmins = null;
  _stmtGetReadPos = null;
  _stmtSetReadPos = null;
  _stmtDeleteReadHistory = null;
  _stmtUpsertReadHistory = null;
  _stmtGetReaderBookmarks = null;
  _stmtAllReaderBm = null;
  _stmtAllReaderAnnotations = null;
  _stmtAddReaderBm = null;
  _stmtDelReaderBm = null;
  _stmtGetEreaderEmail = null;
  _stmtSetEreaderEmail = null;
  _stmtReadBooksCount = null;
  _stmtReadIds = null;
  _stmtReadSeries = null;
  _stmtUserStats = null;
}

/**
 * Пересоздание VIEW active_books с учётом исключённых языков и жанров.
 * Вызывается при изменении настроек excluded_languages / excluded_genres.
 */
export async function rebuildActiveBooksView() {
  const excluded = getSetting('excluded_languages');
  const langs = excluded
    ? excluded.split(',').map(s => s.trim()).filter(Boolean)
    : [];

  const excludedGenres = getSetting('excluded_genres');
  const genres = excludedGenres
    ? excludedGenres.split(',').map(s => s.trim()).filter(Boolean)
    : [];

  // Populate excluded_filters table with current settings (safe parameterized inserts)
  db.exec('DELETE FROM excluded_filters');
  const insertFilter = db.prepare('INSERT OR IGNORE INTO excluded_filters (type, value) VALUES (?, ?)');
  const populateFilters = db.transaction(() => {
    for (const lang of langs) insertFilter.run('lang', lang);
    for (const genre of genres) insertFilter.run('genre', genre);
  });
  populateFilters();

  // Build VIEW referencing the config table — no string interpolation in DDL
  const langFilter = langs.length > 0
    ? ` AND COALESCE(NULLIF(b.lang, ''), 'unknown') NOT IN (SELECT value FROM excluded_filters WHERE type = 'lang')`
    : '';
  const genreFilter = genres.length > 0
    ? ` AND (NOT EXISTS (SELECT 1 FROM book_genres bg WHERE bg.book_id = b.id) OR EXISTS (SELECT 1 FROM book_genres bg JOIN genres_catalog gc ON gc.id = bg.genre_id WHERE bg.book_id = b.id AND gc.name NOT IN (SELECT value FROM excluded_filters WHERE type = 'genre')))`
    : '';

  db.exec('DROP VIEW IF EXISTS active_books');
  db.exec(`CREATE VIEW active_books AS SELECT b.* FROM books b LEFT JOIN sources s ON s.id = b.source_id WHERE b.deleted = 0 AND (b.source_id IS NULL OR s.enabled = 1)${langFilter}${genreFilter}`);
  resetDbPreparedStatements();
  for (const cb of _viewResetCallbacks) cb();
  await refreshCatalogBookCounts();
}

/**
 * Пересчёт book_count в таблицах authors, series_catalog, genres_catalog
 * на основе active_books VIEW. Вызывается после индексации и при изменении
 * excluded_languages.
 */
export async function refreshCatalogBookCounts() {
  // Каждая пара (обнуление + пересчёт) в транзакции для атомарности:
  // если пересчёт упадёт — обнуление откатится и counts останутся на прежних значениях.
  db.transaction(() => {
    db.exec('UPDATE authors SET book_count = 0');
    db.exec(`
      UPDATE authors SET book_count = t.cnt
      FROM (
        SELECT ba.author_id AS id, COUNT(*) AS cnt
        FROM book_authors ba
        JOIN active_books b ON b.id = ba.book_id
        GROUP BY ba.author_id
      ) t
      WHERE authors.id = t.id
    `);
  })();
  await new Promise(r => setImmediate(r));

  db.transaction(() => {
    db.exec('UPDATE series_catalog SET book_count = 0');
    db.exec(`
      UPDATE series_catalog SET book_count = t.cnt
      FROM (
        SELECT bs.series_id AS id, COUNT(*) AS cnt
        FROM book_series bs
        JOIN active_books b ON b.id = bs.book_id
        GROUP BY bs.series_id
      ) t
      WHERE series_catalog.id = t.id
    `);
  })();
  await new Promise(r => setImmediate(r));

  db.transaction(() => {
    db.exec('UPDATE genres_catalog SET book_count = 0');
    db.exec(`
      UPDATE genres_catalog SET book_count = t.cnt
      FROM (
        SELECT bg.genre_id AS id, COUNT(*) AS cnt
        FROM book_genres bg
        JOIN active_books b ON b.id = bg.book_id
        GROUP BY bg.genre_id
      ) t
      WHERE genres_catalog.id = t.id
    `);
  })();
  await new Promise(r => setImmediate(r));
}

export function getSmtpSettings() {
  return {
    host: getSetting('smtp_host'),
    port: Number(getSetting('smtp_port')) || 587,
    secure: getSetting('smtp_secure') === '1',
    user: getSetting('smtp_user'),
    pass: decryptValue(getSetting('smtp_pass')),
    from: getSetting('smtp_from')
  };
}

export function setSmtpSettings({ host, port, secure, user, pass, from }) {
  setSetting('smtp_host', host || '');
  setSetting('smtp_port', String(port || 587));
  setSetting('smtp_secure', secure ? '1' : '0');
  setSetting('smtp_user', user || '');
  setSetting('smtp_pass', pass ? encryptValue(pass) : '');
  setSetting('smtp_from', from || '');
}

let _stmtTelegramSettingExists = null;

function telegramSettingExists(key) {
  _stmtTelegramSettingExists ??= db.prepare('SELECT 1 AS ok FROM settings WHERE key = ? LIMIT 1');
  return Boolean(_stmtTelegramSettingExists.get(key));
}

/** true — настройки заданы в админке; env используется только до первого сохранения. */
function isTelegramAdminConfigured() {
  if (getSetting('telegram_configured') === '1') return true;
  return ['telegram_bot_token', 'telegram_allowed_users', 'telegram_enabled']
    .some((key) => telegramSettingExists(key));
}

export function getTelegramSettings() {
  return {
    adminConfigured: isTelegramAdminConfigured(),
    token: decryptValue(getSetting('telegram_bot_token')) || '',
    allowedUsers: getSetting('telegram_allowed_users'),
    welcomeMessage: getSetting('telegram_welcome_message') || '',
    profileDescription: getSetting('telegram_profile_description') || '',
    profileShortDescription: getSetting('telegram_profile_short_description') || '',
    /** '0' = явно отключён; иначе считается включённым */
    enabled: getSetting('telegram_enabled') !== '0',
  };
}

export function setTelegramSettings({ token, allowedUsers, enabled, welcomeMessage, profileDescription, profileShortDescription }) {
  if (token !== undefined && String(token).trim()) {
    setSetting('telegram_bot_token', encryptValue(String(token).trim()));
  }
  if (allowedUsers !== undefined) {
    setSetting('telegram_allowed_users', String(allowedUsers ?? ''));
  }
  if (welcomeMessage !== undefined) {
    setSetting('telegram_welcome_message', String(welcomeMessage ?? ''));
  }
  if (profileDescription !== undefined) {
    setSetting('telegram_profile_description', String(profileDescription ?? ''));
  }
  if (profileShortDescription !== undefined) {
    setSetting('telegram_profile_short_description', String(profileShortDescription ?? ''));
  }
  if (enabled !== undefined) {
    setSetting('telegram_enabled', enabled ? '1' : '0');
  }
  setSetting('telegram_configured', '1');
}

/** Эффективная конфигурация бота: после сохранения в админке env не подменяет пустые поля. */
export function resolveTelegramRuntimeConfig() {
  const tg = getTelegramSettings();
  if (tg.adminConfigured) {
    const list = String(tg.allowedUsers || '').split(',').map((s) => s.trim()).filter(Boolean);
    return {
      token: String(tg.token || '').trim(),
      allowedUsers: list.length ? list : null,
      enabled: tg.enabled,
    };
  }
  const envToken = String(config.telegramBotToken || '').trim();
  const envUsers = config.telegramAllowedUsers.length ? config.telegramAllowedUsers : null;
  return {
    token: String(tg.token || envToken).trim(),
    allowedUsers: envUsers,
    enabled: tg.enabled,
  };
}

/** Токен для проверки в админке: поле пароля может быть пустым, если токен уже сохранён. */
export function resolveTelegramTokenForAdmin(rawToken = '') {
  const trimmed = String(rawToken || '').trim();
  if (trimmed) return trimmed;
  const tg = getTelegramSettings();
  if (tg.token) return tg.token;
  if (!tg.adminConfigured) return String(config.telegramBotToken || '').trim();
  return '';
}

db.exec(`CREATE TABLE IF NOT EXISTS reading_positions (
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  position TEXT NOT NULL DEFAULT '',
  progress REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (username, book_id)
)`);

db.exec(`CREATE TABLE IF NOT EXISTS reader_bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  position TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_reader_bookmarks_user_book ON reader_bookmarks(username, book_id)`);

let _stmtGetReadPos = null;
export function getReadingPosition(username, bookId) {
  _stmtGetReadPos ??= db.prepare('SELECT position, progress FROM reading_positions WHERE username = ? AND book_id = ?');
  return _stmtGetReadPos.get(username, bookId) || null;
}

let _stmtSetReadPos = null;
export function setReadingPosition(username, bookId, position, progress) {
  _stmtSetReadPos ??= db.prepare(`INSERT INTO reading_positions (username, book_id, position, progress, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(username, book_id) DO UPDATE SET position = excluded.position, progress = excluded.progress, updated_at = excluded.updated_at`);
  _stmtSetReadPos.run(username, bookId, String(position), Number(progress) || 0);
}

let _stmtDeleteReadHistory = null;
let _stmtDeleteReadPosForBook = null;
export function deleteReadingPosition(username, bookId) {
  _stmtDeleteReadPosForBook ??= db.prepare('DELETE FROM reading_positions WHERE username = ? AND book_id = ?');
  _stmtDeleteReadPosForBook.run(String(username || '').trim(), String(bookId ?? ''));
}

export function deleteReadingHistoryEntry(username, bookId) {
  _stmtDeleteReadHistory ??= db.prepare('DELETE FROM reading_history WHERE username = ? AND book_id = ?');
  const u = String(username || '').trim();
  const b = String(bookId ?? '');
  deleteReadingPosition(u, b);
  const result = _stmtDeleteReadHistory.run(u, b);
  return result.changes > 0;
}

/** Восстановление строки истории (для отмены удаления в профиле). */
let _stmtUpsertReadHistory = null;
export function upsertReadingHistoryEntry(username, bookId, lastOpenedAt, openCount) {
  const opened = String(lastOpenedAt || '').trim() || new Date().toISOString();
  const count = Math.max(1, Number(openCount) || 1);
  _stmtUpsertReadHistory ??= db.prepare(`
    INSERT INTO reading_history(username, book_id, last_opened_at, open_count)
    VALUES(?, ?, ?, ?)
    ON CONFLICT(username, book_id) DO UPDATE SET
      last_opened_at = excluded.last_opened_at,
      open_count = excluded.open_count
  `);
  _stmtUpsertReadHistory.run(username, bookId, opened, count);
}

let _stmtGetReaderBookmarks = null;
export function getReaderBookmarks(username, bookId) {
  _stmtGetReaderBookmarks ??= db.prepare('SELECT id, position, title, created_at AS createdAt FROM reader_bookmarks WHERE username = ? AND book_id = ? ORDER BY created_at');
  return _stmtGetReaderBookmarks.all(username, bookId);
}

let _stmtAllReaderBm = null;
export function getAllReaderBookmarks(username, limit = 10) {
  _stmtAllReaderBm ??= db.prepare(`
    SELECT rb.id, rb.book_id AS bookId, rb.position, rb.title AS label, rb.created_at AS createdAt,
           b.title AS bookTitle, b.authors
    FROM reader_bookmarks rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
    ORDER BY rb.created_at DESC
    LIMIT ?
  `);
  return _stmtAllReaderBm.all(username, limit);
}

let _stmtAddReaderBm = null;
export function addReaderBookmark(username, bookId, position, title) {
  _stmtAddReaderBm ??= db.prepare('INSERT INTO reader_bookmarks (username, book_id, position, title) VALUES (?, ?, ?, ?)');
  const info = _stmtAddReaderBm.run(username, bookId, String(position), String(title || ''));
  return info.lastInsertRowid;
}

let _stmtDelReaderBm = null;
export function deleteReaderBookmark(id, username) {
  _stmtDelReaderBm ??= db.prepare('DELETE FROM reader_bookmarks WHERE id = ? AND username = ?');
  _stmtDelReaderBm.run(id, username);
}

/* ── Аннотации читалки (выделения и заметки) ──────────────────────── */
db.exec(`CREATE TABLE IF NOT EXISTS reader_annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  book_id TEXT NOT NULL,
  cfi TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'yellow',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_reader_annotations_user_book ON reader_annotations(username, book_id)`);

let _stmtGetReaderAnnotations = null;
export function getReaderAnnotations(username, bookId) {
  _stmtGetReaderAnnotations ??= db.prepare('SELECT id, cfi, text, note, color, created_at AS createdAt FROM reader_annotations WHERE username = ? AND book_id = ? ORDER BY created_at');
  return _stmtGetReaderAnnotations.all(username, bookId);
}

/** Последние аннотации пользователя по всем книгам (для страницы профиля). */
let _stmtAllReaderAnnotations = null;
export function getAllReaderAnnotations(username, limit = 10) {
  _stmtAllReaderAnnotations ??= db.prepare(`
    SELECT ra.id, ra.book_id AS bookId, ra.cfi, ra.text, ra.note, ra.color, ra.created_at AS createdAt,
           b.title AS bookTitle, b.authors
    FROM reader_annotations ra
    JOIN active_books b ON b.id = ra.book_id
    WHERE ra.username = ?
    ORDER BY ra.created_at DESC
    LIMIT ?
  `);
  return _stmtAllReaderAnnotations.all(username, limit);
}

let _stmtAddReaderAnnotation = null;
export function addReaderAnnotation(username, bookId, cfi, text, note, color) {
  _stmtAddReaderAnnotation ??= db.prepare('INSERT INTO reader_annotations (username, book_id, cfi, text, note, color) VALUES (?, ?, ?, ?, ?, ?)');
  const info = _stmtAddReaderAnnotation.run(username, bookId, String(cfi), String(text || ''), String(note || ''), String(color || 'yellow'));
  return info.lastInsertRowid;
}

let _stmtUpdReaderAnnotationNote = null;
let _stmtUpdReaderAnnotationColor = null;
let _stmtUpdReaderAnnotationBoth = null;
export function updateReaderAnnotation(id, username, { note, color } = {}) {
  const hasNote = note !== undefined;
  const hasColor = color !== undefined;
  if (hasNote && hasColor) {
    _stmtUpdReaderAnnotationBoth ??= db.prepare('UPDATE reader_annotations SET note = ?, color = ? WHERE id = ? AND username = ?');
    _stmtUpdReaderAnnotationBoth.run(String(note), String(color), id, username);
  } else if (hasNote) {
    _stmtUpdReaderAnnotationNote ??= db.prepare('UPDATE reader_annotations SET note = ? WHERE id = ? AND username = ?');
    _stmtUpdReaderAnnotationNote.run(String(note), id, username);
  } else if (hasColor) {
    _stmtUpdReaderAnnotationColor ??= db.prepare('UPDATE reader_annotations SET color = ? WHERE id = ? AND username = ?');
    _stmtUpdReaderAnnotationColor.run(String(color), id, username);
  }
}

let _stmtDelReaderAnnotation = null;
export function deleteReaderAnnotation(id, username) {
  _stmtDelReaderAnnotation ??= db.prepare('DELETE FROM reader_annotations WHERE id = ? AND username = ?');
  _stmtDelReaderAnnotation.run(id, username);
}

let _stmtGetEreaderEmail = null;
export function getEreaderEmail(username) {
  _stmtGetEreaderEmail ??= db.prepare('SELECT ereader_email FROM users WHERE username = ?');
  const row = _stmtGetEreaderEmail.get(username);
  return row?.ereader_email || '';
}

let _stmtSetEreaderEmail = null;
export function setEreaderEmail(username, email) {
  _stmtSetEreaderEmail ??= db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?');
  _stmtSetEreaderEmail.run(String(email || '').trim(), username);
}

export function getReadBooks(username, sort = 'title', order = '') {
  const orderMap = {
    title: 'b.title COLLATE NOCASE ASC',
    author: `COALESCE(b.authors, '') COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC`,
    date: 'rb.created_at DESC',
    rating: 'b.lib_rate DESC, b.title_sort ASC'
  };
  let orderBy = orderMap[sort] || orderMap.title;
  if (order === 'asc' || order === 'desc') {
    const firstMatch = orderBy.match(/\b(ASC|DESC)\b/);
    const natural = firstMatch ? firstMatch[1] : 'ASC';
    if (natural !== order.toUpperCase()) {
      orderBy = orderBy.replace(/\bASC\b/, '#ASC#').replace(/\bDESC\b/, '#DESC#')
        .replace('#ASC#', 'DESC').replace('#DESC#', 'ASC');
    }
  }
  return db.prepare(`
    SELECT b.id, b.title, b.authors, b.genres, b.series, b.series_no AS seriesNo,
           b.ext, b.lib_rate AS libRate, b.archive_name AS archiveName
    FROM read_books rb
    JOIN active_books b ON b.id = rb.book_id
    WHERE rb.username = ?
    ORDER BY ${orderBy}
  `).all(username);
}

let _stmtReadBooksCount = null;
export function getReadBooksCount(username) {
  _stmtReadBooksCount ??= db.prepare('SELECT COUNT(*) AS cnt FROM read_books rb JOIN active_books b ON b.id = rb.book_id WHERE rb.username = ?');
  const row = _stmtReadBooksCount.get(username);
  return row?.cnt || 0;
}

/* ── Per-user read status cache (short TTL, invalidated on toggle) ── */
const _readCache = new Map();  // username → { ids: Set, series: Set, expiresAt }
const READ_CACHE_TTL_MS = 30 * 60_000; // 30 мин (инвалидируется invalidateReadCache при действиях юзера)
let _stmtReadIds = null;
let _stmtReadSeries = null;

function _ensureReadStmts() {
  if (!_stmtReadIds) {
    _stmtReadIds = db.prepare('SELECT rb.book_id FROM read_books rb JOIN active_books b ON b.id = rb.book_id WHERE rb.username = ?');
  }
  if (!_stmtReadSeries) {
    _stmtReadSeries = db.prepare(`
      WITH candidate_series AS (
        SELECT DISTINCT sc.id AS series_id, sc.name AS series_name
        FROM read_books rb
        JOIN book_series bs ON bs.book_id = rb.book_id
        JOIN series_catalog sc ON sc.id = bs.series_id
        WHERE rb.username = ?
      )
      SELECT cs.series_name
      FROM candidate_series cs
      WHERE NOT EXISTS (
        SELECT 1 FROM book_series bs2
        JOIN active_books ab2 ON ab2.id = bs2.book_id
        WHERE bs2.series_id = cs.series_id
          AND NOT EXISTS (
            SELECT 1 FROM read_books rb2 WHERE rb2.username = ? AND rb2.book_id = bs2.book_id
          )
      )
    `);
  }
}

function _getCachedRead(username) {
  const c = _readCache.get(username);
  if (c && Date.now() < c.expiresAt) return c;
  _readCache.delete(username);
  return null;
}

function _buildReadCache(username) {
  _ensureReadStmts();
  const rows = _stmtReadIds.all(username);
  const ids = new Set(rows.map((r) => r.book_id));
  const sRows = _stmtReadSeries.all(username, username);
  const series = new Set(sRows.map((r) => String(r.series_name || '')).filter(Boolean));
  const entry = { ids, series, expiresAt: Date.now() + READ_CACHE_TTL_MS };
  _readCache.set(username, entry);
  // Evict oldest if too many users cached
  if (_readCache.size > 200) {
    const oldest = _readCache.keys().next().value;
    if (oldest !== undefined) _readCache.delete(oldest);
  }
  return entry;
}

export function invalidateReadCache(username) {
  if (username) _readCache.delete(username);
}

export function getReadBookIdSet(username) {
  if (!username) return new Set();
  const c = _getCachedRead(username);
  return c ? c.ids : _buildReadCache(username).ids;
}

export function getFullyReadSeriesNames(username) {
  if (!username) return new Set();
  const c = _getCachedRead(username);
  return c ? c.series : _buildReadCache(username).series;
}

let _stmtUserStats = null;

function _ensureUserStatsStmt() {
  if (!_stmtUserStats) {
    _stmtUserStats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM reading_history rh JOIN active_books b ON b.id = rh.book_id WHERE rh.username = ?) AS readingCount,
        (SELECT COUNT(*) FROM bookmarks WHERE username = ?) AS bookmarkCount,
        (SELECT COUNT(*) FROM read_books rb2 JOIN active_books ab2 ON ab2.id = rb2.book_id WHERE rb2.username = ?) AS readBooksCount,
        (SELECT COUNT(*) FROM favorite_authors WHERE username = ?) AS favoriteAuthorsCount,
        (SELECT COUNT(*) FROM favorite_series WHERE username = ?) AS favoriteSeriesCount,
        (SELECT COUNT(*) FROM shelves WHERE username = ?) AS shelvesCount,
        (SELECT COUNT(*) FROM reader_bookmarks WHERE username = ?) AS readerBookmarksCount,
        (SELECT COUNT(*) FROM reader_annotations WHERE username = ?) AS readerAnnotationsCount,
        (SELECT created_at FROM users WHERE username = ?) AS createdAt
    `);
  }
  return _stmtUserStats;
}

export function getUserStats(username) {
  const row = _ensureUserStatsStmt().get(username, username, username, username, username, username, username, username, username);
  return {
    readingCount: row?.readingCount || 0,
    bookmarkCount: row?.bookmarkCount || 0,
    readBooksCount: row?.readBooksCount || 0,
    favoriteAuthorsCount: row?.favoriteAuthorsCount || 0,
    favoriteSeriesCount: row?.favoriteSeriesCount || 0,
    shelvesCount: row?.shelvesCount || 0,
    readerBookmarksCount: row?.readerBookmarksCount || 0,
    readerAnnotationsCount: row?.readerAnnotationsCount || 0,
    createdAt: row?.createdAt || null
  };
}

export function createUser({ username, password }) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Логин обязателен');
  if (normalizedUsername.length < 5) throw new Error('Логин должен быть не менее 5 символов');
  if (normalizedUsername.length > 50) throw new Error('Логин не должен быть длиннее 50 символов');
  if (!/^[a-zA-Z0-9_.-]+$/.test(normalizedUsername)) throw new Error('Логин может содержать только латинские буквы, цифры, точку, дефис и подчёркивание');
  const normalizedPassword = String(password || '');
  validatePassword(normalizedPassword);
  const existing = getUserByUsername(normalizedUsername);
  if (existing) throw new Error('Пользователь с таким логином уже существует');
  const passwordHash = hashPassword(normalizedPassword);
  db.prepare('INSERT INTO users(username, password_hash, role) VALUES(?, ?, ?)').run(normalizedUsername, passwordHash, 'user');
  return getUserByUsername(normalizedUsername);
}

function validatePassword(password) {
  if (password.length > 1024) throw new Error('Пароль слишком длинный (макс. 1024 символа)');
  if (password.length < 8) throw new Error('Пароль должен быть не менее 8 символов');
  if (!/^[a-zA-Z0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]+$/.test(password)) throw new Error('Пароль может содержать только латинские буквы, цифры и спецсимволы');
  if (!/[a-z]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну строчную букву');
  if (!/[A-Z]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну заглавную букву');
  if (!/[0-9]/.test(password)) throw new Error('Пароль должен содержать хотя бы одну цифру');
}

export function changePassword(username, newPassword) {
  const normalizedPassword = String(newPassword || '');
  validatePassword(normalizedPassword);
  const passwordHash = hashPassword(normalizedPassword);
  const result = db.prepare('UPDATE users SET password_hash = ?, session_gen = COALESCE(session_gen, 0) + 1 WHERE username = ?').run(passwordHash, username);
  if (result.changes === 0) throw new Error('Пользователь не найден');
}

export function getBookShelves(username, bookId) {
  return db.prepare(`
    SELECT s.id, s.name,
           EXISTS(SELECT 1 FROM shelf_books sb WHERE sb.shelf_id = s.id AND sb.book_id = ?) AS hasBook
    FROM shelves s
    WHERE s.username = ?
    ORDER BY s.name COLLATE NOCASE
  `).all(bookId, username);
}

function sqliteQuoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * ANALYZE по каждой таблице с уступкой event loop между таблицами — меньше «замираний» HTTP на огромной БД,
 * чем один монолитный `ANALYZE` без аргументов.
 */
export function analyzeDatabaseYielding() {
  const rows = db
    .prepare(
      `
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'sqlite_stat%'
    ORDER BY name
  `
    )
    .all();

  return new Promise((resolve) => {
    let i = 0;
    function step() {
      if (i >= rows.length) {
        resolve();
        return;
      }
      const name = rows[i++].name;
      try {
        db.exec(`ANALYZE ${sqliteQuoteIdent(name)}`);
      } catch (err) {
        console.warn(`[analyze] skip ${name}:`, err.message);
      }
      setImmediate(step);
    }
    setImmediate(step);
  });
}

/* ── Suppressed books ────────────────────────────────────────────── */

export function suppressBook(bookId, title = '', authors = '', reason = 'user') {
  db.prepare(`INSERT INTO suppressed_books(book_id, title, authors, reason) VALUES(?, ?, ?, ?)
    ON CONFLICT(book_id) DO UPDATE SET reason = excluded.reason, suppressed_at = CURRENT_TIMESTAMP`
  ).run(String(bookId), title, authors, reason);
}

export function unsuppressBook(bookId) {
  const id = String(bookId);
  const removed = db.prepare('DELETE FROM suppressed_books WHERE book_id = ?').run(id).changes;
  if (removed) db.prepare('UPDATE books SET deleted = 0 WHERE id = ?').run(id);
  return removed;
}

export function unsuppressAll() {
  const ids = [];
  for (const row of db.prepare('SELECT book_id FROM suppressed_books').iterate()) {
    ids.push(row.book_id);
  }
  if (!ids.length) return 0;
  const tx = db.transaction(() => {
    const restoreStmt = db.prepare('UPDATE books SET deleted = 0 WHERE id = ?');
    for (const id of ids) restoreStmt.run(id);
    db.prepare('DELETE FROM suppressed_books').run();
  });
  tx();
  return ids.length;
}

export function isBookSuppressed(bookId) {
  return Boolean(db.prepare('SELECT 1 FROM suppressed_books WHERE book_id = ?').get(String(bookId)));
}

export function getSuppressedBooks({ page = 1, pageSize = 50, filter = '' } = {}) {
  const offset = (page - 1) * pageSize;
  const normalizedFilter = String(filter || '').trim().toLowerCase();
  const tokens = normalizedFilter.split(/\s+/).filter(Boolean);
  const hasTokens = tokens.length > 0;

  let filterWhere, filterParams;
  if (tokens.length === 1) {
    const word = tokens[0];
    filterWhere = `WHERE (lower_unicode(title) LIKE ? OR lower_unicode(authors) LIKE ?)`;
    filterParams = [`%${word}%`, `%${word}%`];
  } else if (tokens.length > 1) {
    const titleClauses = tokens.map(() => `(' ' || lower_unicode(title) || ' ') LIKE ?`).join(' AND ');
    const authorsClauses = tokens.map(() => `(' ' || COALESCE(lower_unicode(authors), '') || ' ') LIKE ?`).join(' AND ');
    filterWhere = `WHERE (${titleClauses} OR ${authorsClauses})`;
    filterParams = [...tokens.map(t => `% ${t}%`), ...tokens.map(t => `% ${t}%`)];
  } else {
    filterWhere = '';
    filterParams = [];
  }

  const totalBooksSql = `SELECT COUNT(*) AS count FROM suppressed_books ${filterWhere}`;
  const totalBooks = db.prepare(totalBooksSql).get(...filterParams)?.count || 0;
  if (!totalBooks) {
    return { total: 0, totalBooks: 0, rows: [] };
  }

  // Пагинация по авторам среди совпадений
  const authorsSql = `
    SELECT DISTINCT COALESCE(authors, '') AS authors
    FROM suppressed_books
    ${filterWhere}
    ORDER BY authors ASC
    LIMIT ? OFFSET ?
  `;
  const authorRows = db.prepare(authorsSql).all(...filterParams, pageSize, offset);

  if (!authorRows.length) {
    const totalAuthorsSql = `SELECT COUNT(DISTINCT COALESCE(authors, '')) AS count FROM suppressed_books ${filterWhere}`;
    const total = db.prepare(totalAuthorsSql).get(...filterParams)?.count || 0;
    return { total, totalBooks: 0, rows: [] };
  }

  const authors = authorRows.map(r => r.authors);
  const placeholders = authors.map(() => '?').join(',');

  const booksSql = `
    SELECT * FROM suppressed_books
    WHERE COALESCE(authors, '') IN (${placeholders})
      ${hasTokens ? `AND ${filterWhere.replace(/^WHERE /, '')}` : ''}
    ORDER BY COALESCE(authors, '') ASC, title ASC
  `;
  const booksParams = [...authors];
  if (hasTokens) booksParams.push(...filterParams);
  const rows = db.prepare(booksSql).all(...booksParams);

  const totalAuthorsSql = `SELECT COUNT(DISTINCT COALESCE(authors, '')) AS count FROM suppressed_books ${filterWhere}`;
  const total = db.prepare(totalAuthorsSql).get(...filterParams)?.count || 0;

  return { total, totalBooks, rows };
}

let _stmtCountSuppressed;
/** Дешёвый счётчик скрытых книг — для дашборда. Готовится один раз, кешируется. */
export function countSuppressedBooks() {
  _stmtCountSuppressed ??= db.prepare('SELECT COUNT(*) AS count FROM suppressed_books');
  return _stmtCountSuppressed.get()?.count || 0;
}

/* ── Database size breakdown ───────────────────────────────────────
 * Группировка размеров таблиц/индексов по категориям для визуального
 * стэкового бара «что внутри БД». Использует виртуальную таблицу
 * dbstat (включена в better-sqlite3 по умолчанию). Кеш на 60 секунд —
 * dbstat сканирует структуру BTree, тяжеловато гонять каждые 5 сек.
 */

/* Маппинг: точные имена таблиц → категория. Индексы (idx_*) разносятся
   по префиксам ниже. Шадоу-таблицы FTS (books_fts_*) попадают в 'books'. */
const DB_TABLE_TO_CATEGORY = {
  books: 'books', books_fts: 'books', books_fts_data: 'books', books_fts_idx: 'books',
  books_fts_docsize: 'books', books_fts_config: 'books',
  library_dedup_projection: 'books', meta: 'books', excluded_filters: 'books',
  suppressed_books: 'books', sources: 'books', settings: 'books',
  authors: 'catalogs', series_catalog: 'catalogs', genres_catalog: 'catalogs',
  book_authors: 'catalogs', book_series: 'catalogs', book_genres: 'catalogs',
  book_details_cache: 'covers',
  book_reviews: 'sidecar', flibusta_author_shard: 'sidecar', flibusta_author_portrait: 'sidecar',
  users: 'activity', oauth_users: 'activity',
  bookmarks: 'activity', read_books: 'activity', book_ratings: 'activity',
  reading_history: 'activity', reading_positions: 'activity', reader_bookmarks: 'activity',
  favorite_authors: 'activity', favorite_series: 'activity',
  shelves: 'activity', shelf_books: 'activity',
  system_events: 'activity', scan_schedule_log: 'activity'
};

function classifyDbObject(name) {
  if (DB_TABLE_TO_CATEGORY[name]) return DB_TABLE_TO_CATEGORY[name];
  /* Индексы идут с префиксами idx_<table>_…; маппим по корню таблицы. */
  if (name.startsWith('idx_book_details_cache')) return 'covers';
  if (name.startsWith('idx_books_') || name.startsWith('idx_dedup_projection')) return 'books';
  if (name.startsWith('idx_book_authors') || name.startsWith('idx_book_series') || name.startsWith('idx_book_genres')) return 'catalogs';
  if (name.startsWith('idx_authors_') || name.startsWith('idx_series_catalog_') || name.startsWith('idx_genres_catalog_')) return 'catalogs';
  if (name.startsWith('idx_bookmarks_') || name.startsWith('idx_reading_') || name.startsWith('idx_reader_bookmarks_')) return 'activity';
  if (name.startsWith('idx_read_books_') || name.startsWith('idx_favorite_') || name.startsWith('idx_shelves_') || name.startsWith('idx_shelf_books_')) return 'activity';
  if (name.startsWith('idx_book_ratings_') || name.startsWith('idx_system_events_') || name.startsWith('idx_scan_schedule_log_')) return 'activity';
  if (name.startsWith('idx_sources_')) return 'books';
  /* sqlite_sequence, sqlite_stat*, autoindexes, неопознанные — в «прочее». */
  return 'other';
}

let _dbBreakdownCache = null;
let _stmtDbStat = null;
let _dbStatSupported = null;
const DB_BREAKDOWN_TTL_MS = 60_000;
const DB_CATEGORY_ORDER = ['books', 'catalogs', 'covers', 'sidecar', 'activity', 'other'];

/** Сводка по содержимому БД: размеры по категориям. {supported, total, segments[]}. */
export function getDbBreakdown() {
  const now = Date.now();
  if (_dbBreakdownCache && now < _dbBreakdownCache.expiresAt) return _dbBreakdownCache.value;

  /* Один раз проверяем, поддерживается ли dbstat — если нет, возвращаем
     «неподдерживаемый» режим (UI покажет просто размер без разбивки). */
  if (_dbStatSupported === null) {
    try {
      db.prepare('SELECT 1 FROM dbstat LIMIT 1').get();
      _dbStatSupported = true;
    } catch (err) {
      _dbStatSupported = false;
      console.warn('[db] dbstat virtual table unavailable:', err.message);
    }
  }

  if (!_dbStatSupported) {
    const value = { supported: false, total: 0, segments: [] };
    _dbBreakdownCache = { value, expiresAt: now + DB_BREAKDOWN_TTL_MS };
    return value;
  }

  const buckets = Object.create(null);
  let total = 0;
  try {
    _stmtDbStat ??= db.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name');
    for (const row of _stmtDbStat.iterate()) {
      const bytes = Number(row.bytes) || 0;
      if (bytes <= 0) continue;
      const category = classifyDbObject(String(row.name || ''));
      buckets[category] = (buckets[category] || 0) + bytes;
      total += bytes;
    }
  } catch (err) {
    console.warn('[db] getDbBreakdown failed:', err.message);
    _dbStatSupported = false;
    const value = { supported: false, total: 0, segments: [] };
    _dbBreakdownCache = { value, expiresAt: now + DB_BREAKDOWN_TTL_MS };
    return value;
  }

  const segments = DB_CATEGORY_ORDER
    .map((key) => ({
      key,
      bytes: buckets[key] || 0,
      pct: total > 0 ? ((buckets[key] || 0) / total) * 100 : 0
    }))
    .filter((s) => s.bytes > 0);

  const value = { supported: true, total, segments };
  _dbBreakdownCache = { value, expiresAt: now + DB_BREAKDOWN_TTL_MS };
  return value;
}

/* ── Scan schedule log ─────────────────────────────────────────── */

let _stmtScheduleLogInsert = null;
let _stmtScheduleLogTrim = null;
let _stmtScheduleLogList = null;
const SCAN_SCHEDULE_LOG_MAX = 50;

/** Добавить запись в лог расписания. status: 'started' | 'ok' | 'skipped' | 'error'. */
export function addScheduleLog({ mode = '', full = false, status = 'started', message = '' } = {}) {
  _stmtScheduleLogInsert ??= db.prepare(
    'INSERT INTO scan_schedule_log(mode, full, status, message) VALUES(?, ?, ?, ?)'
  );
  _stmtScheduleLogInsert.run(String(mode), full ? 1 : 0, String(status), String(message || ''));
  /* Обрезаем хвост, чтобы таблица не росла бесконечно — храним только последние N. */
  _stmtScheduleLogTrim ??= db.prepare(`
    DELETE FROM scan_schedule_log
    WHERE id NOT IN (SELECT id FROM scan_schedule_log ORDER BY id DESC LIMIT ?)
  `);
  _stmtScheduleLogTrim.run(SCAN_SCHEDULE_LOG_MAX);
}

export function getScheduleLog(limit = 10) {
  const n = Math.max(1, Math.min(SCAN_SCHEDULE_LOG_MAX, Math.floor(Number(limit) || 10)));
  _stmtScheduleLogList ??= db.prepare(
    'SELECT id, ran_at AS ranAt, mode, full, status, message FROM scan_schedule_log ORDER BY id DESC LIMIT ?'
  );
  return _stmtScheduleLogList.all(n);
}

export function getSuppressedBookSubquery() {
  return 'SELECT book_id FROM suppressed_books';
}

export function getSuppressedBookIds() {
  const ids = new Set();
  for (const row of db.prepare('SELECT book_id FROM suppressed_books').iterate()) {
    ids.add(row.book_id);
  }
  if (ids.size > 50000) {
    console.warn(`[db] Large suppression list: ${ids.size} entries – consider SQL subquery approach`);
  }
  return ids;
}

// ── Book Ratings ──

export function setBookRating(username, bookId, rating) {
  if (rating < 1 || rating > 5) throw new Error('Rating must be 1-5');
  db.prepare(`
    INSERT INTO book_ratings (username, book_id, rating) VALUES (?, ?, ?)
    ON CONFLICT(username, book_id) DO UPDATE SET rating = excluded.rating
  `).run(username, bookId, rating);
}

export function removeBookRating(username, bookId) {
  db.prepare('DELETE FROM book_ratings WHERE username = ? AND book_id = ?').run(username, bookId);
}

export function getBookRating(username, bookId) {
  return db.prepare('SELECT rating FROM book_ratings WHERE username = ? AND book_id = ?').get(username, bookId)?.rating || 0;
}

export function getBookAverageRating(bookId) {
  const row = db.prepare('SELECT AVG(rating) AS avg, COUNT(*) AS cnt FROM book_ratings WHERE book_id = ?').get(bookId);
  return { average: row?.avg ? Math.round(row.avg * 10) / 10 : 0, count: row?.cnt || 0 };
}

/**
 * Атомарная резервная копия БД перед опасными операциями.
 * Использует SQLite backup API (better-sqlite3 db.backup()).
 * Ротация: хранит последние 5 бэкапов.
 * @param {string} reason - Краткая метка бэкапа (например 'delete-source', 'force-reindex')
 * @returns {Promise<string>} Путь к созданному файлу бэкапа
 */
export async function createDatabaseBackup(reason = 'manual') {
  const backupDir = path.join(config.dataDir, 'backups');
  await fs.promises.mkdir(backupDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupName = `library-${timestamp}-${reason}.db`;
  const destPath = path.join(backupDir, backupName);

  // db.backup() — атомарная резервная копия через SQLite backup API
  await db.backup(destPath);

  // Ротация: оставить последние 5 бэкапов
  try {
    const files = await fs.promises.readdir(backupDir);
    const backups = files.filter(f => f.startsWith('library-') && f.endsWith('.db')).sort().reverse();
    for (const old of backups.slice(5)) {
      await fs.promises.unlink(path.join(backupDir, old)).catch(() => {});
      // Удалить -wal/-shm спутники от старых бэкапов (обратная совместимость)
      await fs.promises.unlink(path.join(backupDir, old + '-wal')).catch(() => {});
      await fs.promises.unlink(path.join(backupDir, old + '-shm')).catch(() => {});
    }
  } catch (err) {
    console.warn('[db] Backup rotation failed:', err.message);
  }

  console.log(`[db] Backup created: ${destPath}`);
  return destPath;
}

/* ════════════════════════════════════════════════════════════════════════════
 * VISIT STATISTICS
 * События и профили посетителей лежат в library.db и переживают перезапуск.
 * Человек — cookie vid. Повторный заход — новая сессия того же человека
 * после паузы больше 30 минут. Краулер — известный User-Agent бота.
 * ════════════════════════════════════════════════════════════════════════════ */

const VISIT_SESSION_GAP_MS = 30 * 60 * 1000;

let _recordVisitTx;
let _addDwell;

function visitNum(value) {
  return Number(value) || 0;
}

function localDay(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function visitPeriodStart(period) {
  const now = new Date();
  if (period === 'all') return '1970-01-01';
  if (period === 'day') return localDay(now);
  const date = new Date(now);
  date.setDate(date.getDate() - (period === 'week' ? 6 : 29));
  return localDay(date);
}

function normalizeVisitPeriod(period) {
  return ['day', 'week', 'month', 'all'].includes(period) ? period : 'month';
}

function ensureVisitApi() {
  if (_recordVisitTx) return;
  _addDwell = db.prepare(`
    INSERT INTO visitor_dwell (visitor_key, day, dwell_ms) VALUES (?, ?, ?)
    ON CONFLICT(visitor_key, day) DO UPDATE SET dwell_ms = dwell_ms + excluded.dwell_ms
  `);
  const getProfile = db.prepare(`SELECT last_seen, sessions, hits FROM visitor_profiles WHERE visitor_key = ?`);
  const insertProfile = db.prepare(`
    INSERT INTO visitor_profiles (
      visitor_key, kind, crawler, first_seen, last_seen, sessions, hits, last_ip, last_path, user_agent, username
    ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)
  `);
  const updateProfile = db.prepare(`
    UPDATE visitor_profiles
    SET last_seen = ?,
        sessions = ?,
        hits = ?,
        last_ip = ?,
        last_path = ?,
        user_agent = ?,
        username = CASE WHEN ? != '' THEN ? ELSE username END
    WHERE visitor_key = ?
  `);
  const insertEvent = db.prepare(`
    INSERT INTO visit_events (
      ts, day, visitor_key, kind, crawler, ip, path, username, is_new_visitor, is_new_session
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  _recordVisitTx = db.transaction((row) => {
    const existing = getProfile.get(row.visitorKey);
    let isNewVisitor = 0;
    let isNewSession = 0;
    if (!existing) {
      isNewVisitor = 1;
      isNewSession = 1;
      insertProfile.run(
        row.visitorKey, row.kind, row.crawler, row.ts, row.ts,
        row.ip, row.path, row.userAgent, row.username
      );
    } else {
      isNewSession = (row.ts - existing.last_seen) > VISIT_SESSION_GAP_MS ? 1 : 0;
      updateProfile.run(
        row.ts,
        existing.sessions + isNewSession,
        existing.hits + 1,
        row.ip,
        row.path,
        row.userAgent,
        row.username,
        row.username,
        row.visitorKey
      );
    }
    insertEvent.run(
      row.ts, row.day, row.visitorKey, row.kind, row.crawler,
      row.ip, row.path, row.username, isNewVisitor, isNewSession
    );
  });
}

export function addVisitorDwell(visitorKey, ms) {
  const add = Math.max(0, Math.min(120000, Math.floor(Number(ms) || 0)));
  const key = String(visitorKey || '').slice(0, 80);
  if (!key || add < 1000) return;
  try {
    ensureVisitApi();
    const ts = Date.now();
    _addDwell.run(key, localDay(new Date(ts)), add);
  } catch (err) {
    console.warn('[visits] dwell failed:', err.message);
  }
}

export function recordVisitEvent({ visitorKey, kind, crawler = '', ip = '', path = '/', userAgent = '', username = '' }) {
  try {
    ensureVisitApi();
    const ts = Date.now();
    _recordVisitTx({
      visitorKey: String(visitorKey || '').slice(0, 80),
      kind: kind === 'bot' ? 'bot' : 'human',
      crawler: String(crawler || '').slice(0, 40),
      ip: String(ip || '').slice(0, 64),
      path: String(path || '/').slice(0, 256),
      userAgent: String(userAgent || '').slice(0, 300),
      username: String(username || '').slice(0, 64),
      ts,
      day: localDay(new Date(ts)),
    });
  } catch (err) {
    console.warn('[visits] recordVisitEvent failed:', err.message);
  }
}

export function getVisitStats(period = 'month') {
  ensureVisitApi();
  const safePeriod = normalizeVisitPeriod(period);
  const since = visitPeriodStart(safePeriod);
  const summaryRow = db.prepare(`
    SELECT
      SUM(CASE WHEN kind = 'human' THEN 1 ELSE 0 END) AS human_hits,
      SUM(CASE WHEN kind = 'human' AND is_new_session = 1 THEN 1 ELSE 0 END) AS human_sessions,
      SUM(CASE WHEN kind = 'human' AND is_new_visitor = 1 THEN 1 ELSE 0 END) AS human_new,
      SUM(CASE WHEN kind = 'human' AND is_new_session = 1 AND is_new_visitor = 0 THEN 1 ELSE 0 END) AS human_repeat_sessions,
      COUNT(DISTINCT CASE WHEN kind = 'human' THEN visitor_key END) AS human_unique,
      SUM(CASE WHEN kind = 'bot' THEN 1 ELSE 0 END) AS bot_hits,
      SUM(CASE WHEN kind = 'bot' AND is_new_session = 1 THEN 1 ELSE 0 END) AS bot_sessions,
      COUNT(DISTINCT CASE WHEN kind = 'bot' AND crawler != '' THEN crawler END) AS bot_crawlers
    FROM visit_events
    WHERE day >= ?
  `).get(since);

  const byDay = db.prepare(`
    SELECT day AS date,
      SUM(CASE WHEN kind = 'human' THEN 1 ELSE 0 END) AS human_hits,
      COUNT(DISTINCT CASE WHEN kind = 'human' THEN visitor_key END) AS human_unique,
      SUM(CASE WHEN kind = 'human' AND is_new_visitor = 1 THEN 1 ELSE 0 END) AS human_new,
      SUM(CASE WHEN kind = 'human' AND is_new_session = 1 AND is_new_visitor = 0 THEN 1 ELSE 0 END) AS human_repeat,
      SUM(CASE WHEN kind = 'bot' THEN 1 ELSE 0 END) AS bot_hits,
      SUM(CASE WHEN kind = 'bot' AND is_new_session = 1 THEN 1 ELSE 0 END) AS bot_sessions,
      COUNT(DISTINCT CASE WHEN kind = 'bot' AND crawler != '' THEN crawler END) AS bot_crawlers
    FROM visit_events
    WHERE day >= ?
    GROUP BY day
    ORDER BY day DESC
  `).all(since).map((row) => ({
    date: row.date,
    humanHits: visitNum(row.human_hits),
    humanUnique: visitNum(row.human_unique),
    humanNew: visitNum(row.human_new),
    humanRepeat: visitNum(row.human_repeat),
    botHits: visitNum(row.bot_hits),
    botSessions: visitNum(row.bot_sessions),
    botCrawlers: visitNum(row.bot_crawlers),
  }));

  const topPages = db.prepare(`
    SELECT path,
      SUM(CASE WHEN kind = 'human' THEN 1 ELSE 0 END) AS human_hits,
      COUNT(DISTINCT CASE WHEN kind = 'human' THEN visitor_key END) AS human_unique,
      SUM(CASE WHEN kind = 'bot' THEN 1 ELSE 0 END) AS bot_hits
    FROM visit_events
    WHERE day >= ?
    GROUP BY path
    ORDER BY human_hits DESC, bot_hits DESC
    LIMIT 20
  `).all(since).map((row) => ({
    path: row.path,
    humanHits: visitNum(row.human_hits),
    humanUnique: visitNum(row.human_unique),
    botHits: visitNum(row.bot_hits),
  }));

  const crawlers = db.prepare(`
    SELECT crawler,
      COUNT(*) AS hits,
      SUM(is_new_session) AS sessions,
      COUNT(DISTINCT ip) AS ips,
      MAX(ts) AS last_ts
    FROM visit_events
    WHERE kind = 'bot' AND day >= ?
    GROUP BY crawler
    ORDER BY hits DESC
    LIMIT 30
  `).all(since).map((row) => ({
    crawler: row.crawler || 'unknown',
    hits: visitNum(row.hits),
    sessions: visitNum(row.sessions),
    ips: visitNum(row.ips),
    lastSeen: visitNum(row.last_ts),
  }));

  const totalRows = db.prepare(`
    SELECT kind,
      COUNT(*) AS visitors,
      SUM(sessions) AS sessions,
      SUM(hits) AS hits,
      SUM(CASE WHEN sessions > 1 THEN 1 ELSE 0 END) AS returning_visitors
    FROM visitor_profiles
    GROUP BY kind
  `).all();
  const totals = {
    humanVisitors: 0, humanReturning: 0, humanSessions: 0, humanHits: 0,
    botVisitors: 0, botSessions: 0, botHits: 0,
  };
  for (const row of totalRows) {
    if (row.kind === 'human') {
      totals.humanVisitors = visitNum(row.visitors);
      totals.humanReturning = visitNum(row.returning_visitors);
      totals.humanSessions = visitNum(row.sessions);
      totals.humanHits = visitNum(row.hits);
    } else if (row.kind === 'bot') {
      totals.botVisitors = visitNum(row.visitors);
      totals.botSessions = visitNum(row.sessions);
      totals.botHits = visitNum(row.hits);
    }
  }

  const summary = {
    humanHits: visitNum(summaryRow?.human_hits),
    humanSessions: visitNum(summaryRow?.human_sessions),
    humanNew: visitNum(summaryRow?.human_new),
    humanRepeatSessions: visitNum(summaryRow?.human_repeat_sessions),
    humanUnique: visitNum(summaryRow?.human_unique),
    humanReturning: Math.max(0, visitNum(summaryRow?.human_unique) - visitNum(summaryRow?.human_new)),
    botHits: visitNum(summaryRow?.bot_hits),
    botSessions: visitNum(summaryRow?.bot_sessions),
    botCrawlers: visitNum(summaryRow?.bot_crawlers),
  };

  return { period: safePeriod, since, summary, byDay, topPages, crawlers, totals };
}

const VISIT_LAST_PAGE_MS = 30 * 1000;

function visitorPresence(keys, since, kind) {
  const empty = { dwell: new Map(), spent: new Map(), entryIp: new Map(), otherIps: new Map() };
  if (!keys.length) return empty;
  const marks = keys.map(() => '?').join(',');
  const dwell = new Map();
  for (const row of db.prepare(`
    SELECT visitor_key, SUM(dwell_ms) AS dwell_ms
    FROM visitor_dwell
    WHERE day >= ? AND visitor_key IN (${marks})
    GROUP BY visitor_key
  `).all(since, ...keys)) {
    dwell.set(row.visitor_key, visitNum(row.dwell_ms));
  }

  const byIp = new Map();
  for (const row of db.prepare(`
    SELECT visitor_key, ip,
           MAX(ts) AS last_ts,
           MAX(CASE WHEN is_new_session = 1 THEN ts ELSE 0 END) AS session_ts
    FROM visit_events
    WHERE day >= ? AND kind = ? AND ip != '' AND visitor_key IN (${marks})
    GROUP BY visitor_key, ip
  `).all(since, kind, ...keys)) {
    const list = byIp.get(row.visitor_key) || [];
    list.push({
      ip: row.ip,
      lastTs: visitNum(row.last_ts),
      sessionTs: visitNum(row.session_ts),
    });
    byIp.set(row.visitor_key, list);
  }
  const entryIp = new Map();
  const otherIps = new Map();
  for (const [key, list] of byIp) {
    const sorted = list.slice().sort((a, b) => (b.sessionTs - a.sessionTs) || (b.lastTs - a.lastTs));
    const main = sorted.find((item) => item.sessionTs > 0) || sorted[0];
    entryIp.set(key, main?.ip || '');
    otherIps.set(key, sorted.filter((item) => item.ip && item.ip !== main?.ip).map((item) => item.ip));
  }

  const spent = new Map();
  let currentKey = '';
  let prev = 0;
  let total = 0;
  let sessions = 0;
  const flush = () => {
    if (!currentKey) return;
    if (sessions) total += sessions * VISIT_LAST_PAGE_MS;
    const visible = dwell.get(currentKey) || 0;
    spent.set(currentKey, Math.max(total, visible));
  };
  for (const row of db.prepare(`
    SELECT visitor_key, ts FROM visit_events
    WHERE day >= ? AND kind = ? AND visitor_key IN (${marks})
    ORDER BY visitor_key, ts
  `).all(since, kind, ...keys)) {
    const ts = visitNum(row.ts);
    if (row.visitor_key !== currentKey) {
      flush();
      currentKey = row.visitor_key;
      prev = ts;
      total = 0;
      sessions = 1;
      continue;
    }
    const gap = ts - prev;
    if (gap > VISIT_SESSION_GAP_MS) sessions += 1;
    else if (gap > 0) total += gap;
    prev = ts;
  }
  flush();
  return { dwell, spent, entryIp, otherIps };
}

export function listRecentVisitors({ period = 'month', kind = 'human', limit = 200 } = {}) {
  ensureVisitApi();
  const since = visitPeriodStart(normalizeVisitPeriod(period));
  const safeKind = kind === 'bot' ? 'bot' : 'human';
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
  const rows = db.prepare(`
    SELECT p.visitor_key, p.kind, p.crawler, p.last_ip AS ip, p.username, p.last_path AS path,
           p.user_agent AS user_agent, p.first_seen, p.last_seen,
           ev.period_hits, ev.period_sessions, ev.period_new
    FROM visitor_profiles p
    JOIN (
      SELECT visitor_key,
             COUNT(*) AS period_hits,
             SUM(is_new_session) AS period_sessions,
             MAX(is_new_visitor) AS period_new
      FROM visit_events
      WHERE day >= ? AND kind = ?
      GROUP BY visitor_key
    ) ev ON ev.visitor_key = p.visitor_key
    ORDER BY p.last_seen DESC
    LIMIT ?
  `).all(since, safeKind, safeLimit);
  const presence = visitorPresence(rows.map((row) => row.visitor_key), since, safeKind);
  return rows.map((row) => {
    const arrived = presence.entryIp.get(row.visitor_key) || row.ip || '';
    return {
      kind: row.kind,
      crawler: row.crawler || '',
      ip: arrived,
      otherIps: presence.otherIps.get(row.visitor_key) || [],
      username: row.username || '',
      path: row.path || '',
      userAgent: String(row.user_agent || '').slice(0, 180),
      firstSeen: visitNum(row.first_seen),
      lastSeen: visitNum(row.last_seen),
      periodHits: visitNum(row.period_hits),
      periodSessions: visitNum(row.period_sessions),
      spentMs: presence.spent.get(row.visitor_key) || 0,
      isNew: visitNum(row.period_new) === 1,
    };
  });
}

export function pruneVisitEventsOlderThan(days = 400) {
  const safeDays = Math.max(30, Math.min(3650, Number(days) || 400));
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - safeDays);
  const cutoff = localDay(cutoffDate);
  const result = db.prepare(`DELETE FROM visit_events WHERE day < ?`).run(cutoff);
  return { deleted: result.changes, cutoffDate: cutoff };
}

/* ════════════════════════════════════════════════════════════════════════════
 * PRE-CALCULATED COVER SIZE — для мгновенного дашборда без LENGTH(cover_data)
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Вместо дорогого SUM(LENGTH(cover_data)) по всей таблице — отдельный счётчик,
 * который обновляется при INSERT/UPDATE/DELETE в book_details_cache.
 * На дашборде читается одна строка из meta — микросекунды.
 */

const COVER_STATS_KEY = 'book_details_cache_approx_bytes';
const COVER_COUNT_KEY = 'book_details_cache_count_with_cover';

let _stmtCoverSizeMeta;

/** Инициализация счётчиков: один раз при старте сервера. */
export function initCoverStats() {
  /* Создаём стейтменты для будущих инкрементов */
  _stmtCoverSizeMeta = db.prepare(`
    INSERT INTO meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  /* Если счётчика нет — делаем первичный расчёт (в фоне, без блокировки).
     Используем быстрый pragma_page_count, чтобы НЕ читать BLOBs. */
  const hasSizeMeta = db.prepare(`SELECT 1 FROM meta WHERE key = ?`).get(COVER_STATS_KEY);
  const hasCountMeta = db.prepare(`SELECT 1 FROM meta WHERE key = ?`).get(COVER_COUNT_KEY);
  if (!hasSizeMeta || !hasCountMeta) {
    /* Запускаем фоновый расчёт. На больших БД займёт время, но НЕ блокирует
       event loop — мы НЕ используем LENGTH, а только COUNT. */
    setImmediate(() => {
      try {
        const totalPages = db.prepare(`PRAGMA page_count`).get().page_count || 0;
        const pageSize = db.prepare(`PRAGMA page_size`).get().page_size || 4096;
        const totalDbBytes = totalPages * pageSize;
        /* Грубая оценка размера обложек: считаем только COUNT, без LENGTH.
           Реальный размер может отличаться — но это быстро и достаточно
           для дашборда. Точное значение пересчитывается при следующей записи. */
        const countWithCover = db.prepare(`
          SELECT COUNT(*) AS cnt FROM book_details_cache WHERE cover_data IS NOT NULL
        `).get().cnt;
        /* Средний размер обложки: 50 KiB (эмпирика). Можно уточнить позже. */
        const approxBytes = countWithCover * 50 * 1024;
        _stmtCoverSizeMeta.run(COVER_COUNT_KEY, String(countWithCover));
        _stmtCoverSizeMeta.run(COVER_STATS_KEY, String(approxBytes));
        console.log(`[db] Cover stats initialised: ${countWithCover} entries, ~${(approxBytes/1024/1024).toFixed(0)} MiB (DB total: ${(totalDbBytes/1024/1024).toFixed(0)} MiB)`);
      } catch (err) {
        console.warn('[db] initCoverStats background calc failed:', err.message);
      }
    });
  }
}

/** Инкремент счётчика при записи обложки. */
export function bumpCoverStats(deltaBytes = 0, hasCover = true) {
  try {
    if (!_stmtCoverSizeMeta) {
      _stmtCoverSizeMeta = db.prepare(`
        INSERT INTO meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
    }
    if (!hasCover) return;
    const cur = Number(db.prepare(`SELECT value FROM meta WHERE key=?`).get(COVER_STATS_KEY)?.value) || 0;
    const curCount = Number(db.prepare(`SELECT value FROM meta WHERE key=?`).get(COVER_COUNT_KEY)?.value) || 0;
    _stmtCoverSizeMeta.run(COVER_STATS_KEY, String(cur + deltaBytes));
    _stmtCoverSizeMeta.run(COVER_COUNT_KEY, String(curCount + 1));
  } catch (err) {
    /* не критично */
  }
}

/** Декремент счётчика при удалении обложки. */
export function decrementCoverStats(deltaBytes = 0, hasCover = true) {
  try {
    if (!_stmtCoverSizeMeta) {
      _stmtCoverSizeMeta = db.prepare(`
        INSERT INTO meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
    }
    if (!hasCover) return;
    const cur = Number(db.prepare(`SELECT value FROM meta WHERE key=?`).get(COVER_STATS_KEY)?.value) || 0;
    const curCount = Number(db.prepare(`SELECT value FROM meta WHERE key=?`).get(COVER_COUNT_KEY)?.value) || 0;
    _stmtCoverSizeMeta.run(COVER_STATS_KEY, String(Math.max(0, cur - deltaBytes)));
    _stmtCoverSizeMeta.run(COVER_COUNT_KEY, String(Math.max(0, curCount - 1)));
  } catch (err) {
    /* не критично */
  }
}

/** Получить текущие значения счётчиков для дашборда. */
export function getCoverStats() {
  const totalPages = Number(db.prepare(`PRAGMA page_count`).get()?.page_count) || 0;
  const pageSize = Number(db.prepare(`PRAGMA page_size`).get()?.page_size) || 4096;
  const dbTotalBytes = totalPages * pageSize;
  const coverCount = Number(db.prepare(`SELECT value FROM meta WHERE key=?`).get(COVER_COUNT_KEY)?.value) || 0;
  const coverBytes = Number(db.prepare(`SELECT value FROM meta WHERE key=?`).get(COVER_STATS_KEY)?.value) || 0;
  return {
    dbTotalBytes,
    dbTotalMB: Math.round(dbTotalBytes / 1024 / 1024),
    coverCount,
    coverBytes,
    coverMB: Math.round(coverBytes / 1024 / 1024),
    coverRatio: dbTotalBytes > 0 ? Number((coverBytes / dbTotalBytes).toFixed(3)) : 0
  };
}
