// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LunaUnload } from '@luna/core'
import type { RoomState } from '@everything-jam/protocol'
import { SessionClient } from '../plugins/lunajam/src/session/client'
import { storage } from '../plugins/lunajam/src/tidal/storage'
import { FooterButtonMount } from '../plugins/lunajam/src/ui/footerButton'
import { PopoverController } from '../plugins/lunajam/src/ui/popover'
import { QueueAvatarDecorator } from '../plugins/lunajam/src/ui/queueAvatars'
import { QueueHeaderMount } from '../plugins/lunajam/src/ui/queueHeader'
import { LunaJamSettingsView } from '../plugins/lunajam/src/ui/settings'
import { openParticipantMenu, unmountParticipantMenu } from '../plugins/lunajam/src/ui/participantMenu'
import {
  MediaItem,
  getDispatched,
  resetLunaMock,
  redux,
  setFakeDeviceMode,
  setFakeMediaItems,
  setFakeRemoteTracks,
} from './helpers/lunaMock'

const sampleRoom: RoomState = {
  code: 'ABCD-EFGH',
  hostCid: 'host-1',
  allowGuestControl: true,
  allowGuestAdd: true,
  queueRev: 1,
  currentIndex: 0,
  anchor: {
    epochSeq: 1,
    trackUid: 't-1',
    playing: true,
    anchorPosMs: 5000,
    anchorServerMs: 1_700_000_000_000,
  },
  participants: [
    {
      cid: 'host-1',
      name: 'Snowie',
      avatarUrl: null,
      platform: 'tidal',
      role: 'host',
      audioMode: 'synced',
      syncProfile: 'pi-rate',
      canAddTracks: true,
    },
    {
      cid: 'guest-2',
      name: 'Mina',
      avatarUrl: null,
      platform: 'spotify',
      role: 'guest',
      audioMode: 'synced',
      syncProfile: 'pi-rate',
      canAddTracks: true,
    },
  ],
  queue: [
    {
      uid: 't-1',
      title: 'Aurora',
      artist: 'Borealis',
      durationMs: 195000,
      ids: { tidal: '112233' },
      addedBy: {
        cid: 'host-1',
        name: 'Snowie',
        avatarUrl: null,
        platform: 'tidal',
      },
    },
    {
      uid: 't-2',
      title: 'Night Drive',
      artist: 'Lumen',
      durationMs: 210000,
      ids: { spotify: '6rqhFgbbKwnb9MLmUQDhG6' },
      coverUrl: 'https://resources.tidal.com/images/abc/320x320.jpg',
      addedBy: {
        cid: 'guest-2',
        name: 'Mina',
        avatarUrl: null,
        platform: 'spotify',
      },
    },
  ],
}

type QueueItem = RoomState['queue'][number]

const NAVIGATION = new Set(['router/PUSH', 'content/LOAD_ARTIST', 'content/LOAD_ALBUM'])

const hoverLabel = () => document.querySelector<HTMLElement>('.lj-tip')

async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

function queueItem(
  uid: string,
  title: string,
  artist: string,
  ids: QueueItem['ids'],
  addedBy = sampleRoom.queue[0]!.addedBy,
): QueueItem {
  return {
    uid,
    title,
    artist,
    durationMs: 195000,
    isrc: 'USRC28500699',
    coverUrl: 'https://resources.tidal.com/images/abc/320x320.jpg',
    ids,
    addedBy,
  }
}

function setSessionRoom(session: SessionClient, room: RoomState | null, driftMs: number | null): void {
  const internal = session as unknown as { updateState: (patch: Record<string, unknown>) => void }
  internal.updateState({
    status: room ? 'connected' : 'idle',
    role: room ? 'guest' : null,
    cid: room ? 'guest-2' : null,
    room,
    audioMode: 'synced',
    syncProfile: 'pi-rate',
    localDriftMs: driftMs,
  })
}

function pushState(session: SessionClient, patch: Record<string, unknown>): void {
  const internal = session as unknown as { updateState: (patch: Record<string, unknown>) => void }
  internal.updateState(patch)
}

async function settle(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25))
  })
}

describe('adapters/tidaluna UI DOM components', () => {
  const unloads = new Set<LunaUnload>()
  const roots: Root[] = []

  beforeEach(() => {
    resetLunaMock()
    document.body.innerHTML = `
      <footer data-test="footer-player">
        <div class="rightControls">
          <button data-test="request-queue-button" type="button">Queue</button>
        </div>
      </footer>
      <aside data-test="playqueue">
        <div data-test="playqueue-header">
          <span data-test="playqueue-title">Play Queue</span>
        </div>
      </aside>
    `
  })

  afterEach(() => {
    for (const root of roots) {
      act(() => root.unmount())
    }
    roots.length = 0
    for (const fn of [...unloads]) {
      act(() => fn())
    }
    unloads.clear()
    vi.useRealTimers()
  })

  it('mounts footer button, opens popover, renders platform badges and drift readout, handles track selection, and unmounts cleanly', async () => {
    const session = new SessionClient()
    const onStartJam = vi.fn()
    const onJoinJam = vi.fn()
    const onSelectTrack = vi.fn()

    const popover = new PopoverController({ session, onStartJam, onJoinJam, onSelectTrack })
    new FooterButtonMount(unloads, session, popover)
    new QueueHeaderMount(unloads, session, onSelectTrack)
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())

    await flushUi()

    const footerBtn = document.querySelector<HTMLButtonElement>('[data-test="lunajam-footer-btn"]')
    expect(footerBtn).not.toBeNull()

    act(() => {
      footerBtn!.click()
    })
    await flushUi()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')
    expect(dialog).not.toBeNull()
    expect(dialog!.textContent).toContain('Start a Jam')

    act(() => {
      setSessionRoom(session, sampleRoom, -2.4)
    })
    await flushUi()

    expect(footerBtn!.classList.contains('is-live')).toBe(true)
    expect(footerBtn!.textContent).toContain('2')

    const queueCard = document.querySelector<HTMLElement>('[data-test="playqueue"] .lj-queue-card')
    expect(queueCard).not.toBeNull()
    expect(queueCard!.textContent).toContain('Jam · 2')
    expect(queueCard!.textContent).toContain('-2.4 ms')

    const stackBtn = queueCard!.querySelector<HTMLButtonElement>('.lj-avatar-stack')
    expect(stackBtn).not.toBeNull()
    act(() => {
      stackBtn!.click()
    })
    await flushUi()

    expect(queueCard!.textContent).not.toContain('TIDAL')
    expect(queueCard!.textContent).toContain('Spotify')
    expect(queueCard!.textContent).not.toContain('—')

    const miniRows = dialog!.querySelectorAll<HTMLElement>('.lj-mini-row')
    expect(miniRows).toHaveLength(2)
    expect(miniRows[0]!.querySelector('.lj-mini-cover img')).toBeNull()
    expect(miniRows[1]!.querySelector<HTMLImageElement>('.lj-mini-cover img')?.src).toBe(
      'https://resources.tidal.com/images/abc/320x320.jpg',
    )
    act(() => {
      miniRows[1]!.querySelector<HTMLButtonElement>('.lj-mini-pick')!.click()
    })
    expect(onSelectTrack).toHaveBeenCalledWith(1)

    expect(document.body.textContent).not.toContain('—')

    for (const fn of [...unloads]) {
      act(() => fn())
    }
    unloads.clear()
    await new Promise((r) => setTimeout(r, 200))

    expect(document.querySelector('[data-test="lunajam-footer-btn"]')).toBeNull()
    expect(document.querySelector('.lj-queue-mount')).toBeNull()
    expect(document.querySelector('.lj-popover-layer')).toBeNull()
  })

  async function openArtistPages(queue: QueueItem[]): Promise<{
    links: () => HTMLButtonElement[]
    link: (title: string, name: string) => HTMLButtonElement
    press: (link: HTMLElement) => Promise<Array<{ type: string; payload: unknown }>>
    selectTrack: ReturnType<typeof vi.fn>
    dialog: HTMLElement
  }> {
    const session = new SessionClient()
    const selectTrack = vi.fn()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: selectTrack,
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())
    const anchor = document.querySelector<HTMLElement>('[data-test="request-queue-button"]')

    act(() => {
      popover.open(anchor)
    })
    await flushUi()
    act(() => {
      setSessionRoom(session, { ...sampleRoom, queue }, null)
    })
    await flushUi()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
    const links = () => Array.from(dialog.querySelectorAll<HTMLButtonElement>('.lj-mini-artist-link'))
    const link = (title: string, name: string): HTMLButtonElement => {
      const row = Array.from(dialog.querySelectorAll<HTMLElement>('.lj-mini-row')).find(
        (candidate) => candidate.querySelector('.lj-mini-title')?.textContent === title,
      )!
      return Array.from(row.querySelectorAll<HTMLButtonElement>('.lj-mini-artist-link')).find(
        (candidate) => candidate.textContent === name,
      )!
    }
    const press = async (link: HTMLElement) => {
      const mark = getDispatched().length
      await act(async () => {
        link.click()
      })
      await flushUi()
      expect(popover.isOpen()).toBe(false)
      act(() => {
        popover.open(anchor)
      })
      return getDispatched().slice(mark).filter((d) => NAVIGATION.has(d.type))
    }
    return { links, link, press, selectTrack, dialog }
  }

  it('opens the page of every listed artist from a queue row, and the rest of the row still selects the track', async () => {
    setFakeMediaItems({
      '112233': { title: 'Aurora', artists: [{ id: 11, name: 'Alpha' }, { id: 22, name: 'Beta' }] },
    })
    const fromId = vi.spyOn(MediaItem, 'fromId')
    const { links, link, press, selectTrack } = await openArtistPages([
      queueItem('t-1', 'Aurora', 'Alpha, Beta', { tidal: '112233' }),
      queueItem('t-2', 'Track 556677', 'TIDAL', { tidal: '556677' }),
    ])

    expect(links().map((l) => l.textContent)).toEqual(['Alpha', 'Beta'])
    expect(link('Aurora', 'Alpha').closest('.lj-mini-artist')!.textContent).toBe('Alpha, Beta')

    expect(await press(link('Aurora', 'Alpha'))).toEqual([
      { type: 'content/LOAD_ARTIST', payload: { artistId: 11 } },
      { type: 'router/PUSH', payload: { pathname: '/artist/11', search: '', replace: false } },
    ])
    expect(await press(link('Aurora', 'Beta'))).toEqual([
      { type: 'content/LOAD_ARTIST', payload: { artistId: 22 } },
      { type: 'router/PUSH', payload: { pathname: '/artist/22', search: '', replace: false } },
    ])
    expect(fromId).not.toHaveBeenCalled()
    expect(selectTrack).not.toHaveBeenCalled()

    const row = link('Aurora', 'Beta').closest('.lj-mini-row')!
    const pick = row.querySelector<HTMLButtonElement>('.lj-mini-pick')!
    const named = pick.getAttribute('aria-labelledby')!.split(' ').map((id) => document.getElementById(id)!.textContent)
    expect(named).toEqual(['Aurora', 'Alpha, Beta'])
    act(() => {
      pick.click()
    })
    expect(selectTrack).toHaveBeenCalledWith(0)

    act(() => {
      setFakeMediaItems({ '556677': { title: 'Track', artists: [{ id: 55, name: 'Gamma' }] } })
      redux.actions['playbackControls/SEEK']?.(0)
    })
    expect(links().map((l) => l.textContent)).toEqual(['Alpha', 'Beta', 'Gamma'])

    expect(await press(link('Track 556677', 'Gamma'))).toEqual([
      { type: 'content/LOAD_ARTIST', payload: { artistId: 55 } },
      { type: 'router/PUSH', payload: { pathname: '/artist/55', search: '', replace: false } },
    ])
    expect(fromId).not.toHaveBeenCalled()
    fromId.mockRestore()
  })

  it('loads a track before opening the page of its artist, and searches when TIDAL has no page for the name', async () => {
    setFakeRemoteTracks({
      '445566': { artists: [{ id: 33, name: 'Lumen' }, { id: 44, name: 'Nova' }] },
      '778899': { artists: [{ id: 66, name: 'Rae, Sol' }] },
      '990011': { artists: [{ id: 77, name: 'Kai' }] },
    })
    const fromId = vi.spyOn(MediaItem, 'fromId')
    const { links, link, press } = await openArtistPages([
      queueItem('t-2', 'Night Drive', 'Lumen, Nova', { tidal: '445566' }),
      queueItem('t-3', 'Drift', 'Lumen', { spotify: '6rqhFgbbKwnb9MLmUQDhG6' }, sampleRoom.queue[1]!.addedBy),
      queueItem('t-4', 'Ember', 'Rae, Sol', { tidal: '778899' }),
      queueItem('t-5', 'Undertow', 'Kai, Ren', { tidal: '990011' }),
    ])
    const loaded = () => new Set(fromId.mock.calls.map(([id]) => id))

    expect(links().map((l) => l.textContent)).toEqual(['Lumen', 'Nova', 'Lumen', 'Rae', 'Sol', 'Kai', 'Ren'])

    expect(await press(link('Night Drive', 'Nova'))).toEqual([
      { type: 'content/LOAD_ARTIST', payload: { artistId: 44 } },
      { type: 'router/PUSH', payload: { pathname: '/artist/44', search: '', replace: false } },
    ])
    expect(loaded()).toEqual(new Set([445566]))

    expect(await press(link('Night Drive', 'Lumen'))).toEqual([
      { type: 'content/LOAD_ARTIST', payload: { artistId: 33 } },
      { type: 'router/PUSH', payload: { pathname: '/artist/33', search: '', replace: false } },
    ])
    expect(loaded()).toEqual(new Set([445566]))

    expect(link('Drift', 'Lumen').closest('.lj-mini-artist')!.textContent).toBe('Lumen · Spotify')

    expect(await press(link('Drift', 'Lumen'))).toEqual([
      { type: 'router/PUSH', payload: { pathname: '/search', search: '?q=Lumen', replace: false } },
    ])
    expect(loaded()).toEqual(new Set([445566]))

    expect(await press(link('Ember', 'Sol'))).toEqual([
      { type: 'content/LOAD_ARTIST', payload: { artistId: 66 } },
      { type: 'router/PUSH', payload: { pathname: '/artist/66', search: '', replace: false } },
    ])
    expect(link('Ember', 'Rae, Sol').closest('.lj-mini-artist')!.textContent).toBe('Rae, Sol')

    expect(await press(link('Undertow', 'Ren'))).toEqual([
      { type: 'router/PUSH', payload: { pathname: '/search', search: '?q=Ren', replace: false } },
    ])
    expect(loaded()).toEqual(new Set([445566, 778899, 990011]))
    fromId.mockRestore()
  })

  it('names the album over a queue cover and opens the album page when the cover is clicked', async () => {
    setFakeMediaItems({
      '112233': { title: 'Aurora', album: { id: 501, title: 'Aurora EP', cover: 'abc' } },
    })
    setFakeRemoteTracks({
      '445566': { artists: [{ name: 'Lumen' }], album: { id: 502, title: 'Night Drive' } },
    })
    const fromId = vi.spyOn(MediaItem, 'fromId')
    const { link, press, selectTrack, dialog } = await openArtistPages([
      { ...queueItem('t-1', 'Aurora', 'Alpha', { tidal: '112233' }), album: 'Aurora LP' },
      { ...queueItem('t-2', 'Night Drive', 'Lumen', { tidal: '445566' }), album: 'Night Drive' },
      { ...queueItem('t-3', 'Drift', 'Lumen', { spotify: '6rqhFgbbKwnb9MLmUQDhG6' }), album: 'Drift EP' },
      queueItem('t-4', 'Ember', 'Kai', { tidal: '778899' }),
    ])
    const covers = () => Array.from(dialog.querySelectorAll<HTMLElement>('.lj-mini-cover'))

    expect(covers().map((cover) => cover.tagName)).toEqual(['BUTTON', 'BUTTON', 'BUTTON', 'SPAN'])
    expect(covers()[0]!.getAttribute('aria-label')).toBe('Album Aurora EP')
    expect(covers()[3]!.getAttribute('aria-hidden')).toBe('true')

    act(() => {
      covers()[0]!.focus()
    })
    await wait(20)
    expect(hoverLabel()?.textContent).toBe('Aurora EP')

    covers()[1]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(hoverLabel()).toBeNull()
    await wait(400)
    expect(hoverLabel()?.textContent).toBe('Night Drive')
    covers()[1]!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    expect(hoverLabel()).toBeNull()

    expect(await press(covers()[0]!)).toEqual([
      { type: 'content/LOAD_ALBUM', payload: { albumId: 501 } },
      { type: 'router/PUSH', payload: { pathname: '/album/501', search: '', replace: false } },
    ])
    expect(fromId).not.toHaveBeenCalled()

    expect(await press(covers()[1]!)).toEqual([
      { type: 'content/LOAD_ALBUM', payload: { albumId: 502 } },
      { type: 'router/PUSH', payload: { pathname: '/album/502', search: '', replace: false } },
    ])

    expect(await press(covers()[2]!)).toEqual([
      { type: 'router/PUSH', payload: { pathname: '/search', search: '?q=Drift%20EP', replace: false } },
    ])
    expect(hoverLabel()).toBeNull()
    expect(selectTrack).not.toHaveBeenCalled()

    act(() => {
      link('Ember', 'Kai').closest('.lj-mini-row')!.querySelector<HTMLButtonElement>('.lj-mini-pick')!.click()
    })
    expect(selectTrack).toHaveBeenCalledWith(3)
    fromId.mockRestore()
  })

  it('names the listener who added a track above the queue avatar, and drops the label when the avatar goes away', async () => {
    document.querySelector('[data-test="playqueue"]')!.insertAdjacentHTML(
      'beforeend',
      '<div data-test="playqueue-item" data-test-media-item-id="112233"><span>Aurora</span><span data-test="duration">3:15</span></div>',
    )
    const session = new SessionClient()
    new QueueAvatarDecorator(unloads, session, {
      trackByNativeUid: () => undefined,
      trackByRoomUid: () => undefined,
      getTidalIdForTrack: (track) => track?.ids?.tidal ?? null,
    })
    unloads.add(() => session.dispose())
    act(() => {
      setSessionRoom(session, { ...sampleRoom, queue: [queueItem('t-1', 'Aurora', 'Alpha', { tidal: '112233' })] }, null)
    })

    const avatar = document.querySelector<HTMLButtonElement>('.lj-track-avatar')!
    expect(avatar.closest('[data-test="playqueue-item"]')).not.toBeNull()
    expect(avatar.getAttribute('aria-label')).toBe('Added by Snowie')
    expect(avatar.hasAttribute('data-tooltip')).toBe(false)

    avatar.dispatchEvent(new MouseEvent('mouseenter'))
    expect(hoverLabel()).toBeNull()
    await wait(400)
    expect(hoverLabel()?.textContent).toBe('Added by Snowie')

    avatar.dispatchEvent(new MouseEvent('mouseleave'))
    expect(hoverLabel()).toBeNull()

    avatar.focus()
    await wait(20)
    expect(hoverLabel()?.textContent).toBe('Added by Snowie')
    avatar.remove()
    await wait(300)
    expect(hoverLabel()).toBeNull()
  })

  it('enlarges the invite QR code on tap and closes it on Escape, a tap or the backdrop, without closing the popover', async () => {
    const session = new SessionClient()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())

    act(() => {
      popover.open(document.querySelector('[data-test="request-queue-button"]'))
    })
    await flushUi()
    act(() => {
      setSessionRoom(session, sampleRoom, null)
    })
    await flushUi()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
    act(() => {
      Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.includes('Invite'))!
        .click()
    })
    await flushUi()

    const frame = dialog.querySelector<HTMLButtonElement>('button.lj-qr-frame')!
    expect(frame.getAttribute('aria-label')).toBe('Enlarge QR code')
    expect(frame.getAttribute('aria-expanded')).toBe('false')
    expect(frame.querySelector('img')).not.toBeNull()
    const overlay = () => document.querySelector<HTMLElement>('.lj-modal-layer')

    act(() => {
      frame.click()
    })
    await flushUi()

    const big = overlay()!.querySelector<HTMLImageElement>('.lj-qr-big-frame img')!
    expect(big.getAttribute('width')).toBe('240')
    expect(big.src).toBe(frame.querySelector('img')!.src)
    expect(overlay()!.querySelector('[role="dialog"]')?.getAttribute('aria-modal')).toBe('true')
    expect(overlay()!.textContent).toContain('ABCD-EFGH')
    expect(overlay()!.textContent).toContain('https://jam.sn0w13.de/join/ABCD-EFGH')
    expect(frame.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(overlay()!.querySelector('.lj-qr-big-frame'))

    act(() => {
      overlay()!.querySelector('.lj-qr-big-frame')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(popover.isOpen()).toBe(true)

    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flushUi()
    expect(overlay()).toBeNull()
    expect(popover.isOpen()).toBe(true)
    expect(frame.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(frame)

    act(() => {
      frame.click()
    })
    await flushUi()
    expect(overlay()).not.toBeNull()
    act(() => {
      overlay()!.querySelector<HTMLElement>('.lj-qr-big-frame')!.click()
    })
    await flushUi()
    expect(overlay()).toBeNull()
    expect(popover.isOpen()).toBe(true)

    act(() => {
      frame.click()
    })
    await flushUi()
    act(() => {
      overlay()!.querySelector<HTMLElement>('.lj-modal-backdrop')!.click()
    })
    await flushUi()
    expect(overlay()).toBeNull()
    expect(popover.isOpen()).toBe(true)
    expect(document.activeElement).toBe(frame)
  })

  it('leaves the platform out of the participant menu subtitle for TIDAL listeners', async () => {
    const session = new SessionClient()
    unloads.add(() => session.dispose())
    act(() => {
      setSessionRoom(session, sampleRoom, null)
    })
    const anchor = document.querySelector<HTMLElement>('[data-test="request-queue-button"]')!
    const subtitle = () => document.querySelector('.lj-ctx-sub')?.textContent

    act(() => {
      openParticipantMenu({ anchor, target: sampleRoom.participants[1]!, session })
    })
    await flushUi()
    expect(subtitle()).toBe('Guest · Spotify')

    act(() => {
      openParticipantMenu({ anchor, target: sampleRoom.participants[0]!, session })
    })
    await flushUi()
    expect(subtitle()).toBe('Host')

    act(() => {
      setSessionRoom(session, { ...sampleRoom, participants: [sampleRoom.participants[0]!, { ...sampleRoom.participants[1]!, canAddTracks: false }] }, null)
      openParticipantMenu({ anchor, target: sampleRoom.participants[1]!, session })
    })
    await flushUi()
    expect(subtitle()).toBe('Guest · Spotify · Add off')
    act(() => {
      unmountParticipantMenu()
    })
  })

  it('updates per-device audio latency trim from LunaJamSettingsView without em dashes', async () => {
    setFakeDeviceMode('shared', 'WEBPLAYER', 'bt-sony')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    act(() => {
      root.render(<LunaJamSettingsView />)
    })
    await flushUi()

    const slider = host.querySelector<HTMLInputElement>('input[type="range"][aria-label="Audio latency trim in milliseconds"]')
    expect(slider).not.toBeNull()
    expect(host.textContent).toContain('bt-sony')
    expect(host.textContent).not.toContain('—')

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(slider, '-45')
      slider!.dispatchEvent(new Event('input', { bubbles: true }))
      slider!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(storage.getDeviceTrimMs('bt-sony')).toBe(-45)
  })

  it('copies the invite link through a hidden field when the clipboard API is missing, and selects the link when copying is impossible', async () => {
    const session = new SessionClient()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())

    act(() => {
      popover.open(document.querySelector('[data-test="request-queue-button"]'))
    })
    await flushUi()
    act(() => {
      setSessionRoom(session, sampleRoom, null)
    })
    await flushUi()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
    act(() => {
      Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.includes('Invite'))!
        .click()
    })
    await flushUi()

    const original = { clipboard: navigator.clipboard, execCommand: document.execCommand }
    const copied: string[] = []
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = () => {
      copied.push((document.activeElement as HTMLTextAreaElement).value)
      return true
    }
    const copyButton = () => dialog.querySelector<HTMLButtonElement>('.lj-invite-meta button')!

    vi.useFakeTimers()

    try {
      await act(async () => {
        copyButton().click()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(copied).toEqual(['https://jam.sn0w13.de/join/ABCD-EFGH'])
      expect(copyButton().textContent).toBe('Copied')
      expect(dialog.querySelector('textarea')).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1800)
      })
      expect(copyButton().textContent).toBe('Copy link')

      document.execCommand = () => false
      await act(async () => {
        copyButton().click()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(copyButton().textContent).toBe('Press Ctrl+C')
      expect(window.getSelection()?.toString()).toBe('https://jam.sn0w13.de/join/ABCD-EFGH')
    } finally {
      vi.useRealTimers()
      Object.defineProperty(navigator, 'clipboard', { value: original.clipboard, configurable: true })
      document.execCommand = original.execCommand
    }
  })

  it('morphs the popover from idle through connecting to the jam and keeps the jam on stage while it leaves', async () => {
    const session = new SessionClient()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())
    new QueueHeaderMount(unloads, session, vi.fn())
    vi.useFakeTimers()

    act(() => {
      popover.open(document.querySelector('[data-test="request-queue-button"]'))
    })
    await settle(30)

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
    const openIndex = () =>
      Array.from(dialog.querySelectorAll('.lj-stage-row')).findIndex((row) => row.classList.contains('is-open'))
    const openRow = () => dialog.querySelector<HTMLElement>('.lj-stage-row.is-open')!
    const liveRow = () => dialog.querySelectorAll<HTMLElement>('.lj-stage-row')[2]!

    const hiddenRows = dialog.querySelectorAll<HTMLElement>('.lj-stage-row[aria-hidden="true"]')
    expect(openIndex()).toBe(0)
    expect(openRow().textContent).toContain('Start a Jam')
    expect(hiddenRows).toHaveLength(2)
    for (const row of hiddenRows) {
      expect(row.querySelector('.lj-stage-clip')!.hasAttribute('inert')).toBe(true)
    }

    act(() => {
      pushState(session, { status: 'connecting' })
    })

    expect(openIndex()).toBe(1)
    expect(openRow().textContent).toContain('Connecting...')
    expect(dialog.querySelectorAll('.lj-mini-row')).toHaveLength(0)

    act(() => {
      setSessionRoom(session, sampleRoom, null)
    })

    expect(openIndex()).toBe(2)
    expect(openRow().textContent).toContain('Jam · 2')
    expect(dialog.querySelectorAll('.lj-mini-row')).toHaveLength(2)

    act(() => {
      session.endRoom()
    })

    expect(openIndex()).toBe(0)
    expect(openRow().textContent).toContain('Start a Jam')
    expect(liveRow().getAttribute('aria-hidden')).toBe('true')
    expect(liveRow().textContent).toContain('Jam · 2')

    const mount = document.querySelector<HTMLElement>('.lj-queue-mount')!
    expect(mount.classList.contains('is-leaving')).toBe(true)
    expect(mount.textContent).toContain('Jam · 2')

    act(() => {
      session.markConnecting()
    })
    expect(openIndex()).toBe(1)
    expect(document.querySelector('.lj-queue-mount')!.classList.contains('is-leaving')).toBe(false)

    act(() => {
      session.leaveRoom()
    })

    await settle(400)

    expect(openIndex()).toBe(0)
    expect(liveRow().textContent).toBe('')
    expect(document.querySelector('.lj-queue-mount')).toBeNull()
  })

  it('shakes the popover on an error and again when the same error repeats', async () => {
    const session = new SessionClient()
    const onJoinJam = vi.fn(() => pushState(session, { error: 'Invalid Jam code or invite link' }))
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam,
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())
    vi.useFakeTimers()

    act(() => {
      popover.open(document.querySelector('[data-test="request-queue-button"]'))
    })
    await settle(30)

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
    const input = dialog.querySelector<HTMLInputElement>('#lj-join-input')!
    const submitBadCode = () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      act(() => {
        setValue.call(input, 'nope')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => {
        input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
    }

    expect(dialog.classList.contains('is-shaking')).toBe(false)

    submitBadCode()

    expect(onJoinJam).toHaveBeenCalledWith('nope', expect.anything())
    expect(dialog.classList.contains('is-shaking')).toBe(true)
    expect(dialog.querySelector('.lj-stage-row.is-open .lj-error')!.textContent).toBe(
      'Invalid Jam code or invite link',
    )

    await settle(430)
    expect(dialog.classList.contains('is-shaking')).toBe(false)

    submitBadCode()
    expect(dialog.classList.contains('is-shaking')).toBe(true)

    act(() => {
      pushState(session, { error: null })
    })
    expect(dialog.querySelector('.lj-error')).toBeNull()
  })

  it('unfolds the invite panel and the listener list, and keeps a closed fold inert', async () => {
    const session = new SessionClient()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())

    act(() => {
      popover.open(document.querySelector('[data-test="request-queue-button"]'))
    })
    await flushUi()
    act(() => {
      setSessionRoom(session, sampleRoom, null)
    })
    await flushUi()

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
    const openRow = () => dialog.querySelector<HTMLElement>('.lj-stage-row.is-open')!
    const folds = openRow().querySelectorAll<HTMLElement>('.lj-fold')
    const clips = openRow().querySelectorAll<HTMLElement>('.lj-fold-clip')

    expect(folds).toHaveLength(4)
    for (const clip of clips) {
      expect(clip.hasAttribute('inert')).toBe(true)
    }

    act(() => {
      Array.from(openRow().querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.includes('Invite'))!
        .click()
    })
    await flushUi()

    expect(folds[0]!.classList.contains('is-open')).toBe(true)
    expect(clips[0]!.hasAttribute('inert')).toBe(false)
    expect(folds[1]!.classList.contains('is-open')).toBe(false)

    act(() => {
      openRow().querySelector<HTMLElement>('.lj-avatar-stack')!.click()
    })
    await flushUi()

    expect(folds[1]!.classList.contains('is-open')).toBe(true)
    expect(clips[1]!.hasAttribute('inert')).toBe(false)
    expect(clips[1]!.textContent).toContain('Listeners (2)')
    expect(clips[1]!.textContent).toContain('· Spotify')
    expect(clips[1]!.textContent).not.toContain('· TIDAL')

    act(() => {
      Array.from(openRow().querySelectorAll<HTMLButtonElement>('.lj-segment-btn'))
        .find((b) => b.textContent?.includes('Host speaker'))!
        .click()
    })
    await flushUi()

    expect(folds[2]!.classList.contains('is-open')).toBe(true)
    expect(clips[2]!.hasAttribute('inert')).toBe(false)
    expect(clips[2]!.textContent).toContain("Playing on Snowie's speaker")
    expect(folds[3]!.classList.contains('is-open')).toBe(false)
  })

  it('fades out a queue row that leaves the list and drops the leftover after the fade', async () => {
    const matchMedia = window.matchMedia
    window.matchMedia = ((query: string) =>
      ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia
    const session = new SessionClient()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())
    vi.useFakeTimers()

    try {
      act(() => {
        popover.open(document.querySelector('[data-test="request-queue-button"]'))
      })
      await settle(30)
      act(() => {
        setSessionRoom(session, sampleRoom, null)
      })
      await settle(30)
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="LunaJam"]')!
      expect(dialog.querySelectorAll('.lj-mini-ghost')).toHaveLength(0)

      act(() => {
        const { room } = session.snapshot()
        pushState(session, { room: { ...room!, queue: room!.queue.slice(1) } })
      })

      const ghosts = dialog.querySelectorAll<HTMLElement>('.lj-mini-ghost')
      expect(ghosts).toHaveLength(1)
      expect(ghosts[0]!.textContent).toContain('Aurora')
      expect(ghosts[0]!.hasAttribute('data-lj-key')).toBe(false)
      expect(dialog.querySelectorAll('[data-lj-key]')).toHaveLength(1)
      expect(dialog.querySelector('[data-lj-key]')!.textContent).toContain('Night Drive')

      await settle(500)
      expect(dialog.querySelectorAll('.lj-mini-ghost')).toHaveLength(0)
    } finally {
      window.matchMedia = matchMedia
    }
  })

  it('closes the participant menu on Escape and leaves the popover open for the next Escape', async () => {
    const session = new SessionClient()
    const popover = new PopoverController({
      session,
      onStartJam: vi.fn(),
      onJoinJam: vi.fn(),
      onSelectTrack: vi.fn(),
    })
    unloads.add(() => popover.unmount())
    unloads.add(() => session.dispose())

    act(() => {
      popover.open(document.querySelector('[data-test="request-queue-button"]'))
    })
    await flushUi()
    act(() => {
      setSessionRoom(session, sampleRoom, null)
    })
    await flushUi()
    act(() => {
      openParticipantMenu({ anchor: document.body, target: sampleRoom.participants[1]!, session })
    })
    await flushUi()
    const pressEscape = async () => {
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await wait(260)
    }

    expect(document.querySelector('.lj-ctx-layer')).not.toBeNull()
    await pressEscape()
    expect(document.querySelector('.lj-ctx-layer')).toBeNull()
    expect(popover.isOpen()).toBe(true)
    expect(document.querySelector('[role="dialog"][aria-label="LunaJam"]')).not.toBeNull()

    await pressEscape()
    expect(popover.isOpen()).toBe(false)
  })
})
