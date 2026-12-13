export type PlatformId =
  | 'tidal'
  | 'spotify'
  | 'youtube'
  | 'soundcloud'
  | 'appleMusic'
  | 'deezer'
  | 'web'

export type SyncProfile = 'pi-rate' | 'seek-only' | 'passive'

export type AudioMode = 'synced' | 'speaker'

export type ControlAction = 'play' | 'pause' | 'next' | 'prev' | 'seek'

export type PlatformKey = 'tidal' | 'spotify' | 'youtube' | 'soundcloud' | 'appleMusic' | 'deezer'

export type PlatformTrackIds = Partial<Record<PlatformKey, string>>

export interface ParticipantProfile {
  cid: string
  name: string
  avatarUrl: string | null
  platform: PlatformId
  profileUrl?: string
}

export interface PeerTelemetry {
  driftMs: number
  rttMs: number
  skewPpm: number
  outputLatencyMs: number
  buffering: boolean
  adIsolated: boolean
  updatedAtMs: number
}

export interface Participant extends ParticipantProfile {
  role: 'host' | 'guest'
  audioMode: AudioMode
  syncProfile: SyncProfile
  canAddTracks: boolean
  telemetry?: PeerTelemetry
}

export interface CanonicalTrackInput {
  uid: string
  title: string
  artist: string
  album?: string
  durationMs: number
  isrc?: string
  ids: PlatformTrackIds
  coverUrl?: string
  previewUrl?: string
  mediaOffsetMs?: number
}

export interface CanonicalTrack extends CanonicalTrackInput {
  addedBy: ParticipantProfile
}

export interface PlaybackAnchor {
  epochSeq: number
  trackUid: string | null
  playing: boolean
  anchorPosMs: number
  anchorServerMs: number
  hostAdPaused?: boolean
}

export type QueuePatchOp =
  | { kind: 'add'; insert: 'next' | 'last'; tracks: CanonicalTrack[]; currentIndex: number }
  | { kind: 'remove'; uid: string; currentIndex: number }
  | { kind: 'move'; fromIndex: number; toIndex: number; currentIndex: number }
  | { kind: 'clear'; currentIndex: number }
  | { kind: 'select'; currentIndex: number }
  | { kind: 'replace'; queue: CanonicalTrack[]; currentIndex: number }

export interface RoomState {
  code: string
  hostCid: string
  allowGuestControl: boolean
  allowGuestAdd: boolean
  participants: Participant[]
  queue: CanonicalTrack[]
  queueRev: number
  currentIndex: number
  anchor: PlaybackAnchor
}

export interface TrackEnrichPatch {
  uid?: string
  isrc?: string
  ids?: PlatformTrackIds
  durationMs?: number
  coverUrl?: string
  previewUrl?: string
  mediaOffsetMs?: number
}

export interface RoomSummary {
  kind: 'room' | 'standby'
  token: string
  code: string
  hostName: string
  participantCount: number
  trackTitle?: string
  trackArtist?: string
  coverUrl?: string
}

export type ClientMsg =
  | { v: 3; t: 'clock.ping'; seq: number; t0: number }
  | {
      v: 3
      t: 'standby.open'
      profile: ParticipantProfile
      syncProfile: SyncProfile
      track: CanonicalTrackInput | null
    }
  | { v: 3; t: 'standby.update'; track: CanonicalTrackInput | null }
  | { v: 3; t: 'standby.close' }
  | {
      v: 3
      t: 'room.create'
      profile: ParticipantProfile
      syncProfile: SyncProfile
      audioMode?: AudioMode
      allowGuestControl: boolean
      allowGuestAdd?: boolean
      queue: CanonicalTrackInput[]
      currentIndex: number
      anchor: PlaybackAnchor
      hostToken?: string
      code?: string
    }
  | {
      v: 3
      t: 'room.join'
      code: string
      profile: ParticipantProfile
      syncProfile: SyncProfile
      audioMode: AudioMode
      peerId?: string
    }
  | { v: 3; t: 'room.leave' }
  | { v: 3; t: 'room.end' }
  | { v: 3; t: 'room.kick'; targetCid: string }
  | { v: 3; t: 'room.kickAll' }
  | { v: 3; t: 'room.permissions'; allowGuestControl?: boolean; allowGuestAdd?: boolean }
  | { v: 3; t: 'room.memberPermission'; targetCid: string; canAddTracks: boolean }
  | { v: 3; t: 'room.mode'; audioMode: AudioMode; syncProfile?: SyncProfile }
  | {
      v: 3
      t: 'profile.update'
      name?: string
      avatarUrl?: string | null
      platform?: PlatformId
      profileUrl?: string
    }
  | { v: 3; t: 'anchor.update'; anchor: PlaybackAnchor }
  | { v: 3; t: 'queue.add'; insert: 'next' | 'last'; tracks: CanonicalTrackInput[] }
  | { v: 3; t: 'queue.remove'; uid: string }
  | { v: 3; t: 'queue.move'; fromIndex: number; toIndex: number }
  | { v: 3; t: 'queue.clear' }
  | { v: 3; t: 'queue.select'; index: number }
  | { v: 3; t: 'queue.replace'; queue: CanonicalTrackInput[]; currentIndex: number }
  | { v: 3; t: 'track.enrich'; patch: TrackEnrichPatch }
  | { v: 3; t: 'peer.telemetry'; telemetry: PeerTelemetry }
  | { v: 3; t: 'playback.control'; action: ControlAction; posMs?: number }

export type ServerMsg =
  | { v: 3; t: 'welcome'; cid: string; serverTs: number }
  | { v: 3; t: 'clock.pong'; seq: number; t0: number; t1: number; t2: number }
  | { v: 3; t: 'standby.ready'; standbyId: string; code: string }
  | { v: 3; t: 'standby.promoted'; state: RoomState; hostToken: string }
  | { v: 3; t: 'room.joined'; role: 'host' | 'guest'; state: RoomState; hostToken?: string }
  | { v: 3; t: 'room.state'; state: RoomState }
  | { v: 3; t: 'room.ended'; reason: 'host_ended' | 'host_left' | 'banned' | 'expired' | 'kicked_all' }
  | { v: 3; t: 'anchor.broadcast'; anchor: PlaybackAnchor }
  | { v: 3; t: 'queue.patch'; rev: number; op: QueuePatchOp }
  | { v: 3; t: 'track.updated'; track: CanonicalTrack }
  | { v: 3; t: 'peer.telemetry.broadcast'; cid: string; telemetry: PeerTelemetry }
  | { v: 3; t: 'command.execute'; action: ControlAction; posMs?: number; fromCid: string }
  | { v: 3; t: 'error'; code: string; message: string }
