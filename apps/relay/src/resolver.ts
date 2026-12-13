import crypto from 'node:crypto'
import {
  COVER_DOMAINS,
  PREVIEW_AUDIO_DOMAINS,
  cleanStr,
  normalizeIsrc,
  sanitizeHttpsUrl,
  type CanonicalTrackInput,
  type PlatformKey,
  type PlatformTrackIds,
} from '@everything-jam/protocol'
import { foldText, type StoredTrack, type TrackStore } from './store.js'

export interface ResolveResponse {
  track: CanonicalTrackInput
  cached: boolean
  sources: string[]
}

interface ParsedQuery {
  kind: 'url' | 'isrc' | 'text'
  platform?: PlatformKey
  platformId?: string
  isrc?: string
  canonicalUrl?: string
  text?: string
}

interface ItunesHit {
  wrapperType?: string
  trackId?: number
  trackName?: string
  artistName?: string
  collectionName?: string
  trackTimeMillis?: number
  artworkUrl100?: string
  previewUrl?: string
}

interface PartialCandidate {
  title?: string
  artist?: string
  album?: string
  durationMs?: number
  isrc?: string
  coverUrl?: string
  previewUrl?: string
  ids: PlatformTrackIds
}

interface SearchExpectation {
  title: string
  artist?: string
}

function searchExpectation(candidate: PartialCandidate | null): SearchExpectation | undefined {
  const title = candidate?.title
  if (!title || title === 'Unknown Track') return undefined
  const artist = candidate.artist
  return artist && artist !== 'Unknown Artist' ? { title, artist } : { title }
}

function isCloseText(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return true
  return a === b || a.includes(b) || b.includes(a)
}

function matchesExpectation(hit: { title?: string; artist?: string }, expected: SearchExpectation): boolean {
  return (
    isCloseText(foldText(hit.title ?? ''), foldText(expected.title)) &&
    isCloseText(foldText(hit.artist ?? ''), expected.artist ? foldText(expected.artist) : undefined)
  )
}

const TITLE_NOISE_RE =
  /\s*[[(](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|4k\s*remaster(?:ed)?|hd|hq|lyrics?|audio)[\])]/gi

function cleanTrackTitle(raw: string): string {
  return raw.replace(TITLE_NOISE_RE, '').replace(/\s+/g, ' ').trim()
}

function splitArtistTitle(rawTitle: string, fallbackAuthor?: string): { artist: string; title: string } {
  const cleaned = cleanTrackTitle(rawTitle)
  const sepIdx = cleaned.indexOf(' - ')
  if (sepIdx > 0) {
    const artist = cleaned.slice(0, sepIdx).trim()
    const title = cleaned.slice(sepIdx + 3).trim()
    if (artist && title) return { artist, title }
  }
  const byMatch = /^(.+?)\s+by\s+(.+)$/i.exec(cleaned)
  if (byMatch && (!fallbackAuthor || byMatch[2]!.trim().toLowerCase() === fallbackAuthor.trim().toLowerCase())) {
    return { title: byMatch[1]!.trim(), artist: byMatch[2]!.trim() }
  }
  const cleanAuthor = fallbackAuthor ? fallbackAuthor.replace(/\s*-\s*Topic$/i, '').trim() : ''
  return {
    title: cleaned || 'Unknown Track',
    artist: cleanAuthor || 'Unknown Artist',
  }
}

export function parseResolveQuery(rawInput: string): ParsedQuery | null {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > 512) return null

  if (/^spotify:track:([A-Za-z0-9]{10,32})$/i.test(trimmed)) {
    const id = trimmed.split(':')[2]!
    return {
      kind: 'url',
      platform: 'spotify',
      platformId: id,
      canonicalUrl: `https://open.spotify.com/track/${id}`,
    }
  }

  const bare = trimmed.replace(/^isrc:/i, '')
  const isrcCandidate = normalizeIsrc(bare)
  if (isrcCandidate && (/^isrc:/i.test(trimmed) || /^[A-Z0-9-]+$/i.test(bare))) {
    return { kind: 'isrc', isrc: isrcCandidate }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      const host = url.hostname.toLowerCase().replace(/^www\./, '')
      if (host === 'open.spotify.com') {
        const parts = url.pathname.split('/').filter(Boolean)
        const trackIdx = parts.indexOf('track')
        const id = trackIdx >= 0 ? parts[trackIdx + 1] : undefined
        if (id && /^[A-Za-z0-9]{10,32}$/.test(id)) {
          return {
            kind: 'url',
            platform: 'spotify',
            platformId: id,
            canonicalUrl: `https://open.spotify.com/track/${id}`,
          }
        }
      }
      if (host === 'tidal.com' || host === 'listen.tidal.com') {
        const parts = url.pathname.split('/').filter(Boolean)
        const trackIdx = parts.indexOf('track')
        const id = trackIdx >= 0 ? parts[trackIdx + 1] : undefined
        if (id && /^\d{4,20}$/.test(id)) {
          return {
            kind: 'url',
            platform: 'tidal',
            platformId: id,
            canonicalUrl: `https://tidal.com/browse/track/${id}`,
          }
        }
      }
      if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtu.be') {
        const id =
          host === 'youtu.be'
            ? url.pathname.split('/').filter(Boolean)[0]
            : url.searchParams.get('v') ?? undefined
        if (id && /^[A-Za-z0-9_-]{6,20}$/.test(id)) {
          return {
            kind: 'url',
            platform: 'youtube',
            platformId: id,
            canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
          }
        }
      }
      if (host === 'soundcloud.com') {
        const parts = url.pathname.split('/').filter(Boolean)
        if (parts.length >= 2) {
          const scPath = `${parts[0]}/${parts[1]}`
          return {
            kind: 'url',
            platform: 'soundcloud',
            platformId: scPath,
            canonicalUrl: `https://soundcloud.com/${scPath}`,
          }
        }
      }
      if (host === 'deezer.com') {
        const parts = url.pathname.split('/').filter(Boolean)
        const trackIdx = parts.indexOf('track')
        const id = trackIdx >= 0 ? parts[trackIdx + 1] : undefined
        if (id && /^\d{3,20}$/.test(id)) {
          return {
            kind: 'url',
            platform: 'deezer',
            platformId: id,
            canonicalUrl: `https://www.deezer.com/track/${id}`,
          }
        }
      }
      if (host === 'music.apple.com') {
        const iParam = url.searchParams.get('i')
        const parts = url.pathname.split('/').filter(Boolean)
        const id = (iParam && /^\d{4,20}$/.test(iParam) ? iParam : parts[parts.length - 1]) ?? ''
        if (/^\d{4,20}$/.test(id)) {
          return {
            kind: 'url',
            platform: 'appleMusic',
            platformId: id,
            canonicalUrl: url.toString(),
          }
        }
      }
    } catch {
      // Fall back to text search if malformed URL
    }
  }

  const text = cleanStr(trimmed, 180)
  if (!text) return null
  return { kind: 'text', text }
}

function toTrackInput(stored: StoredTrack, uid = `tr_${crypto.randomUUID().slice(0, 8)}`): CanonicalTrackInput {
  return {
    uid,
    title: stored.title,
    artist: stored.artist,
    ...(stored.album ? { album: stored.album } : {}),
    durationMs: stored.durationMs,
    ...(stored.isrc ? { isrc: stored.isrc } : {}),
    ids: stored.ids,
    ...(stored.coverUrl ? { coverUrl: stored.coverUrl } : {}),
    ...(stored.previewUrl ? { previewUrl: stored.previewUrl } : {}),
    ...(stored.mediaOffsetMs !== undefined ? { mediaOffsetMs: stored.mediaOffsetMs } : {}),
  }
}

export class TrackResolver {
  constructor(
    private readonly store: TrackStore,
    private readonly fetchFn: typeof fetch = (...args) => globalThis.fetch(...args),
    private readonly odesliApiKey?: string,
  ) {}

  private async fetchJson<T>(url: string, headers?: Record<string, string>): Promise<T | null> {
    try {
      const res = await this.fetchFn(url, {
        headers: {
          accept: 'application/json',
          'user-agent': 'Everything-Jam/0.1 (https://jam.sn0w13.de)',
          ...(headers ?? {}),
        },
        signal: AbortSignal.timeout(4500),
      })
      if (!res.ok) {
        console.warn(`Resolver upstream ${url.split('?')[0]} answered ${res.status}`)
        return null
      }
      return (await res.json()) as T
    } catch (err) {
      console.warn(`Resolver upstream ${url.split('?')[0]} failed`, err)
      return null
    }
  }

  private async fetchOembed(platform: PlatformKey, canonicalUrl: string, sources: string[]): Promise<PartialCandidate | null> {
    let endpoint: string
    if (platform === 'spotify') {
      endpoint = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`
    } else if (platform === 'youtube') {
      endpoint = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(canonicalUrl)}`
    } else if (platform === 'soundcloud') {
      endpoint = `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(canonicalUrl)}`
    } else {
      return null
    }

    const data = await this.fetchJson<{
      title?: string
      author_name?: string
      thumbnail_url?: string
    }>(endpoint)
    if (!data?.title) return null
    sources.push(`${platform}:oembed`)

    const split = splitArtistTitle(data.title, data.author_name)
    const coverUrl = sanitizeHttpsUrl(data.thumbnail_url, COVER_DOMAINS)
    return {
      title: split.title,
      artist: split.artist,
      ...(coverUrl ? { coverUrl } : {}),
      ids: {},
    }
  }

  private async fetchDeezerByIsrc(isrc: string, sources: string[]): Promise<PartialCandidate | null> {
    const data = await this.fetchJson<{
      id?: number
      title?: string
      duration?: number
      isrc?: string
      preview?: string
      artist?: { name?: string }
      album?: { title?: string; cover_xl?: string; cover_big?: string; cover_medium?: string }
      error?: unknown
    }>(`https://api.deezer.com/2.0/track/isrc:${encodeURIComponent(isrc)}`)
    if (!data || data.error || !data.id || !data.title) return null
    sources.push('deezer:isrc')
    return this.mapDeezerTrack(data)
  }

  private async fetchDeezerById(id: string, sources: string[]): Promise<PartialCandidate | null> {
    const data = await this.fetchJson<{
      id?: number
      title?: string
      duration?: number
      isrc?: string
      preview?: string
      artist?: { name?: string }
      album?: { title?: string; cover_xl?: string; cover_big?: string; cover_medium?: string }
      error?: unknown
    }>(`https://api.deezer.com/track/${encodeURIComponent(id)}`)
    if (!data || data.error || !data.id || !data.title) return null
    sources.push('deezer:track')
    return this.mapDeezerTrack(data)
  }

  private async searchDeezer(
    query: string,
    sources: string[],
    expected?: SearchExpectation,
  ): Promise<PartialCandidate | null> {
    const data = await this.fetchJson<{
      data?: Array<{
        id?: number
        title?: string
        duration?: number
        isrc?: string
        preview?: string
        artist?: { name?: string }
        album?: { title?: string; cover_xl?: string; cover_big?: string; cover_medium?: string }
      }>
    }>(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=5`)
    const hits = data?.data?.filter((item) => Boolean(item.id && item.title)) ?? []
    const best = expected
      ? hits.find((item) => matchesExpectation({ title: item.title, artist: item.artist?.name }, expected))
      : hits[0]
    if (!best) return null
    sources.push('deezer:search')
    return this.mapDeezerTrack(best)
  }

  private mapDeezerTrack(data: {
    id?: number
    title?: string
    duration?: number
    isrc?: string
    preview?: string
    artist?: { name?: string }
    album?: { title?: string; cover_xl?: string; cover_big?: string; cover_medium?: string }
  }): PartialCandidate {
    const coverRaw = data.album?.cover_xl ?? data.album?.cover_big ?? data.album?.cover_medium
    const coverUrl = sanitizeHttpsUrl(coverRaw, COVER_DOMAINS)
    const previewUrl = sanitizeHttpsUrl(data.preview, PREVIEW_AUDIO_DOMAINS)
    const isrc = normalizeIsrc(data.isrc)
    return {
      ...(data.title ? { title: cleanStr(data.title, 180) ?? undefined } : {}),
      ...(data.artist?.name ? { artist: cleanStr(data.artist.name, 180) ?? undefined } : {}),
      ...(data.album?.title ? { album: cleanStr(data.album.title, 180) ?? undefined } : {}),
      ...(typeof data.duration === 'number' && data.duration > 0 ? { durationMs: Math.round(data.duration * 1000) } : {}),
      ...(isrc ? { isrc } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ids: data.id ? { deezer: String(data.id) } : {},
    }
  }

  private async searchItunes(
    query: string,
    sources: string[],
    expected?: SearchExpectation,
  ): Promise<PartialCandidate | null> {
    const data = await this.fetchJson<{ results?: ItunesHit[] }>(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=5`,
    )
    const hits =
      data?.results?.filter((item) => Boolean(item.trackId && item.trackName && item.artistName)) ?? []
    const hit = expected
      ? hits.find((item) => matchesExpectation({ title: item.trackName, artist: item.artistName }, expected))
      : hits[0]
    if (!hit) return null
    sources.push('itunes:search')
    return this.mapItunesHit(hit)
  }

  private async fetchItunesById(id: string, sources: string[]): Promise<PartialCandidate | null> {
    const data = await this.fetchJson<{ results?: ItunesHit[] }>(
      `https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}`,
    )
    const songs =
      data?.results?.filter(
        (item) => item.wrapperType === 'track' && Boolean(item.trackId && item.trackName && item.artistName),
      ) ?? []
    if (songs.length !== 1) return null
    sources.push('itunes:lookup')
    return this.mapItunesHit(songs[0]!)
  }

  private mapItunesHit(hit: ItunesHit): PartialCandidate {
    const hiCover = hit.artworkUrl100?.replace(/100x100bb/i, '600x600bb')
    const coverUrl = sanitizeHttpsUrl(hiCover, COVER_DOMAINS)
    const previewUrl = sanitizeHttpsUrl(hit.previewUrl, PREVIEW_AUDIO_DOMAINS)
    return {
      ...(hit.trackName ? { title: cleanStr(hit.trackName, 180) ?? undefined } : {}),
      ...(hit.artistName ? { artist: cleanStr(hit.artistName, 180) ?? undefined } : {}),
      ...(hit.collectionName ? { album: cleanStr(hit.collectionName, 180) ?? undefined } : {}),
      ...(typeof hit.trackTimeMillis === 'number' && hit.trackTimeMillis > 0
        ? { durationMs: Math.round(hit.trackTimeMillis) }
        : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ids: hit.trackId ? { appleMusic: String(hit.trackId) } : {},
    }
  }

  private async bridgeTidalLink(trackId: string, sources: string[]): Promise<ParsedQuery | null> {
    const data = await this.fetchJson<{
      links?: Array<{ storeId?: string; status?: string; url?: string }>
    }>(`https://tidal.com/smart-links/track-${trackId}`)
    const active = (storeId: string) =>
      data?.links?.find((link) => link.storeId === storeId && link.status === 'ACTIVE' && link.url)?.url
    for (const link of [active('apple'), active('spotify')]) {
      const parsed = link ? parseResolveQuery(link.replace('//geo.music.apple.com/', '//music.apple.com/')) : null
      if (parsed?.kind === 'url' && parsed.platform && parsed.platformId && parsed.canonicalUrl) {
        sources.push('tidal:smart-links')
        return parsed
      }
    }
    return null
  }

  private async lookupOdesliOptional(canonicalUrl: string, sources: string[]): Promise<PartialCandidate | null> {
    if (!this.odesliApiKey) return null
    const data = await this.fetchJson<{
      linksByPlatform?: Record<string, { url?: string }>
      entitiesByUniqueId?: Record<string, { id?: string; title?: string; artistName?: string; thumbnailUrl?: string; isrc?: string }>
    }>(`https://api.song.link/v1-alpha.1/links?url=${encodeURIComponent(canonicalUrl)}&key=${encodeURIComponent(this.odesliApiKey)}`)
    if (!data?.linksByPlatform) return null
    sources.push('odesli:keyed')
    const ids: PlatformTrackIds = {}
    const extractTail = (raw?: string) => raw?.split('/').filter(Boolean).pop()?.split('?')[0]
    if (data.linksByPlatform.tidal?.url) {
      const tid = extractTail(data.linksByPlatform.tidal.url)
      if (tid) ids.tidal = tid
    }
    if (data.linksByPlatform.spotify?.url) {
      const sid = extractTail(data.linksByPlatform.spotify.url)
      if (sid) ids.spotify = sid
    }
    if (data.linksByPlatform.youtubeMusic?.url || data.linksByPlatform.youtube?.url) {
      const rawYt = data.linksByPlatform.youtubeMusic?.url ?? data.linksByPlatform.youtube?.url
      try {
        const v = rawYt ? new URL(rawYt).searchParams.get('v') : null
        if (v) ids.youtube = v
      } catch {
        // Ignore malformed URL
      }
    }
    if (data.linksByPlatform.deezer?.url) {
      const did = extractTail(data.linksByPlatform.deezer.url)
      if (did) ids.deezer = did
    }
    const entity = Object.values(data.entitiesByUniqueId ?? {})[0]
    const coverUrl = sanitizeHttpsUrl(entity?.thumbnailUrl, COVER_DOMAINS)
    const isrc = normalizeIsrc(entity?.isrc)
    return {
      ...(entity?.title ? { title: cleanStr(entity.title, 180) ?? undefined } : {}),
      ...(entity?.artistName ? { artist: cleanStr(entity.artistName, 180) ?? undefined } : {}),
      ...(isrc ? { isrc } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ids,
    }
  }

  async resolve(rawQuery: string): Promise<ResolveResponse | null> {
    const parsed = parseResolveQuery(rawQuery)
    if (!parsed) return null

    if (parsed.isrc) {
      const cached = this.store.findByIsrc(parsed.isrc)
      if (cached) {
        return { track: toTrackInput(cached), cached: true, sources: ['sqlite:cache'] }
      }
    }
    if (parsed.platform && parsed.platformId) {
      const cached = this.store.findByPlatformId(parsed.platform, parsed.platformId)
      if (cached) {
        return { track: toTrackInput(cached), cached: true, sources: ['sqlite:cache'] }
      }
    }

    const sources: string[] = []
    let target = parsed
    if (parsed.kind === 'url' && parsed.platform === 'tidal' && parsed.platformId) {
      target = (await this.bridgeTidalLink(parsed.platformId, sources)) ?? parsed
    }

    const seedIds: PlatformTrackIds = {}
    if (parsed.platform && parsed.platformId) seedIds[parsed.platform] = parsed.platformId
    if (target.platform && target.platformId) seedIds[target.platform] = target.platformId

    let merged: PartialCandidate = { ids: seedIds }

    const apply = (patch: PartialCandidate | null) => {
      if (!patch) return
      merged = {
        ...merged,
        title: merged.title ?? patch.title,
        artist: merged.artist ?? patch.artist,
        album: merged.album ?? patch.album,
        durationMs: merged.durationMs && merged.durationMs > 0 ? merged.durationMs : patch.durationMs,
        isrc: merged.isrc ?? patch.isrc,
        coverUrl: merged.coverUrl ?? patch.coverUrl,
        previewUrl: merged.previewUrl ?? patch.previewUrl,
        ids: { ...patch.ids, ...merged.ids },
      }
    }

    if (parsed.kind === 'isrc' && parsed.isrc) {
      apply(await this.fetchDeezerByIsrc(parsed.isrc, sources))
    } else if (target.kind === 'url' && target.platform && target.canonicalUrl) {
      if (target.platform === 'deezer' && target.platformId) {
        apply(await this.fetchDeezerById(target.platformId, sources))
      } else {
        const meta =
          target.platform === 'appleMusic' && target.platformId
            ? await this.fetchItunesById(target.platformId, sources)
            : await this.fetchOembed(target.platform, target.canonicalUrl, sources)
        apply(meta)
        if (this.odesliApiKey) {
          apply(await this.lookupOdesliOptional(target.canonicalUrl, sources))
        }
        const searchTerm = meta?.artist && meta?.title ? `${meta.artist} ${meta.title}` : meta?.title
        const expected = searchExpectation(meta)
        if (searchTerm) {
          apply(await this.searchDeezer(searchTerm, sources, expected))
          if (!merged.durationMs || !merged.coverUrl) {
            apply(await this.searchItunes(searchTerm, sources, expected))
          }
        }
      }
    } else if (parsed.kind === 'text' && parsed.text) {
      apply(await this.searchDeezer(parsed.text, sources))
      if (!merged.title || !merged.durationMs) {
        apply(await this.searchItunes(parsed.text, sources))
      }
    }

    if (!merged.title) return null

    const input: CanonicalTrackInput = {
      uid: `tr_${crypto.randomUUID().slice(0, 8)}`,
      title: merged.title,
      artist: merged.artist ?? 'Unknown Artist',
      ...(merged.album ? { album: merged.album } : {}),
      durationMs: merged.durationMs ?? 0,
      ...(merged.isrc ? { isrc: merged.isrc } : {}),
      ids: merged.ids,
      ...(merged.coverUrl ? { coverUrl: merged.coverUrl } : {}),
      ...(merged.previewUrl ? { previewUrl: merged.previewUrl } : {}),
    }

    const stored = this.store.upsertTrack(input)
    return {
      track: toTrackInput(stored, input.uid),
      cached: false,
      sources,
    }
  }
}
