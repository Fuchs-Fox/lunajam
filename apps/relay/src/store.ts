import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  normalizeIsrc,
  normalizePlatformIds,
  type CanonicalTrackInput,
  type PlatformKey,
  type PlatformTrackIds,
} from '@everything-jam/protocol'

export interface StoredTrack {
  canonicalKey: string
  isrc?: string
  title: string
  artist: string
  album?: string
  durationMs: number
  coverUrl?: string
  previewUrl?: string
  ids: PlatformTrackIds
  mediaOffsetMs?: number
  updatedAt: number
}

interface TrackRow {
  canonical_key: string
  isrc: string | null
  title: string
  artist: string
  album: string | null
  duration_ms: number
  cover_url: string | null
  preview_url: string | null
  ids_json: string
  media_offset_ms: number
  updated_at: number
}

const PLATFORM_KEYS: readonly PlatformKey[] = [
  'tidal',
  'spotify',
  'youtube',
  'soundcloud',
  'appleMusic',
  'deezer',
]

const MAX_META_KEY_POINTS = 120
const MAX_TRACK_AGE_MS = 30 * 86_400_000

export function foldText(raw: string): string {
  return Array.from(raw.normalize('NFKD'))
    .filter((ch) => !/\p{M}/u.test(ch))
    .join('')
    .replace(/[^\p{L}\p{N}|]/gu, '')
    .toLowerCase()
}

function rowToStored(row: TrackRow): StoredTrack {
  let ids: PlatformTrackIds
  try {
    ids = normalizePlatformIds(JSON.parse(row.ids_json))
  } catch {
    ids = {}
  }
  return {
    canonicalKey: row.canonical_key,
    ...(row.isrc ? { isrc: row.isrc } : {}),
    title: row.title,
    artist: row.artist,
    ...(row.album ? { album: row.album } : {}),
    durationMs: row.duration_ms,
    ...(row.cover_url ? { coverUrl: row.cover_url } : {}),
    ...(row.preview_url ? { previewUrl: row.preview_url } : {}),
    ids,
    ...(row.media_offset_ms !== 0 ? { mediaOffsetMs: row.media_offset_ms } : {}),
    updatedAt: row.updated_at,
  }
}

function buildMetaKey(artist: string, title: string): string | null {
  const norm = Array.from(`${foldText(artist)}|${foldText(title)}`).slice(0, MAX_META_KEY_POINTS).join('')
  return norm && norm !== '|' ? `meta:${norm}` : null
}

export class TrackStore {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS track_mappings (
        canonical_key TEXT PRIMARY KEY,
        isrc TEXT,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT,
        duration_ms INTEGER NOT NULL,
        cover_url TEXT,
        preview_url TEXT,
        ids_json TEXT NOT NULL,
        media_offset_ms INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tracks_isrc ON track_mappings(isrc);
      CREATE TABLE IF NOT EXISTS platform_links (
        platform TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        canonical_key TEXT NOT NULL,
        PRIMARY KEY (platform, platform_id)
      );
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
  }

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  findByIsrc(rawIsrc: string): StoredTrack | null {
    const isrc = normalizeIsrc(rawIsrc)
    if (!isrc) return null
    const row = this
      .stmt('SELECT * FROM track_mappings WHERE isrc = ? LIMIT 1')
      .get(isrc) as TrackRow | undefined
    return row ? rowToStored(row) : null
  }

  findByPlatformId(platform: PlatformKey, platformId: string): StoredTrack | null {
    const link = this
      .stmt('SELECT canonical_key FROM platform_links WHERE platform = ? AND platform_id = ?')
      .get(platform, platformId) as { canonical_key: string } | undefined
    if (!link) return null
    const row = this
      .stmt('SELECT * FROM track_mappings WHERE canonical_key = ?')
      .get(link.canonical_key) as TrackRow | undefined
    return row ? rowToStored(row) : null
  }

  findExisting(track: Pick<CanonicalTrackInput, 'isrc' | 'ids' | 'artist' | 'title'>): StoredTrack | null {
    if (track.isrc) {
      const hit = this.findByIsrc(track.isrc)
      if (hit) return hit
    }
    for (const key of PLATFORM_KEYS) {
      const id = track.ids[key]
      if (!id) continue
      const hit = this.findByPlatformId(key, id)
      if (hit) return hit
    }
    const metaKey = buildMetaKey(track.artist, track.title)
    if (!metaKey) return null
    const metaRow = this
      .stmt('SELECT * FROM track_mappings WHERE canonical_key = ? LIMIT 1')
      .get(metaKey) as TrackRow | undefined
    return metaRow ? rowToStored(metaRow) : null
  }

  upsertTrack(input: CanonicalTrackInput): StoredTrack {
    const isrc = normalizeIsrc(input.isrc)
    const ids = normalizePlatformIds(input.ids)
    const existing = this.findExisting({ isrc, ids, artist: input.artist, title: input.title })

    let canonicalKey = existing?.canonicalKey ?? ''
    if (!canonicalKey) {
      if (isrc) {
        canonicalKey = `isrc:${isrc}`
      } else {
        const firstKey = PLATFORM_KEYS.find((k) => Boolean(ids[k]))
        canonicalKey = firstKey ? `${firstKey}:${ids[firstKey]}` : (buildMetaKey(input.artist, input.title) ?? '')
      }
    }

    const mergedIds: PlatformTrackIds = { ...(existing?.ids ?? {}), ...ids }
    const merged: StoredTrack = {
      canonicalKey,
      ...(isrc ?? existing?.isrc ? { isrc: isrc ?? existing?.isrc } : {}),
      title: input.title || existing?.title || 'Unknown Track',
      artist: input.artist || existing?.artist || 'Unknown Artist',
      ...(input.album ?? existing?.album ? { album: input.album ?? existing?.album } : {}),
      durationMs: input.durationMs > 0 ? input.durationMs : (existing?.durationMs ?? 0),
      ...(input.coverUrl ?? existing?.coverUrl ? { coverUrl: input.coverUrl ?? existing?.coverUrl } : {}),
      ...(input.previewUrl ?? existing?.previewUrl
        ? { previewUrl: input.previewUrl ?? existing?.previewUrl }
        : {}),
      ids: mergedIds,
      ...(input.mediaOffsetMs !== undefined || existing?.mediaOffsetMs !== undefined
        ? { mediaOffsetMs: input.mediaOffsetMs ?? existing?.mediaOffsetMs }
        : {}),
      updatedAt: Date.now(),
    }

    if (!merged.canonicalKey) return merged

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this
        .stmt(
          `INSERT INTO track_mappings
            (canonical_key, isrc, title, artist, album, duration_ms, cover_url, preview_url, ids_json, media_offset_ms, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(canonical_key) DO UPDATE SET
            isrc = COALESCE(excluded.isrc, track_mappings.isrc),
            title = excluded.title,
            artist = excluded.artist,
            album = COALESCE(excluded.album, track_mappings.album),
            duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE track_mappings.duration_ms END,
            cover_url = COALESCE(excluded.cover_url, track_mappings.cover_url),
            preview_url = COALESCE(excluded.preview_url, track_mappings.preview_url),
            ids_json = excluded.ids_json,
            media_offset_ms = excluded.media_offset_ms,
            updated_at = excluded.updated_at`,
        )
        .run(
          merged.canonicalKey,
          merged.isrc ?? null,
          merged.title,
          merged.artist,
          merged.album ?? null,
          merged.durationMs,
          merged.coverUrl ?? null,
          merged.previewUrl ?? null,
          JSON.stringify(merged.ids),
          merged.mediaOffsetMs ?? 0,
          merged.updatedAt,
        )

      const linkStmt = this.stmt(
        `INSERT INTO platform_links (platform, platform_id, canonical_key)
         VALUES (?, ?, ?)
         ON CONFLICT(platform, platform_id) DO UPDATE SET canonical_key = excluded.canonical_key`,
      )
      for (const key of PLATFORM_KEYS) {
        const val = merged.ids[key]
        if (val) linkStmt.run(key, val, merged.canonicalKey)
      }

      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return merged
  }

  prune(now = Date.now()): void {
    this.stmt('DELETE FROM track_mappings WHERE updated_at < ?').run(now - MAX_TRACK_AGE_MS)
    this
      .stmt('DELETE FROM platform_links WHERE canonical_key NOT IN (SELECT canonical_key FROM track_mappings)')
      .run()
  }

  saveRoom(code: string, data: string, now = Date.now()): void {
    this
      .stmt(
        'INSERT INTO rooms (code, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      )
      .run(code, data, now)
  }

  deleteRoom(code: string): void {
    this.stmt('DELETE FROM rooms WHERE code = ?').run(code)
  }

  loadRooms(): Array<{ code: string; data: string }> {
    return this.stmt('SELECT code, data FROM rooms').all().map((row) => {
      const { code, data } = row as { code: string; data: string }
      return { code, data }
    })
  }

  getMeta(key: string): string | null {
    const row = this.stmt('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  setMeta(key: string, value: string): void {
    this.stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      key,
      value,
    )
  }

  close(): void {
    this.db.close()
  }
}
