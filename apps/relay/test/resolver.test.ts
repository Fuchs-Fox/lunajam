import { afterEach, describe, expect, it } from 'vitest'
import type { CanonicalTrackInput } from '@everything-jam/protocol'
import { TrackResolver, type ResolveResponse } from '../src/resolver.js'
import { TrackStore } from '../src/store.js'

function apiMock(responder: (url: string) => unknown): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    calls.push(url)
    const body = responder(url)
    return body === undefined
      ? new Response('not found', { status: 404 })
      : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetchFn, calls }
}

const deezerHit = (id: number, title: string, artist?: string) => ({
  id,
  title,
  duration: 224,
  isrc: 'GBDUW0000059',
  ...(artist ? { artist: { name: artist } } : {}),
})

const itunesHit = (trackId: number, trackName: string, artistName: string) => ({ trackId, trackName, artistName })

const daftPunk = { title: 'Daft Punk - Harder Better Faster Stronger' }
const spotifyUrl = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'
const tidalUrl = 'https://tidal.com/browse/track/77654321'
const appleUrl = 'https://music.apple.com/us/song/weights/1440858897'

describe('@everything-jam/relay track resolver', () => {
  const stores: TrackStore[] = []

  afterEach(() => {
    for (const store of stores.splice(0)) store.close()
  })

  const open = () => {
    const store = new TrackStore(':memory:')
    stores.push(store)
    return store
  }

  const trackOf = (result: ResolveResponse | null): CanonicalTrackInput => {
    if (!result) throw new Error('expected a resolved track')
    return result.track
  }

  it('does not attach search hits that disagree with the oEmbed title', async () => {
    const api = apiMock((url) => {
      if (url.startsWith('https://open.spotify.com/oembed')) return daftPunk
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(1, 'Something Else Entirely', 'Other Guy')] }
      }
      if (url.startsWith('https://itunes.apple.com/search')) {
        return { results: [itunesHit(2, 'Totally Different Song', 'Someone')] }
      }
      return undefined
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve(spotifyUrl)

    expect(trackOf(result)).toMatchObject({
      title: 'Harder Better Faster Stronger',
      artist: 'Daft Punk',
      durationMs: 0,
    })
    expect(trackOf(result).ids).toEqual({ spotify: '4cOdK2wGLETKBW3PvgPWqT' })
    expect(trackOf(result).isrc).toBeUndefined()
    expect(result?.sources).toEqual(['spotify:oembed'])
    expect(api.calls.map((url) => new URL(url).host)).toEqual([
      'open.spotify.com',
      'api.deezer.com',
      'itunes.apple.com',
    ])
  })

  it('skips wrong leading hits and takes the first matching one', async () => {
    const api = apiMock((url) => {
      if (url.startsWith('https://open.spotify.com/oembed')) return daftPunk
      if (url.startsWith('https://api.deezer.com/search')) {
        return {
          data: [
            deezerHit(1, 'Harder, Better, Faster, Stronger', 'Weird Al Yankovic'),
            deezerHit(2, 'One More Time', 'Daft Punk'),
            deezerHit(3135556, 'Harder, Better, Faster, Stronger', 'Daft Punk'),
            deezerHit(4, 'Harder, Better, Faster, Stronger', 'Daft Punk'),
          ],
        }
      }
      return undefined
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve(spotifyUrl)

    expect(trackOf(result).ids).toEqual({ spotify: '4cOdK2wGLETKBW3PvgPWqT', deezer: '3135556' })
    expect(trackOf(result).isrc).toBe('GBDUW0000059')
    expect(trackOf(result).durationMs).toBe(224_000)
    expect(result?.sources).toEqual(['spotify:oembed', 'deezer:search'])
  })

  it('matches titles and artists loosely across punctuation, accents and case', async () => {
    const api = apiMock((url) => {
      if (url.startsWith('https://open.spotify.com/oembed')) {
        return { title: "Måneskin - Beggin'", thumbnail_url: 'https://i.scdn.co/image/cover' }
      }
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(5, 'BEGGIN', 'Someone Else'), deezerHit(1, 'BEGGIN', 'MANESKIN')] }
      }
      return undefined
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve(spotifyUrl)

    expect(trackOf(result)).toMatchObject({
      title: "Beggin'",
      artist: 'Måneskin',
      ids: { deezer: '1', spotify: '4cOdK2wGLETKBW3PvgPWqT' },
    })
    expect(result?.sources).toEqual(['spotify:oembed', 'deezer:search'])
  })

  it('accepts a matching hit that carries no artist', async () => {
    const api = apiMock((url) => {
      if (url.startsWith('https://open.spotify.com/oembed')) return daftPunk
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(8, 'Unrelated Noise', 'Nobody'), deezerHit(9, 'Harder Better Faster Stronger')] }
      }
      return undefined
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    expect(trackOf(await resolver.resolve(spotifyUrl)).ids.deezer).toBe('9')
  })

  it('keeps taking the first hit for free-text searches', async () => {
    const api = apiMock((url) => {
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(1, 'First Hit', 'Anyone'), deezerHit(2, 'Second Hit', 'Anyone')] }
      }
      return undefined
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve('first hit')

    expect(trackOf(result)).toMatchObject({ title: 'First Hit', artist: 'Anyone', ids: { deezer: '1' } })
  })

  it('bridges TIDAL links through the public smart-link endpoint without any key', async () => {
    const api = apiMock((url) => {
      if (url === 'https://tidal.com/smart-links/track-77654321') {
        return {
          links: [
            {
              storeId: 'apple',
              status: 'ACTIVE',
              url: 'https://geo.music.apple.com/us/album/kitchen/1443108737?i=1443109064&app=music&ls=1',
            },
            { storeId: 'spotify', status: 'ACTIVE', url: 'https://open.spotify.com/track/0Jcij1eWd5bDMU5iPbxe2i' },
          ],
        }
      }
      if (url === 'https://itunes.apple.com/lookup?id=1443109064') {
        return {
          results: [
            {
              wrapperType: 'track',
              trackId: 1443109064,
              trackName: 'Kitchen',
              artistName: 'Kid Cudi',
              collectionName: 'Passion, Pain & Demon Slayin',
              trackTimeMillis: 268_741,
            },
          ],
        }
      }
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(138127073, 'Kitchen', 'Kid Cudi')] }
      }
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve(tidalUrl)

    expect(trackOf(result)).toMatchObject({
      title: 'Kitchen',
      artist: 'Kid Cudi',
      album: 'Passion, Pain & Demon Slayin',
      durationMs: 268_741,
      isrc: 'GBDUW0000059',
      ids: { tidal: '77654321', appleMusic: '1443109064', deezer: '138127073' },
    })
    expect(result?.sources).toEqual(['tidal:smart-links', 'itunes:lookup', 'deezer:search'])
    expect(api.calls.some((url) => url.includes('/oembed'))).toBe(false)
  })

  it('takes the Spotify smart link when a TIDAL track has no Apple Music match', async () => {
    const api = apiMock((url) => {
      if (url === 'https://tidal.com/smart-links/track-77654321') {
        return {
          links: [
            { storeId: 'apple', status: 'NOT_AVAILABLE', url: '' },
            { storeId: 'spotify', status: 'ACTIVE', url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' },
          ],
        }
      }
      if (url.startsWith('https://open.spotify.com/oembed')) return daftPunk
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(3135556, 'Harder, Better, Faster, Stronger', 'Daft Punk')] }
      }
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve(tidalUrl)

    expect(trackOf(result)).toMatchObject({
      title: 'Harder Better Faster Stronger',
      artist: 'Daft Punk',
      isrc: 'GBDUW0000059',
      ids: { tidal: '77654321', spotify: '4cOdK2wGLETKBW3PvgPWqT', deezer: '3135556' },
    })
    expect(result?.sources).toEqual(['tidal:smart-links', 'spotify:oembed', 'deezer:search'])
  })

  it('opens Apple Music links through the iTunes lookup without any key', async () => {
    const api = apiMock((url) => {
      if (url === 'https://itunes.apple.com/lookup?id=1440858897') {
        return {
          results: [
            {
              wrapperType: 'track',
              trackId: 1440858897,
              trackName: 'Weights',
              artistName: 'Dustin Tebbetts',
              trackTimeMillis: 200_000,
            },
          ],
        }
      }
      if (url.startsWith('https://api.deezer.com/search')) {
        return { data: [deezerHit(7, 'Weights', 'Dustin Tebbetts')] }
      }
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    const result = await resolver.resolve(appleUrl)

    expect(trackOf(result)).toMatchObject({
      title: 'Weights',
      artist: 'Dustin Tebbetts',
      durationMs: 200_000,
      isrc: 'GBDUW0000059',
      ids: { appleMusic: '1440858897', deezer: '7' },
    })
    expect(result?.sources).toEqual(['itunes:lookup', 'deezer:search'])
  })

  it('leaves album links and TIDAL tracks without a matching link unresolved', async () => {
    const api = apiMock((url) => {
      if (url === 'https://tidal.com/smart-links/track-77654321') {
        return { links: [{ storeId: 'spotify', status: 'LOADING', url: '' }] }
      }
      if (url === 'https://itunes.apple.com/lookup?id=1443108737') {
        return {
          results: [
            { wrapperType: 'collection', collectionId: 1443108737 },
            { wrapperType: 'track', trackId: 1, trackName: 'Frequency', artistName: 'Kid Cudi' },
            { wrapperType: 'track', trackId: 2, trackName: 'Swim in the Light', artistName: 'Kid Cudi' },
          ],
        }
      }
    })
    const resolver = new TrackResolver(open(), api.fetchFn)

    expect(await resolver.resolve(tidalUrl)).toBeNull()
    expect(await resolver.resolve('https://music.apple.com/us/album/kitchen/1443108737')).toBeNull()
    expect(api.calls.some((url) => url.startsWith('https://api.song.link/'))).toBe(false)
  })

  it('still serves cached TIDAL tracks and resolves through Odesli once a key is set', async () => {
    const store = open()
    store.upsertTrack({
      uid: 'tr_cached',
      title: 'Cached Tidal Song',
      artist: 'Someone',
      durationMs: 0,
      ids: { tidal: '77654321' },
    })
    const keyless = new TrackResolver(store, apiMock(() => undefined).fetchFn)
    expect(await keyless.resolve(tidalUrl)).toMatchObject({
      cached: true,
      sources: ['sqlite:cache'],
      track: { title: 'Cached Tidal Song' },
    })

    const keyedApi = apiMock((url) =>
      url.startsWith('https://api.song.link/')
        ? {
            linksByPlatform: { tidal: { url: 'https://tidal.com/browse/track/88888888' } },
            entitiesByUniqueId: {
              tidalSong: { id: '88888888', title: 'Tidal Only Song', artistName: 'Tidal Artist' },
            },
          }
        : undefined,
    )
    const keyed = new TrackResolver(store, keyedApi.fetchFn, 'test-key')

    const result = await keyed.resolve('https://tidal.com/browse/track/88888888')

    expect(trackOf(result)).toMatchObject({
      title: 'Tidal Only Song',
      artist: 'Tidal Artist',
      ids: { tidal: '88888888' },
    })
    expect(result?.sources).toEqual(['odesli:keyed'])
    expect(keyedApi.calls[1]).toBe(
      'https://api.song.link/v1-alpha.1/links?url=https%3A%2F%2Ftidal.com%2Fbrowse%2Ftrack%2F88888888&key=test-key',
    )
  })
})
