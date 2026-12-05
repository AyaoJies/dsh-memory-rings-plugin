/**
 * Memory rings — Host half.
 *
 * Records each finished turn into a local SQLite store (node:sqlite), condenses it
 * into hour / day / month / year buckets, and exposes three retrieval tools.
 *
 * Design notes live in the workspace document `conversation-memory/需求整理.md`.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const SCHEMA_VERSION = 1
const HOUR_MS = 3_600_000
const STEP_LIMIT = 32 * 1024
const HOUR_TURN_LIMIT = 60
const TOOL_PAGE_SIZE = 20
const API_PREFIX = '/memory-rings/api'

export const inject = ['tools']

/* ------------------------------------------------------------------ *
 * Time helpers — every stored instant is UTC ms; labels are local wall time.
 * ------------------------------------------------------------------ */

const TZ = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
})()

const PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

function partsOf(ms) {
  const out = {}
  for (const part of PARTS.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') out[part.type] = part.value
  }
  return {
    y: Number(out.year),
    mo: Number(out.month),
    d: Number(out.day),
    h: Number(out.hour) % 24,
    mi: Number(out.minute),
    s: Number(out.second),
  }
}

function offsetAt(ms) {
  const p = partsOf(ms)
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - ms
}

/** Convert local wall-clock components to a UTC instant. */
function zoned(y, mo, d, h = 0, mi = 0, s = 0) {
  let ms = Date.UTC(y, mo - 1, d, h, mi, s)
  for (let i = 0; i < 2; i += 1) ms = Date.UTC(y, mo - 1, d, h, mi, s) - offsetAt(ms)
  return ms
}

function startOf(ms, unit) {
  const p = partsOf(ms)
  if (unit === 'hour') return zoned(p.y, p.mo, p.d, p.h, 0, 0)
  if (unit === 'day') return zoned(p.y, p.mo, p.d, 0, 0, 0)
  if (unit === 'month') return zoned(p.y, p.mo, 1, 0, 0, 0)
  return zoned(p.y, 1, 1, 0, 0, 0)
}

function addUnit(ms, unit, n = 1) {
  const p = partsOf(ms)
  if (unit === 'hour') return zoned(p.y, p.mo, p.d, p.h + n, 0, 0)
  if (unit === 'day') return zoned(p.y, p.mo, p.d + n, 0, 0, 0)
  if (unit === 'month') return zoned(p.y, p.mo + n, 1, 0, 0, 0)
  return zoned(p.y + n, 1, 1, 0, 0, 0)
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function labelOf(ms, unit) {
  const p = partsOf(ms)
  if (unit === 'hour') return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}`
  if (unit === 'day') return `${p.y}-${pad(p.mo)}-${pad(p.d)}`
  if (unit === 'month') return `${p.y}-${pad(p.mo)}`
  return `${p.y}`
}

function parseLabel(label, unit) {
  const text = String(label || '').trim()
  const hour = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2})$/.exec(text)
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  const month = /^(\d{4})-(\d{2})$/.exec(text)
  const year = /^(\d{4})$/.exec(text)
  if (unit === 'hour' && hour) return zoned(+hour[1], +hour[2], +hour[3], +hour[4], 0, 0)
  if (unit === 'day' && day) return zoned(+day[1], +day[2], +day[3], 0, 0, 0)
  if (unit === 'month' && month) return zoned(+month[1], +month[2], 1, 0, 0, 0)
  if (unit === 'year' && year) return zoned(+year[1], 1, 1, 0, 0, 0)
  return null
}

function hhmm(ms) {
  const p = partsOf(ms)
  return `${pad(p.h)}:${pad(p.mi)}`
}

/** Full readable timestamp: 2026-12-04 09:12:30 */
function fmtTime(ms) {
  const p = partsOf(ms)
  return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`
}

/** Truncated hour form: 2026-12-04 09 */
function fmtHour(ms) {
  const p = partsOf(ms)
  return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}`
}

/** Collapse whitespace, then cut on a character budget. */
function clipText(text, limit) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length <= limit ? { text: value, cut: false } : { text: value.slice(0, limit), cut: true }
}

/** Drop a leading date/hour label the child summary already carries. */
function stripLeadDate(text) {
  return String(text || '')
    .replace(/^\s*\d{4}-\d{2}-\d{2}(?:T\d{2})?(?::\d{2}(?::\d{2})?)?\s*/, '')
    .trim()
}

/* ------------------------------------------------------------------ *
 * Small utilities
 * ------------------------------------------------------------------ */

function truncate(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return { text: value, truncated: false }
  return { text: `${value.slice(0, limit)}\n…[truncated]`, truncated: true }
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n').trim()
}

/** Durable image references inside one message's content blocks. */
function imagesOf(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block?.type !== 'image' || !block.attachment) continue
    const a = block.attachment
    const id = a.attachmentId == null ? '' : String(a.attachmentId)
    if (!id) continue
    out.push({
      attachmentId: id,
      mediaType: String(a.mediaType || ''),
      bytes: Number(a.bytes) || 0,
      width: Number(a.width) || 0,
      height: Number(a.height) || 0,
      ...(a.name ? { name: String(a.name) } : {}),
    })
  }
  return out
}

function safeJson(value, fallback) {
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

/** Parsed image list, tolerant of a NULL/empty column. */
function imageList(value) {
  const parsed = safeJson(value, [])
  return Array.isArray(parsed) ? parsed : []
}

function briefOfTurn(row) {
  const text = String(row.user_text || '').replace(/\s+/g, ' ').trim()
  return text.slice(0, 40)
}

function tagsOf(row) {
  const text = String(row.tags_text || '').trim()
  return text ? text.split(/\s+/).filter(Boolean) : []
}

function jsonReply(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function readJson(request) {
  try {
    return await request.json()
  } catch {
    return {}
  }
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try {
    const text = Buffer.concat(chunks).toString('utf8')
    return text ? JSON.parse(text) : {}
  } catch {
    return {}
  }
}

/* ------------------------------------------------------------------ *
 * Store
 * ------------------------------------------------------------------ */

const DDL = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS session (
     session_id TEXT PRIMARY KEY,
     parent_session_id TEXT,
     root_session_id TEXT,
     depth INTEGER NOT NULL DEFAULT 0,
     title TEXT,
     cwd TEXT,
     workspace_id TEXT,
     tz TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_active_at INTEGER NOT NULL,
     last_turn_no INTEGER NOT NULL DEFAULT 0,
     memory_enabled INTEGER NOT NULL DEFAULT 1,
     memory_source TEXT NOT NULL DEFAULT 'default',
     last_rolled_up_hour INTEGER,
     backfilled_at INTEGER,
     schema_version INTEGER NOT NULL DEFAULT 1
   )`,
  `CREATE INDEX IF NOT EXISTS session_by_parent ON session(parent_session_id)`,
  `CREATE INDEX IF NOT EXISTS session_by_active ON session(last_active_at DESC)`,
  `CREATE TABLE IF NOT EXISTS turn (
     turn_pk INTEGER PRIMARY KEY,
     session_id TEXT NOT NULL,
     turn_no INTEGER NOT NULL,
     requested_at INTEGER NOT NULL,
     completed_at INTEGER,
     bucket_hour INTEGER NOT NULL,
     status TEXT NOT NULL,
     user_text TEXT NOT NULL,
     assistant_text TEXT,
     summary TEXT,
     summary_model TEXT,
     summarized_at INTEGER,
     step_count INTEGER NOT NULL DEFAULT 0,
     tool_names TEXT,
     tags_text TEXT,
     revision INTEGER NOT NULL DEFAULT 1,
     schema_version INTEGER NOT NULL DEFAULT 1,
     UNIQUE(session_id, turn_no)
   )`,
  `CREATE INDEX IF NOT EXISTS turn_by_session_time ON turn(session_id, requested_at)`,
  `CREATE INDEX IF NOT EXISTS turn_by_time ON turn(requested_at)`,
  `CREATE TABLE IF NOT EXISTS step (
     step_pk INTEGER PRIMARY KEY,
     turn_pk INTEGER NOT NULL,
     step_no INTEGER NOT NULL,
     kind TEXT NOT NULL,
     at INTEGER NOT NULL,
     content TEXT NOT NULL,
     tool_name TEXT,
     truncated INTEGER NOT NULL DEFAULT 0,
     UNIQUE(turn_pk, step_no)
   )`,
  `CREATE INDEX IF NOT EXISTS step_by_turn ON step(turn_pk, step_no)`,
  `CREATE TABLE IF NOT EXISTS tag (
     turn_pk INTEGER NOT NULL,
     tag TEXT NOT NULL,
     kind TEXT NOT NULL,
     PRIMARY KEY (turn_pk, tag)
   )`,
  `CREATE INDEX IF NOT EXISTS tag_by_name ON tag(tag, turn_pk)`,
  `CREATE TABLE IF NOT EXISTS bucket (
     session_id TEXT NOT NULL,
     dimension TEXT NOT NULL,
     bucket_start INTEGER NOT NULL,
     bucket_end INTEGER NOT NULL,
     label TEXT NOT NULL,
     tz TEXT NOT NULL,
     tz_offset INTEGER NOT NULL,
     turn_count INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL,
     dirty INTEGER NOT NULL DEFAULT 0,
     revision INTEGER NOT NULL DEFAULT 1,
     summary TEXT,
     payload TEXT,
     tag_counts TEXT,
     source_keys TEXT,
     model TEXT,
     generated_at INTEGER,
     schema_version INTEGER NOT NULL DEFAULT 1,
     PRIMARY KEY (session_id, dimension, bucket_start)
   )`,
  `CREATE INDEX IF NOT EXISTS bucket_by_dim_time ON bucket(dimension, bucket_start)`,
  `CREATE INDEX IF NOT EXISTS bucket_by_session_time ON bucket(session_id, bucket_start)`,
  `CREATE INDEX IF NOT EXISTS bucket_dirty ON bucket(dimension, bucket_start) WHERE dirty = 1`,
  `CREATE TABLE IF NOT EXISTS title_cache (session_id TEXT PRIMARY KEY, title TEXT NOT NULL, at INTEGER NOT NULL)`,
]

const FTS_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS turn_ai AFTER INSERT ON turn BEGIN
     INSERT INTO turn_fts(rowid, user_text, assistant_text, summary, tags_text)
     VALUES (new.turn_pk, new.user_text, new.assistant_text, new.summary, new.tags_text);
   END`,
  `CREATE TRIGGER IF NOT EXISTS turn_ad AFTER DELETE ON turn BEGIN
     INSERT INTO turn_fts(turn_fts, rowid, user_text, assistant_text, summary, tags_text)
     VALUES ('delete', old.turn_pk, old.user_text, old.assistant_text, old.summary, old.tags_text);
   END`,
  `CREATE TRIGGER IF NOT EXISTS turn_au AFTER UPDATE ON turn BEGIN
     INSERT INTO turn_fts(turn_fts, rowid, user_text, assistant_text, summary, tags_text)
     VALUES ('delete', old.turn_pk, old.user_text, old.assistant_text, old.summary, old.tags_text);
     INSERT INTO turn_fts(rowid, user_text, assistant_text, summary, tags_text)
     VALUES (new.turn_pk, new.user_text, new.assistant_text, new.summary, new.tags_text);
   END`,
]

class Store {
  constructor(db, tokenizer) {
    this.db = db
    this.tokenizer = tokenizer
    this.stmt = {
      upsertSession: db.prepare(
        `INSERT INTO session (session_id, parent_session_id, root_session_id, depth, cwd, tz, created_at, last_active_at, memory_enabled, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_active_at = excluded.last_active_at, cwd = COALESCE(excluded.cwd, session.cwd)`,
      ),
      getSession: db.prepare(`SELECT * FROM session WHERE session_id = ?`),
      listSessions: db.prepare(
        `SELECT s.session_id, s.title, s.cwd, s.parent_session_id, s.memory_enabled, s.last_active_at,
                (SELECT COUNT(*) FROM turn t WHERE t.session_id = s.session_id) AS turn_count
         FROM session s ORDER BY s.last_active_at DESC LIMIT ?`,
      ),
      setSessionMemory: db.prepare(
        `UPDATE session SET memory_enabled = ?, memory_source = 'user' WHERE session_id = ?`,
      ),
      upsertTurn: db.prepare(
        `INSERT INTO turn (session_id, turn_no, requested_at, completed_at, bucket_hour, status, user_text, assistant_text, step_count, tool_names, tags_text, images, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn_no) DO UPDATE SET
           requested_at = excluded.requested_at, completed_at = excluded.completed_at,
           bucket_hour = excluded.bucket_hour, status = excluded.status,
           user_text = excluded.user_text, assistant_text = excluded.assistant_text,
           step_count = excluded.step_count, tool_names = excluded.tool_names,
           images = excluded.images,
           revision = turn.revision + 1`,
      ),
      turnPk: db.prepare(`SELECT turn_pk FROM turn WHERE session_id = ? AND turn_no = ?`),
      insertStep: db.prepare(
        `INSERT OR REPLACE INTO step (turn_pk, step_no, kind, at, content, tool_name, truncated)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertTag: db.prepare(`INSERT OR REPLACE INTO tag (turn_pk, tag, kind) VALUES (?, ?, ?)`),
      deleteTags: db.prepare(`DELETE FROM tag WHERE turn_pk = ?`),
      setTurnSummary: db.prepare(
        `UPDATE turn SET summary = ?, summary_model = ?, summarized_at = ?, tags_text = ? WHERE turn_pk = ?`,
      ),
      bumpSession: db.prepare(
        `UPDATE session SET last_turn_no = MAX(last_turn_no, ?), last_active_at = ? WHERE session_id = ?`,
      ),
      turnsBetween: db.prepare(
        `SELECT * FROM turn WHERE session_id = ? AND requested_at >= ? AND requested_at < ? ORDER BY requested_at ASC LIMIT ?`,
      ),
      turnByNo: db.prepare(`SELECT * FROM turn WHERE session_id = ? AND turn_no = ?`),
      turnByPk: db.prepare(`SELECT * FROM turn WHERE turn_pk = ?`),
      turnsByRange: db.prepare(
        `SELECT * FROM turn WHERE session_id = ? AND turn_no >= ? AND turn_no <= ? ORDER BY turn_no ASC LIMIT ?`,
      ),
      turnsByTime: db.prepare(
        `SELECT * FROM turn WHERE session_id = ? AND requested_at >= ? AND requested_at < ? ORDER BY requested_at ASC LIMIT ?`,
      ),
      stepsOf: db.prepare(`SELECT * FROM step WHERE turn_pk = ? ORDER BY step_no ASC`),
      tagsOf: db.prepare(`SELECT tag, kind FROM tag WHERE turn_pk = ? ORDER BY tag`),
      tagCounts: db.prepare(
        `SELECT g.tag, COUNT(*) AS n FROM tag g JOIN turn t ON t.turn_pk = g.turn_pk
         WHERE t.session_id = ? AND t.requested_at >= ? AND t.requested_at < ?
         GROUP BY g.tag ORDER BY n DESC LIMIT 20`,
      ),
      turnsByTag: db.prepare(
        `SELECT t.* FROM tag g JOIN turn t ON t.turn_pk = g.turn_pk
         WHERE g.tag = ? AND t.session_id = ? AND t.requested_at >= ? AND t.requested_at < ?
         ORDER BY t.requested_at DESC LIMIT ?`,
      ),
      upsertBucket: db.prepare(
        `INSERT INTO bucket (session_id, dimension, bucket_start, bucket_end, label, tz, tz_offset,
                             turn_count, status, dirty, revision, summary, payload, tag_counts,
                             source_keys, model, generated_at, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, dimension, bucket_start) DO UPDATE SET
           bucket_end = excluded.bucket_end, label = excluded.label, tz = excluded.tz,
           tz_offset = excluded.tz_offset, turn_count = excluded.turn_count,
           status = excluded.status, dirty = 0, revision = bucket.revision + 1,
           summary = excluded.summary, payload = excluded.payload,
           tag_counts = excluded.tag_counts, source_keys = excluded.source_keys,
           model = excluded.model, generated_at = excluded.generated_at`,
      ),
      bucketAt: db.prepare(
        `SELECT * FROM bucket WHERE session_id = ? AND dimension = ? AND bucket_start = ?`,
      ),
      bucketByLabel: db.prepare(
        `SELECT * FROM bucket WHERE session_id = ? AND dimension = ? AND label = ?`,
      ),
      bucketsBetween: db.prepare(
        `SELECT * FROM bucket WHERE session_id = ? AND dimension = ? AND bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start ASC`,
      ),
      hourBuckets: db.prepare(
        `SELECT * FROM bucket WHERE session_id = ? AND dimension = 'hour' AND bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start ASC`,
      ),
      markDirty: db.prepare(
        `UPDATE bucket SET dirty = 1 WHERE session_id = ? AND dimension = ? AND bucket_start = ?`,
      ),
      setWatermark: db.prepare(`UPDATE session SET last_rolled_up_hour = ? WHERE session_id = ?`),
      markBackfilled: db.prepare(`UPDATE session SET backfilled_at = ? WHERE session_id = ?`),
      distinctHours: db.prepare(
        `SELECT DISTINCT bucket_hour AS k FROM turn WHERE session_id = ? AND bucket_hour < ? ORDER BY k DESC LIMIT 240`,
      ),
      turnCountBetween: db.prepare(
        `SELECT COUNT(*) AS n FROM turn WHERE session_id = ? AND requested_at >= ? AND requested_at < ?`,
      ),
      globalTurnsByTime: db.prepare(
        `SELECT * FROM turn WHERE requested_at >= ? AND requested_at < ? ORDER BY requested_at DESC LIMIT ?`,
      ),
      searchTurns: db.prepare(
        `SELECT t.* FROM turn_fts f JOIN turn t ON t.turn_pk = f.rowid
         WHERE turn_fts MATCH ? AND (? IS NULL OR t.session_id = ?)
         ORDER BY rank LIMIT ?`,
      ),
      setTitle: db.prepare(`UPDATE session SET title = ? WHERE session_id = ?`),
      getTitleCache: db.prepare(`SELECT title FROM title_cache WHERE session_id = ?`),
      putTitleCache: db.prepare(
        `INSERT INTO title_cache (session_id, title, at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET title = excluded.title, at = excluded.at`,
      ),
      firstTurn: db.prepare(
        `SELECT user_text FROM turn WHERE session_id = ? ORDER BY turn_no ASC LIMIT 1`,
      ),
      getMeta: db.prepare(`SELECT v FROM meta WHERE k = ?`),      setMeta: db.prepare(
        `INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      ),
    }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
  }
}

function ftsDdl(tokenizer) {
  return [
    `CREATE VIRTUAL TABLE IF NOT EXISTS turn_fts USING fts5(
       user_text, assistant_text, summary, tags_text,
       content = 'turn', content_rowid = 'turn_pk', tokenize = '${tokenizer}'
     )`,
    ...FTS_TRIGGERS,
  ]
}

async function openDatabase(file) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = OFF')
  for (const sql of DDL) db.exec(sql)
  try {
    const columns = db.prepare('PRAGMA table_info(turn)').all().map((column) => column.name)
    if (!columns.includes('images')) db.exec('ALTER TABLE turn ADD COLUMN images TEXT')
  } catch {
    /* older databases upgrade in place; failures leave images unavailable */
  }

  let tokenizer = 'trigram'
  try {
    for (const sql of ftsDdl('trigram')) db.exec(sql)
  } catch {
    tokenizer = 'unicode61'
    for (const sql of ftsDdl('unicode61')) db.exec(sql)
  }
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  return new Store(db, tokenizer)
}

/* ------------------------------------------------------------------ *
 * Plugin
 * ------------------------------------------------------------------ */

export function apply(ctx) {
  const cfg = createSettings()
  let store = null
  let storeError = null
  let disposed = false
  const buffers = new Map()
  const llmSummaries = new Map()

  const dataDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'memory-rings')
  const dbFile = join(dataDir, 'memory.db')

  try {
    mkdirSync(dataDir, { recursive: true })
  } catch (error) {
    storeError = error
  }

  if (!storeError) {
    openDatabase(dbFile)
      .then((opened) => {
        if (disposed) {
          try {
            opened.db.close()
          } catch {
            /* ignore */
          }
          return
        }
        store = opened
        cfg.bind(store)
        ctx.logger?.info?.(`[memory-rings] store ready: ${dbFile}`)
        void (async () => {
          try {
            await repairEmptyTurns()
          } catch {
            /* repair is best-effort */
          }
          refreshAll().catch((error) => ctx.logger?.warn?.(`[memory-rings] refresh failed: ${error}`))
        })()
      })
      .catch((error) => {
        storeError = error
        ctx.logger?.warn?.(`[memory-rings] store unavailable: ${error?.message || error}`)
      })
  }

  /* ---------------- model calls ---------------- */

  async function askModel(system, prompt, maxTokens) {
    const llm = ctx.get?.('llm')
    if (!llm || typeof llm.stream !== 'function') return null
    if (!cfg.llmEnabled()) return null
    const provider = cfg.modelProvider()
    const model = cfg.modelName()
    if (!provider || !model) return null
    const budgetLimit = cfg.dailyTokenBudget()
    if (budgetLimit > 0 && cfg.tokensSpentToday() >= budgetLimit) return null

    // Summarising stored text is mechanical work; thinking only burns the output
    // budget. Both the effort level and the output ceiling come from settings.
    const limit = cfg.summaryMaxTokens()
    const configuredEffort = cfg.summaryEffort()
    const call = async (reasoningEffort) => {
      // A stalled provider must never hold the maintenance pass forever.
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(45_000)
          : undefined
      const chunks = llm.stream({
        provider,
        model,
        system,
        signal,
        temperature: 0,
        maxTokens: limit,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      })
      let deltas = ''
      let blocks = ''
      let usage = null
      let cutOff = false
      for await (const chunk of chunks) {
        if (chunk?.type === 'text-delta') deltas += chunk.text
        else if (chunk?.type === 'block-end' && chunk.block?.type === 'text') blocks += chunk.block.text
        else if (chunk?.type === 'usage' && chunk.usage) usage = chunk.usage
        else if (chunk?.type === 'finish') {
          if (chunk.usage) usage = chunk.usage
          if (chunk.reason?.kind !== 'stop') {
            // "length" means the model ran out of output budget mid-sentence.
            if (chunk.reason?.kind === 'length' || chunk.reason?.kind === 'max-tokens') cutOff = true
            break
          }
        }
      }
      return { text: (blocks || deltas).trim(), usage, cutOff }
    }

    try {
      let result
      try {
        result = await call(configuredEffort)
      } catch (error) {
        if (!/reasoning effort|thinking/i.test(String(error?.message || error))) throw error
        result = await call(undefined)
      }
      const text = result.text
      const spent = usageTokens(result.usage)
      cfg.setTokensSpentToday(cfg.tokensSpentToday() + (spent > 0 ? spent : Math.ceil((prompt.length + text.length) / 4)))
      rememberModelError(null)
      if (!text) return null
      return result.cutOff ? `${text}\n…（输出达到上限，内容未写完）` : text
    } catch (error) {
      rememberModelError(error)
      ctx.logger?.warn?.(`[memory-rings] model call failed: ${error?.message || error}`)
      return null
    }
  }

  function usageTokens(usage) {
    if (!usage || typeof usage !== 'object') return 0
    const input = Number(usage.inputTokens ?? usage.promptTokens ?? usage.input ?? 0) || 0
    const output = Number(usage.outputTokens ?? usage.completionTokens ?? usage.output ?? 0) || 0
    const total = Number(usage.totalTokens ?? usage.total ?? 0) || 0
    return input + output > 0 ? input + output : total
  }

  function rememberModelError(error) {
    try {
      if (!error) {
        store?.stmt.setMeta.run('diag.modelError', 'null')
        return
      }
      store?.stmt.setMeta.run(
        'diag.modelError',
        JSON.stringify({ at: Date.now(), message: String(error?.message || error).slice(0, 400) }),
      )
    } catch {
      /* diagnostics are best-effort */
    }
  }

  function readModelError() {
    try {
      return safeJson(store?.stmt.getMeta.get('diag.modelError')?.v ?? 'null', null)
    } catch {
      return null
    }
  }

  /* ---------------- ingestion ---------------- */

  function bufferFor(sessionId) {
    let buf = buffers.get(sessionId)
    if (!buf) {
      buf = {
        turn: null,
        requestedAt: null,
        userParts: [],
        assistantParts: [],
        images: [],
        steps: [],
        tools: new Set(),
        startedAt: null,
      }
      buffers.set(sessionId, buf)
    }
    return buf
  }

  function resetBuffer(sessionId, turn) {
    buffers.set(sessionId, {
      turn,
      requestedAt: null,
      userParts: [],
      assistantParts: [],
      images: [],
      steps: [],
      tools: new Set(),
      startedAt: Date.now(),
    })
  }

  function ensureSession(session) {
    if (!store) return
    const header = session?.header || {}
    const id = String(session?.id || header.id || '')
    if (!id) return
    const parent = header.parentSession ? String(header.parentSession) : null
    let depth = 0
    let root = id
    if (parent) {
      const parentRow = store.stmt.getSession.get(parent)
      depth = (parentRow?.depth ?? 0) + 1
      root = parentRow?.root_session_id || parent
    }
    const now = Date.now()
    const existing = store.stmt.getSession.get(id)
    if (!existing) {
      store.stmt.upsertSession.run(
        id,
        parent,
        root,
        depth,
        header.cwd || null,
        TZ,
        header.createdAt || now,
        now,
        cfg.newSessionDefault() ? 1 : 0,
        SCHEMA_VERSION,
      )
    } else {
      store.stmt.upsertSession.run(
        id,
        parent,
        root,
        depth,
        header.cwd || null,
        TZ,
        header.createdAt || now,
        now,
        existing.memory_enabled,
        SCHEMA_VERSION,
      )
    }
  }

  function onSessionEvent(session, event) {
    if (!store || !event) return
    try {
      ensureSession(session)
    } catch {
      /* keep the feed alive */
    }
    const sid = String(session?.id || '')
    if (!sid) return
    const data = event.data || {}

    switch (event.type) {
      case 'turn/start': {
        resetBuffer(sid, typeof data.turn === 'number' ? data.turn : null)
        bufferFor(sid).startedAt = event.time
        break
      }
      case 'user/message': {
        const buf = bufferFor(sid)
        for (const image of imagesOf(data.content)) buf.images.push({ ...image, role: 'user' })
        const text = textOf(data.content)
        if (text) {
          buf.userParts.push(text)
          if (buf.requestedAt == null) buf.requestedAt = event.time
        }
        break
      }
      case 'assistant/message': {
        const buf = bufferFor(sid)
        for (const image of imagesOf(data.message?.content)) buf.images.push({ ...image, role: 'assistant' })
        const text = textOf(data.message?.content)
        if (text) buf.assistantParts.push(text)
        if (typeof data.turn === 'number' && buf.turn == null) buf.turn = data.turn
        break
      }
      case 'assistant/attempt': {
        break
      }
      case 'tool/call': {
        const buf = bufferFor(sid)
        if (data.name) buf.tools.add(String(data.name))
        const payload = `${data.name || 'tool'} ${String(data.arguments || '')}`
        const cut = truncate(payload, STEP_LIMIT)
        buf.steps.push({
          kind: 'tool_call',
          at: event.time,
          content: cut.text,
          tool: String(data.name || ''),
          truncated: cut.truncated,
        })
        break
      }
      case 'tool/result': {
        const buf = bufferFor(sid)
        const text = textOf(data.message?.content)
        const cut = truncate(text || '(empty result)', STEP_LIMIT)
        buf.steps.push({
          kind: data.error ? 'error' : 'tool_result',
          at: event.time,
          content: cut.text,
          tool: null,
          truncated: cut.truncated,
        })
        break
      }
      case 'turn/end': {
        const buf = buffers.get(sid)
        if (!buf) break
        buffers.delete(sid)
        const turnNo = typeof data.turn === 'number' ? data.turn : buf.turn
        if (turnNo == null) break
        const reason = data.reason?.kind || 'completed'
        const status = reason === 'completed' ? 'ok' : reason === 'aborted' || reason === 'interrupted' ? 'aborted' : 'error'
        persistTurn(sid, turnNo, buf, status, event.time)
        break
      }
      default:
        break
    }
  }

  function persistTurn(sessionId, turnNo, buf, status, endedAt, options = {}) {
    if (!store) return
    const images = Array.isArray(buf.images) ? buf.images : []
    const hasUserImage = images.some((image) => image.role === 'user')
    // An image-only message still has to leave a trace in the text columns so
    // summaries, tags and the repair pass can see that something was sent.
    const userText = buf.userParts.join('\n').trim() || (hasUserImage ? '［图片］' : '')
    const assistantText = truncate(buf.assistantParts.join('\n').trim(), 64 * 1024).text
    if (!userText && !assistantText) return
    const requestedAt = buf.requestedAt ?? buf.startedAt ?? endedAt
    const bucketHour = startOf(requestedAt, 'hour')

    try {
      const pk = store.tx(() => {
        store.stmt.upsertTurn.run(
          sessionId,
          turnNo,
          requestedAt,
          endedAt,
          bucketHour,
          status,
          userText,
          assistantText,
          buf.steps.length,
          JSON.stringify([...buf.tools]),
          '',
          JSON.stringify(images),
          SCHEMA_VERSION,
        )
        const row = store.stmt.turnPk.get(sessionId, turnNo)
        const turnPk = row.turn_pk
        let stepNo = 0
        for (const step of buf.steps) {
          stepNo += 1
          store.stmt.insertStep.run(turnPk, stepNo, step.kind, step.at, step.content, step.tool, step.truncated ? 1 : 0)
        }
        store.stmt.bumpSession.run(turnNo, requestedAt, sessionId)
        store.stmt.markDirty.run(sessionId, 'hour', bucketHour)
        store.stmt.markDirty.run(sessionId, 'day', startOf(requestedAt, 'day'))
        store.stmt.markDirty.run(sessionId, 'month', startOf(requestedAt, 'month'))
        store.stmt.markDirty.run(sessionId, 'year', startOf(requestedAt, 'year'))
        return turnPk
      })
      scheduleTurnSummary(sessionId, turnNo, pk, options)
      if (!options.noModel) void refreshSession(sessionId)
      // A plugin reload mid-turn loses the buffered user message; recover it
      // from the session log instead of storing an assistant-only turn.
      if (!userText) void repairTurnUser(sessionId, turnNo)
    } catch (error) {
      ctx.logger?.warn?.(`[memory-rings] persist failed: ${error?.message || error}`)
    }
  }

  /* ---------------- summaries ---------------- */

  function heuristics(userText, assistantText) {
    const first = String(userText || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    const tail = String(assistantText || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    return [first, tail ? `→ ${tail}` : ''].filter(Boolean).join(' ') || '（无内容）'
  }

  /** Cut on a line boundary so a fallback summary never ends mid-sentence. */
  function clipLines(text, max) {
    const value = String(text || '')
    if (value.length <= max) return value
    const keep = value.slice(0, max)
    const cut = keep.lastIndexOf('\n')
    return cut > 0 ? keep.slice(0, cut) : keep
  }

  /** Collapse a multi-line rollup into one line, for use as the next level's input. */
  function oneLine(text) {
    return String(text || '')
      .replace(/\s+/g, ' ')
      .trim()
  }
  function ruleTags(text, tools) {
    const tags = new Set()
    for (const tool of tools) tags.add(tool)
    const source = String(text || '')
    for (const match of source.matchAll(/\b[\w./-]+\.(ts|tsx|js|jsx|json|md|py|rs|go|css|html|yml|yaml|toml)\b/g)) {
      tags.add(String(match[0]).slice(-6))
    }
    if (/error|错误|失败|exception|报错/i.test(source)) tags.add('报错')
    if (/TODO|待办|下一步/i.test(source)) tags.add('待办')
    return [...tags].slice(0, 8)
  }

  function scheduleTurnSummary(sessionId, turnNo, turnPk, options = {}) {
    const row = store?.stmt.turnByPk.get(turnPk)
    if (!row) return
    void (async () => {
      const prompt = `用户输入：\n${String(row.user_text).slice(0, 1600)}\n\n模型回答：\n${String(row.assistant_text || '').slice(0, 2400)}`
      const answer = options.noModel
        ? null
        : await askModel(
            '你在为对话记忆库写一句轮次摘要。只输出一句不超过 60 字的中文陈述句，说明这一轮用户要什么、结果如何；保留文件名、命令、报错原文；不要评价、不要推测。',
            prompt,
            120,
          )
      const summary = answer || heuristics(row.user_text, row.assistant_text)
      const tags = new Set(ruleTags(`${row.user_text}\n${row.assistant_text}`, safeJson(row.tool_names, [])))
      const tagsText = [...tags].join(' ')
      try {
        store?.tx(() => {
          store.stmt.setTurnSummary.run(summary, answer ? cfg.modelName() : 'heuristic', Date.now(), tagsText, turnPk)
          store.stmt.deleteTags.run(turnPk)
          for (const tag of tags) store.stmt.insertTag.run(turnPk, tag, answer ? 'model' : 'rule')
        })
      } catch {
        /* summary is best-effort */
      }
      void refreshSession(sessionId)
      llmSummaries.set(`${sessionId}:${turnNo}`, summary)
    })()
  }

  /* ---------------- rollups ---------------- */

  async function buildHourBucket(sessionId, bucketStart, options = {}) {
    const bucketEnd = addUnit(bucketStart, 'hour', 1)
    const closed = bucketEnd <= Date.now()
    const rows = store.stmt.turnsBetween.all(sessionId, bucketStart, bucketEnd, HOUR_TURN_LIMIT)
    if (!rows.length) return false
    const tags = store.stmt.tagCounts.all(sessionId, bucketStart, bucketEnd)
    const toolUsage = {}
    for (const row of rows) {
      for (const tool of safeJson(row.tool_names, [])) {
        toolUsage[tool] = (toolUsage[tool] || 0) + 1
      }
    }
    const turns = rows.map((row) => ({
      turnPk: row.turn_pk,
      turnNo: row.turn_no,
      at: row.requested_at,
      brief: briefOfTurn(row),
      tags: tagsOf(row),
    }))
    // Full turn content, no truncation: only the user's own words and the
    // assistant's formal text (thinking and tool traffic never reach this table).
    const lines = rows
      .map((row) => `【${hhmm(row.requested_at)}】\n用户：${String(row.user_text || '').trim()}\n助手：${String(row.assistant_text || '').trim()}`)
      .join('\n\n')
    const ruleLines = rows
      .map((row) => `${hhmm(row.requested_at)} ${heuristics(row.user_text, row.assistant_text)}`)
      .join('\n')
    const answer = options.heuristicOnly
      ? null
      : await askModel(
          '你在为一小时的对话记忆写摘要。输入是这一小时每一轮的完整提问与回答，按时间顺序排列。按轮次逐条输出：每条占一行，以 HH:mm 开头，一行说清这一轮做了什么、结论如何；顺序与时间一致；最后可加一行“小结：…”。只写事实，保留文件与命令原名，不要评价、不要推测；输入已带时间标签，输出不要再重复日期前缀。',
          `这一小时的轮次原文：\n\n${lines}`,
          1600,
        )
    const summary = answer || clipLines(ruleLines, 300)
    const payload = JSON.stringify({ turns, openThreads: [] })
    const tagCounts = JSON.stringify(Object.fromEntries(tags.map((t) => [t.tag, t.n])))
    store.tx(() => {
      store.stmt.upsertBucket.run(
        sessionId, 'hour', bucketStart, bucketEnd, labelOf(bucketStart, 'hour'), TZ, Math.round(offsetAt(bucketStart) / 60000),
        rows.length, closed ? 'complete' : 'partial', summary, payload, tagCounts, JSON.stringify([]),
        answer ? cfg.modelName() : 'heuristic', Date.now(), SCHEMA_VERSION,
      )
    })
    return true
  }

  async function buildDayBucket(sessionId, dayStart, options = {}) {
    const dayEnd = addUnit(dayStart, 'day', 1)
    const hours = store.stmt.hourBuckets.all(sessionId, dayStart, dayEnd)
    if (!hours.length) return false
    const turnCount = hours.reduce((sum, row) => sum + row.turn_count, 0)
    const tagCounts = {}
    for (const hour of hours) {
      for (const [tag, n] of Object.entries(safeJson(hour.tag_counts, {}))) {
        tagCounts[tag] = (tagCounts[tag] || 0) + n
      }
    }
    const activeHours = hours.filter((h) => h.turn_count > 0).map((h) => ({ label: labelOf(h.bucket_start, 'hour'), turnCount: h.turn_count }))
    // Every hour summary is labelled with the hour it covers and passed in full.
    const promptLines = hours
      .filter((h) => h.summary)
      .map((h) => `【${labelOf(h.bucket_start, 'hour')}】\n${oneLine(stripLeadDate(h.summary))}`)
      .join('\n\n')
    const ruleLines = hours
      .filter((h) => h.summary)
      .map((h) => `${labelOf(h.bucket_start, 'hour')} ${oneLine(h.summary)}`)
      .join('\n')
    const answer = options.heuristicOnly
      ? null
      : await askModel(
          '你在为一天的对话记忆写摘要。输入按小时分段，每段以【YYYY-MM-DDTHH】标注所属小时。每个【…】分段对应一行输出：以该小时的标签“YYYY-MM-DDTHH”开头，把这一小时的全部内容合并成一两句，不要逐条照抄输入行；每行严格不超过 256 字（超出即不合格，请删减到 256 字以内）；内容多时只保留结论、细节用“等 N 项”概括，不要罗列全部细节；顺序与时间一致；最后可加一行“小结：…”。只写事实，保留文件与命令原名，不要评价、不要推测；输入已带时间标签，输出不要再重复日期前缀。',
          `当天的小时摘要：\n\n${promptLines}`,
          1800,
        )
    const payload = JSON.stringify({
      themes: answer ? [{ title: '当日主线', summary: answer, refs: [] }] : [],
      highlights: [],
      activeHours,
      decisions: [],
      todos: [],
    })
    store.tx(() => {
      store.stmt.upsertBucket.run(
        sessionId, 'day', dayStart, dayEnd, labelOf(dayStart, 'day'), TZ, Math.round(offsetAt(dayStart) / 60000),
        turnCount, addUnit(dayStart, 'day', 1) <= Date.now() ? 'complete' : 'partial', answer || clipLines(ruleLines, 500),
        payload, JSON.stringify(tagCounts), JSON.stringify(hours.map((h) => labelOf(h.bucket_start, 'hour'))),
        answer ? cfg.modelName() : 'heuristic', Date.now(), SCHEMA_VERSION,
      )
    })
    return true
  }

  async function buildMonthBucket(sessionId, monthStart, options = {}) {
    const monthEnd = addUnit(monthStart, 'month', 1)
    const days = store.stmt.bucketsBetween.all(sessionId, 'day', monthStart, monthEnd)
    if (!days.length) return false
    const turnCount = days.reduce((sum, row) => sum + row.turn_count, 0)
    const tagCounts = {}
    for (const day of days) {
      for (const [tag, n] of Object.entries(safeJson(day.tag_counts, {}))) {
        tagCounts[tag] = (tagCounts[tag] || 0) + n
      }
    }
    const promptLines = days
      .filter((d) => d.summary)
      .map((d) => `【${labelOf(d.bucket_start, 'day')}】\n${oneLine(stripLeadDate(d.summary))}`)
      .join('\n\n')
    const ruleLines = days
      .filter((d) => d.summary)
      .map((d) => `${labelOf(d.bucket_start, 'day')} ${oneLine(d.summary)}`)
      .join('\n')
    const answer = options.heuristicOnly
      ? null
      : await askModel(
      '你在为一个月的对话记忆写摘要。输入按天分段，每段以【YYYY-MM-DD】标注所属日期。每个【…】分段对应一行输出：以该天的标签“YYYY-MM-DD”开头，把这一天的全部内容合并成一两句，不要逐条照抄输入行；每行严格不超过 256 字（超出即不合格，请删减到 256 字以内）；内容多时只保留结论、细节用“等 N 项”概括，不要罗列全部细节；顺序与时间一致；最后可加一行“小结：…”。只写事实，保留文件与命令原名，不要评价、不要推测；输入已带时间标签，输出不要再重复日期前缀。',
      `当月的日摘要：\n\n${promptLines}`,
      2400,
    )
    const payload = JSON.stringify({
      arc: answer ? [{ title: '本月主线', summary: answer, refs: days.map((d) => labelOf(d.bucket_start, 'day')) }] : [],
      topics: [],
      milestones: [],
      coverage: { activeDays: days.length, totalDays: Math.round((monthEnd - monthStart) / 86400000) },
    })
    store.tx(() => {
      store.stmt.upsertBucket.run(
        sessionId, 'month', monthStart, monthEnd, labelOf(monthStart, 'month'), TZ, Math.round(offsetAt(monthStart) / 60000),
        turnCount, addUnit(monthStart, 'month', 1) <= Date.now() ? 'complete' : 'partial',
        answer || clipLines(ruleLines, 800), payload, JSON.stringify(tagCounts),
        JSON.stringify(days.map((d) => labelOf(d.bucket_start, 'day'))), answer ? cfg.modelName() : 'heuristic', Date.now(), SCHEMA_VERSION,
      )
    })
    return true
  }

  async function buildYearBucket(sessionId, yearStart, options = {}) {
    const yearEnd = addUnit(yearStart, 'year', 1)
    const months = store.stmt.bucketsBetween.all(sessionId, 'month', yearStart, yearEnd)
    if (!months.length) return false
    const turnCount = months.reduce((sum, row) => sum + row.turn_count, 0)
    const promptLines = months
      .filter((m) => m.summary)
      .map((m) => `【${labelOf(m.bucket_start, 'month')}】\n${oneLine(stripLeadDate(m.summary))}`)
      .join('\n\n')
    const ruleLines = months
      .filter((m) => m.summary)
      .map((m) => `${labelOf(m.bucket_start, 'month')} ${oneLine(m.summary)}`)
      .join('\n')
    const answer = options.heuristicOnly
      ? null
      : await askModel(
      '你在为一年的对话记忆写摘要。输入按月分段，每段以【YYYY-MM】标注所属月份。每个【…】分段对应一行输出：以该月的标签“YYYY-MM”开头，把这一个月的全部内容合并成一两句，不要逐条照抄输入行；每行严格不超过 256 字（超出即不合格，请删减到 256 字以内）；内容多时只保留结论、细节用“等 N 项”概括，不要罗列全部细节；顺序与时间一致；最后可加一行“小结：…”。只写事实，保留文件与命令原名，不要评价、不要推测；输入已带时间标签，输出不要再重复日期前缀。',
      `当月的月摘要：\n\n${promptLines}`,
      3000,
    )
    const payload = JSON.stringify({
      eras: [],
      recurring: [],
      preferences: [],
      monthIndex: months.map((m) => ({ label: labelOf(m.bucket_start, 'month'), oneLine: String(m.summary || '').slice(0, 60) })),
    })
    store.tx(() => {
      store.stmt.upsertBucket.run(
        sessionId, 'year', yearStart, yearEnd, labelOf(yearStart, 'year'), TZ, Math.round(offsetAt(yearStart) / 60000),
        turnCount, addUnit(yearStart, 'year', 1) <= Date.now() ? 'complete' : 'partial',
        answer || clipLines(ruleLines, 900), payload, JSON.stringify({}),
        JSON.stringify(months.map((m) => labelOf(m.bucket_start, 'month'))), answer ? cfg.modelName() : 'heuristic', Date.now(), SCHEMA_VERSION,
      )
    })
    return true
  }

  function currentClosedHour() {
    return startOf(Date.now(), 'hour') - 1
  }

  async function refreshSession(sessionId, force = false, noModel = false) {
    if (!store || !cfg.rollupEnabled()) return
    const session = store.stmt.getSession.get(sessionId)
    if (!session || !session.memory_enabled) return
    const now = Date.now()
    // A bucket first built while its period was still open stays "partial"
    // unless something flips it later. Close those cheaply: the content is
    // already final, only the status lags behind the clock.
    try {
      const stale = store.db
        .prepare(`SELECT dimension, bucket_start FROM bucket WHERE session_id = ? AND status != 'complete' AND bucket_end <= ? AND dirty = 0`)
        .all(sessionId, now)
      if (stale.length) {
        const close = store.db.prepare(
          `UPDATE bucket SET status = 'complete' WHERE session_id = ? AND dimension = ? AND bucket_start = ?`,
        )
        for (const row of stale) close.run(sessionId, row.dimension, row.bucket_start)
      }
    } catch {
      /* status repair is best-effort */
    }
    // Include the hour in progress so the newest turns are visible right away.
    const limit = startOf(now, 'hour') + HOUR_MS
    // A missed model upgrade is a later concern: creating the bucket (rule-based)
    // must never be blocked by the budget or by a backlog.
    const UPGRADE_CAP = cfg.upgradeCap()
    let upgrades = 0
    // One switch governs every model call: the summary toggle and the budget.
    const modelBlocked = () => noModel || !cfg.llmEnabled() || rollupBudgetExhausted()
    const canUpgrade = () => (UPGRADE_CAP === 0 || upgrades < UPGRADE_CAP) && !modelBlocked()

    const hours = store.stmt.distinctHours.all(sessionId, limit)
    let rolled = 0
    for (const row of hours) {
      const start = row.k
      const closed = addUnit(start, 'hour', 1) <= now
      const existing = store.stmt.bucketAt.get(sessionId, 'hour', start)
      const pendingUpgrade = Boolean(existing) && !existing.dirty && closed && existing.model === 'heuristic'
      if (existing && !existing.dirty && !pendingUpgrade) continue
      if (pendingUpgrade && !canUpgrade()) continue
      const useModel = pendingUpgrade || (closed && !modelBlocked())
      if (await buildHourBucket(sessionId, start, { heuristicOnly: !useModel })) {
        rolled += 1
        if (pendingUpgrade || useModel) upgrades += 1
      } else {
        store.stmt.markDirty.run(sessionId, 'hour', start)
      }
      if (closed) store.stmt.setWatermark.run(start, sessionId)
    }

    const days = store.stmt.bucketsBetween.all(sessionId, 'hour', 0, now)
    const dayStarts = new Set(days.map((h) => startOf(h.bucket_start, 'day')))
    for (const dayStart of dayStarts) {
      const closed = addUnit(dayStart, 'day', 1) <= now
      const existing = store.stmt.bucketAt.get(sessionId, 'day', dayStart)
      const pendingUpgrade = Boolean(existing) && !existing.dirty && closed && existing.model === 'heuristic'
      if (existing && !existing.dirty && !pendingUpgrade) continue
      if (pendingUpgrade && !canUpgrade()) continue
      const useModel = pendingUpgrade || (closed && !modelBlocked())
      await buildDayBucket(sessionId, dayStart, { heuristicOnly: !useModel })
      if (pendingUpgrade || useModel) upgrades += 1
    }

    const daysAll = store.stmt.bucketsBetween.all(sessionId, 'day', 0, now)
    const monthStarts = new Set(daysAll.map((d) => startOf(d.bucket_start, 'month')))
    for (const monthStart of monthStarts) {
      const closed = addUnit(monthStart, 'month', 1) <= now
      const existing = store.stmt.bucketAt.get(sessionId, 'month', monthStart)
      const pendingUpgrade = Boolean(existing) && !existing.dirty && closed && existing.model === 'heuristic'
      if (existing && !existing.dirty && !pendingUpgrade) continue
      if (pendingUpgrade && !canUpgrade()) continue
      const useModel = pendingUpgrade || (closed && !modelBlocked())
      await buildMonthBucket(sessionId, monthStart, { heuristicOnly: !useModel })
      if (pendingUpgrade || useModel) upgrades += 1
    }

    const monthsAll = store.stmt.bucketsBetween.all(sessionId, 'month', 0, now)
    const yearStarts = new Set(monthsAll.map((m) => startOf(m.bucket_start, 'year')))
    for (const yearStart of yearStarts) {
      const closed = addUnit(yearStart, 'year', 1) <= now
      const existing = store.stmt.bucketAt.get(sessionId, 'year', yearStart)
      const pendingUpgrade = Boolean(existing) && !existing.dirty && closed && existing.model === 'heuristic'
      if (existing && !existing.dirty && !pendingUpgrade) continue
      if (pendingUpgrade && !canUpgrade()) continue
      const useModel = pendingUpgrade || (closed && !modelBlocked())
      await buildYearBucket(sessionId, yearStart, { heuristicOnly: !useModel })
      if (pendingUpgrade || useModel) upgrades += 1
    }
    return rolled
  }

  let refreshRunning = false
  let refreshStartedAt = 0

  async function refreshAll(force = false) {
    if (!store || !cfg.rollupEnabled()) return
    // A stale flag from a hung pass used to mute every later refresh forever.
    if (refreshRunning && Date.now() - refreshStartedAt < 10 * 60 * 1000) return
    refreshRunning = true
    refreshStartedAt = Date.now()
    try {
      const sessions = store.stmt.listSessions.all(500)
      for (const session of sessions) {
        await refreshSession(session.session_id, force)
      }
    } finally {
      refreshRunning = false
    }
  }

  /* ---------------- repair ---------------- */

  /** Recover one turn's user text from the durable session log. */
  function turnContentFromEvents(events, turnNo) {
    let inside = false
    let text = ''
    const images = []
    for (const event of events || []) {
      const data = event?.data || {}
      if (event?.type === 'turn/start') {
        inside = Number(data.turn) === Number(turnNo)
        continue
      }
      if (!inside) continue
      if (event?.type === 'turn/end') break
      if (event?.type === 'user/message') {
        const chunk = textOf(data.content)
        if (chunk) text += (text ? '\n' : '') + chunk
        for (const image of imagesOf(data.content)) images.push({ ...image, role: 'user' })
      } else if (event?.type === 'assistant/message') {
        for (const image of imagesOf(data.message?.content)) images.push({ ...image, role: 'assistant' })
      }
    }
    return { text: text.trim(), images }
  }

  async function repairTurnUser(sessionId, turnNo) {
    const query = ctx.get?.('sessionQuery')
    if (!query || typeof query.readSession !== 'function' || !store) return false
    const row = store.stmt.turnByNo.get(sessionId, turnNo)
    if (!row) return false
    const storedText = String(row.user_text || '').trim()
    const storedImages = imageList(row.images)
    const hasText = Boolean(storedText) && storedText !== '［图片］'
    if (hasText && storedImages.length) return false
    try {
      const snapshot = await query.readSession(sessionId)
      const { text, images } = turnContentFromEvents(snapshot.events || [], turnNo)
      const nextText = hasText ? storedText : text || (images.some((image) => image.role === 'user') ? '［图片］' : storedText)
      const nextImages = storedImages.length ? storedImages : images
      if (!nextText && !nextImages.length) return false
      const updateTurn = store.db.prepare(`UPDATE turn SET user_text = ?, images = ? WHERE turn_pk = ?`)
      const markDirty = store.db.prepare(
        `UPDATE bucket SET dirty = 1 WHERE session_id = ? AND dimension = 'hour' AND bucket_start = ?`,
      )
      store.tx(() => {
        updateTurn.run(nextText, JSON.stringify(nextImages), row.turn_pk)
        markDirty.run(sessionId, row.bucket_hour)
      })
      scheduleTurnSummary(sessionId, turnNo, row.turn_pk, {})
      void refreshSession(sessionId)
      return true
    } catch {
      return false
    }
  }

  async function repairEmptyTurns(limit = 60) {
    if (!store) return
    const rows = store.db
      .prepare(
        `SELECT session_id, turn_no FROM turn
          WHERE requested_at > ?
            AND (user_text IS NULL OR trim(user_text) = '' OR trim(user_text) = '［图片］')
            AND (images IS NULL OR trim(images) IN ('', '[]'))
          ORDER BY requested_at DESC LIMIT ?`,
      )
      .all(Date.now() - 3 * 86_400_000, limit)
    for (const row of rows) {
      await repairTurnUser(row.session_id, row.turn_no)
    }
  }

  /* ---------------- historical backfill ---------------- */

  function emptyBuffer(startedAt) {
    return {
      turn: null,
      requestedAt: null,
      userParts: [],
      assistantParts: [],
      images: [],
      steps: [],
      tools: new Set(),
      startedAt,
    }
  }

  /** Replay one session log into turns without invoking the model. */
  async function ingestEvents(sessionId, header, events) {
    ensureSession({ id: sessionId, header })
    let buf = null
    let turnNo = null
    for (const event of events || []) {
      const data = event?.data || {}
      switch (event?.type) {
        case 'turn/start':
          buf = emptyBuffer(event.time)
          buf.turn = typeof data.turn === 'number' ? data.turn : null
          turnNo = buf.turn
          break
        case 'user/message': {
          if (!buf) buf = emptyBuffer(event.time)
          for (const image of imagesOf(data.content)) buf.images.push({ ...image, role: 'user' })
          const text = textOf(data.content)
          if (text) {
            buf.userParts.push(text)
            if (buf.requestedAt == null) buf.requestedAt = event.time
          }
          break
        }
        case 'assistant/message': {
          if (!buf) buf = emptyBuffer(event.time)
          for (const image of imagesOf(data.message?.content)) buf.images.push({ ...image, role: 'assistant' })
          const text = textOf(data.message?.content)
          if (text) buf.assistantParts.push(text)
          if (typeof data.turn === 'number') turnNo = data.turn
          break
        }
        case 'tool/call': {
          if (!buf) buf = emptyBuffer(event.time)
          if (data.name) buf.tools.add(String(data.name))
          const cut = truncate(`${data.name || 'tool'} ${String(data.arguments || '')}`, STEP_LIMIT)
          buf.steps.push({
            kind: 'tool_call',
            at: event.time,
            content: cut.text,
            tool: String(data.name || ''),
            truncated: cut.truncated,
          })
          break
        }
        case 'tool/result': {
          if (!buf) buf = emptyBuffer(event.time)
          const cut = truncate(textOf(data.message?.content) || '(empty result)', STEP_LIMIT)
          buf.steps.push({
            kind: data.error ? 'error' : 'tool_result',
            at: event.time,
            content: cut.text,
            tool: null,
            truncated: cut.truncated,
          })
          break
        }
        case 'turn/end': {
          const number = typeof data.turn === 'number' ? data.turn : turnNo
          if (buf && number != null) {
            const reason = data.reason?.kind || 'completed'
            const status =
              reason === 'completed' ? 'ok' : reason === 'aborted' || reason === 'interrupted' ? 'aborted' : 'error'
            persistTurn(sessionId, number, buf, status, event.time, { noModel: true })
          }
          buf = null
          turnNo = null
          break
        }
        default:
          break
      }
      if (buf && typeof data.turn === 'number' && turnNo == null) turnNo = data.turn
    }
  }

  let backfillState = {
    running: false,
    total: 0,
    done: 0,
    failed: 0,
    current: null,
    startedAt: 0,
    finishedAt: 0,
  }

  async function runBackfill(options = {}) {
    const sessionId = options.sessionId ? String(options.sessionId) : null
    const limit = Math.min(Number(options.limit) || 200, 500)
    const query = ctx.get?.('sessionQuery')
    if (!query || typeof query.readSession !== 'function') {
      return { running: false, reason: 'session-query-unavailable', ...backfillState }
    }
    if (backfillState.running) return backfillState

    let ids = []
    if (sessionId) {
      ids = [sessionId]
    } else {
      let records = []
      try {
        records = (await query.listSessions()) || []
      } catch {
        records = []
      }
      ids = records.map((record) => String(record.header.id))
    }
    const pending = ids
      .filter((id) => {
        const row = store.stmt.getSession.get(id)
        return !row?.backfilled_at
      })
      .slice(0, limit)

    backfillState = {
      running: true,
      total: pending.length,
      done: 0,
      failed: 0,
      current: null,
      startedAt: Date.now(),
      finishedAt: 0,
    }

    for (const id of pending) {
      backfillState.current = id
      try {
        const snapshot = await query.readSession(id)
        await ingestEvents(id, snapshot.session, snapshot.events || [])
        await refreshSession(id, false, true)
        store.stmt.markBackfilled.run(Date.now(), id)
        backfillState.done += 1
      } catch (error) {
        backfillState.failed += 1
        ctx.logger?.warn?.(`[memory-rings] backfill failed for ${id}: ${error?.message || error}`)
      }
    }

    backfillState.running = false
    backfillState.current = null
    backfillState.finishedAt = Date.now()
    return backfillState
  }

  function rollupBudgetExhausted() {
    return cfg.tokensSpentToday() >= cfg.dailyTokenBudget() && cfg.dailyTokenBudget() > 0
  }

  /* ---------------- retrieval helpers ---------------- */

  const allowedSessions = (sessionId, includeOthers) => {
    if (includeOthers) return null
    return sessionId || null
  }

  function bucketOf(sessionId, dimension, start) {
    return store.stmt.bucketAt.get(sessionId, dimension, start)
  }

  function pickBucketFields(row) {
    if (!row) return null
    return {
      label: row.label,
      dimension: row.dimension,
      start: row.bucket_start,
      end: row.bucket_end,
      tz: row.tz,
      turnCount: row.turn_count,
      status: row.status,
      revision: row.revision,
      summary: row.summary,
      tags: safeJson(row.tag_counts, {}),
      detail: safeJson(row.payload, {}),
      generatedAt: row.generated_at,
    }
  }

  function pickTurnFields(row, withOriginal) {
    const base = {
      turnNo: row.turn_no,
      at: row.requested_at,
      status: row.status,
      summary: row.summary,
      tags: tagsOf(row),
      steps: row.step_count,
    }
    if (withOriginal) {
      base.user = row.user_text
      base.assistant = row.assistant_text
      base.images = imageList(row.images).map((image) => ({
        ...image,
        url: `/memory-rings/api/attachment/${encodeURIComponent(image.attachmentId)}`,
      }))
    }
    return base
  }

  /* ---------------- tools ---------------- */

  function toolContext(exec) {
    const agent = exec?.agent
    const sessionId = agent?.id ? String(agent.id) : null
    return { sessionId }
  }

  function memoryAllowed(sessionId) {
    if (!store) return { ok: false, reason: 'store-unavailable' }
    if (!cfg.retrievalEnabled()) return { ok: false, reason: 'retrieval-disabled' }
    if (!cfg.globalEnabled()) return { ok: false, reason: 'memory-disabled' }
    if (!sessionId) return { ok: false, reason: 'no-session' }
    const session = store.stmt.getSession.get(sessionId)
    if (session && !session.memory_enabled) return { ok: false, reason: 'session-disabled' }
    return { ok: true, sessionId }
  }

  /**
   * Resolve which sessions a read touches. `sessionId` wins; passing both is a
   * caller mistake we report instead of silently picking one.
   */
  function resolveToolTarget(args, currentSessionId) {
    if (args?.sessionId && args?.includeOtherSessions) {
      return {
        error: {
          ok: false,
          reason: 'conflicting-arguments',
          hint: 'Pass either sessionId or includeOtherSessions, never both.',
        },
      }
    }
    if (args?.sessionId) return { sessionId: String(args.sessionId), explicit: true }
    if (args?.includeOtherSessions) return { all: true }
    return { sessionId: currentSessionId, explicit: false }
  }

  /** One page of a list result; `hasMore` is decided by the page cursor. */
  function pageOf(items, page) {
    const total = items.length
    const lastPage = Math.max(1, Math.ceil(total / TOOL_PAGE_SIZE))
    const current = Math.min(Math.max(1, Math.floor(Number(page) || 1)), lastPage)
    const start = (current - 1) * TOOL_PAGE_SIZE
    return {
      rows: items.slice(start, start + TOOL_PAGE_SIZE),
      page: current,
      total,
      hasMore: start + TOOL_PAGE_SIZE < total,
    }
  }

  /** Human-readable session label for cross-session results. */
  function sessionLabel(sessionId) {
    return cachedTitle(sessionId) || fallbackTitle(sessionId) || null
  }

  const tools = [
    {
      name: 'memory_bucket_ymd',
      description:
        'Read the condensed summary of one year, month, or day. Use when the user refers to a past period ("上周三", "上个月", "10 月") and asks what was discussed or decided then. Returns the summary text only. Default scope is the current session; pass includeOtherSessions=true to read every session, or sessionId to read one specific session. Cross-session results are paged 20 per page: each entry carries sessionId and title, and the reply carries page, total and hasMore (pass page=2, 3, … to continue). Never pass both sessionId and includeOtherSessions.',
      parameters: {
        type: 'object',
        properties: {
          dimension: { type: 'string', enum: ['year', 'month', 'day'], description: 'Bucket granularity.' },
          value: {
            type: 'string',
            description: 'Period key in the same shape as the dimension: "2026" for year, "2026-11" for month, "2026-11-27" for day.',
          },
          sessionId: { type: 'string', description: 'Read exactly this session. Omit to read the current session.' },
          includeOtherSessions: { type: 'boolean', description: 'Read every session. Omit to read the current session only.' },
          page: { type: 'number', description: 'List results come 20 per page; pass 2, 3, … while hasMore is true.' },
        },
        required: ['dimension', 'value'],
        additionalProperties: false,
      },
      output: textOutput(),
      async execute(args, exec) {
        const { sessionId } = toolContext(exec)
        const gate = memoryAllowed(sessionId)
        if (!gate.ok) return { ok: false, reason: gate.reason }
        const target = resolveToolTarget(args, sessionId)
        if (target.error) return target.error
        const dimension = String(args?.dimension || 'day')
        const start = parseLabel(args?.value, dimension)
        if (start == null) return { ok: false, reason: 'invalid-value' }

        if (target.all) {
          const rows = allSessionsBuckets(dimension, start)
            .map((bucket) => ({
              sessionId: bucket.sessionId,
              ...(sessionLabel(bucket.sessionId) ? { title: sessionLabel(bucket.sessionId) } : {}),
              summary: bucket.summary,
            }))
            .sort((a, b) => String(a.title || a.sessionId).localeCompare(String(b.title || b.sessionId)))
          if (!rows.length) return { ok: false, reason: 'empty' }
          const slice = pageOf(rows, args?.page)
          return { ok: true, buckets: slice.rows, page: slice.page, total: slice.total, hasMore: slice.hasMore }
        }

        const row = bucketOf(target.sessionId, dimension, start)
        if (row) return { ok: true, summary: row.summary }
        // An explicit sessionId means the caller already chose the scope, so an
        // empty result is final; only the default scope suggests other sessions.
        if (target.explicit) return { ok: false, reason: 'empty' }
        const elsewhere = allSessionsBuckets(dimension, start).filter((bucket) => bucket.sessionId !== sessionId)
        return {
          ok: false,
          reason: 'empty',
          sessionOnly: true,
          hint: 'No bucket for that period in this session. Pass includeOtherSessions=true to search every session, or sessionId to read one specific session.',
          ...(elsewhere.length ? { otherSessionsWithData: elsewhere.length } : {}),
        }
      },
    },
    {
      name: 'memory_hour',
      description:
        'Read hourly memory summaries over a range of at most 24 hours. For several hours it returns one entry per hour (time + summary); with includeOtherSessions=true every entry also carries sessionId and title. For a single hour in one session it returns that hour\'s summary plus one row per turn: turnNo, the local time the user sent it, and the first 100 characters of the user input (truncated=true when cut). Cross-session single-hour returns summaries only. Lists are paged 20 per page and the reply carries page, total and hasMore (pass page=2, 3, … to continue). Times are local "yyyy-MM-dd HH:mm:ss" (hours use "yyyy-MM-dd HH"). Never pass both sessionId and includeOtherSessions.',
      parameters: {
        type: 'object',
        properties: {
          startHour: { type: 'string', description: 'First hour, "yyyy-MM-dd HH".' },
          endHour: { type: 'string', description: 'Last hour, inclusive, same format. Defaults to startHour.' },
          sessionId: { type: 'string', description: 'Read exactly this session. Omit to read the current session.' },
          includeOtherSessions: { type: 'boolean', description: 'Read every session. Omit to read the current session only.' },
          page: { type: 'number', description: 'List results come 20 per page; pass 2, 3, … while hasMore is true.' },
        },
        required: ['startHour'],
        additionalProperties: false,
      },
      output: textOutput(),
      async execute(args, exec) {
        const { sessionId } = toolContext(exec)
        const gate = memoryAllowed(sessionId)
        if (!gate.ok) return { ok: false, reason: gate.reason }
        const target = resolveToolTarget(args, sessionId)
        if (target.error) return target.error
        const from = parseLabel(args?.startHour, 'hour')
        const toRaw = args?.endHour ? parseLabel(args.endHour, 'hour') : from
        if (from == null || toRaw == null) return { ok: false, reason: 'invalid-range' }
        const to = Math.max(from, toRaw)
        if (to - from >= 24 * HOUR_MS) return { ok: false, reason: 'range-too-wide', limitHours: 24 }

        const rows = []
        if (target.all) {
          for (const session of store.stmt.listSessions.all(500)) {
            rows.push(...store.stmt.bucketsBetween.all(session.session_id, 'hour', from, to + HOUR_MS))
          }
        } else {
          rows.push(...store.stmt.bucketsBetween.all(target.sessionId, 'hour', from, to + HOUR_MS))
        }
        if (!rows.length) {
          if (target.all || target.explicit) return { ok: false, reason: 'empty' }
          let elsewhere = 0
          for (const session of store.stmt.listSessions.all(500)) {
            if (session.session_id === sessionId) continue
            elsewhere += store.stmt.bucketsBetween.all(session.session_id, 'hour', from, to + HOUR_MS).length
          }
          return {
            ok: false,
            reason: 'empty',
            sessionOnly: true,
            hint: 'No hourly bucket in this session for that range. Pass includeOtherSessions=true to search every session, or sessionId to read one specific session.',
            ...(elsewhere ? { otherSessionsWithData: elsewhere } : {}),
          }
        }

        const singleHour = to === from
        if (singleHour && !target.all) {
          const turns = store.stmt.turnsBetween.all(target.sessionId, from, from + HOUR_MS, 1000)
          const slice = pageOf(
            turns.map((row) => {
              const clipped = clipText(row.user_text, 100)
              return {
                turnNo: row.turn_no,
                time: fmtTime(row.requested_at),
                user: clipped.text,
                ...(clipped.cut ? { truncated: true } : {}),
              }
            }),
            args?.page,
          )
          return {
            ok: true,
            time: fmtHour(from),
            summary: rows[0].summary,
            turns: slice.rows,
            page: slice.page,
            total: slice.total,
            hasMore: slice.hasMore,
          }
        }

        const hours = rows
          .map((row) => ({
            time: fmtHour(row.bucket_start),
            summary: row.summary,
            ...(target.all
              ? {
                  sessionId: row.session_id,
                  ...(sessionLabel(row.session_id) ? { title: sessionLabel(row.session_id) } : {}),
                }
              : {}),
          }))
          .sort(
            (a, b) =>
              a.time.localeCompare(b.time) ||
              String(a.title || a.sessionId || '').localeCompare(String(b.title || b.sessionId || '')),
          )
        const slice = pageOf(hours, args?.page)
        return { ok: true, hours: slice.rows, page: slice.page, total: slice.total, hasMore: slice.hasMore }
      },
    },
    {
      name: 'memory_turn',
      description:
        'Read original turn records by turn number. Pass turnNos as an array (1–50 entries). A single number returns that turn\'s user input and assistant answer only; add includeSteps=true to also get status, summary, tags and every tool call/result with its own time. Several numbers always return just turnNo, time, user and assistant. Results come 20 per page (page, total, hasMore); missing numbers are reported in missing. sessionId reads another session; omit it to read the current one.',
      parameters: {
        type: 'object',
        properties: {
          turnNos: {
            type: 'array',
            items: { type: 'number' },
            description: 'Turn numbers to read, e.g. [3] or [3,7,20]. At most 50.',
          },
          sessionId: { type: 'string', description: 'Read exactly this session. Omit to read the current session.' },
          includeSteps: {
            type: 'boolean',
            description: 'Single turn only: include tool calls and results. Default false. Ignored when several turn numbers are passed.',
          },
          page: { type: 'number', description: 'Results come 20 per page; pass 2, 3, … while hasMore is true.' },
        },
        required: ['turnNos'],
        additionalProperties: false,
      },
      output: textOutput(),
      async execute(args, exec) {
        const { sessionId } = toolContext(exec)
        const gate = memoryAllowed(sessionId)
        if (!gate.ok) return { ok: false, reason: gate.reason }
        const targetSession = args?.sessionId ? String(args.sessionId) : sessionId

        const raw = Array.isArray(args?.turnNos) ? args.turnNos : []
        const wanted = [...new Set(raw.filter((value) => typeof value === 'number' && Number.isFinite(value)))].sort(
          (a, b) => a - b,
        )
        if (!wanted.length) {
          return { ok: false, reason: 'missing-criteria', hint: 'Pass turnNos: [3] or [3,7,20].' }
        }
        if (wanted.length > 50) return { ok: false, reason: 'too-many-turns', limit: 50 }

        const rows = []
        const missing = []
        for (const turnNo of wanted) {
          const row = store.stmt.turnByNo.get(targetSession, turnNo)
          if (row) rows.push(row)
          else missing.push(turnNo)
        }
        if (!rows.length) return { ok: false, reason: 'empty', ...(missing.length ? { missing } : {}) }

        if (wanted.length === 1) {
          const row = rows[0]
          const detail = args?.includeSteps
            ? fullTurn(row)
            : {
                turnNo: row.turn_no,
                time: fmtTime(row.requested_at),
                user: row.user_text,
                assistant: row.assistant_text,
              }
          return { ok: true, turn: detail, ...(missing.length ? { missing } : {}) }
        }

        const slice = pageOf(rows, args?.page)
        return {
          ok: true,
          turns: slice.rows.map((row) => ({
            turnNo: row.turn_no,
            time: fmtTime(row.requested_at),
            user: row.user_text,
            assistant: row.assistant_text,
          })),
          page: slice.page,
          total: slice.total,
          hasMore: slice.hasMore,
          ...(missing.length ? { missing } : {}),
        }
      },
    },
    {
      name: 'memory_now',
      description:
        'Return the current local time as one short line: 当前时间：yyyy-MM-dd HH:mm:ss 星期X. Call it before answering any relative-time request ("上个月", "三天前", "今天上午") and compute the query range from that line instead of guessing.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render(_args, value) {
          return [{ type: 'text', text: String(value) }]
        },
      },
      async execute() {
        return currentTimeLine()
      },
    },
  ]

  function withSteps(row, withOriginal) {
    const base = pickTurnFields(row, withOriginal)
    base.sessionId = row.session_id
    const steps = store.stmt.stepsOf.all(row.turn_pk)
    base.stepList = steps.map((step) => ({
      no: step.step_no,
      kind: step.kind,
      at: step.at,
      tool: step.tool_name,
      content: step.content,
      truncated: Boolean(step.truncated),
    }))
    return base
  }

  /** Everything we can return about one turn, with readable timestamps. */
  function fullTurn(row) {
    return {
      turnNo: row.turn_no,
      time: fmtTime(row.requested_at),
      status: row.status,
      summary: row.summary,
      tags: tagsOf(row),
      sessionId: row.session_id,
      user: row.user_text,
      assistant: row.assistant_text,
      images: imageList(row.images).map((image) => ({
        ...image,
        url: `/memory-rings/api/attachment/${encodeURIComponent(image.attachmentId)}`,
      })),
      steps: store.stmt.stepsOf.all(row.turn_pk).map((step) => ({
        no: step.step_no,
        kind: step.kind,
        time: fmtTime(step.at),
        tool: step.tool_name,
        content: step.content,
        truncated: Boolean(step.truncated),
      })),
    }
  }

  function allSessionsBuckets(dimension, start) {
    const sessions = store.stmt.listSessions.all(200)
    const out = []
    for (const session of sessions) {
      const row = bucketOf(session.session_id, dimension, start)
      if (row) out.push({ sessionId: session.session_id, ...pickBucketFields(row) })
    }
    return out
  }

  /** One line: 当前时间：2026-12-01 09:20:59 星期二 */
  function currentTimeLine() {
    const now = Date.now()
    const p = partsOf(now)
    let weekday = ''
    try {
      weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, weekday: 'long' }).format(new Date(now))
    } catch {
      weekday = ''
    }
    return `当前时间：${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}${weekday ? ` ${weekday}` : ''}`
  }

  function parseInstant(value) {
    const text = String(value || '').trim()
    const full = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/.exec(text)
    if (full) return zoned(+full[1], +full[2], +full[3], +full[4], +full[5], 0)
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (day) return zoned(+day[1], +day[2], +day[3], 0, 0, 0)
    const hour = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2})$/.exec(text)
    if (hour) return zoned(+hour[1], +hour[2], +hour[3], +hour[4], 0, 0)
    return null
  }

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  // Tell the model that the memory tools reach beyond the current session, so a
  // fresh session still searches history instead of answering "no records".
  ctx.effect(() => {
    const prompt = ctx.get?.('systemPrompt')
    if (!prompt || typeof prompt.section !== 'function') return () => {}
    return prompt.section({
      name: 'memory-rings',
      order: 88,
      text: [
        '对话记忆（Memory rings）：memory_bucket_ymd / memory_hour / memory_turn 可以回忆过去的对话，memory_now 返回一行当前时间。',
        '用户用相对时间说话（「上个月」「三天前」「今天上午」）时，先用 memory_now 取到当前时间，再据此推算查询区间，不要自己猜日期。',
        '三个检索工具默认只查当前会话。memory_bucket_ymd 与 memory_hour 可传 includeOtherSessions=true 查所有会话，也可传 sessionId 查指定会话；memory_turn 只能传 sessionId。',
        'sessionId 与 includeOtherSessions 不能同时传，同时传会返回 reason=conflicting-arguments，需要改成一个再重试。',
        '年月日只返回摘要；小时查询在单会话单小时时会额外给出每轮的用户输入（前 100 字）、时间和轮次号。',
        'memory_turn 用 turnNos 数组读取轮次：只传一个编号默认返回用户输入与模型输出，加 includeSteps=true 才附带工具调用与结果；传多个编号时永远只返回用户输入与模型输出。',
        '列表结果分页返回（page、total、hasMore），需要更多时把 page 加一继续取。',
        '回答时请写明内容来自哪个会话、大概什么时间；只讲检索到的事实。',
      ].join(''),
    })
  })

  /* ---------------- events ---------------- */

  ctx.on('session/event', (session, event) => {
    try {
      onSessionEvent(session, event)
    } catch (error) {
      ctx.logger?.warn?.(`[memory-rings] event handling failed: ${error?.message || error}`)
    }
  })

  ctx.on('session/created', (session) => {
    try {
      ensureSession(session)
    } catch {
      /* ignore */
    }
  })

  /* ---------------- maintenance timer ---------------- */

  ctx.effect(() => {
    const tick = () => {
      refreshAll().catch(() => {})
    }
    const timer = ctx.get?.('timer')
    if (timer && typeof timer.interval === 'function') {
      return timer.interval(tick, 5 * 60 * 1000)
    }
    const handle = setInterval(tick, 5 * 60 * 1000)
    return () => clearInterval(handle)
  })

  /* ---------------- HTTP surface for the browser half ---------------- */

  // The web server may mount after this plugin on a cold boot, so the route is
  // registered lazily and retried until the service exists.
  function registerApi() {
    const webServer = ctx.get?.('webServer')
    if (!webServer || typeof webServer.register !== 'function') return null
    return webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        const url = new URL(req.url || API_PREFIX, 'http://127.0.0.1')
        const route = url.pathname.slice(API_PREFIX.length) || '/'
        const method = req.method || 'GET'
        const body = method === 'POST' ? await readBody(req) : {}
        const send = (status, value) => {
          const text = JSON.stringify(value)
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(text)),
            'cache-control': 'no-store',
          })
          res.end(text)
          return undefined
        }
        try {
          if (!store) return send(503, { ok: false, reason: 'store-unavailable' })

          if (route === '/state' && method === 'GET') {
            return send(200, { ok: true, ...(await statePayload(url.searchParams.get('fresh') === '1')) })
          }
          if (route === '/usage' && method === 'GET') {
            return send(200, { ok: true, tokens: cfg.tokensSpentToday(), budget: cfg.dailyTokenBudget() })
          }
          if (route === '/repair' && method === 'POST') {
            const pendingRows = store.db
              .prepare(
                `SELECT session_id, turn_no FROM turn
                  WHERE (user_text IS NULL OR trim(user_text) = '' OR trim(user_text) = '［图片］')
                    AND (images IS NULL OR trim(images) IN ('', '[]'))
                  ORDER BY requested_at DESC LIMIT 200`,
              )
              .all()
            const before = pendingRows.length
            const probe = {}
            if (pendingRows.length) {
              const first = pendingRows[0]
              probe.sessionId = first.session_id
              probe.turnNo = first.turn_no
              try {
                const query = ctx.get?.('sessionQuery')
                if (!query || typeof query.readSession !== 'function') probe.error = 'no-session-query'
                else {
                  const snapshot = await query.readSession(first.session_id)
                  probe.events = (snapshot.events || []).length
                  const content = turnContentFromEvents(snapshot.events || [], first.turn_no)
                  probe.textLength = content.text.length
                  probe.imageCount = content.images.length
                }
              } catch (error) {
                probe.error = String(error?.message || error)
              }
            }
            await repairEmptyTurns(200)
            const after = store.db
              .prepare(
                `SELECT COUNT(*) AS n FROM turn
                  WHERE (user_text IS NULL OR trim(user_text) = '' OR trim(user_text) = '［图片］')
                    AND (images IS NULL OR trim(images) IN ('', '[]'))`,
              )
              .get().n
            return send(200, { ok: true, pendingBefore: before, pendingAfter: after, probe })
          }
          if (route.startsWith('/attachment/') && method === 'GET') {
            const attachmentId = decodeURIComponent(route.slice('/attachment/'.length))
            const attachments = ctx.get?.('attachments')
            if (!attachments || !attachmentId) return send(404, { ok: false, reason: 'attachment-unavailable' })
            const owner = store.db.prepare('SELECT images FROM turn WHERE images LIKE ? LIMIT 1').get(`%${attachmentId}%`)
            const ref = imageList(owner?.images).find((image) => image.attachmentId === attachmentId)
            if (!ref) return send(404, { ok: false, reason: 'not-found' })
            let hostPath = null
            try {
              hostPath = typeof attachments.imageHostPath === 'function' ? attachments.imageHostPath(ref) : null
            } catch {
              hostPath = null
            }
            if (!hostPath) return send(404, { ok: false, reason: 'not-local' })
            try {
              const { readFile } = await import('node:fs/promises')
              const data = await readFile(hostPath)
              res.writeHead(200, {
                'content-type': ref.mediaType || 'application/octet-stream',
                'content-length': String(data.length),
                'cache-control': 'private, max-age=3600',
              })
              res.end(data)
              return undefined
            } catch {
              return send(404, { ok: false, reason: 'read-failed' })
            }
          }
          if (route === '/buckets' && method === 'GET') {
            const sessionId = url.searchParams.get('sessionId') || ''
            const dimension = url.searchParams.get('dimension') || 'hour'
            const from = Number(url.searchParams.get('from') || Date.now() - HOUR_MS)
            const to = Number(url.searchParams.get('to') || Date.now())
            const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200)
            const cursor = url.searchParams.get('cursor')
            if (!sessionId) return send(400, { ok: false, reason: 'missing-session' })
            const tree = descendantIds(sessionId)
            const rows = []
            for (const id of tree) {
              rows.push(...store.stmt.bucketsBetween.all(id, dimension, from, to))
            }
            rows.sort((a, b) => b.bucket_start - a.bucket_start)
            const filtered = cursor ? rows.filter((row) => row.bucket_start < Number(cursor)) : rows
            const page = filtered.slice(0, limit).map((row) => ({
              ...pickBucketFields(row),
              sessionId: row.session_id,
            }))
            return send(200, {
              ok: true,
              rows: page,
              nextCursor: filtered.length > limit ? page[page.length - 1]?.start ?? null : null,
            })
          }
          if (route === '/turn' && method === 'GET') {
            const pk = Number(url.searchParams.get('pk') || 0)
            const sessionId = url.searchParams.get('sessionId') || ''
            const turnNo = Number(url.searchParams.get('turnNo') || 0)
            let row = pk ? store.stmt.turnByPk.get(pk) : undefined
            if (!row && sessionId && turnNo) row = store.stmt.turnByNo.get(sessionId, turnNo)
            if (!row) return send(404, { ok: false, reason: 'empty' })
            return send(200, { ok: true, turn: withSteps(row, true) })
          }
          if (route === '/session' && method === 'GET') {
            const sessionId = url.searchParams.get('id') || ''
            const row = store.stmt.getSession.get(sessionId)
            return send(200, {
              ok: Boolean(row),
              session: row ? { sessionId: row.session_id, memoryEnabled: Boolean(row.memory_enabled) } : null,
            })
          }
          if (route === '/session/delete' && method === 'POST') {
            const sessionId = String(body.sessionId || '')
            if (!sessionId) return send(400, { ok: false, reason: 'missing-session' })
            const counts = deleteSessionData(sessionId)
            return send(200, { ok: true, sessionId, ...counts })
          }
          if (route === '/session' && method === 'POST') {
            const sessionId = String(body.sessionId || '')
            if (!sessionId) return send(400, { ok: false, reason: 'missing-session' })
            store.stmt.setSessionMemory.run(body.enabled ? 1 : 0, sessionId)
            if (body.enabled) void refreshSession(sessionId)
            return send(200, { ok: true, session: store.stmt.getSession.get(sessionId) })
          }
          if (route === '/config' && method === 'POST') {
            if (typeof body.key === 'string') cfg.set(body.key, body.value)
            return send(200, { ok: true, config: cfg.all() })
          }
          if (route === '/models' && method === 'GET') {
            return send(200, await modelCatalog())
          }
          if (route === '/refresh' && method === 'POST') {
            const force = Boolean(body.force)
            if (body.sessionId) await refreshSession(String(body.sessionId), force)
            else await refreshAll(force)
            return send(200, { ok: true })
          }
          if (route === '/backfill' && method === 'POST') {
            if (!backfillState.running) {
              void runBackfill({ sessionId: body.sessionId, limit: body.limit }).catch((error) => {
                ctx.logger?.warn?.(`[memory-rings] backfill failed: ${error?.message || error}`)
              })
            }
            return send(200, { ok: true, state: backfillState })
          }
          if (route === '/backfill' && method === 'GET') {
            return send(200, { ok: true, state: backfillState })
          }
          if (route === '/search' && method === 'GET') {
            const query = (url.searchParams.get('q') || '').trim()
            const sessionId = url.searchParams.get('sessionId') || null
            if (!query) return send(200, { ok: true, turns: [] })
            const rows = store.stmt.searchTurns.all(query, sessionId, sessionId, 30)
            return send(200, {
              ok: true,
              turns: rows.map((row) => ({ turnPk: row.turn_pk, sessionId: row.session_id, ...pickTurnFields(row, false) })),
            })
          }
          return send(404, { ok: false, reason: 'not-found' })
        } catch (error) {
          return send(500, { ok: false, reason: 'error', message: String(error?.message || error) })
        }
      },
    })
  }

  ctx.effect(() => {
    let disposeRoute = registerApi()
    let handle = null
    const poll = () => {
      if (disposeRoute) return
      const next = registerApi()
      if (!next) return
      disposeRoute = next
      if (handle) {
        clearInterval(handle)
        handle = null
      }
    }
    if (!disposeRoute) handle = setInterval(poll, 400)
    return () => {
      if (handle) clearInterval(handle)
      try {
        disposeRoute?.()
      } catch {
        /* ignore */
      }
    }
  })

  function descendantIds(sessionId) {
    const ids = [sessionId]
    let frontier = [sessionId]
    for (let depth = 0; depth < 6 && frontier.length; depth += 1) {
      const next = []
      for (const parent of frontier) {
        const rows = store.db.prepare(`SELECT session_id FROM session WHERE parent_session_id = ?`).all(parent)
        for (const row of rows) {
          if (!ids.includes(row.session_id)) {
            ids.push(row.session_id)
            next.push(row.session_id)
          }
        }
      }
      frontier = next
    }
    return ids
  }

  let modelCatalogCache = { at: 0, value: { ok: true, providers: [] } }

  async function modelCatalog() {
    if (Date.now() - modelCatalogCache.at < 60_000) return modelCatalogCache.value
    const llm = ctx.get?.('llm')
    const providers = []
    if (llm && typeof llm.listProviders === 'function') {
      let routes = []
      try {
        routes = llm.listProviders() || []
      } catch {
        routes = []
      }
      for (const route of routes) {
        let models = []
        try {
          models = (await llm.listModels(route.id)) || []
        } catch {
          models = []
        }
        providers.push({
          id: String(route.id),
          name: route.name || String(route.id),
          models: models.map((model) => ({ id: String(model.id), name: model.name || String(model.id) })),
        })
      }
    }
    const value = { ok: true, providers }
    modelCatalogCache = { at: Date.now(), value }
    return value
  }

  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((resolve) => {
        const handle = setTimeout(() => resolve(null), ms)
        if (typeof handle?.unref === 'function') handle.unref()
      }),
    ])
  }

  function cachedTitle(sessionId) {
    try {
      return store.stmt.getTitleCache.get(sessionId)?.title || null
    } catch {
      return null
    }
  }

  async function warmTitles(sessionIds) {
    const query = ctx.get?.('sessionQuery')
    if (!query || typeof query.readTitleSnapshots !== 'function' || !sessionIds.length) return
    try {
      const results = await query.readTitleSnapshots(sessionIds.slice(0, 80))
      for (const result of results || []) {
        if (result?.status !== 'fulfilled') continue
        const title = result.value?.title?.title
        if (typeof title !== 'string' || !title.trim()) continue
        const id = String(result.sessionId)
        try {
          store.stmt.putTitleCache.run(id, title.trim(), Date.now())
        } catch {
          /* cache only */
        }
        try {
          store.stmt.setTitle.run(title.trim(), id)
        } catch {
          /* session row may not exist yet */
        }
      }
    } catch {
      /* titles are best-effort */
    }
  }

  function fallbackTitle(sessionId) {
    try {
      const row = store.stmt.firstTurn.get(sessionId)
      const text = String(row?.user_text || '').replace(/\s+/g, ' ').trim()
      return text ? text.slice(0, 24) : ''
    } catch {
      return ''
    }
  }

  // DSH's corpus listing costs seconds on a cold cache, so it is refreshed in
  // the background and never awaited by a page request.
  let extrasState = { at: 0, rows: [] }
  let extrasWarming = false

  async function refreshExtras() {
    if (extrasWarming || !store) return
    extrasWarming = true
    try {
      const query = ctx.get?.('sessionQuery')
      if (!query || typeof query.listSessions !== 'function') return
      const all = await query.listSessions()
      const known = new Set(store.stmt.listSessions.all(200).map((row) => row.session_id))
      extrasState = {
        at: Date.now(),
        rows: (all || [])
          .filter((record) => record?.header?.id && !known.has(String(record.header.id)))
          .slice(0, 200)
          .map((record) => ({
            sessionId: String(record.header.id),
            cwd: record.header.cwd || null,
            parentSessionId: record.header.parentSession ? String(record.header.parentSession) : null,
            memoryEnabled: true,
            lastActiveAt: record.header.createdAt || 0,
            turnCount: 0,
            hasRecords: false,
          })),
      }
      void warmTitles(extrasState.rows.map((row) => row.sessionId))
    } catch {
      /* keep the previous listing */
    } finally {
      extrasWarming = false
    }
  }

  async function statePayload(fresh = false) {
    const rows = store.stmt.listSessions.all(200)
    if (fresh) {
      await withTimeout(refreshExtras(), 4000)
    } else if (Date.now() - extrasState.at > 60_000) {
      void refreshExtras()
    }
    const extras = extrasState.rows.map((row) => ({ ...row }))

    const wanted = rows.map((row) => row.session_id)
    const missing = wanted.filter((id) => !cachedTitle(id))
    if (missing.length) {
      // Bounded wait so the page paints fast; the rest warms in the background.
      await withTimeout(warmTitles(missing), 700)
      if (missing.some((id) => !cachedTitle(id))) void warmTitles(missing.filter((id) => !cachedTitle(id)))
    }

    // A recently active session may have regenerated its title; refresh quietly.
    const recent = Date.now() - 10 * 60 * 1000
    const stale = rows
      .filter((row) => row.last_active_at >= recent && cachedTitle(row.session_id))
      .map((row) => row.session_id)
      .slice(0, 10)
    if (stale.length) void warmTitles(stale)

    const sessions = rows.map((row) => {
      const cooked = cachedTitle(row.session_id)
      const fallback = row.title || cooked ? null : fallbackTitle(row.session_id)
      const resolved = cooked || row.title || fallback || null
      return {
        sessionId: row.session_id,
        title: resolved,
        titleSource: cooked ? 'dsh' : row.title ? 'cache' : fallback ? 'first-turn' : null,
        cwd: row.cwd,
        parentSessionId: row.parent_session_id,
        memoryEnabled: Boolean(row.memory_enabled),
        lastActiveAt: row.last_active_at,
        turnCount: row.turn_count,
        hasRecords: true,
        children: [],
      }
    })

    for (const extra of extras) {
      extra.title = cachedTitle(extra.sessionId)
      extra.titleSource = extra.title ? 'dsh' : null
      extra.children = []
    }

    const merged = [...sessions, ...extras].sort((a, b) => b.lastActiveAt - a.lastActiveAt)

    // Group the same way the main sidebar does: workspace → root session →
    // sub-agent sessions.
    const nodes = new Map(merged.map((node) => [node.sessionId, node]))
    let registry = []
    try {
      const workspaces = ctx.get?.('workspaceRegistry')
      if (workspaces && typeof workspaces.list === 'function') registry = workspaces.list()
    } catch {
      registry = []
    }

    // Sub-agent sessions are not listed inside workspaces, so each workspace
    // expands through parent→child links and absorbs its descendants.
    const childrenOf = new Map()
    for (const node of merged) {
      if (!node.parentSessionId) continue
      const list = childrenOf.get(node.parentSessionId) || []
      list.push(node.sessionId)
      childrenOf.set(node.parentSessionId, list)
    }

    const claimed = new Set()
    const groups = []
    for (const workspace of registry) {
      let ids = []
      try {
        ids = Array.from(workspace.sessionIds || []).map((id) => String(id))
      } catch {
        ids = []
      }
      const members = ids.filter((id) => nodes.has(id) && !claimed.has(id))
      if (!members.length) continue

      const set = new Set(members)
      const queue = [...members]
      while (queue.length) {
        const current = queue.shift()
        for (const child of childrenOf.get(current) || []) {
          if (set.has(child)) continue
          set.add(child)
          queue.push(child)
        }
      }
      for (const id of set) claimed.add(id)

      const list = [...set].map((id) => nodes.get(id)).filter(Boolean)
      groups.push({
        id: String(workspace.id),
        title: workspace.title || workspace.path || String(workspace.id),
        path: workspace.path || null,
        sessions: treeOf(list),
      })
    }

    const loose = merged.filter((node) => !claimed.has(node.sessionId))

    return {
      config: cfg.all(),
      workspaces: groups,
      loose: treeOf(loose),
      sessions: merged,
      store: { file: dbFile, tokenizer: store.tokenizer },
      today: { tokens: cfg.tokensSpentToday() },
      diag: { modelError: readModelError() },
    }
  }

  /** Nest sub-agent sessions under their parent, newest first. */
  function treeOf(list) {
    const copies = new Map(list.map((node) => [node.sessionId, { ...node, children: [] }]))
    const roots = []
    for (const node of copies.values()) {
      const parent = node.parentSessionId ? copies.get(node.parentSessionId) : null
      if (parent) parent.children.push(node)
      else roots.push(node)
    }
    const sortNodes = (arr) => {
      arr.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      for (const node of arr) sortNodes(node.children)
    }
    sortNodes(roots)
    return roots
  }

  /** Remove every memory row that belongs to one session. */
  function deleteSessionData(sessionId) {
    const counts = { turns: 0, steps: 0, tags: 0, buckets: 0, titles: 0 }
    const turnPks = store.db.prepare(`SELECT turn_pk FROM turn WHERE session_id = ?`).all(sessionId).map((row) => row.turn_pk)
    const delStep = store.db.prepare(`DELETE FROM step WHERE turn_pk = ?`)
    const delTag = store.db.prepare(`DELETE FROM tag WHERE turn_pk = ?`)
    const delTurn = store.db.prepare(`DELETE FROM turn WHERE session_id = ?`)
    const delBucket = store.db.prepare(`DELETE FROM bucket WHERE session_id = ?`)
    const delTitle = store.db.prepare(`DELETE FROM title_cache WHERE session_id = ?`)
    const delSession = store.db.prepare(`DELETE FROM session WHERE session_id = ?`)
    store.tx(() => {
      counts.turns = turnPks.length
      for (const pk of turnPks) {
        counts.steps += Number(delStep.run(pk).changes || 0)
        counts.tags += Number(delTag.run(pk).changes || 0)
      }
      delTurn.run(sessionId)
      counts.buckets = Number(delBucket.run(sessionId).changes || 0)
      counts.titles = Number(delTitle.run(sessionId).changes || 0)
      delSession.run(sessionId)
    })
    return counts
  }

  ctx.effect(() => () => {
    disposed = true
    try {
      store?.db.close()
    } catch {
      /* ignore */
    }
  })
}

/* ------------------------------------------------------------------ *
 * Config stored in the plugin's own meta table (no profile restarts).
 * ------------------------------------------------------------------ */

function createSettings() {
  const defaults = {
    'memory.enabled': true,
    'memory.newSessionDefault': true,
    'rollup.enabled': true,
    'rollup.upgradeCap': 10,
    'retrieval.enabled': true,
    'llm.enabled': true,
    'summary.reasoningEffort': 'off',
    'summary.maxTokens': 3000,
    'model.provider': 'deepseek-account',
    'model.model': 'deepseek-flash',
    'budget.dailyTokens': 200000,
    'retentionDays': 0,
  }
  const cache = new Map()
  let store = null

  function get(key) {
    if (cache.has(key)) return cache.get(key)
    return defaults[key]
  }

  /**
   * The budget is per local day. A running host never restarts at midnight, so
   * every read has to roll the counter over itself instead of trusting the
   * value loaded at bind time.
   */
  function ensureBudgetDay() {
    const today = labelOf(Date.now(), 'day')
    if (cache.get('budget.day') === today) return today
    cache.set('budget.day', today)
    cache.set('budget.today', 0)
    try {
      store?.stmt.setMeta.run('budget.today', JSON.stringify({ day: today, spent: 0 }))
    } catch {
      /* keep the in-memory reset */
    }
    return today
  }

  return {
    bind(next) {
      store = next
      for (const key of Object.keys(defaults)) {
        const row = store.stmt.getMeta.get(`cfg.${key}`)
        if (row) cache.set(key, safeJson(row.v, row.v))
      }
      const spent = store.stmt.getMeta.get('budget.today')
      const today = labelOf(Date.now(), 'day')
      const stored = safeJson(spent?.v, null)
      cache.set('budget.day', today)
      if (stored && stored.day === today) cache.set('budget.today', stored.spent ?? 0)
      else cache.set('budget.today', 0)
    },
    all() {
      const out = {}
      for (const [key, fallback] of Object.entries(defaults)) out[key] = get(key) ?? fallback
      return out
    },
    get,
    set(key, value) {
      cache.set(key, value)
      try {
        store?.stmt.setMeta.run(`cfg.${key}`, JSON.stringify(value))
      } catch {
        /* setting stays in memory */
      }
    },
    globalEnabled: () => get('memory.enabled') !== false,
    newSessionDefault: () => get('memory.newSessionDefault') !== false,
    rollupEnabled: () => get('rollup.enabled') !== false && get('memory.enabled') !== false,
    upgradeCap() {
      const value = Number(get('rollup.upgradeCap') ?? 10)
      if (!Number.isFinite(value)) return 10
      if (value <= 0) return 0 // 0 means "no cap"
      return Math.min(200, Math.round(value))
    },
    retrievalEnabled: () => get('retrieval.enabled') !== false,
    llmEnabled: () => get('llm.enabled') !== false,
    /** Reasoning level for summary calls; "off" means no thinking at all. */
    summaryEffort: () => String(get('summary.reasoningEffort') || 'off'),
    /** One global ceiling for the output of any summary call. */
    summaryMaxTokens() {
      const value = Number(get('summary.maxTokens') ?? 3000)
      if (!Number.isFinite(value)) return 3000
      return Math.max(100, Math.min(32000, Math.round(value)))
    },
    modelProvider: () => String(get('model.provider') || 'deepseek-account'),
    modelName: () => String(get('model.model') || 'deepseek-flash'),
    dailyTokenBudget: () => Number(get('budget.dailyTokens') ?? 200000),
    tokensSpentToday() {
      ensureBudgetDay()
      return Number(cache.get('budget.today') ?? 0)
    },
    setTokensSpentToday(value) {
      const day = ensureBudgetDay()
      cache.set('budget.today', value)
      try {
        store?.stmt.setMeta.run('budget.today', JSON.stringify({ day, spent: value }))
      } catch {
        /* ignore */
      }
    },
    retentionDays: () => Number(get('retentionDays') ?? 0),
  }
}

function textOutput() {
  return {
    schema: { type: 'object' },
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
    },
  }
}

