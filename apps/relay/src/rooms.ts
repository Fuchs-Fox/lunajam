import crypto from 'node:crypto'
import {
  MAX_QUEUE_TRACKS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  cleanPeerId,
  decodeServerMsg,
  normalizeCode,
  type AudioMode,
  type CanonicalTrack,
  type CanonicalTrackInput,
  type ClientMsg,
  type Participant,
  type ParticipantProfile,
  type PlatformKey,
  type PlaybackAnchor,
  type QueuePatchOp,
  type RoomState,
  type RoomSummary,
  type ServerMsg,
  type SyncProfile,
} from '@everything-jam/protocol'
import type { RelayConfig } from './config.js'
import type { TrackStore } from './store.js'

interface StandbyRecord {
  standbyId: string
  code: string
  hostCid: string
  profile: ParticipantProfile
  syncProfile: SyncProfile
  track: CanonicalTrackInput | null
  createdAt: number
}

interface RoomRecord {
  code: string
  hostCid: string
  hostToken: string
  allowGuestControl: boolean
  allowGuestAdd: boolean
  participants: Map<string, Participant>
  peerIp: Map<string, string>
  peerIds: Map<string, string>
  bannedIps: Set<string>
  bannedPeers: Set<string>
  knownPeers: Set<string>
  queue: CanonicalTrack[]
  queueRev: number
  currentIndex: number
  anchor: PlaybackAnchor
  graceTimer: ReturnType<typeof setTimeout> | null
  lastActivityAt: number
}

interface RoomSnapshot {
  state: RoomState
  hostToken: string
  bannedIps: string[]
  bannedPeers: string[]
  knownPeers: string[]
  lastActivityAt: number
}

const SAVE_DELAY_MS = 500
const MAX_KNOWN_PEERS = 1000
const HOST_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const BANNED_IP_RE = /^[0-9a-f:.]{3,45}$/i

export interface HubTransport {
  send(cid: string, msg: ServerMsg): void
  broadcast(cids: Iterable<string>, msg: ServerMsg, excludeCid?: string): void
  peerIp(cid: string): string | undefined
  isConnected(cid: string): boolean
}

function randomRoomCode(isTaken: (c: string) => boolean): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    let code = ''
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH)
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]!
    }
    if (!isTaken(code)) return code
  }
  throw new Error('No free room code found')
}

function adderProfile(participant: Participant): ParticipantProfile {
  return {
    cid: participant.cid,
    name: participant.name,
    avatarUrl: participant.avatarUrl,
    platform: participant.platform,
    ...(participant.profileUrl ? { profileUrl: participant.profileUrl } : {}),
  }
}

function safeTokenEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest()
  const hb = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(ha, hb)
}

function clampIndex(idx: number, len: number): number {
  if (len <= 0) return -1
  if (idx < 0) return 0
  if (idx >= len) return len - 1
  return idx
}

export class RoomManager {
  private readonly rooms = new Map<string, RoomRecord>()
  private readonly standby = new Map<string, StandbyRecord>()
  private readonly standbyByCode = new Map<string, string>()
  private readonly connRoom = new Map<string, string>()
  private readonly connStandby = new Map<string, string>()
  private readonly hostSecret: Buffer
  private readonly saves = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly cfg: RelayConfig,
    private readonly store: TrackStore,
    private readonly hub: HubTransport,
  ) {
    const savedSecret = store.getMeta('hostSecret')
    if (savedSecret && savedSecret.length === 44) {
      this.hostSecret = Buffer.from(savedSecret, 'base64')
    } else {
      this.hostSecret = crypto.randomBytes(32)
      store.setMeta('hostSecret', this.hostSecret.toString('base64'))
    }
    for (const row of store.loadRooms()) this.restoreRoom(row.code, row.data)
  }

  roomCount(): number {
    return this.rooms.size
  }

  private trackPeer(room: RoomRecord, cid: string, peerId: string | undefined): void {
    if (!peerId) return
    room.peerIds.set(cid, peerId)
    if (room.knownPeers.has(peerId) || room.knownPeers.size >= MAX_KNOWN_PEERS) return
    room.knownPeers.add(peerId)
    this.saveRoom(room)
  }

  private saveRoom(room: RoomRecord): void {
    if (this.saves.has(room.code)) return
    this.saves.set(
      room.code,
      setTimeout(() => {
        this.saves.delete(room.code)
        this.writeRoom(room)
      }, SAVE_DELAY_MS),
    )
  }

  private writeRoom(room: RoomRecord): void {
    if (!this.rooms.has(room.code)) return
    const snapshot: RoomSnapshot = {
      state: { ...this.toPublicState(room), participants: [] },
      hostToken: room.hostToken,
      bannedIps: [...room.bannedIps],
      bannedPeers: [...room.bannedPeers],
      knownPeers: [...room.knownPeers],
      lastActivityAt: room.lastActivityAt,
    }
    this.store.saveRoom(room.code, JSON.stringify(snapshot))
  }

  flush(): void {
    for (const [code, timer] of this.saves) {
      clearTimeout(timer)
      this.saves.delete(code)
      const room = this.rooms.get(code)
      if (room) this.writeRoom(room)
    }
  }

  private restoreRoom(code: string, data: string): void {
    let keep = false
    try {
      const saved = JSON.parse(data) as Partial<RoomSnapshot>
      const msg = decodeServerMsg(
        JSON.stringify({ v: 3, t: 'room.state', state: { ...(saved.state as RoomState), participants: [] } }),
      )
      if (!msg || msg.t !== 'room.state' || msg.state.code !== code || this.isCodeTaken(code)) return
      if (typeof saved.hostToken !== 'string' || !HOST_TOKEN_RE.test(saved.hostToken)) return
      if (this.rooms.size >= this.cfg.maxRooms) return
      const lastActivityAt = saved.lastActivityAt
      if (typeof lastActivityAt !== 'number' || Date.now() - lastActivityAt > this.cfg.roomTtlMs) return

      const strings = (raw: unknown, test: (value: string) => boolean): string[] =>
        Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string' && test(value)) : []
      const state = msg.state
      const room: RoomRecord = {
        code,
        hostCid: state.hostCid,
        hostToken: saved.hostToken,
        allowGuestControl: state.allowGuestControl,
        allowGuestAdd: state.allowGuestAdd,
        participants: new Map(),
        peerIp: new Map(),
        peerIds: new Map(),
        bannedIps: new Set(strings(saved.bannedIps, (value) => BANNED_IP_RE.test(value))),
        bannedPeers: new Set(strings(saved.bannedPeers, (value) => cleanPeerId(value) !== undefined)),
        knownPeers: new Set(strings(saved.knownPeers, (value) => cleanPeerId(value) !== undefined)),
        queue: state.queue,
        queueRev: state.queueRev,
        currentIndex: state.currentIndex,
        anchor: state.anchor,
        graceTimer: null,
        lastActivityAt,
      }
      this.rooms.set(code, room)
      room.graceTimer = setTimeout(() => {
        room.graceTimer = null
        if (this.rooms.get(code) === room) this.destroyRoom(room, 'host_left')
      }, this.cfg.hostGraceMs)
      room.graceTimer.unref()
      keep = true
    } catch {
      keep = false
    } finally {
      if (!keep) this.store.deleteRoom(code)
    }
  }

  private hydrateTrack(input: CanonicalTrackInput, addedBy: ParticipantProfile): CanonicalTrack {
    const cached = this.store.findExisting(input)
    if (!cached) {
      return { ...input, addedBy }
    }
    return {
      uid: input.uid,
      title: input.title || cached.title,
      artist: input.artist || cached.artist,
      ...(input.album ?? cached.album ? { album: input.album ?? cached.album } : {}),
      durationMs: input.durationMs > 0 ? input.durationMs : cached.durationMs,
      ...(input.isrc ?? cached.isrc ? { isrc: input.isrc ?? cached.isrc } : {}),
      ids: { ...cached.ids, ...input.ids },
      ...(input.coverUrl ?? cached.coverUrl ? { coverUrl: input.coverUrl ?? cached.coverUrl } : {}),
      ...(input.previewUrl ?? cached.previewUrl
        ? { previewUrl: input.previewUrl ?? cached.previewUrl }
        : {}),
      ...(input.mediaOffsetMs ?? cached.mediaOffsetMs !== undefined
        ? { mediaOffsetMs: input.mediaOffsetMs ?? cached.mediaOffsetMs }
        : {}),
      addedBy,
    }
  }

  private toPublicState(room: RoomRecord): RoomState {
    return {
      code: room.code,
      hostCid: room.hostCid,
      allowGuestControl: room.allowGuestControl,
      allowGuestAdd: room.allowGuestAdd,
      participants: Array.from(room.participants.values()),
      queue: room.queue,
      queueRev: room.queueRev,
      currentIndex: room.currentIndex,
      anchor: room.anchor,
    }
  }

  private broadcastRoom(room: RoomRecord, msg: ServerMsg, excludeCid?: string): void {
    this.hub.broadcast(room.participants.keys(), msg, excludeCid)
  }

  private sendError(cid: string, code: string, message: string): void {
    this.hub.send(cid, { v: 3, t: 'error', code, message })
  }

  private tokenFor(code: string): string {
    return crypto.createHmac('sha256', this.hostSecret).update(code).digest('base64url')
  }

  private isCodeTaken = (code: string): boolean => {
    return this.rooms.has(code) || this.standbyByCode.has(code)
  }

  private closeStandbyForCid(cid: string): void {
    const standbyId = this.connStandby.get(cid)
    if (!standbyId) return
    this.connStandby.delete(cid)
    const rec = this.standby.get(standbyId)
    if (rec) {
      this.standby.delete(standbyId)
      this.standbyByCode.delete(rec.code)
    }
  }

  private destroyRoom(room: RoomRecord, reason: Extract<ServerMsg, { t: 'room.ended' }>['reason']): void {
    if (room.graceTimer) {
      clearTimeout(room.graceTimer)
      room.graceTimer = null
    }
    const pending = this.saves.get(room.code)
    if (pending) {
      clearTimeout(pending)
      this.saves.delete(room.code)
    }
    this.store.deleteRoom(room.code)
    this.rooms.delete(room.code)
    for (const cid of room.participants.keys()) {
      this.connRoom.delete(cid)
      this.hub.send(cid, { v: 3, t: 'room.ended', reason })
    }
  }

  resolveSummary(rawToken: string): RoomSummary | null {
    const token = rawToken.trim()
    if (!token) return null

    let sb = this.standby.get(token)
    if (!sb) {
      const normalized = normalizeCode(token)
      const byCodeId = this.standbyByCode.get(normalized)
      if (byCodeId) sb = this.standby.get(byCodeId)
    }

    if (sb) {
      return {
        kind: 'standby',
        token: sb.standbyId,
        code: sb.code,
        hostName: sb.profile.name,
        participantCount: 1,
        ...(sb.track
          ? {
              trackTitle: sb.track.title,
              trackArtist: sb.track.artist,
              ...(sb.track.coverUrl ? { coverUrl: sb.track.coverUrl } : {}),
            }
          : {}),
      }
    }

    const code = normalizeCode(token)
    const room = this.rooms.get(code)
    if (!room) return null
    const hostName = room.participants.get(room.hostCid)?.name ?? 'Host'
    const current = room.queue[room.currentIndex]
    return {
      kind: 'room',
      token: room.code,
      code: room.code,
      hostName,
      participantCount: room.participants.size,
      ...(current
        ? {
            trackTitle: current.title,
            trackArtist: current.artist,
            ...(current.coverUrl ? { coverUrl: current.coverUrl } : {}),
          }
        : {}),
    }
  }

  private promoteStandby(sb: StandbyRecord): RoomRecord | null {
    if (this.rooms.size >= this.cfg.maxRooms) return null
    this.standby.delete(sb.standbyId)
    this.standbyByCode.delete(sb.code)
    this.connStandby.delete(sb.hostCid)

    const hostProfile: ParticipantProfile = { ...sb.profile, cid: sb.hostCid }
    const queue = sb.track ? [this.hydrateTrack(sb.track, hostProfile)] : []
    const hostToken = this.tokenFor(sb.code)
    const now = Date.now()

    const room: RoomRecord = {
      code: sb.code,
      hostCid: sb.hostCid,
      hostToken,
      allowGuestControl: false,
      allowGuestAdd: true,
      participants: new Map([
        [
          sb.hostCid,
          {
            ...hostProfile,
            role: 'host',
            audioMode: 'synced',
            syncProfile: sb.syncProfile,
            canAddTracks: true,
          },
        ],
      ]),
      peerIp: new Map(),
      peerIds: new Map(),
      bannedIps: new Set(),
      bannedPeers: new Set(),
      knownPeers: new Set(),
      queue,
      queueRev: 1,
      currentIndex: queue.length > 0 ? 0 : -1,
      anchor: {
        epochSeq: 1,
        trackUid: queue[0]?.uid ?? null,
        playing: false,
        anchorPosMs: 0,
        anchorServerMs: now,
      },
      graceTimer: null,
      lastActivityAt: now,
    }
    const hostIp = this.hub.peerIp(sb.hostCid)
    if (hostIp) room.peerIp.set(sb.hostCid, hostIp)

    this.rooms.set(room.code, room)
    this.connRoom.set(sb.hostCid, room.code)
    this.saveRoom(room)
    this.hub.send(sb.hostCid, {
      v: 3,
      t: 'standby.promoted',
      state: this.toPublicState(room),
      hostToken,
    })
    return room
  }

  handleMessage(cid: string, msg: ClientMsg): void {
    switch (msg.t) {
      case 'standby.open': {
        this.leaveRoom(cid)
        this.closeStandbyForCid(cid)
        const standbyId = `s_${crypto.randomBytes(12).toString('base64url')}`
        const code = randomRoomCode(this.isCodeTaken)
        const rec: StandbyRecord = {
          standbyId,
          code,
          hostCid: cid,
          profile: { ...msg.profile, cid },
          syncProfile: msg.syncProfile,
          track: msg.track,
          createdAt: Date.now(),
        }
        this.standby.set(standbyId, rec)
        this.standbyByCode.set(code, standbyId)
        this.connStandby.set(cid, standbyId)
        this.hub.send(cid, { v: 3, t: 'standby.ready', standbyId, code })
        return
      }
      case 'standby.update': {
        const sbId = this.connStandby.get(cid)
        const rec = sbId ? this.standby.get(sbId) : undefined
        if (rec) rec.track = msg.track
        return
      }
      case 'standby.close':
        this.closeStandbyForCid(cid)
        return
      case 'room.create':
        this.handleCreate(cid, msg)
        return
      case 'room.join':
        this.handleJoin(cid, msg)
        return
      case 'room.leave':
        this.leaveRoom(cid)
        return
      case 'room.end':
        this.handleEnd(cid)
        return
      case 'room.kick':
        this.handleKick(cid, msg.targetCid)
        return
      case 'room.kickAll':
        this.handleKickAll(cid)
        return
      case 'room.permissions':
        this.handlePermissions(cid, msg.allowGuestControl, msg.allowGuestAdd)
        return
      case 'room.memberPermission':
        this.handleMemberPermission(cid, msg.targetCid, msg.canAddTracks)
        return
      case 'room.mode':
        this.handleMode(cid, msg.audioMode, msg.syncProfile)
        return
      case 'profile.update':
        this.handleProfileUpdate(cid, msg)
        return
      case 'anchor.update':
        this.handleAnchorUpdate(cid, msg.anchor)
        return
      case 'queue.add':
      case 'queue.remove':
      case 'queue.move':
      case 'queue.clear':
      case 'queue.select':
      case 'queue.replace':
        this.handleQueueOp(cid, msg)
        return
      case 'track.enrich':
        this.handleTrackEnrich(cid, msg.patch)
        return
      case 'peer.telemetry':
        this.handlePeerTelemetry(cid, msg.telemetry)
        return
      case 'playback.control':
        this.handlePlaybackControl(cid, msg.action, msg.posMs)
        return
    }
  }

  private handleCreate(cid: string, msg: Extract<ClientMsg, { t: 'room.create' }>): void {
    this.closeStandbyForCid(cid)

    if (msg.code && msg.hostToken) {
      const existing = this.rooms.get(msg.code)
      if (existing && safeTokenEqual(existing.hostToken, msg.hostToken)) {
        if (this.connRoom.get(cid) !== existing.code) this.leaveRoom(cid)
        if (existing.graceTimer) {
          clearTimeout(existing.graceTimer)
          existing.graceTimer = null
        }
        const prevHostCid = existing.hostCid
        existing.participants.delete(prevHostCid)
        existing.peerIp.delete(prevHostCid)
        this.connRoom.delete(prevHostCid)

        existing.hostCid = cid
        const hostProfile: ParticipantProfile = { ...msg.profile, cid }
        existing.participants.set(cid, {
          ...hostProfile,
          role: 'host',
          audioMode: msg.audioMode ?? 'synced',
          syncProfile: msg.syncProfile,
          canAddTracks: true,
        })
        const hostIp = this.hub.peerIp(cid)
        if (hostIp) existing.peerIp.set(cid, hostIp)
        existing.lastActivityAt = Date.now()
        this.connRoom.set(cid, existing.code)

        const state = this.toPublicState(existing)
        this.hub.send(cid, {
          v: 3,
          t: 'room.joined',
          role: 'host',
          state,
          hostToken: existing.hostToken,
        })
        this.broadcastRoom(existing, { v: 3, t: 'room.state', state }, cid)
        this.saveRoom(existing)
        return
      }
    }

    this.leaveRoom(cid)
    if (this.rooms.size >= this.cfg.maxRooms) {
      this.sendError(cid, 'server_full', 'Maximum active rooms reached')
      return
    }

    const requested =
      msg.code && msg.hostToken && !this.isCodeTaken(msg.code) && safeTokenEqual(msg.hostToken, this.tokenFor(msg.code))
        ? msg.code
        : undefined
    const code = requested ?? randomRoomCode(this.isCodeTaken)
    const hostToken = this.tokenFor(code)
    const hostProfile: ParticipantProfile = { ...msg.profile, cid }
    const queue = msg.queue.slice(0, MAX_QUEUE_TRACKS).map((t) => this.hydrateTrack(t, hostProfile))
    const currentIndex = clampIndex(msg.currentIndex, queue.length)
    const now = Date.now()

    const room: RoomRecord = {
      code,
      hostCid: cid,
      hostToken,
      allowGuestControl: msg.allowGuestControl,
      allowGuestAdd: msg.allowGuestAdd ?? true,
      participants: new Map([
        [
          cid,
          {
            ...hostProfile,
            role: 'host',
            audioMode: msg.audioMode ?? 'synced',
            syncProfile: msg.syncProfile,
            canAddTracks: true,
          },
        ],
      ]),
      peerIp: new Map(),
      peerIds: new Map(),
      bannedIps: new Set(),
      bannedPeers: new Set(),
      knownPeers: new Set(),
      queue,
      queueRev: 1,
      currentIndex,
      anchor: msg.anchor,
      graceTimer: null,
      lastActivityAt: now,
    }
    const hostIp = this.hub.peerIp(cid)
    if (hostIp) room.peerIp.set(cid, hostIp)

    this.rooms.set(code, room)
    this.connRoom.set(cid, code)
    this.saveRoom(room)
    this.hub.send(cid, {
      v: 3,
      t: 'room.joined',
      role: 'host',
      state: this.toPublicState(room),
      hostToken,
    })
  }

  private handleJoin(cid: string, msg: Extract<ClientMsg, { t: 'room.join' }>): void {
    this.closeStandbyForCid(cid)
    const sbId = this.standbyByCode.get(msg.code)
    if (sbId) {
      const sb = this.standby.get(sbId)
      if (sb) this.promoteStandby(sb)
    }

    const room = this.rooms.get(msg.code)
    if (!room) {
      this.sendError(cid, 'room_not_found', 'Session does not exist or has ended')
      return
    }

    const ip = this.hub.peerIp(cid)
    const peerId = msg.peerId
    const isHost = room.hostCid === cid
    if (!isHost) {
      if (peerId && room.bannedPeers.has(peerId)) {
        this.sendError(cid, 'room_banned', 'You were removed from this session')
        return
      }
      if (ip && room.bannedIps.has(ip) && !(peerId && room.knownPeers.has(peerId))) {
        this.sendError(
          cid,
          'room_banned',
          peerId ? 'This network address was removed from this session' : 'You were removed from this session',
        )
        return
      }
    }
    if (room.participants.size >= this.cfg.maxParticipants && !room.participants.has(cid)) {
      this.sendError(cid, 'room_full', 'Session is full')
      return
    }

    if (isHost) {
      if (this.connRoom.get(cid) !== room.code) this.leaveRoom(cid)
      if (room.graceTimer) {
        clearTimeout(room.graceTimer)
        room.graceTimer = null
      }
      const current = room.participants.get(cid)
      const participant: Participant = current
        ? {
            ...msg.profile,
            cid,
            role: 'host',
            audioMode: current.audioMode,
            syncProfile: current.syncProfile,
            canAddTracks: true,
            ...(current.telemetry ? { telemetry: current.telemetry } : {}),
          }
        : {
            ...msg.profile,
            cid,
            role: 'host',
            audioMode: msg.audioMode,
            syncProfile: msg.syncProfile,
            canAddTracks: true,
          }
      const changed = JSON.stringify(current) !== JSON.stringify(participant)
      room.participants.set(cid, participant)
      if (ip) room.peerIp.set(cid, ip)
      room.lastActivityAt = Date.now()
      this.connRoom.set(cid, room.code)
      this.trackPeer(room, cid, peerId)

      const state = this.toPublicState(room)
      this.hub.send(cid, { v: 3, t: 'room.joined', role: 'host', state, hostToken: room.hostToken })
      if (changed) this.broadcastRoom(room, { v: 3, t: 'room.state', state }, cid)
      return
    }

    this.leaveRoom(cid)
    const participant: Participant = {
      ...msg.profile,
      cid,
      role: 'guest',
      audioMode: msg.audioMode,
      syncProfile: msg.syncProfile,
      canAddTracks: true,
    }
    room.participants.set(cid, participant)
    if (ip) room.peerIp.set(cid, ip)
    room.lastActivityAt = Date.now()
    this.connRoom.set(cid, room.code)
    this.trackPeer(room, cid, peerId)

    const state = this.toPublicState(room)
    this.hub.send(cid, { v: 3, t: 'room.joined', role: 'guest', state })
    this.broadcastRoom(room, { v: 3, t: 'room.state', state }, cid)
  }

  private getRoomForMember(cid: string): { room: RoomRecord; participant: Participant } | null {
    const code = this.connRoom.get(cid)
    if (!code) return null
    const room = this.rooms.get(code)
    if (!room) return null
    const participant = room.participants.get(cid)
    if (!participant) return null
    room.lastActivityAt = Date.now()
    return { room, participant }
  }

  private handleEnd(cid: string): void {
    const found = this.getRoomForMember(cid)
    if (!found || found.room.hostCid !== cid) return
    this.destroyRoom(found.room, 'host_ended')
  }

  private handleKick(cid: string, targetCid: string): void {
    const found = this.getRoomForMember(cid)
    if (!found || found.room.hostCid !== cid || targetCid === cid) return
    const { room } = found
    if (!room.participants.has(targetCid)) return

    const targetIp = room.peerIp.get(targetCid) ?? this.hub.peerIp(targetCid)
    if (targetIp) room.bannedIps.add(targetIp)
    const targetPeer = room.peerIds.get(targetCid)
    if (targetPeer) room.bannedPeers.add(targetPeer)

    room.participants.delete(targetCid)
    room.peerIp.delete(targetCid)
    room.peerIds.delete(targetCid)
    this.connRoom.delete(targetCid)
    this.hub.send(targetCid, { v: 3, t: 'room.ended', reason: 'banned' })

    this.broadcastRoom(room, { v: 3, t: 'room.state', state: this.toPublicState(room) })
    this.saveRoom(room)
  }

  private handleKickAll(cid: string): void {
    const found = this.getRoomForMember(cid)
    if (!found || found.room.hostCid !== cid) return
    const { room } = found
    for (const peerCid of Array.from(room.participants.keys())) {
      if (peerCid === room.hostCid) continue
      room.participants.delete(peerCid)
      room.peerIp.delete(peerCid)
      room.peerIds.delete(peerCid)
      this.connRoom.delete(peerCid)
      this.hub.send(peerCid, { v: 3, t: 'room.ended', reason: 'kicked_all' })
    }
    this.broadcastRoom(room, { v: 3, t: 'room.state', state: this.toPublicState(room) })
  }

  private handlePermissions(cid: string, allowGuestControl?: boolean, allowGuestAdd?: boolean): void {
    const found = this.getRoomForMember(cid)
    if (!found || found.room.hostCid !== cid) return
    if (allowGuestControl !== undefined) found.room.allowGuestControl = allowGuestControl
    if (allowGuestAdd !== undefined) found.room.allowGuestAdd = allowGuestAdd
    this.broadcastRoom(found.room, { v: 3, t: 'room.state', state: this.toPublicState(found.room) })
    this.saveRoom(found.room)
  }

  private handleMemberPermission(cid: string, targetCid: string, canAddTracks: boolean): void {
    const found = this.getRoomForMember(cid)
    if (!found || found.room.hostCid !== cid) return
    const target = found.room.participants.get(targetCid)
    if (!target || target.cid === found.room.hostCid) return
    target.canAddTracks = canAddTracks
    this.broadcastRoom(found.room, { v: 3, t: 'room.state', state: this.toPublicState(found.room) })
  }

  private handleMode(cid: string, audioMode: AudioMode, syncProfile?: SyncProfile): void {
    const found = this.getRoomForMember(cid)
    if (!found) return
    found.participant.audioMode = audioMode
    if (syncProfile) found.participant.syncProfile = syncProfile
    if (audioMode === 'speaker') delete found.participant.telemetry
    this.broadcastRoom(found.room, { v: 3, t: 'room.state', state: this.toPublicState(found.room) })
  }

  private handleProfileUpdate(cid: string, msg: Extract<ClientMsg, { t: 'profile.update' }>): void {
    const found = this.getRoomForMember(cid)
    if (!found) return
    const p = found.participant
    if (msg.name !== undefined) p.name = msg.name
    if (msg.avatarUrl !== undefined) p.avatarUrl = msg.avatarUrl
    if (msg.platform !== undefined) p.platform = msg.platform
    if (msg.profileUrl !== undefined) p.profileUrl = msg.profileUrl
    this.broadcastRoom(found.room, { v: 3, t: 'room.state', state: this.toPublicState(found.room) })
  }

  private handleAnchorUpdate(cid: string, anchor: PlaybackAnchor): void {
    const found = this.getRoomForMember(cid)
    if (!found || found.room.hostCid !== cid) return
    found.room.anchor = anchor
    this.broadcastRoom(found.room, { v: 3, t: 'anchor.broadcast', anchor }, cid)
    this.saveRoom(found.room)
  }

  private handleQueueOp(
    cid: string,
    msg: Extract<
      ClientMsg,
      { t: 'queue.add' | 'queue.remove' | 'queue.move' | 'queue.clear' | 'queue.select' | 'queue.replace' }
    >,
  ): void {
    const found = this.getRoomForMember(cid)
    if (!found) return
    const { room, participant } = found
    const isHost = room.hostCid === cid
    const canModifyQueue = isHost || (room.allowGuestAdd && participant.canAddTracks)
    const canControl = isHost || room.allowGuestControl

    let op: QueuePatchOp | null = null

    switch (msg.t) {
      case 'queue.add': {
        if (!canModifyQueue) {
          this.sendError(cid, 'forbidden', 'Host disabled adding tracks')
          return
        }
        if (room.queue.length >= MAX_QUEUE_TRACKS) {
          this.sendError(cid, 'queue_full', 'Queue is full')
          return
        }
        const remaining = MAX_QUEUE_TRACKS - room.queue.length
        const added = msg.tracks.slice(0, remaining).map((t) => this.hydrateTrack(t, adderProfile(participant)))
        if (added.length === 0) return

        if (msg.insert === 'next' && room.currentIndex >= 0 && room.currentIndex < room.queue.length) {
          room.queue.splice(room.currentIndex + 1, 0, ...added)
        } else {
          room.queue.push(...added)
          if (room.currentIndex === -1 && room.queue.length > 0) {
            room.currentIndex = 0
          }
        }
        op = { kind: 'add', insert: msg.insert, tracks: added, currentIndex: room.currentIndex }
        break
      }
      case 'queue.remove': {
        if (!canModifyQueue) {
          this.sendError(cid, 'forbidden', 'Host disabled removing tracks')
          return
        }
        const idx = room.queue.findIndex((t) => t.uid === msg.uid)
        if (idx === -1) return
        room.queue.splice(idx, 1)
        if (room.queue.length === 0) {
          room.currentIndex = -1
        } else if (idx < room.currentIndex) {
          room.currentIndex -= 1
        } else if (room.currentIndex >= room.queue.length) {
          room.currentIndex = room.queue.length - 1
        }
        op = { kind: 'remove', uid: msg.uid, currentIndex: room.currentIndex }
        break
      }
      case 'queue.move': {
        if (!canModifyQueue) {
          this.sendError(cid, 'forbidden', 'Host disabled reordering tracks')
          return
        }
        if (
          msg.fromIndex < 0 ||
          msg.fromIndex >= room.queue.length ||
          msg.toIndex < 0 ||
          msg.toIndex >= room.queue.length
        ) {
          return
        }
        const [item] = room.queue.splice(msg.fromIndex, 1)
        if (!item) return
        room.queue.splice(msg.toIndex, 0, item)
        if (room.currentIndex === msg.fromIndex) {
          room.currentIndex = msg.toIndex
        } else if (msg.fromIndex < room.currentIndex && msg.toIndex >= room.currentIndex) {
          room.currentIndex -= 1
        } else if (msg.fromIndex > room.currentIndex && msg.toIndex <= room.currentIndex) {
          room.currentIndex += 1
        }
        op = {
          kind: 'move',
          fromIndex: msg.fromIndex,
          toIndex: msg.toIndex,
          currentIndex: room.currentIndex,
        }
        break
      }
      case 'queue.clear': {
        if (!isHost) {
          this.sendError(cid, 'forbidden', 'Only host can clear queue')
          return
        }
        room.queue = []
        room.currentIndex = -1
        op = { kind: 'clear', currentIndex: -1 }
        break
      }
      case 'queue.select': {
        if (!canControl) {
          this.sendError(cid, 'forbidden', 'Host disabled playback control')
          return
        }
        if (msg.index < 0 || msg.index >= room.queue.length) return
        room.currentIndex = msg.index
        op = { kind: 'select', currentIndex: room.currentIndex }
        break
      }
      case 'queue.replace': {
        if (!isHost) {
          this.sendError(cid, 'forbidden', 'Only host can replace full queue')
          return
        }
        const adders = new Map(room.queue.map((t) => [t.uid, t.addedBy] as const))
        const hostProfile = adderProfile(participant)
        const adderOf = (uid: string): ParticipantProfile => {
          const before = adders.get(uid)
          return !before || before.cid === participant.cid ? hostProfile : before
        }
        room.queue = msg.queue.slice(0, MAX_QUEUE_TRACKS).map((t) => this.hydrateTrack(t, adderOf(t.uid)))
        room.currentIndex = clampIndex(msg.currentIndex, room.queue.length)
        op = { kind: 'replace', queue: room.queue, currentIndex: room.currentIndex }
        break
      }
    }

    if (!op) return
    room.queueRev += 1
    this.broadcastRoom(room, { v: 3, t: 'queue.patch', rev: room.queueRev, op })
    this.saveRoom(room)
  }

  private handleTrackEnrich(cid: string, patch: Extract<ClientMsg, { t: 'track.enrich' }>['patch']): void {
    const found = this.getRoomForMember(cid)
    if (!found) return
    const { room, participant } = found
    const isHost = room.hostCid === cid
    if (!isHost && !(room.allowGuestAdd && participant.canAddTracks)) {
      this.sendError(cid, 'forbidden', 'Host disabled editing tracks')
      return
    }
    const target = room.queue.find(
      (t) => (patch.uid && t.uid === patch.uid) || (patch.isrc && t.isrc === patch.isrc),
    )
    if (!target) return

    let changed = false
    if (patch.isrc && !target.isrc) {
      target.isrc = patch.isrc
      changed = true
    }
    if (patch.ids && Object.keys(patch.ids).some((key) => !target.ids[key as PlatformKey])) {
      target.ids = { ...patch.ids, ...target.ids }
      changed = true
    }
    if (patch.durationMs && patch.durationMs > 0 && target.durationMs === 0) {
      target.durationMs = patch.durationMs
      changed = true
    }
    if (patch.coverUrl && !target.coverUrl) {
      target.coverUrl = patch.coverUrl
      changed = true
    }
    if (patch.previewUrl && !target.previewUrl) {
      target.previewUrl = patch.previewUrl
      changed = true
    }
    if (isHost && patch.mediaOffsetMs !== undefined && target.mediaOffsetMs !== patch.mediaOffsetMs) {
      target.mediaOffsetMs = patch.mediaOffsetMs
      changed = true
    }
    if (changed) {
      this.broadcastRoom(room, { v: 3, t: 'track.updated', track: target })
      this.saveRoom(room)
    }
  }

  private handlePeerTelemetry(
    cid: string,
    telemetry: Extract<ClientMsg, { t: 'peer.telemetry' }>['telemetry'],
  ): void {
    const found = this.getRoomForMember(cid)
    if (!found) return
    found.participant.telemetry = telemetry
    this.broadcastRoom(found.room, {
      v: 3,
      t: 'peer.telemetry.broadcast',
      cid,
      telemetry,
    })
  }

  private handlePlaybackControl(
    cid: string,
    action: Extract<ClientMsg, { t: 'playback.control' }>['action'],
    posMs?: number,
  ): void {
    const found = this.getRoomForMember(cid)
    if (!found) return
    const { room } = found
    if (cid !== room.hostCid && !room.allowGuestControl) {
      this.sendError(cid, 'forbidden', 'Host disabled playback control')
      return
    }
    this.hub.send(room.hostCid, {
      v: 3,
      t: 'command.execute',
      action,
      ...(posMs !== undefined ? { posMs } : {}),
      fromCid: cid,
    })
  }

  leaveRoom(cid: string): void {
    const code = this.connRoom.get(cid)
    if (!code) return
    this.connRoom.delete(cid)
    const room = this.rooms.get(code)
    if (!room) return

    room.participants.delete(cid)
    room.peerIp.delete(cid)
    room.peerIds.delete(cid)

    if (cid === room.hostCid) {
      if (room.participants.size === 0) {
        this.destroyRoom(room, 'host_left')
        return
      }
      if (!room.graceTimer) {
        room.graceTimer = setTimeout(() => {
          room.graceTimer = null
          if (this.rooms.get(room.code) && room.hostCid === cid) {
            this.destroyRoom(room, 'host_left')
          }
        }, this.cfg.hostGraceMs)
      }
      this.broadcastRoom(room, { v: 3, t: 'room.state', state: this.toPublicState(room) })
      return
    }

    this.broadcastRoom(room, { v: 3, t: 'room.state', state: this.toPublicState(room) })
  }

  onDisconnect(cid: string): void {
    this.closeStandbyForCid(cid)
    this.leaveRoom(cid)
  }

  hasSession(cid: string): boolean {
    if (this.connStandby.has(cid)) return true
    const code = this.connRoom.get(cid)
    if (code === undefined) return false
    return this.rooms.get(code)?.participants.has(cid) === true
  }

  sweepExpired(now = Date.now()): void {
    for (const room of Array.from(this.rooms.values())) {
      if (now - room.lastActivityAt > this.cfg.roomTtlMs) {
        this.destroyRoom(room, 'expired')
      }
    }
    for (const [sbId, sb] of Array.from(this.standby.entries())) {
      if (now - sb.createdAt > this.cfg.roomTtlMs && !this.hub.isConnected(sb.hostCid)) {
        this.standby.delete(sbId)
        this.standbyByCode.delete(sb.code)
        this.connStandby.delete(sb.hostCid)
      }
    }
  }
}
