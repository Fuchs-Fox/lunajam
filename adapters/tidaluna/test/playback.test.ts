import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalTrack, PlaybackAnchor, RoomState } from '@everything-jam/protocol'
import { ClockSync } from '@everything-jam/sync-engine'
import { TidalPlaybackBridge } from '../plugins/lunajam/src/tidal/playback'
import {
  MediaItem,
  getDispatched,
  resetLunaMock,
  setFakePlaybackContext,
  setFakeQueue,
  setFakeUnavailableTracks,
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
) {
  const unloads = new Set<() => void>()
  const sent: PlaybackAnchor[] = []
  const clock = new ClockSync()
  const bridge = new TidalPlaybackBridge(unloads, {
    isActive: () => Boolean(getRoom()),
    getRole: role,
    getAudioMode: () => 'synced',
    canGuestControl: () => false,
    getClock: () => clock,
    getCurrentAnchor: anchor,
    getCurrentQueue: () => getRoom()?.queue ?? [],
    getCurrentIndex: () => getRoom()?.currentIndex ?? -1,
    getTidalIdForTrack: (t) => t?.ids.tidal ?? null,
    getQueueIndexByUid: (uid) => getRoom()?.queue.findIndex((t) => t.uid === uid) ?? -1,
    onHostBroadcastAnchor: (a) => sent.push(a),
    onHostSelectIndex: () => {},
    onGuestControl: () => {},
    onTelemetry: () => {},
    onRestricted: () => {},
  })
  return {
    bridge,
    sent,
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
    expect(fromId).toHaveBeenCalledTimes(1)

    room = { ...room, queue: [track('r-y', 'y')], anchor: anchorOf('r-y') }
    h.bridge.tickGuestSync()
    room = { ...room, queue: [track('r-x', 'x')], anchor: anchorOf('r-x') }
    h.bridge.tickGuestSync()

    expect(fromId).toHaveBeenCalledTimes(2)
    h.dispose()
  })
})
