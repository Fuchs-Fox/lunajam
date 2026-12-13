import { describe, expect, it } from 'vitest'
import {
  applyQueuePatch,
  decodeClientMsg,
  decodeServerMsg,
  encodeMsg,
  formatCode,
  generatePeerId,
  isRoomCode,
  normalizeIsrc,
  parseJoinTarget,
  type CanonicalTrack,
  type ClientMsg,
  type ParticipantProfile,
  type PlaybackAnchor,
  type QueuePatchOp,
  type RoomState,
  type ServerMsg,
} from '../src/index.js'

const hostProfile: ParticipantProfile = {
  cid: 'c_host',
  name: 'Snowie',
  avatarUrl: 'https://resources.tidal.com/images/host.jpg',
  platform: 'tidal',
}

const sampleAnchor: PlaybackAnchor = {
  epochSeq: 4,
  trackUid: 't_1',
  playing: true,
  anchorPosMs: 12450,
  anchorServerMs: 1_795_400_000_000,
}

const sampleTrackInput = {
  uid: 't_1',
  title: 'Night Drive',
  artist: 'Subzero',
  album: 'Horizon',
  durationMs: 215_000,
  isrc: 'USRC17607839',
  ids: {
    tidal: '3135556',
    spotify: '4cOdK2wGLETKBW3PvgPWqT',
    deezer: '2451377',
  },
  coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/abc/500x500.jpg',
  previewUrl: 'https://cdns-preview-0.dzcdn.net/stream/sample.mp3',
}

const sampleTrack: CanonicalTrack = {
  ...sampleTrackInput,
  addedBy: hostProfile,
}

describe('@everything-jam/protocol v3', () => {
  it('validates room codes and ISRC values', () => {
    expect(isRoomCode('k7m4-p9q2')).toBe(true)
    expect(formatCode('k7m4p9q2')).toBe('K7M4-P9Q2')
    expect(isRoomCode('invalid')).toBe(false)
    expect(normalizeIsrc('us-rc1-76-07839')).toBe('USRC17607839')
    expect(normalizeIsrc('BAD')).toBeUndefined()
  })

  it('roundtrips all v3 client and server messages cleanly', () => {
    const clientMsgs: ClientMsg[] = [
      { v: 3, t: 'clock.ping', seq: 1, t0: 1_795_400_000_100 },
      {
        v: 3,
        t: 'room.create',
        profile: hostProfile,
        syncProfile: 'pi-rate',
        audioMode: 'synced',
        allowGuestControl: true,
        allowGuestAdd: true,
        queue: [sampleTrackInput],
        currentIndex: 0,
        anchor: sampleAnchor,
      },
      { v: 3, t: 'anchor.update', anchor: sampleAnchor },
      { v: 3, t: 'queue.add', insert: 'next', tracks: [sampleTrackInput] },
      {
        v: 3,
        t: 'track.enrich',
        patch: { uid: 't_1', isrc: 'USRC17607839', ids: { youtube: 'dQw4w9WgXcQ' }, mediaOffsetMs: 1250 },
      },
      {
        v: 3,
        t: 'peer.telemetry',
        telemetry: {
          driftMs: -4.2,
          rttMs: 28.5,
          skewPpm: 14.1,
          outputLatencyMs: 22,
          buffering: false,
          adIsolated: false,
          updatedAtMs: 1_795_400_000_200,
        },
      },
      { v: 3, t: 'playback.control', action: 'seek', posMs: 42_000 },
    ]

    for (const msg of clientMsgs) {
      const decoded = decodeClientMsg(encodeMsg(msg))
      expect(decoded).toEqual(msg)
    }

    const serverMsgs: ServerMsg[] = [
      { v: 3, t: 'welcome', cid: 'c_1', serverTs: 1_795_400_000_000 },
      { v: 3, t: 'clock.pong', seq: 1, t0: 100, t1: 120, t2: 121 },
      { v: 3, t: 'anchor.broadcast', anchor: sampleAnchor },
      {
        v: 3,
        t: 'queue.patch',
        rev: 2,
        op: { kind: 'add', insert: 'last', tracks: [sampleTrack], currentIndex: 0 },
      },
      { v: 3, t: 'track.updated', track: sampleTrack },
      { v: 3, t: 'command.execute', action: 'seek', posMs: 42_000, fromCid: 'c_2' },
    ]

    for (const msg of serverMsgs) {
      const decoded = decodeServerMsg(encodeMsg(msg))
      expect(decoded).toEqual(msg)
    }
  })

  it('strips bidi control chars and untrusted cover/preview URLs', () => {
    const decoded = decodeClientMsg(
      JSON.stringify({
        v: 3,
        t: 'queue.add',
        insert: 'last',
        tracks: [
          {
            uid: 'u1',
            title: 'He\u202Ello\u2069',
            artist: 'Art\u0007ist\u200B\u200D\u061C',
            durationMs: 180_000,
            isrc: 'gb-arl-93-00135',
            ids: { spotify: '4cOdK2wGLETKBW3PvgPWqT' },
            coverUrl: 'https://evil.example/cover.png',
            previewUrl: 'http://evil.example/audio.mp3',
          },
          {
            uid: 'u2',
            title: 'Trusted',
            artist: 'Artist',
            durationMs: 180_000,
            ids: { youtube: 'abc123' },
            coverUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
            previewUrl: 'https://cdns-preview-0.dzcdn.net/stream/x.mp3',
          },
        ],
      }),
    )
    if (decoded?.t !== 'queue.add') throw new Error('expected queue.add')
    expect(decoded.tracks[0]!.title).toBe('Hello')
    expect(decoded.tracks[0]!.artist).toBe('Artist')
    expect(decoded.tracks[0]!.isrc).toBe('GBARL9300135')
    expect(decoded.tracks[0]!.coverUrl).toBeUndefined()
    expect(decoded.tracks[0]!.previewUrl).toBeUndefined()
    expect(decoded.tracks[1]!.coverUrl).toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg')
    expect(decoded.tracks[1]!.previewUrl).toBe('https://cdns-preview-0.dzcdn.net/stream/x.mp3')
  })

  it('parses join targets while blocking ?server= origin hijacking on http(s) links', () => {
    expect(parseJoinTarget('K7M4-P9Q2')).toEqual({ token: 'K7M4P9Q2' })
    expect(parseJoinTarget('s_room123456')).toEqual({ token: 's_room123456' })
    expect(parseJoinTarget('https://jam.sn0w13.de/join/K7M4P9Q2')).toEqual({
      token: 'K7M4P9Q2',
      serverUrl: 'https://jam.sn0w13.de',
    })
    expect(
      parseJoinTarget('https://jam.sn0w13.de/join/K7M4P9Q2?server=https://evil.example'),
    ).toEqual({
      token: 'K7M4P9Q2',
      serverUrl: undefined,
    })
    expect(
      parseJoinTarget('https://evil.example/join/K7M4P9Q2?server=javascript:alert(1)'),
    ).toEqual({
      token: 'K7M4P9Q2',
      serverUrl: undefined,
    })
    expect(
      parseJoinTarget('everythingjam://join?code=K7M4P9Q2&server=https%3A%2F%2Fjam.sn0w13.de'),
    ).toEqual({
      token: 'K7M4P9Q2',
      serverUrl: 'https://jam.sn0w13.de',
    })
  })

  it('applies every queue patch to a room the same way for all clients', () => {
    const track = (n: number): CanonicalTrack => ({ ...sampleTrack, uid: `t_${n}` })
    const room: RoomState = {
      code: 'K7M4P9Q2',
      hostCid: 'c_host',
      allowGuestControl: true,
      allowGuestAdd: true,
      participants: [],
      queue: [track(1), track(2), track(3)],
      queueRev: 1,
      currentIndex: 1,
      anchor: sampleAnchor,
    }
    const applied = (rev: number, op: QueuePatchOp) => {
      const next = applyQueuePatch(room, rev, op)
      return { rev: next.queueRev, index: next.currentIndex, queue: next.queue.map((t) => t.uid) }
    }

    expect(applied(2, { kind: 'add', insert: 'next', tracks: [track(4)], currentIndex: 1 })).toEqual({
      rev: 2,
      index: 1,
      queue: ['t_1', 't_2', 't_4', 't_3'],
    })
    expect(applied(3, { kind: 'add', insert: 'last', tracks: [track(4)], currentIndex: 1 })).toEqual({
      rev: 3,
      index: 1,
      queue: ['t_1', 't_2', 't_3', 't_4'],
    })
    expect(applied(4, { kind: 'remove', uid: 't_1', currentIndex: 0 })).toEqual({
      rev: 4,
      index: 0,
      queue: ['t_2', 't_3'],
    })
    expect(applied(5, { kind: 'move', fromIndex: 2, toIndex: 0, currentIndex: 2 })).toEqual({
      rev: 5,
      index: 2,
      queue: ['t_3', 't_1', 't_2'],
    })
    expect(applied(6, { kind: 'move', fromIndex: 9, toIndex: 0, currentIndex: 1 })).toEqual({
      rev: 6,
      index: 1,
      queue: ['t_1', 't_2', 't_3'],
    })
    expect(applied(7, { kind: 'clear', currentIndex: 1 })).toEqual({ rev: 7, index: -1, queue: [] })
    expect(applied(8, { kind: 'select', currentIndex: 2 })).toEqual({ rev: 8, index: 2, queue: ['t_1', 't_2', 't_3'] })
    expect(applied(9, { kind: 'replace', queue: [track(7)], currentIndex: 0 })).toEqual({
      rev: 9,
      index: 0,
      queue: ['t_7'],
    })
    expect(room.queue).toHaveLength(3)
  })

  it('decodes a room state that holds a full queue of 500 hydrated tracks', () => {
    const long = 'x'.repeat(180)
    const queue: CanonicalTrack[] = Array.from({ length: 500 }, (_, i) => ({
      ...sampleTrack,
      uid: `t_${i}`,
      title: `Track ${i} of a long queue`,
      artist: long,
      album: long,
    }))
    const state: RoomState = {
      code: 'K7M4P9Q2',
      hostCid: 'c_host',
      allowGuestControl: true,
      allowGuestAdd: true,
      participants: [],
      queue,
      queueRev: 1,
      currentIndex: 0,
      anchor: sampleAnchor,
    }

    const raw = encodeMsg({ v: 3, t: 'room.state', state })
    expect(raw.length).toBeGreaterThan(262_144)
    expect(decodeServerMsg(raw)).toEqual({ v: 3, t: 'room.state', state })
  })

  it('keeps a well-formed device id on a join and drops anything else', () => {
    const join = (peerId: unknown) =>
      decodeClientMsg(
        JSON.stringify({
          v: 3,
          t: 'room.join',
          code: 'abcd-efgh',
          profile: hostProfile,
          syncProfile: 'passive',
          audioMode: 'speaker',
          peerId,
        }),
      )

    expect(join('peer_abcDEF-09_1234')).toMatchObject({ t: 'room.join', peerId: 'peer_abcDEF-09_1234' })
    for (const bad of ['short id!', 'x'.repeat(65), 42, undefined]) {
      expect(join(bad)).not.toHaveProperty('peerId')
    }

    const ids = new Set(Array.from({ length: 50 }, generatePeerId))
    expect(ids.size).toBe(50)
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{32}$/)
  })
})
