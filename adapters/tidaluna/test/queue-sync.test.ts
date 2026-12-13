import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CanonicalTrack,
  CanonicalTrackInput,
  ParticipantProfile,
  RoomState,
} from '@everything-jam/protocol'
import { TidalQueueSync } from '../plugins/lunajam/src/tidal/queueSync'
import {
  MediaItem,
  PlayState,
  TidalApi,
  getDispatched,
  resetLunaMock,
  redux,
  setFakeMediaItems,
  setFakePlaybackContext,
  setFakeQueue,
  setFakeSearchResults,
} from './helpers/lunaMock'

const host: ParticipantProfile = { cid: 'host', name: 'Host', avatarUrl: null, platform: 'tidal' }
const guest: ParticipantProfile = { cid: 'guest', name: 'Guest', avatarUrl: null, platform: 'web' }

function track(uid: string, tidalId?: string, addedBy = host): CanonicalTrack {
  return {
    uid,
    title: uid,
    artist: 'Artist',
    durationMs: 1000,
    ids: tidalId ? { tidal: tidalId } : { spotify: `sp-${uid}` },
    addedBy,
  }
}

function roomOf(queue: CanonicalTrack[], currentIndex = 0): RoomState {
  return {
    code: 'ABCD-EFGH',
    hostCid: 'host',
    allowGuestControl: true,
    allowGuestAdd: true,
    participants: [],
    queue,
    queueRev: 1,
    currentIndex,
    anchor: {
      epochSeq: 1,
      trackUid: queue[currentIndex]?.uid ?? null,
      playing: true,
      anchorPosMs: 0,
      anchorServerMs: Date.now(),
    },
  }
}

function longQueue(length = 120) {
  return Array.from({ length }, (_, i) => ({ uid: `n${i}`, mediaItemId: String(1000 + i) }))
}

function makeSync(getRoom: () => RoomState | null, getRole: () => 'host' | 'guest' | null, canGuestEdit = false) {
  const unloads = new Set<() => void>()
  const replaced: Array<[CanonicalTrackInput[], number]> = []
  const moved: Array<[number, number]> = []
  const unresolvable: CanonicalTrack[] = []
  const send = { ok: true }
  const sync = new TidalQueueSync(unloads, {
    isActive: () => Boolean(getRoom()),
    getRole,
    canGuestEdit: () => canGuestEdit,
    canGuestAdd: () => canGuestEdit,
    getLocalProfile: () => host,
    getRoom,
    onGuestAdd: () => {},
    onGuestMove: (from, to) => moved.push([from, to]),
    onGuestRemove: () => {},
    onGuestSelectIndex: () => {},
    onHostReplaceQueue: (queue, currentIndex) => {
      replaced.push([queue, currentIndex])
      return send.ok
    },
    onEnrichTrack: () => {},
    onUnresolvableTrack: (t) => unresolvable.push(t),
    onStartJamWithTracks: () => {},
    onRestricted: () => {},
    onAddRestricted: () => {},
  })
  return {
    sync,
    replaced,
    moved,
    unresolvable,
    send,
    actionsSince(mark: number) {
      return getDispatched().slice(mark).map((d) => d.type)
    },
    dispose() {
      for (const fn of unloads) fn()
    },
  }
}

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('TidalQueueSync host queue and seeding', () => {
  beforeEach(() => {
    resetLunaMock()
    setFakeSearchResults([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('never resets or truncates the host queue when the room is a window of a longer queue', () => {
    setFakeQueue(longQueue(), 60)
    setFakePlaybackContext('1060')
    const native = PlayState.playQueue.elements
    const slice = native.slice(11, 61)
    const window = slice.map((el, i) => track(`seed-${i}-${el.uid}`, String(el.mediaItemId)))
    const room = roomOf(window, 49)
    const h = makeSync(() => room, () => 'host')

    h.sync.applyRoomToNative(room)

    expect(h.actionsSince(0)).not.toContain('playQueue/RESET')
    expect(h.actionsSince(0)).not.toContain('playQueue/MOVE_TO')
    expect(PlayState.playQueue.elements).toHaveLength(120)
    expect(PlayState.playQueue.elements.every((el, i) => el.uid === native[i]!.uid)).toBe(true)
    expect(PlayState.playQueue.currentIndex).toBe(60)
    h.dispose()
  })

  it('brings guest-added tracks to the host through native add actions instead of a queue reset', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }, { uid: 'n1', mediaItemId: 'b' }, { uid: 'n2', mediaItemId: 'c' }], 0)
    for (const el of PlayState.playQueue.elements) el.priority = 'priority_keep'
    setFakePlaybackContext('a')
    const base = [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c')]
    let room = roomOf(base, 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)
    const mark = getDispatched().length

    room = roomOf([...base, track('g-last', 'g1', guest)], 0)
    h.sync.applyRoomToNative(room)

    expect(h.actionsSince(mark)).toEqual(['playQueue/ADD_LAST'])
    expect(getDispatched().at(-1)?.payload).toMatchObject({ mediaItemIds: ['g1'] })
    expect(PlayState.playQueue.elements.map((el) => el.mediaItemId)).toEqual(['a', 'b', 'c', 'g1'])
    expect(PlayState.playQueue.currentIndex).toBe(0)

    const mark2 = getDispatched().length
    room = roomOf([base[0]!, track('g-next', 'g2', guest), base[1]!, base[2]!], 0)
    h.sync.applyRoomToNative(room)

    expect(h.actionsSince(mark2)).toEqual(['playQueue/ADD_NEXT'])
    expect(PlayState.playQueue.elements.slice(0, 3).map((el) => el.mediaItemId)).toEqual(['a', 'g2', 'b'])
    h.dispose()
  })

  it('queues guest additions right after the current track while the room is only a window', () => {
    setFakeQueue(longQueue(), 60)
    setFakePlaybackContext('1060')
    const slice = PlayState.playQueue.elements.slice(11, 61)
    const window = slice.map((el, i) => track(`seed-${i}-${el.uid}`, String(el.mediaItemId)))
    let room = roomOf(window, 49)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)
    const mark = getDispatched().length

    room = roomOf([...window, track('g-win', 'g9', guest)], 49)
    h.sync.applyRoomToNative(room)

    expect(h.actionsSince(mark)).toEqual(['playQueue/ADD_NEXT'])
    expect(PlayState.playQueue.elements).toHaveLength(121)
    expect(PlayState.playQueue.elements[61]?.mediaItemId).toBe('g9')
    h.dispose()
  })

  it('follows a queue selection made by someone else and mirrors a queue removal natively', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }, { uid: 'n1', mediaItemId: 'b' }, { uid: 'n2', mediaItemId: 'c' }], 0)
    setFakePlaybackContext('a')
    const base = [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c')]
    let room = roomOf(base, 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)
    const mark = getDispatched().length

    room = roomOf(base, 2)
    h.sync.applyRoomToNative(room)

    expect(h.actionsSince(mark)).toEqual(['playQueue/MOVE_TO'])
    expect(getDispatched().at(-1)?.payload).toBe(2)

    h.sync.applyQueueOp({ kind: 'remove', uid: 'r-b', currentIndex: 2 })

    const removal = getDispatched().filter((d) => d.type === 'playQueue/REMOVE_ELEMENT')
    expect(removal).toHaveLength(1)
    expect(removal[0]?.payload).toEqual({ uid: 'n1' })
    expect(PlayState.playQueue.elements.map((el) => el.mediaItemId)).toEqual(['a', 'c'])
    h.dispose()
  })

  it('mirrors a guest move natively only while the room order matches the native order', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }, { uid: 'n1', mediaItemId: 'b' }, { uid: 'n2', mediaItemId: 'c' }], 0)
    setFakePlaybackContext('a')
    const base = [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c')]
    const room = roomOf(base, 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)
    const mark = getDispatched().length

    h.sync.applyQueueOp({ kind: 'move', fromIndex: 2, toIndex: 1, currentIndex: 0 })

    expect(h.actionsSince(mark)).toEqual(['playQueue/MOVE_TRACK'])
    expect(getDispatched().at(-1)?.payload).toEqual({ fromIndex: 2, toIndex: 1 })
    h.dispose()
  })

  it('builds the start seed synchronously from the redux store without touching MediaItem', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: '55' }], 0)
    setFakeMediaItems({
      '55': {
        title: 'Song',
        version: 'Remastered',
        duration: 200,
        isrc: 'USRC12345678',
        artists: [{ name: 'Ann' }, { name: 'Bob' }],
        album: { title: 'Album X', cover: 'aa-bb-cc-dd' },
      },
    })
    const fromId = vi.spyOn(MediaItem, 'fromId')
    const h = makeSync(() => null, () => null)

    const seed = h.sync.snapshotSeedQueue()

    expect(fromId).not.toHaveBeenCalled()
    expect(seed.currentIndex).toBe(0)
    expect(seed.queue[0]).toMatchObject({
      title: 'Song (Remastered)',
      artist: 'Ann, Bob',
      album: 'Album X',
      durationMs: 200000,
      isrc: 'USRC12345678',
      ids: { tidal: '55' },
      coverUrl: 'https://resources.tidal.com/images/aa/bb/cc/dd/320x320.jpg',
    })
    expect(h.sync.snapshotInputsFromTrackIds(['55'])[0]?.title).toBe('Song (Remastered)')
    h.dispose()
  })

  it('fills in a placeholder title once TIDAL has loaded the track into the store', async () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: '77' }], 0)
    let room: RoomState | null = null
    const h = makeSync(() => room, () => 'host')
    const seed = h.sync.snapshotSeedQueue()
    expect(seed.queue[0]).toMatchObject({ title: 'Track 77', artist: 'TIDAL' })

    await MediaItem.fromId('77')
    room = roomOf(
      seed.queue.map((t) => ({ ...t, addedBy: host })),
      0,
    )
    h.sync.applyRoomToNative(room)
    h.sync.scheduleHostReconcile()
    await waitFor(() => h.replaced.length === 1)

    const [queue] = h.replaced[0]!
    expect(queue[0]).toMatchObject({
      uid: seed.queue[0]?.uid,
      title: 'Song 77',
      artist: 'Artist',
      album: 'Album',
      durationMs: 210000,
      ids: { tidal: '77' },
    })
    h.dispose()
  })

  it('keeps room ids stable when the shared window slides over a long queue', async () => {
    setFakeQueue(longQueue(), 60)
    setFakePlaybackContext('1060')
    const native = PlayState.playQueue.elements
    const window = native.slice(11, 61).map((el, i) => track(`seed-${i}-${el.uid}`, String(el.mediaItemId)))
    const room = roomOf(window, 49)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)

    PlayState.playQueue.currentIndex = 62
    h.sync.scheduleHostReconcile()
    await waitFor(() => h.replaced.length === 1)

    const [queue, relIndex] = h.replaced[0]!
    expect(relIndex).toBe(22)
    expect(queue).toHaveLength(80)
    expect(queue[0]?.uid).toBe(window[29]?.uid)
    expect(queue[20]?.uid).toBe(window[49]?.uid)
    expect(queue[21]?.uid?.startsWith('host-')).toBe(true)
    expect(queue[0]?.ids.tidal).toBe('1040')
    expect(queue[22]?.ids.tidal).toBe('1062')
    h.dispose()
  })

  it('resolves at most four foreign tracks at once and reports each unresolvable track once', async () => {
    let inFlight = 0
    let maxInFlight = 0
    vi.spyOn(TidalApi, 'fetch').mockImplementation(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight -= 1
      return { items: [] }
    })
    const foreign = Array.from({ length: 9 }, (_, i) => track(`f${i}`))
    let room = roomOf(foreign, 0)
    const h = makeSync(() => room, () => 'guest')

    h.sync.applyRoomToNative(room)
    await waitFor(() => h.unresolvable.length === 9)
    expect(maxInFlight).toBeLessThanOrEqual(4)

    room = roomOf(foreign, 0)
    h.sync.applyRoomToNative(room)
    await new Promise((r) => setTimeout(r, 40))

    expect(h.unresolvable).toHaveLength(9)
    expect(new Set(h.unresolvable.map((t) => t.uid)).size).toBe(9)
    h.dispose()
  })

  const settleReconcile = () => new Promise((r) => setTimeout(r, 25))
  const four = [
    { uid: 'n0', mediaItemId: 'a' },
    { uid: 'n1', mediaItemId: 'b' },
    { uid: 'n2', mediaItemId: 'c' },
    { uid: 'n3', mediaItemId: 'd' },
  ]
  const fourRoom = [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c'), track('r-d', 'd')]
  const nativeOrder = () => PlayState.playQueue.elements.map((el) => el.mediaItemId)

  it('sends the room window only when it changed, although the store hands out a new array on every action', async () => {
    setFakeQueue(four.slice(0, 2), 0)
    setFakePlaybackContext('a')
    const base = fourRoom.slice(0, 2)
    const room = roomOf(base, 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)

    const before = PlayState.playQueue.elements
    for (let i = 0; i < 20; i++) redux.actions['playbackControls/SEEK']?.(1)
    await settleReconcile()
    expect(PlayState.playQueue.elements).not.toBe(before)
    expect(h.replaced).toHaveLength(1)

    redux.actions['playQueue/ADD_LAST']?.({ context: { type: 'UNKNOWN' }, mediaItemIds: ['c'] })
    await settleReconcile()
    expect(h.replaced).toHaveLength(2)
    expect(h.replaced[1]![0].map((t) => t.ids.tidal)).toEqual(nativeOrder())

    for (let i = 0; i < 20; i++) redux.actions['playbackControls/SEEK']?.(2)
    await settleReconcile()
    expect(h.replaced).toHaveLength(2)
    h.dispose()
  })

  it('tries the room window again while the relay cannot take it', async () => {
    setFakeQueue(four.slice(0, 2), 0)
    setFakePlaybackContext('a')
    const room = roomOf(fourRoom.slice(0, 2), 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)

    h.send.ok = false
    for (let i = 0; i < 3; i++) {
      h.sync.scheduleHostReconcile()
      await settleReconcile()
    }
    expect(h.replaced).toHaveLength(3)

    h.send.ok = true
    for (let i = 0; i < 3; i++) {
      h.sync.scheduleHostReconcile()
      await settleReconcile()
    }
    expect(h.replaced).toHaveLength(4)
    h.dispose()
  })

  it('keeps a guest on the track TIDAL already moved to while the room index is still behind', () => {
    setFakeQueue(four.slice(0, 2), 1)
    const room = roomOf(fourRoom.slice(0, 2), 0)
    const h = makeSync(() => room, () => 'guest')
    const mark = getDispatched().length

    h.sync.applyRoomToNative(room)

    expect(h.actionsSince(mark)).not.toContain('playQueue/RESET')
    expect(PlayState.playQueue.currentIndex).toBe(1)

    h.sync.applyRoomToNative(roomOf([fourRoom[0]!, fourRoom[2]!], 0))
    expect(h.actionsSince(mark)).toContain('playQueue/RESET')
    expect(nativeOrder()).toEqual(['a', 'c'])
    h.dispose()
  })

  it('lands a reordered track on the same slot in the room and in TIDAL', () => {
    setFakeQueue(four, 0)
    setFakePlaybackContext('a')
    let room = roomOf(fourRoom, 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)

    const moved = (fromIndex: number, toIndex: number, order: string[]) => {
      h.sync.applyQueueOp({ kind: 'move', fromIndex, toIndex, currentIndex: 0 })
      expect(nativeOrder()).toEqual(order)
      room = roomOf(order.map((id) => fourRoom.find((t) => t.ids.tidal === id)!), 0)
      h.sync.applyRoomToNative(room)
    }

    moved(0, 2, ['b', 'c', 'a', 'd'])
    moved(3, 1, ['b', 'd', 'c', 'a'])
    moved(1, 3, ['b', 'c', 'a', 'd'])
    h.dispose()
  })

  it('turns a drag by a guest into the slot TIDAL itself would have used', () => {
    setFakeQueue(four, 0)
    const room = roomOf(fourRoom, 0)
    const h = makeSync(() => room, () => 'guest', true)
    h.sync.applyRoomToNative(room)
    const mark = getDispatched().length

    redux.actions['playQueue/MOVE_TRACK']?.({ fromIndex: 0, toIndex: 2 })
    redux.actions['playQueue/MOVE_TRACK']?.({ fromIndex: 3, toIndex: 1 })
    redux.actions['playQueue/MOVE_TRACK']?.({ fromIndex: 0, toIndex: 4 })

    expect(h.moved).toEqual([
      [0, 1],
      [3, 1],
      [0, 3],
    ])
    expect(getDispatched().slice(mark)).toHaveLength(0)
    h.dispose()
  })

  it('does not drag the host back when the echo of its own queue arrives after it skipped on', () => {
    setFakeQueue(four, 0)
    setFakePlaybackContext('a')
    let room = roomOf(fourRoom, 0)
    const h = makeSync(() => room, () => 'host')
    h.sync.applyRoomToNative(room)
    PlayState.playQueue.currentIndex = 2
    setFakePlaybackContext('c')

    room = roomOf(fourRoom, 1)
    h.sync.applyQueueOp({ kind: 'replace', queue: [], currentIndex: 1 })
    const mark = getDispatched().length
    h.sync.applyRoomToNative(room)
    expect(h.actionsSince(mark)).not.toContain('playQueue/MOVE_TO')

    room = roomOf(fourRoom, 0)
    h.sync.applyRoomToNative(room)
    expect(h.actionsSince(mark)).toContain('playQueue/MOVE_TO')
    expect(PlayState.playQueue.currentIndex).toBe(0)
    h.dispose()
  })
})
