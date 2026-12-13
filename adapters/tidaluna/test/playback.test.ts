import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalTrack, PlaybackAnchor, RoomState } from '@everything-jam/protocol'
import { ClockSync } from '@everything-jam/sync-engine'
import { TidalPlaybackBridge } from '../plugins/lunajam/src/tidal/playback'
import {
  MediaItem,
  PlayState,
  getDispatched,
  redux,
  resetLunaMock,
  setFakePlaybackContext,
  setFakeQueue,
  setFakeUnavailableTracks,
  setFakeVideoOnlyTracks,
} from './helpers/lunaMock'

function track(uid: string, tidalId: string): CanonicalTrack {
  return {
    uid,
    title: uid,
    artist: 'Artist',
    durationMs: 200000,
    ids: { tidal: tidalId },
    addedBy: { cid: 'host', name: 'Host', avatarUrl: null, platform: 'tidal' },
  }
}

function anchorOf(uid: string | null): PlaybackAnchor {
  return { epochSeq: 1, trackUid: uid, playing: true, anchorPosMs: 0, anchorServerMs: Date.now() }
}

function makeBridge(
  role: () => 'host' | 'guest' | null,
  getRoom: () => RoomState | null,
  anchor: () => PlaybackAnchor | null,
  audioMode: () => 'synced' | 'speaker' = () => 'synced',
) {
  const unloads = new Set<() => void>()
  const sent: PlaybackAnchor[] = []
  const telemetry: number[] = []
  const clock = new ClockSync()
  const bridge = new TidalPlaybackBridge(unloads, {
    isActive: () => Boolean(getRoom()),
    getRole: role,
    getAudioMode: audioMode,
    canGuestControl: () => false,
    getClock: () => clock,
    getCurrentAnchor: anchor,
    getCurrentQueue: () => getRoom()?.queue ?? [],
    getCurrentIndex: () => getRoom()?.currentIndex ?? -1,
    getTidalIdForTrack: (t) => t?.ids.tidal ?? null,
    onHostBroadcastAnchor: (a) => sent.push(a),
    onGuestControl: () => {},
    onTelemetry: () => {
      telemetry.push(Date.now())
    },
    onRestricted: () => {},
  })
  return {
    bridge,
    sent,
    telemetry,
    actionsSince(mark: number) {
      return getDispatched().slice(mark).map((d) => d.type)
    },
    dispose() {
      for (const fn of unloads) fn()
    },
  }
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
}

describe('TidalPlaybackBridge anchors and guest sync', () => {
  beforeEach(() => {
    resetLunaMock()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('names the track that is really playing in host anchors and stays silent during foreign playback', () => {
    const room: RoomState = {
      code: 'ABCD-EFGH',
      hostCid: 'host',
      allowGuestControl: true,
      allowGuestAdd: true,
      participants: [],
      queue: [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c')],
      queueRev: 1,
      currentIndex: 0,
      anchor: anchorOf('r-a'),
    }
    const h = makeBridge(() => 'host', () => room, () => room.anchor)

    setFakePlaybackContext('b')
    expect(h.bridge.readCurrentHostAnchor().trackUid).toBe('r-b')

    setFakePlaybackContext('ad-123')
    expect(h.bridge.isRoomTrackPlaying()).toBe(false)
    h.bridge.emitHostAnchor()
    expect(h.sent).toHaveLength(0)

    setFakePlaybackContext('a')
    h.bridge.emitHostAnchor()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.trackUid).toBe('r-a')
    h.dispose()
  })

  it('ignores an anchor that belongs to another track and syncs once the room catches up', async () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }], 0)
    const queue = [track('r-a', 'a')]
    let room: RoomState = {
      code: 'ABCD-EFGH',
      hostCid: 'host',
      allowGuestControl: true,
      allowGuestAdd: true,
      participants: [],
      queue,
      queueRev: 1,
      currentIndex: 0,
      anchor: anchorOf('r-other'),
    }
    const h = makeBridge(() => 'guest', () => room, () => room.anchor)

    h.bridge.tickGuestSync()
    expect(h.actionsSince(0)).not.toContain('playbackControls/PLAY')

    room = { ...room, anchor: anchorOf('r-a') }
    h.bridge.tickGuestSync()
    await flush()

    expect(h.actionsSince(0)).toContain('playbackControls/PLAY')
    h.dispose()
  })

  it('tries an unavailable guest track once until the active track changes', async () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'y' }], 0)
    setFakeUnavailableTracks(['x'])
    const fromId = vi.spyOn(MediaItem, 'fromId')
    let room: RoomState = {
      code: 'ABCD-EFGH',
      hostCid: 'host',
      allowGuestControl: true,
      allowGuestAdd: true,
      participants: [],
      queue: [track('r-x', 'x')],
      queueRev: 1,
      currentIndex: 0,
      anchor: anchorOf('r-x'),
    }
    const h = makeBridge(() => 'guest', () => room, () => room.anchor)

    h.bridge.tickGuestSync()
    await flush()
    for (let i = 0; i < 5; i++) h.bridge.tickGuestSync()
    expect(fromId).toHaveBeenCalledTimes(2)
    expect(fromId).toHaveBeenCalledWith('x', 'video')

    room = { ...room, queue: [track('r-y', 'y')], anchor: anchorOf('r-y') }
    h.bridge.tickGuestSync()
    room = { ...room, queue: [track('r-x', 'x')], anchor: anchorOf('r-x') }
    h.bridge.tickGuestSync()

    expect(fromId).toHaveBeenCalledTimes(3)
    h.dispose()
  })

  it('loads a video for a guest on the second attempt, as a video', async () => {
    setFakeVideoOnlyTracks(['777'])
    const fromId = vi.spyOn(MediaItem, 'fromId')
    const { ensureTrackInStore } = await import('../plugins/lunajam/src/tidal/metadata')

    expect(await ensureTrackInStore('777')).toBe(true)
    expect(fromId.mock.calls.slice(0, 2)).toEqual([[777], [777, 'video']])
  })

  it('lets a guest preload the next room track and still cancels anything outside the room', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }, { uid: 'n1', mediaItemId: 'b' }, { uid: 'n2', mediaItemId: 'c' }], 0)
    let room: RoomState = {
      code: 'ABCD-EFGH',
      hostCid: 'host',
      allowGuestControl: false,
      allowGuestAdd: true,
      participants: [],
      queue: [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c')],
      queueRev: 1,
      currentIndex: 0,
      anchor: anchorOf('r-a'),
    }
    const h = makeBridge(() => 'guest', () => room, () => room.anchor)
    const preload = (productId: string) => {
      const mark = getDispatched().length
      redux.actions['player/PRELOAD_ITEM']?.({ productId })
      return getDispatched().slice(mark).some((d) => d.type === 'player/PRELOAD_ITEM')
    }

    expect(preload('b')).toBe(true)
    expect(preload('ad-123')).toBe(false)
    room = { ...room, currentIndex: 1, anchor: anchorOf('r-b') }
    expect(preload('c')).toBe(true)
    expect(preload('a')).toBe(false)
    h.dispose()
  })

  it('leaves a guest on the next track when TIDAL reaches it just before the room does', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }, { uid: 'n1', mediaItemId: 'b' }, { uid: 'n2', mediaItemId: 'c' }], 1)
    setFakePlaybackContext('b')
    const queue = [track('r-a', 'a'), track('r-b', 'b'), track('r-c', 'c')]
    const ending = { epochSeq: 3, trackUid: 'r-a', playing: true, anchorPosMs: 199_500, anchorServerMs: Date.now() }
    let room: RoomState = { ...roomWith(queue, 0), anchor: ending }
    const h = makeBridge(() => 'guest', () => room, () => room.anchor)

    h.bridge.tickGuestSync()
    expect(h.actionsSince(0)).not.toContain('playQueue/MOVE_TO')
    expect(PlayState.playQueue.currentIndex).toBe(1)

    room = { ...roomWith(queue, 1), anchor: { epochSeq: 4, trackUid: 'r-b', playing: true, anchorPosMs: 900, anchorServerMs: Date.now() } }
    h.bridge.tickGuestSync()
    expect(h.actionsSince(0)).not.toContain('playQueue/MOVE_TO')

    room = { ...roomWith(queue, 0), anchor: { epochSeq: 3, trackUid: 'r-a', playing: true, anchorPosMs: 199_500, anchorServerMs: Date.now() } }
    h.bridge.tickGuestSync()
    expect(h.actionsSince(0)).not.toContain('playQueue/MOVE_TO')

    room = { ...roomWith(queue, 0), anchor: { epochSeq: 3, trackUid: 'r-a', playing: true, anchorPosMs: 100_000, anchorServerMs: Date.now() } }
    h.bridge.tickGuestSync()
    expect(h.actionsSince(0)).toContain('playQueue/MOVE_TO')
    expect(PlayState.playQueue.currentIndex).toBe(0)
    h.dispose()
  })

  it('sends speaker-mode telemetry once a second', () => {
    setFakeQueue([{ uid: 'n0', mediaItemId: 'a' }], 0)
    const queue = [track('r-a', 'a')]
    const room = roomWith(queue, 0)
    const h = makeBridge(() => 'guest', () => room, () => room.anchor, () => 'speaker')

    for (let i = 0; i < 6; i++) h.bridge.tickGuestSync()

    expect(h.telemetry).toHaveLength(1)
    expect(PlayState.playing).toBe(false)
    h.dispose()
  })
})

function roomWith(queue: CanonicalTrack[], currentIndex: number): RoomState {
  return {
    code: 'ABCD-EFGH',
    hostCid: 'host',
    allowGuestControl: false,
    allowGuestAdd: true,
    participants: [],
    queue,
    queueRev: 1,
    currentIndex,
    anchor: anchorOf(queue[currentIndex]?.uid ?? null),
  }
}
