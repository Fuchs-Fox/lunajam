// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeServerUrl } from '../plugins/lunajam/src/session/settings'
import { resetMetadataCaches, resolveCanonicalToTidalId } from '../plugins/lunajam/src/tidal/metadata'
import { detectTidalEngine, readAccuratePositionMs } from '../plugins/lunajam/src/tidal/playback'
import { storage } from '../plugins/lunajam/src/tidal/storage'
import {
  resetLunaMock,
  setFakeCurrentTime,
  setFakeDeviceMode,
  setFakeIsrcCatalog,
  setFakeSearchResults,
  TidalApi,
} from './helpers/lunaMock'

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('adapters/tidaluna DOM, settings & metadata unit checks', () => {
  beforeEach(() => {
    resetLunaMock()
    resetMetadataCaches()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes legacy lunajam URL and migrates storage on load', async () => {
    expect(normalizeServerUrl('https://lunajam.sn0w13.de')).toBe('https://jam.sn0w13.de')
    expect(normalizeServerUrl('https://jam.sn0w13.de/')).toBe('https://jam.sn0w13.de')

    vi.resetModules()
    const freshMock = await import('./helpers/lunaMock')
    freshMock.setMockPluginStorage({
      serverUrl: 'https://lunajam.sn0w13.de',
      defaultGuestAudioMode: 'remote',
      manualTrimMs: 25,
      deviceTrims: {},
    })

    const fresh = await import('../plugins/lunajam/src/tidal/storage')
    await waitFor(
      () =>
        freshMock.getMockPluginStorage().serverUrl === 'https://jam.sn0w13.de' &&
        freshMock.getMockPluginStorage().defaultGuestAudioMode === 'synced',
    )
    expect(fresh.storage.get().serverUrl).toBe('https://jam.sn0w13.de')
    expect(fresh.storage.get().defaultGuestAudioMode).toBe('synced')
    expect(fresh.storage.get().manualTrimMs).toBe(25)

    fresh.storage.setDeviceTrimMs('dac-usb', 999)
    expect(fresh.storage.getDeviceTrimMs('dac-usb')).toBe(500)
    fresh.storage.setDeviceTrimMs('dac-usb', -999)
    expect(fresh.storage.getDeviceTrimMs('dac-usb')).toBe(-500)

    storage.setDeviceTrimMs('headphones', -35)
    expect(storage.getDeviceTrimMs('headphones')).toBe(-35)
  })

  it('gives the plugin one device id and replaces one that is not valid', async () => {
    vi.resetModules()
    const first = await import('./helpers/lunaMock')
    first.setMockPluginStorage({ peerId: 'not a valid id!' })
    const loaded = await import('../plugins/lunajam/src/tidal/storage')
    await waitFor(() => /^[A-Za-z0-9_-]{8,64}$/.test(String(first.getMockPluginStorage().peerId)))
    const kept = loaded.storage.get().peerId
    expect(kept).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(first.getMockPluginStorage().peerId).toBe(kept)

    vi.resetModules()
    const second = await import('./helpers/lunaMock')
    second.setMockPluginStorage({ peerId: kept })
    const reloaded = await import('../plugins/lunajam/src/tidal/storage')
    await waitFor(() => second.getMockPluginStorage().peerId === kept)
    expect(reloaded.storage.get().peerId).toBe(kept)
  })

  it('resolves foreign Spotify tracks via native ISRC first and TidalApi search within 2500ms duration window', async () => {
    setFakeIsrcCatalog({
      USRC12345678: { id: '777001' },
    })
    const byIsrc = await resolveCanonicalToTidalId({
      uid: 'sp-1',
      title: 'Midnight Signal',
      artist: 'Klang',
      durationMs: 205000,
      isrc: 'USRC12345678',
      ids: { spotify: '4iV5W9uYEdYUVa79Axb7Rh' },
    })
    expect(byIsrc).toEqual({ tidalId: '777001', isrc: 'USRC12345678' })

    setFakeSearchResults([
      { id: 1001, duration: 180, isrc: 'ZZXX00000001' },
      { id: 2002, duration: 242, isrc: 'GBAA00000002' },
    ])
    const bySearch = await resolveCanonicalToTidalId({
      uid: 'sc-2',
      title: 'Drift Horizon',
      artist: 'Nora',
      durationMs: 241000,
      ids: { soundcloud: '998877' },
    })
    expect(bySearch).toEqual({ tidalId: '2002', isrc: 'GBAA00000002' })
  })

  it('forgets a foreign track whose search never answered, but remembers one that is really missing', async () => {
    const unreachable = { uid: 'sp-9', title: 'Lost Signal', artist: 'Nora', durationMs: 150000, ids: { spotify: 'x9' } }
    const offline = vi.spyOn(TidalApi, 'fetch').mockResolvedValue(undefined)
    expect(await resolveCanonicalToTidalId(unreachable)).toBeNull()
    expect(await resolveCanonicalToTidalId(unreachable)).toBeNull()
    expect(offline).toHaveBeenCalledTimes(2)

    offline.mockRestore()
    setFakeSearchResults([{ id: 3003, duration: 150, isrc: 'GBAA00000003' }])
    expect(await resolveCanonicalToTidalId(unreachable)).toEqual({ tidalId: '3003', isrc: 'GBAA00000003' })

    setFakeSearchResults([])
    const counted = vi.spyOn(TidalApi, 'fetch')
    const missing = { ...unreachable, uid: 'sp-10', title: 'Never Was' }
    expect(await resolveCanonicalToTidalId(missing)).toBeNull()
    expect(await resolveCanonicalToTidalId(missing)).toBeNull()
    expect(counted).toHaveBeenCalledTimes(1)
  })

  it('detects pi-rate audio element while ignoring muted looping canvas video, and switches to seek-only in exclusive mode', () => {
    const canvasVideo = document.createElement('video')
    canvasVideo.muted = true
    canvasVideo.loop = true
    document.body.appendChild(canvasVideo)

    const audio = document.createElement('audio')
    Object.defineProperty(audio, 'duration', { value: 215, configurable: true })
    audio.muted = false
    audio.loop = false
    document.body.appendChild(audio)

    const shared = detectTidalEngine()
    expect(shared.profile).toBe('pi-rate')
    expect(shared.mediaEl).toBe(audio)
    expect(shared.deviceMode).toBe('shared')

    setFakeDeviceMode('exclusive', 'WEBPLAYER', 'topping-d90')
    const exclusive = detectTidalEngine()
    expect(exclusive.profile).toBe('seek-only')
    expect(exclusive.mediaEl).toBeNull()
    expect(exclusive.deviceMode).toBe('exclusive')
    expect(exclusive.deviceId).toBe('topping-d90')

    setFakeDeviceMode('shared', 'EXTERNAL_PLAYER', 'cast-dev')
    expect(detectTidalEngine().profile).toBe('seek-only')
  })

  it('falls back to a neutral listener name instead of exposing the account username', async () => {
    vi.resetModules()
    const freshMock = await import('./helpers/lunaMock')
    freshMock.resetLunaMock()
    const state = freshMock.redux.store.getState() as { user: { meta: Record<string, unknown> } }
    state.user.meta = { id: 424242, username: 'someone@example.com' }

    const { localProfile } = await import('../plugins/lunajam/src/tidal/identity')

    expect(localProfile('c1').name).toBe('Listener')
    state.user.meta = { id: 424242, profileName: '  Alex  ' }
    expect(localProfile('c1').name).toBe('Alex')
  })

  it('reads 0ms cleanly at track start despite small residual playTime and prefers playing HTMLMediaElement currentTime', () => {
    setFakeCurrentTime(0, 0.25)
    expect(readAccuratePositionMs(null)).toBe(0)

    const audio = document.createElement('audio')
    Object.defineProperty(audio, 'paused', { value: false, configurable: true })
    audio.currentTime = 42.35
    expect(readAccuratePositionMs(audio)).toBe(42350)
  })
})
