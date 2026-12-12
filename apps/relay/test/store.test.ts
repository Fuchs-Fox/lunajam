import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { StatementSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalTrackInput } from '@everything-jam/protocol'
import { foldText, TrackStore, type StoredTrack } from '../src/store.js'

const song = (title: string, artist: string, extra: Partial<CanonicalTrackInput> = {}): CanonicalTrackInput => ({
  uid: 'tr_1',
  title,
  artist,
  durationMs: 0,
  ids: {},
  ...extra,
})

const legacyMetaKey = (artist: string, title: string) =>
  `meta:${`${artist}|${title}`
    .toLowerCase()
    .replace(/[^a-z0-9|]/g, '')
    .slice(0, 120)}`

interface RawDb {
  prepare(sql: string): StatementSync & { get(...args: unknown[]): unknown; run(...args: unknown[]): unknown }
  exec(sql: string): void
}

const rawDb = (store: TrackStore) => (store as unknown as { db: RawDb }).db

describe('@everything-jam/relay track store', () => {
  const stores: TrackStore[] = []
  const dirs: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const store of stores.splice(0)) store.close()
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  const open = (dbPath = ':memory:') => {
    const store = new TrackStore(dbPath)
    stores.push(store)
    return store
  }

  it('keeps the old-style key for ASCII titles so existing rows stay reachable', () => {
    const store = open()
    const samples: Array<[string, string]> = [
      ['Night Drive', 'Subzero'],
      ['Harder, Better, Faster, Stronger!', 'Daft Punk'],
      ['AC/DC (Remastered) 2011', 'Back In Black'],
      ["Don't Stop Me Now", 'Queen'],
      ['x'.repeat(200), 'Long Title Artist'],
    ]
    for (const [title, artist] of samples) {
      expect(store.upsertTrack(song(title, artist)).canonicalKey).toBe(legacyMetaKey(artist, title))
    }

    rawDb(store)
      .prepare(
        `INSERT INTO track_mappings
          (canonical_key, isrc, title, artist, duration_ms, ids_json, media_offset_ms, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        legacyMetaKey('Metallica', 'Ride The Lightning'),
        null,
        'Ride The Lightning',
        'Metallica',
        210_000,
        '{}',
        0,
        Date.now(),
      )
    expect(store.findExisting({ artist: 'METALLICA', title: 'ride the lightning!', ids: {} })).toMatchObject({
      canonicalKey: 'meta:metallica|ridethelightning',
      durationMs: 210_000,
    })
  })

  it('separates non-Latin titles that used to collapse onto one shared key', () => {
    const store = open()
    expect(legacyMetaKey('Кино', 'Пачка сигарет')).toBe(legacyMetaKey('Кино', 'Группа крови'))

    const catalogue: Array<[string, string]> = [
      ['Кино', 'Пачка сигарет'],
      ['Кино', 'Группа крови'],
      ['ヨルシカ', 'ただ君に晴れ'],
      ['ヨルシカ', '花に亡霊'],
      ['أم كلثوم', 'الأطلال'],
      ['أم كلثوم', 'إنت عمري'],
    ]
    const rows = new Map<string, StoredTrack>()
    for (const [artist, title] of catalogue) {
      rows.set(title, store.upsertTrack(song(title, artist)))
    }

    expect(new Set([...rows.values()].map((row) => row.canonicalKey)).size).toBe(rows.size)
    for (const [artist, title] of catalogue) {
      expect(store.findExisting({ artist, title, ids: {} })).toMatchObject({
        canonicalKey: rows.get(title)?.canonicalKey,
        title,
      })
    }
  })

  it('folds accents and case so accented lookups find unaccented rows', () => {
    const store = open()
    store.upsertTrack(song('Halo', 'Beyonce'))
    store.upsertTrack(song("Beggin'", 'Måneskin'))

    expect(store.findExisting({ artist: 'Beyoncé', title: 'HALO', ids: {} })).toMatchObject({ artist: 'Beyonce' })
    expect(store.findExisting({ artist: 'MANESKIN', title: 'Beggin', ids: {} })).toMatchObject({
      artist: 'Måneskin',
    })
  })

  it('returns no meta key for punctuation-only titles and skips persisting them', () => {
    const store = open()
    const skipped = store.upsertTrack(song('♪♪', '!!!'))
    expect(skipped).toEqual({
      canonicalKey: '',
      title: '♪♪',
      artist: '!!!',
      durationMs: 0,
      ids: {},
      updatedAt: expect.any(Number),
    })
    store.upsertTrack(song('♫', '???'))
    expect(rawDb(store).prepare('SELECT COUNT(*) AS total FROM track_mappings').get()).toEqual({ total: 0 })
    expect(store.findExisting({ artist: '!!!', title: '♪♪', ids: {} })).toBeNull()
    expect(store.findExisting({ artist: '???', title: '♫', ids: {} })).toBeNull()

    const keyed = store.upsertTrack(song('♪♪', '!!!', { isrc: 'USRC17607839' }))
    expect(keyed.canonicalKey).toBe('isrc:USRC17607839')
    expect(store.findByIsrc('USRC17607839')).toMatchObject({ title: '♪♪' })
  })

  it('caps keys at 120 code points without splitting a surrogate pair', () => {
    const store = open()
    const gothicA = '\u{10330}'
    const key = store.upsertTrack(song(`${'a'.repeat(117)}${gothicA}b`, 'x')).canonicalKey
    expect(key).toBe(`meta:x|${'a'.repeat(117)}${gothicA}`)
    expect(Array.from(key)).toHaveLength('meta:'.length + 120)
    expect(key).not.toMatch(/\p{Surrogate}/u)

    const asciiLong = store.upsertTrack(song('a'.repeat(125), 'x')).canonicalKey
    expect(asciiLong).toBe(legacyMetaKey('x', 'a'.repeat(125)))
    expect(Array.from(asciiLong)).toHaveLength('meta:'.length + 120)
  })

  it('folds text to lowercase letters and digits', () => {
    expect(foldText('  Héllo, Wörld! 42 ')).toBe('helloworld42')
    expect(foldText('日本語')).toBe('日本語')
    expect(foldText('a|b')).toBe('a|b')
    expect(foldText('♪')).toBe('')
  })

  it('prunes rows not updated for 30 days together with their platform links', () => {
    const store = open()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 31 * 86_400_000)
    store.upsertTrack(
      song('Old Song', 'Old Artist', { isrc: 'USRC17607839', ids: { tidal: '111', spotify: 'aaa' } }),
    )
    clock.mockReturnValue(now - 30 * 86_400_000)
    store.upsertTrack(song('Edge Song', 'Edge Artist', { ids: { tidal: '222' } }))
    clock.mockRestore()
    store.upsertTrack(song('Fresh Song', 'Fresh Artist', { ids: { tidal: '333' } }))
    rawDb(store)
      .prepare(`INSERT INTO platform_links (platform, platform_id, canonical_key) VALUES ('deezer', '999', 'meta:ghost')`)
      .run()

    store.prune(now)

    expect(store.findByIsrc('USRC17607839')).toBeNull()
    expect(store.findByPlatformId('tidal', '111')).toBeNull()
    expect(store.findByPlatformId('spotify', 'aaa')).toBeNull()
    expect(store.findByPlatformId('tidal', '222')).toMatchObject({ title: 'Edge Song' })
    expect(store.findByPlatformId('tidal', '333')).toMatchObject({ title: 'Fresh Song' })
    expect(
      rawDb(store)
        .prepare(`SELECT COUNT(*) AS total FROM platform_links WHERE platform_id IN ('111', 'aaa', '999')`)
        .get(),
    ).toEqual({ total: 0 })
  })

  it('rolls back the upsert transaction when a statement fails and stays usable', () => {
    const store = open()
    const db = rawDb(store)
    const broken = song('Broken', 'Artist', { isrc: 'USRC17607839', ids: { tidal: '444' } })
    db.exec(`CREATE TRIGGER fail_links BEFORE INSERT ON platform_links BEGIN SELECT RAISE(ABORT, 'links broken'); END`)

    expect(() => store.upsertTrack(broken)).toThrow('links broken')
    expect(store.findByIsrc('USRC17607839')).toBeNull()
    expect(store.findByPlatformId('tidal', '444')).toBeNull()
    expect(rawDb(store).prepare('SELECT COUNT(*) AS total FROM track_mappings').get()).toEqual({ total: 0 })

    db.exec('DROP TRIGGER fail_links')
    expect(store.upsertTrack(broken).canonicalKey).toBe('isrc:USRC17607839')
    expect(store.findByIsrc('USRC17607839')).toMatchObject({ title: 'Broken', ids: { tidal: '444' } })
  })

  it('prepares each SQL statement once and reuses it', () => {
    const store = open()
    const prepareSpy = vi.spyOn(rawDb(store), 'prepare')
    for (let round = 0; round < 5; round++) {
      store.findByIsrc('USRC17607839')
      store.findByPlatformId('tidal', '555')
      store.findExisting({ artist: 'Artist', title: 'Title', ids: {} })
    }
    expect(prepareSpy).toHaveBeenCalledTimes(3)

    store.upsertTrack(song('Title', 'Artist', { ids: { tidal: '555' } }))
    expect(prepareSpy).toHaveBeenCalledTimes(5)
    expect(store.findByPlatformId('tidal', '555')).toMatchObject({ title: 'Title' })
    for (let round = 0; round < 5; round++) {
      store.findByIsrc('USRC17607839')
      store.findByPlatformId('tidal', '555')
      store.findExisting({ artist: 'Artist', title: 'Title', ids: {} })
    }
    expect(prepareSpy).toHaveBeenCalledTimes(6)
  })

  it('runs file databases in WAL mode with synchronous NORMAL', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ej-store-'))
    dirs.push(dir)
    const store = open(path.join(dir, 'relay.sqlite'))

    expect(rawDb(store).prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(rawDb(store).prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 1 })
  })
})
