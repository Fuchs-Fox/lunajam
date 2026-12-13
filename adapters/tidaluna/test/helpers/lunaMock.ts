import { createElement, type ReactNode } from 'react'

type InterceptFn = (payload: unknown, type: string) => unknown

const storeState = {
  session: {
    countryCode: 'US',
  },
  user: {
    meta: {
      id: 424242,
      artistId: undefined as number | undefined,
      profileName: 'Alex',
      username: 'alex',
      picture: 'aa-bb-cc-dd',
      countryCode: 'US',
    },
  },
  player: {
    activeDeviceId: 'dac-usb',
    activeDeviceMode: 'shared' as 'shared' | 'exclusive',
    availableDevices: [] as Array<{ id?: string; name?: string }>,
  },
  activePlayer: {
    activePlayer: 'WEBPLAYER',
  },
  content: {
    mediaItems: {} as Record<string, unknown>,
  },
  playQueue: {
    currentIndex: 0,
    shuffleModeEnabled: false,
    uniqueIdCounter: 10,
    elements: [] as Array<{ uid: string; mediaItemId: string; priority: string; context: { type: string } }>,
    originalSource: [] as Array<{ uid: string; mediaItemId: string; priority: string; context: { type: string } }>,
  },
  playbackControls: {
    desiredPlaybackState: 'PAUSED',
    latestCurrentTime: 0,
    latestPlayTime: 0,
    playbackContext: {
      actualProductId: '',
      actualDuration: 200,
    },
  },
}

let mockPluginStorage: Record<string, unknown> = {}
let isrcCatalog: Record<string, { id: string; title?: string; artist?: string; duration?: number }> = {}
let unavailableIds = new Set<string>()
let videoOnlyIds = new Set<string>()
let searchResults: Array<{ id: string | number; duration?: number; isrc?: string | null }> = []

type FakeArtist = { id?: string | number; name: string }
type FakeAlbum = { id?: string | number; title: string }
let remoteTracks: Record<string, { artists?: FakeArtist[]; album?: FakeAlbum }> = {}

const interceptMap = new Map<string, Set<InterceptFn>>()
const dispatched: Array<{ type: string; payload: unknown }> = []
const stateListeners = new Set<(s: string) => void>()
const transitionListeners = new Set<(item: unknown) => void>()
const storeSubscribers = new Set<() => void>()

export function resetLunaMock(): void {
  storeState.player.activeDeviceId = 'dac-usb'
  storeState.player.activeDeviceMode = 'shared'
  storeState.activePlayer.activePlayer = 'WEBPLAYER'
  storeState.content.mediaItems = {}
  storeState.playQueue.currentIndex = 0
  storeState.playQueue.elements = []
  storeState.playQueue.originalSource = []
  storeState.playbackControls.desiredPlaybackState = 'PAUSED'
  storeState.playbackControls.latestCurrentTime = 0
  storeState.playbackControls.latestPlayTime = 0
  storeState.playbackControls.playbackContext.actualProductId = ''
  storeState.playbackControls.playbackContext.actualDuration = 200
  mockPluginStorage = {}
  isrcCatalog = {}
  unavailableIds = new Set()
  videoOnlyIds = new Set()
  searchResults = []
  remoteTracks = {}
  interceptMap.clear()
  dispatched.length = 0
  stateListeners.clear()
  transitionListeners.clear()
  storeSubscribers.clear()
}

export function setMockPluginStorage(raw: Record<string, unknown>): void {
  mockPluginStorage = { ...raw }
}

export function getMockPluginStorage(): Record<string, unknown> {
  return mockPluginStorage
}

export function setFakeDeviceMode(
  mode: 'shared' | 'exclusive',
  activePlayer = 'WEBPLAYER',
  deviceId = 'dac-usb',
): void {
  storeState.player.activeDeviceMode = mode
  storeState.activePlayer.activePlayer = activePlayer
  storeState.player.activeDeviceId = deviceId
}

export function setFakeIsrcCatalog(
  map: Record<string, { id: string; title?: string; artist?: string; duration?: number }>,
): void {
  isrcCatalog = { ...map }
}

export function setFakeSearchResults(
  items: Array<{ id: string | number; duration?: number; isrc?: string | null }>,
): void {
  searchResults = [...items]
}

export function setFakeMediaItems(
  items: Record<string, { title: string; version?: string | null; duration?: number; isrc?: string | null; artists?: FakeArtist[]; album?: FakeAlbum & { cover: string } }>,
): void {
  const wrapped = Object.fromEntries(Object.entries(items).map(([id, item]) => [id, { type: 'track', item }]))
  storeState.content.mediaItems = { ...storeState.content.mediaItems, ...wrapped }
}

export function setFakeRemoteTracks(tracks: Record<string, { artists: FakeArtist[]; album?: FakeAlbum }>): void {
  remoteTracks = { ...tracks }
}

export function setFakeUnavailableTracks(ids: string[]): void {
  unavailableIds = new Set(ids)
}

export function setFakeVideoOnlyTracks(ids: string[]): void {
  videoOnlyIds = new Set(ids)
}

export function setFakeCurrentTime(currentTimeSec: number, playTimeSec = currentTimeSec): void {
  storeState.playbackControls.latestCurrentTime = currentTimeSec
  storeState.playbackControls.latestPlayTime = playTimeSec
}

export function setFakePlaybackContext(actualProductId: string, timeSec = 0): void {
  storeState.playbackControls.playbackContext.actualProductId = actualProductId
  storeState.playbackControls.latestCurrentTime = timeSec
  storeState.playbackControls.latestPlayTime = timeSec
}

export function setFakeQueue(elements: Array<{ uid: string; mediaItemId: string }>, currentIndex = 0): void {
  storeState.playQueue.elements = elements.map((e) => ({
    ...e,
    priority: 'priority_none',
    context: { type: 'UNKNOWN' },
  }))
  storeState.playQueue.originalSource = [...storeState.playQueue.elements]
  storeState.playQueue.currentIndex = currentIndex
  for (const el of elements) {
    storeState.content.mediaItems[String(el.mediaItemId)] = { type: 'track', item: { id: el.mediaItemId } }
  }
}

export function getDispatched(): Array<{ type: string; payload: unknown }> {
  return dispatched
}

export const Tracer = () => ({
  errSignal: { _: undefined as unknown },
  trace: {
    log: () => {},
    warn: () => {},
    err: Object.assign(() => {}, { withContext: () => () => {} }),
  },
})

export const ReactiveStore = {
  async getPluginStorage<T extends Record<string, unknown>>(_name: string, defaults: T): Promise<T> {
    const merged = { ...defaults, ...mockPluginStorage } as T
    mockPluginStorage = merged
    return merged
  },
}

export class StyleTag {
  constructor(
    public readonly id: string,
    _unloads: Set<() => void>,
    public css?: string,
  ) {}
  remove(): void {}
  add(): void {}
}

export const redux = {
  store: {
    getState: () => storeState,
    subscribe(cb: () => void) {
      storeSubscribers.add(cb)
      return () => storeSubscribers.delete(cb)
    },
  },
  actions: new Proxy<Record<string, (payload?: unknown) => void>>(
    {},
    {
      get(_target, prop: string) {
        return (payload?: unknown) => {
          const handlers = interceptMap.get(prop)
          if (handlers) {
            for (const fn of handlers) {
              if (fn(payload, prop) === true) return
            }
          }
          dispatched.push({ type: prop, payload })
          if (prop === 'playQueue/RESET' && payload && typeof payload === 'object') {
            const p = payload as typeof storeState.playQueue
            if (Array.isArray(p.elements)) storeState.playQueue.elements = p.elements
            if (typeof p.currentIndex === 'number') storeState.playQueue.currentIndex = p.currentIndex
          } else if (prop === 'playQueue/MOVE_TO' && typeof payload === 'number') {
            storeState.playQueue.currentIndex = payload
            const el = storeState.playQueue.elements[payload]
            if (el) storeState.playbackControls.playbackContext.actualProductId = String(el.mediaItemId)
          } else if (prop === 'playQueue/SET_CURRENT_INDEX' && typeof payload === 'number') {
            storeState.playQueue.currentIndex = payload
          } else if (prop === 'playQueue/ADD_NEXT' || prop === 'playQueue/ADD_LAST') {
            const p = payload as { mediaItemIds: string[]; offset?: number }
            const queue = storeState.playQueue
            let at = queue.currentIndex + 1
            if (prop === 'playQueue/ADD_NEXT') {
              if (p.offset) at += p.offset
            } else {
              const lastKept = queue.elements.findLastIndex((el) => el.priority !== 'priority_none')
              if (lastKept !== -1) at = lastKept + 1
            }
            const added = p.mediaItemIds.map((id) => {
              queue.uniqueIdCounter += 1
              storeState.content.mediaItems[id] ??= { id }
              return { uid: `pq__${queue.uniqueIdCounter}`, mediaItemId: id, priority: 'priority_none', context: { type: 'UNKNOWN' } }
            })
            queue.elements.splice(at, 0, ...added)
          } else if (prop === 'playQueue/REMOVE_ELEMENT' && payload && typeof payload === 'object') {
            const uid = (payload as { uid: string }).uid
            const queue = storeState.playQueue
            const idx = queue.elements.findIndex((el) => el.uid === uid)
            if (idx !== -1 && idx !== queue.currentIndex) {
              queue.elements.splice(idx, 1)
              if (idx < queue.currentIndex) queue.currentIndex -= 1
            }
          } else if (prop === 'playQueue/MOVE_TRACK' && payload && typeof payload === 'object') {
            const { fromIndex, toIndex } = payload as { fromIndex: number; toIndex: number }
            const elements = storeState.playQueue.elements
            const to = toIndex > elements.length ? elements.length - 1 : toIndex
            const from = fromIndex < to ? fromIndex : fromIndex + 1
            const copy = [...elements]
            copy.splice(to, 0, elements[fromIndex]!)
            copy.splice(from, 1)
            storeState.playQueue.elements = copy
          } else if (prop === 'playbackControls/PLAY') {
            storeState.playbackControls.desiredPlaybackState = 'PLAYING'
          } else if (prop === 'playbackControls/PAUSE') {
            storeState.playbackControls.desiredPlaybackState = 'PAUSED'
          } else if (prop === 'playbackControls/SEEK' && typeof payload === 'number') {
            storeState.playbackControls.latestCurrentTime = payload
          }
          storeState.playQueue = { ...storeState.playQueue, elements: [...storeState.playQueue.elements] }
          for (const cb of storeSubscribers) cb()
        }
      },
    },
  ),
  intercept(types: string | string[], unloads: Set<() => void>, cb: InterceptFn) {
    const arr = Array.isArray(types) ? types : [types]
    for (const t of arr) {
      let set = interceptMap.get(t)
      if (!set) {
        set = new Set()
        interceptMap.set(t, set)
      }
      set.add(cb)
    }
    const off = () => {
      for (const t of arr) interceptMap.get(t)?.delete(cb)
    }
    unloads.add(off)
    return off
  },
}

export const PlayState = {
  get playQueue() {
    return storeState.playQueue
  },
  get playbackControls() {
    return storeState.playbackControls
  },
  get playbackContext() {
    return storeState.playbackControls.playbackContext
  },
  get currentTime() {
    return storeState.playbackControls.latestCurrentTime
  },
  get playTime() {
    return storeState.playbackControls.latestPlayTime
  },
  get playing() {
    return storeState.playbackControls.desiredPlaybackState === 'PLAYING'
  },
  play() {
    redux.actions['playbackControls/PLAY']?.()
  },
  pause() {
    redux.actions['playbackControls/PAUSE']?.()
  },
  next() {
    redux.actions['playQueue/MOVE_NEXT']?.()
  },
  previous() {
    redux.actions['playQueue/MOVE_PREVIOUS']?.()
  },
  moveTo(i: number) {
    redux.actions['playQueue/MOVE_TO']?.(i)
  },
  seek(s: number) {
    redux.actions['playbackControls/SEEK']?.(s)
  },
  updatePlayQueue(pq: Partial<typeof storeState.playQueue>) {
    redux.actions['playQueue/RESET']?.({ ...storeState.playQueue, ...pq })
  },
  onState(_unloads: Set<() => void>, cb: (s: string) => void) {
    stateListeners.add(cb)
    return () => stateListeners.delete(cb)
  },
}

export const MediaItem = {
  async fromId(id: string | number, contentType?: 'track' | 'video') {
    const key = String(id)
    if (unavailableIds.has(key)) return undefined
    if (videoOnlyIds.has(key) && contentType !== 'video') return undefined
    const track = {
      id: key,
      title: `Song ${key}`,
      artists: remoteTracks[key]?.artists ?? [{ name: 'Artist' }],
      album: remoteTracks[key]?.album ?? { title: 'Album' },
      duration: 210,
      isrc: `USRC${key.slice(0, 8).padEnd(8, '0')}`,
    }
    storeState.content.mediaItems[key] = { type: contentType ?? 'track', item: track }
    return {
      id: key,
      duration: 210,
      tidalItem: track,
      async title() {
        return track.title
      },
      async artists() {
        return [Promise.resolve({ name: 'Artist' })]
      },
      async album() {
        return {
          async title() {
            return 'Album'
          },
        }
      },
      async coverUrl() {
        return `https://resources.tidal.com/images/${key}/320x320.jpg`
      },
    }
  },
  async fromIsrc(isrc: string) {
    const hit = isrcCatalog[isrc.toUpperCase()]
    if (!hit) return undefined
    return this.fromId(hit.id)
  },
  async fromPlaybackContext() {
    const id = storeState.playbackControls.playbackContext.actualProductId
    return id ? this.fromId(id) : undefined
  },
  onMediaTransition(_unloads: Set<() => void>, cb: (item: unknown) => void) {
    transitionListeners.add(cb)
    return () => transitionListeners.delete(cb)
  },
}

export const ContextMenu = {
  addButton() {
    return {
      text: '',
      onClick() {},
      async show() {},
      hide() {},
    }
  },
  onMediaItem() {},
}

export const ipcRenderer = {
  onOpenUrl() {},
}

export const TidalApi = {
  queryArgs() {
    return 'countryCode=US&deviceType=DESKTOP&locale=en_US'
  },
  async getAuthHeaders() {
    return {}
  },
  async fetch<T>(url: string): Promise<T | undefined> {
    if (url.includes('/v1/search/tracks')) {
      return { items: searchResults } as unknown as T
    }
    return undefined
  },
}

export const LunaSettings = ({ children }: { children?: ReactNode }) =>
  createElement('div', { className: 'mock-luna-settings' }, children)

export const LunaSwitchSetting = ({
  title,
  checked,
  disabled,
  onChange,
}: {
  title: string
  checked: boolean
  disabled?: boolean
  onChange: (ev: unknown, checked: boolean) => void
}) =>
  createElement(
    'label',
    null,
    createElement('input', {
      type: 'checkbox',
      'aria-label': title,
      checked,
      disabled,
      onChange: (ev: { target: { checked: boolean } }) => onChange(ev, ev.target.checked),
    }),
    title,
  )

export const LunaSelectSetting = ({
  title,
  value,
  onChange,
  children,
}: {
  title: string
  value: string
  onChange: (ev: { target: { value: unknown } }) => void
  children?: ReactNode
}) =>
  createElement(
    'label',
    null,
    title,
    createElement(
      'select',
      {
        'aria-label': title,
        value,
        onChange: (ev: { target: { value: string } }) => onChange(ev),
      },
      children,
    ),
  )

export const LunaSelectItem = ({ value, children }: { value: string; children?: ReactNode }) =>
  createElement('option', { value }, children)

export const LunaTextSetting = ({
  title,
  value,
  onChange,
  onBlur,
}: {
  title: string
  value: string
  onChange: (ev: { target: { value: string } }) => void
  onBlur?: () => void
}) =>
  createElement(
    'label',
    null,
    title,
    createElement('input', {
      type: 'text',
      'aria-label': title,
      value,
      onChange: (ev: { target: { value: string } }) => onChange(ev),
      onBlur,
    }),
  )
