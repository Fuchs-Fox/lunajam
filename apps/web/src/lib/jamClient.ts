import {
  DEFAULT_HUB_URL,
  TRUSTED_LOOPBACK_PORTS,
  decodeServerMsg,
  encodeMsg,
  normalizeHubUrl,
  parseJoinTarget,
  type AudioMode,
  type CanonicalTrack,
  type CanonicalTrackInput,
  type ClientMsg,
  type ControlAction,
  type Participant,
  type ParticipantProfile,
  type PlaybackAnchor,
  type QueuePatchOp,
  type RoomState,
  type ServerMsg,
  type SyncProfile,
} from '@everything-jam/protocol'
import {
  CONTROLLER_TICK_MS,
  ClockSync,
  DriftController,
  buildHostAnchor,
  clampManualTrimMs,
  computeExpectedEnginePosMs,
  probeOutputLatencyMs,
} from '@everything-jam/sync-engine'

export interface WsLike {
  readonly readyState: number
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: unknown) => void) | null
  onerror: ((ev: unknown) => void) | null
  send(data: string): void
  close(): void
}

export interface WebSessionSnapshot {
  connection: 'disconnected' | 'connecting' | 'connected'
  cid: string | null
  role: 'host' | 'guest' | null
  audioMode: AudioMode
  syncProfile: SyncProfile
  room: RoomState | null
  displayName: string
  error: string | null
  notice: string | null
  positionMs: number
  durationMs: number
  offsetMs: number
  rttMs: number
  skewPpm: number
  driftMs: number
  hardwareLatencyMs: number
  manualTrimMs: number
  audioStatus: 'remote' | 'preview-playing' | 'preview-ready' | 'no-preview' | 'autoplay-blocked'
  lastActionLabel: string
}

const TRIM_STORAGE_KEY = 'ej:manualTrimMs'
const NAME_STORAGE_KEY = 'ej:displayName'
const HOST_TOKEN_STORAGE_KEY = 'ej:hostSession'

function safeStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota errors
  }
}

export function defaultWebHubUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_HUB_URL
  if (window.location.protocol === 'https:' || window.location.protocol === 'http:') {
    return window.location.origin
  }
  return DEFAULT_HUB_URL
}

function toWsUrl(httpBase: string): string {
  const clean = normalizeHubUrl(httpBase)
  return `${clean.replace(/^http/, 'ws')}/ws`
}

function applyQueuePatch(room: RoomState, rev: number, op: QueuePatchOp): RoomState {
  const queue = [...room.queue]
  let currentIndex = op.currentIndex
  switch (op.kind) {
    case 'add': {
      if (op.insert === 'next' && room.currentIndex >= 0 && room.currentIndex < queue.length) {
        queue.splice(room.currentIndex + 1, 0, ...op.tracks)
      } else {
        queue.push(...op.tracks)
      }
      break
    }
    case 'remove': {
      const idx = queue.findIndex((t) => t.uid === op.uid)
      if (idx >= 0) queue.splice(idx, 1)
      break
    }
    case 'move': {
      if (
        op.fromIndex >= 0 &&
        op.fromIndex < queue.length &&
        op.toIndex >= 0 &&
        op.toIndex < queue.length
      ) {
        const [item] = queue.splice(op.fromIndex, 1)
        if (item) queue.splice(op.toIndex, 0, item)
      }
      break
    }
    case 'clear': {
      queue.length = 0
      currentIndex = -1
      break
    }
    case 'select':
      break
    case 'replace':
      return { ...room, queue: op.queue, queueRev: rev, currentIndex }
  }
  return { ...room, queue, queueRev: rev, currentIndex }
}

export class JamWebClient {
  private readonly clock = new ClockSync()
  private readonly controller = new DriftController('passive')
  private readonly listeners = new Set<(snap: WebSessionSnapshot) => void>()

  private ws: WsLike | null = null
  private audioEl: HTMLAudioElement | null = null
  private loadedPreviewUrl: string | null = null
  private pingTimer: ReturnType<typeof setTimeout> | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private pingSeq = 0
  private lastTelemetryAt = 0
  private hostToken: string | null = null
  private hubUrl: string

  private state: WebSessionSnapshot

  constructor(
    private readonly wsFactory: (url: string) => WsLike = (url) => new WebSocket(url) as unknown as WsLike,
    private readonly fetchFn: typeof fetch = (...args) => globalThis.fetch(...args),
    hubUrlOverride?: string,
  ) {
    this.hubUrl = normalizeHubUrl(hubUrlOverride ?? defaultWebHubUrl())
    const savedTrim = Number(safeStorageGet(TRIM_STORAGE_KEY) ?? '0')
    const savedName = safeStorageGet(NAME_STORAGE_KEY) ?? 'Studio Listener'

    this.state = {
      connection: 'disconnected',
      cid: null,
      role: null,
      audioMode: 'speaker',
      syncProfile: 'passive',
      room: null,
      displayName: savedName,
      error: null,
      notice: null,
      positionMs: 0,
      durationMs: 0,
      offsetMs: 0,
      rttMs: 0,
      skewPpm: 0,
      driftMs: 0,
      hardwareLatencyMs: 0,
      manualTrimMs: clampManualTrimMs(Number.isFinite(savedTrim) ? savedTrim : 0),
      audioStatus: 'remote',
      lastActionLabel: 'Ready',
    }
  }

  snapshot(): WebSessionSnapshot {
    return this.state
  }

  subscribe(cb: (snap: WebSessionSnapshot) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private emit(patch?: Partial<WebSessionSnapshot>): void {
    if (patch) this.state = { ...this.state, ...patch }
    for (const cb of this.listeners) cb(this.state)
  }

  setDisplayName(raw: string): void {
    const clean = raw.slice(0, 48)
    safeStorageSet(NAME_STORAGE_KEY, clean)
    this.emit({ displayName: clean })
    if (this.state.room && clean.trim()) {
      this.send({ v: 3, t: 'profile.update', name: clean.trim() })
    }
  }

  setManualTrimMs(rawMs: number): void {
    const trim = clampManualTrimMs(rawMs)
    safeStorageSet(TRIM_STORAGE_KEY, String(trim))
    this.emit({ manualTrimMs: trim })
  }

  clearMessages(): void {
    this.emit({ error: null, notice: null })
  }

  private effectiveOutputLatencyMs(): number {
    return this.state.hardwareLatencyMs + this.state.manualTrimMs
  }

  private buildProfile(): ParticipantProfile {
    return {
      cid: this.state.cid ?? '',
      name: this.state.displayName.trim() || 'Studio Listener',
      avatarUrl: null,
      platform: 'web',
    }
  }

  private async ensureHardwareLatency(): Promise<void> {
    const hw = await probeOutputLatencyMs()
    this.emit({ hardwareLatencyMs: hw })
  }

  private connectSocket(targetHubUrl?: string): Promise<void> {
    if (targetHubUrl) {
      const normalized = normalizeHubUrl(targetHubUrl)
      if (normalized !== this.hubUrl && this.ws) {
        this.disconnectSocket()
      }
      this.hubUrl = normalized
    }

    if (this.ws && this.ws.readyState === 1) {
      return Promise.resolve()
    }

    this.disconnectSocket()
    this.emit({ connection: 'connecting', error: null })
    void this.ensureHardwareLatency()

    return new Promise<void>((resolve, reject) => {
      const ws = this.wsFactory(toWsUrl(this.hubUrl))
      this.ws = ws
      let settled = false

      ws.onopen = () => {
        if (settled) return
        settled = true
        this.emit({ connection: 'connected', error: null })
        this.clock.resetBurst()
        this.scheduleNextPing()
        this.startTickLoop()
        resolve()
      }

      ws.onmessage = (ev) => {
        const raw = typeof ev.data === 'string' ? ev.data : ''
        const msg = decodeServerMsg(raw)
        if (!msg) return
        this.handleServerMsg(msg)
      }

      ws.onerror = () => {
        if (!settled) {
          settled = true
          this.emit({ connection: 'disconnected', error: 'Unable to reach Jam hub' })
          reject(new Error('WebSocket connection error'))
        }
      }

      ws.onclose = () => {
        this.stopTimers()
        this.ws = null
        this.emit({ connection: 'disconnected' })
        if (!settled) {
          settled = true
          reject(new Error('Connection closed'))
        }
      }
    })
  }

  private disconnectSocket(): void {
    this.stopTimers()
    if (this.ws) {
      try {
        this.ws.onopen = null
        this.ws.onmessage = null
        this.ws.onclose = null
        this.ws.onerror = null
        this.ws.close()
      } catch {
        // Ignore close errors
      }
      this.ws = null
    }
  }

  dispose(): void {
    this.disconnectSocket()
    this.teardownAudio()
    this.listeners.clear()
  }

  private scheduleNextPing(): void {
    if (this.pingTimer) clearTimeout(this.pingTimer)
    const delay = this.clock.nextPingDelayMs()
    this.pingTimer = setTimeout(() => {
      if (!this.ws || this.ws.readyState !== 1) return
      this.pingSeq += 1
      this.send({ v: 3, t: 'clock.ping', seq: this.pingSeq, t0: this.clock.localNow() })
      this.scheduleNextPing()
    }, delay)
  }

  private startTickLoop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.tickTimer = setInterval(() => this.onTick(), CONTROLLER_TICK_MS)
  }

  private stopTimers(): void {
    if (this.pingTimer) {
      clearTimeout(this.pingTimer)
      this.pingTimer = null
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
  }

  private send(msg: ClientMsg): void {
    if (!this.ws || this.ws.readyState !== 1) return
    this.ws.send(encodeMsg(msg))
  }

  private handleServerMsg(msg: ServerMsg): void {
    switch (msg.t) {
      case 'welcome': {
        this.clock.seedFromWelcome(msg.serverTs)
        this.emit({ cid: msg.cid, offsetMs: Math.round(this.clock.offsetMs()) })
        return
      }
      case 'clock.pong': {
        this.clock.ingestPong(msg)
        this.emit({
          offsetMs: Math.round(this.clock.offsetMs()),
          rttMs: Math.round(this.clock.rttMs()),
          skewPpm: Math.round(this.clock.skewPpm() * 10) / 10,
        })
        return
      }
      case 'room.joined': {
        if (msg.hostToken) {
          this.hostToken = msg.hostToken
          safeStorageSet(
            HOST_TOKEN_STORAGE_KEY,
            JSON.stringify({ code: msg.state.code, hostToken: msg.hostToken }),
          )
        }
        this.controller.resetState(90)
        const track = msg.state.queue[msg.state.currentIndex]
        this.emit({
          role: msg.role,
          room: msg.state,
          durationMs: track?.durationMs ?? 0,
          error: null,
          lastActionLabel: msg.role === 'host' ? 'Session started' : 'Joined session',
        })
        this.syncAudioSource()
        return
      }
      case 'standby.promoted': {
        this.hostToken = msg.hostToken
        this.emit({ role: 'host', room: msg.state, error: null, lastActionLabel: 'Standby promoted' })
        this.syncAudioSource()
        return
      }
      case 'room.state': {
        const track = msg.state.queue[msg.state.currentIndex]
        this.emit({ room: msg.state, durationMs: track?.durationMs ?? 0 })
        this.syncAudioSource()
        return
      }
      case 'anchor.broadcast': {
        if (!this.state.room) return
        this.emit({ room: { ...this.state.room, anchor: msg.anchor } })
        this.syncAudioSource()
        return
      }
      case 'queue.patch': {
        if (!this.state.room) return
        const nextRoom = applyQueuePatch(this.state.room, msg.rev, msg.op)
        const track = nextRoom.queue[nextRoom.currentIndex]
        this.emit({ room: nextRoom, durationMs: track?.durationMs ?? 0 })
        this.syncAudioSource()
        return
      }
      case 'track.updated': {
        if (!this.state.room) return
        const nextQueue = this.state.room.queue.map((t) => (t.uid === msg.track.uid ? msg.track : t))
        const track = nextQueue[this.state.room.currentIndex]
        this.emit({
          room: { ...this.state.room, queue: nextQueue },
          durationMs: track?.durationMs ?? 0,
        })
        this.syncAudioSource()
        return
      }
      case 'peer.telemetry.broadcast': {
        if (!this.state.room) return
        const nextParticipants: Participant[] = this.state.room.participants.map((p) =>
          p.cid === msg.cid ? { ...p, telemetry: msg.telemetry } : p,
        )
        this.emit({ room: { ...this.state.room, participants: nextParticipants } })
        return
      }
      case 'command.execute': {
        if (this.state.role === 'host') {
          this.executeHostCommand(msg.action, msg.posMs)
        }
        return
      }
      case 'room.ended': {
        this.teardownAudio()
        this.hostToken = null
        this.emit({
          room: null,
          role: null,
          positionMs: 0,
          durationMs: 0,
          notice: `Session ended (${msg.reason})`,
        })
        return
      }
      case 'error': {
        this.emit({ error: msg.message })
        return
      }
      default:
        return
    }
  }

  private setupAudioElement(): HTMLAudioElement | null {
    if (typeof Audio === 'undefined') return null
    if (this.audioEl) return this.audioEl
    const el = new Audio()
    el.crossOrigin = 'anonymous'
    el.preload = 'auto'
    el.preservesPitch = true
    el.addEventListener('seeked', () => {
      this.controller.markSeekCompleted(this.clock.localNow())
    })
    this.audioEl = el
    return el
  }

  private teardownAudio(): void {
    if (this.audioEl) {
      try {
        this.audioEl.pause()
        this.audioEl.removeAttribute('src')
        this.audioEl.load()
      } catch {
        // Ignore JSDOM audio cleanup limitations
      }
      this.audioEl = null
    }
    this.loadedPreviewUrl = null
    this.emit({
      audioStatus: this.state.audioMode === 'speaker' ? 'remote' : 'no-preview',
    })
  }

  private syncAudioSource(): void {
    const room = this.state.room
    if (!room || this.state.audioMode !== 'synced') {
      if (this.audioEl) {
        this.audioEl.pause()
      }
      this.emit({ audioStatus: this.state.audioMode === 'speaker' ? 'remote' : 'no-preview' })
      return
    }

    const track = room.queue[room.currentIndex]
    if (!track?.previewUrl) {
      if (this.audioEl) this.audioEl.pause()
      this.emit({ audioStatus: 'no-preview' })
      return
    }

    const el = this.setupAudioElement()
    if (!el) return

    if (this.loadedPreviewUrl !== track.previewUrl) {
      this.loadedPreviewUrl = track.previewUrl
      el.src = track.previewUrl
    }
    this.emit({
      audioStatus: room.anchor.playing ? 'preview-playing' : 'preview-ready',
    })
  }

  private onTick(): void {
    const room = this.state.room
    if (!room) return
    const track = room.queue[room.currentIndex]
    const srvNow = this.clock.serverNow()
    const trackDuration = track?.durationMs ?? 0
    const expectedMs = computeExpectedEnginePosMs({
      anchor: room.anchor,
      guestServerNowMs: srvNow,
      guestOutputLatencyMs: this.effectiveOutputLatencyMs(),
      mediaOffsetMs: track?.mediaOffsetMs ?? 0,
      trackDurationMs: trackDuration,
    })

    if (this.state.audioMode !== 'synced' || !track?.previewUrl || !this.audioEl) {
      this.emit({ positionMs: Math.round(expectedMs), driftMs: 0 })
      return
    }

    const el = this.audioEl
    const previewDurMs =
      Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : 30_000
    const actualMs = Number.isFinite(el.currentTime) ? el.currentTime * 1000 : 0

    if (!room.anchor.playing || room.anchor.hostAdPaused) {
      if (!el.paused) el.pause()
      this.emit({ positionMs: Math.round(expectedMs), driftMs: 0, audioStatus: 'preview-ready' })
      return
    }

    if (expectedMs >= previewDurMs) {
      if (!el.paused) el.pause()
      this.emit({ positionMs: Math.round(expectedMs), driftMs: 0, audioStatus: 'preview-ready' })
      return
    }

    if (el.paused) {
      void el.play().then(
        () => this.emit({ audioStatus: 'preview-playing' }),
        () => this.emit({ audioStatus: 'autoplay-blocked' }),
      )
    }

    const action = this.controller.step({
      nowMs: this.clock.localNow(),
      anchor: room.anchor,
      expectedPosMs: Math.min(expectedMs, previewDurMs),
      actualPosMs: actualMs,
      currentRate: el.playbackRate || 1.0,
      durationMs: previewDurMs,
      buffering: el.readyState < 3,
    })

    if (action.kind === 'seek') {
      el.currentTime = Math.min(previewDurMs, action.seekTargetMs) / 1000
      el.playbackRate = 1.0
    } else if ((action.kind === 'rate' || action.kind === 'hold') && action.shouldWriteRate) {
      el.playbackRate = action.rate
    }

    const driftMs = Math.round(action.filteredErrorMs * 10) / 10
    this.emit({ positionMs: Math.round(expectedMs), driftMs })

    const nowWall = Date.now()
    if (nowWall - this.lastTelemetryAt >= 1000) {
      this.lastTelemetryAt = nowWall
      this.send({
        v: 3,
        t: 'peer.telemetry',
        telemetry: {
          driftMs,
          rttMs: Math.round(this.clock.rttMs()),
          skewPpm: Math.round(this.clock.skewPpm() * 10) / 10,
          outputLatencyMs: this.effectiveOutputLatencyMs(),
          buffering: el.readyState < 3,
          adIsolated: false,
          updatedAtMs: nowWall,
        },
      })
    }
  }

  async resolveTrack(query: string): Promise<CanonicalTrackInput | null> {
    const clean = query.trim()
    if (!clean) return null
    try {
      const res = await this.fetchFn(`${this.hubUrl}/api/tracks/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: clean }),
      })
      if (!res.ok) return null
      const data = (await res.json()) as { ok?: boolean; track?: CanonicalTrackInput }
      return data.track ?? null
    } catch {
      return null
    }
  }

  async createRoom(opts: {
    allowGuestControl: boolean
    allowGuestAdd: boolean
    starterTrack?: CanonicalTrackInput | null
    audioMode?: AudioMode
  }): Promise<boolean> {
    try {
      await this.connectSocket()
      const audioMode = opts.audioMode ?? this.state.audioMode
      const syncProfile: SyncProfile = audioMode === 'synced' ? 'pi-rate' : 'passive'
      this.controller.setProfile(syncProfile)
      this.emit({ audioMode, syncProfile })

      const queue = opts.starterTrack ? [opts.starterTrack] : []
      const nowSrv = this.clock.serverNow()
      const anchor = buildHostAnchor({
        epochSeq: 1,
        trackUid: queue[0]?.uid ?? null,
        playing: false,
        enginePosMs: 0,
        hostOutputLatencyMs: this.effectiveOutputLatencyMs(),
        hostServerNowMs: nowSrv,
      })

      this.send({
        v: 3,
        t: 'room.create',
        profile: this.buildProfile(),
        syncProfile,
        audioMode,
        allowGuestControl: opts.allowGuestControl,
        allowGuestAdd: opts.allowGuestAdd,
        queue,
        currentIndex: queue.length > 0 ? 0 : -1,
        anchor,
      })
      return true
    } catch {
      return false
    }
  }

  async joinSession(input: string, audioMode: AudioMode = this.state.audioMode): Promise<boolean> {
    const parsed = parseJoinTarget(input)
    if (!parsed) {
      this.emit({ error: 'Invalid session code or invite URL' })
      return false
    }

    try {
      await this.connectSocket(parsed.serverUrl)
      const syncProfile: SyncProfile = audioMode === 'synced' ? 'pi-rate' : 'passive'
      this.controller.setProfile(syncProfile)
      this.emit({ audioMode, syncProfile })

      let code = parsed.token
      if (code.startsWith('s_')) {
        const res = await this.fetchFn(`${this.hubUrl}/api/rooms/${encodeURIComponent(code)}`)
        if (!res.ok) {
          this.emit({ error: 'Invite session is no longer active' })
          return false
        }
        const summary = (await res.json()) as { code: string }
        code = summary.code
      }

      this.send({
        v: 3,
        t: 'room.join',
        code,
        profile: this.buildProfile(),
        syncProfile,
        audioMode,
      })
      return true
    } catch {
      return false
    }
  }

  setAudioMode(mode: AudioMode): void {
    const syncProfile: SyncProfile = mode === 'synced' ? 'pi-rate' : 'passive'
    this.controller.setProfile(syncProfile)
    this.emit({ audioMode: mode, syncProfile })
    this.syncAudioSource()
    if (this.state.room) {
      this.send({ v: 3, t: 'room.mode', audioMode: mode, syncProfile })
    }
  }

  private emitHostAnchor(patch: {
    playing?: boolean
    posMs?: number
    trackUid?: string | null
  }): void {
    const room = this.state.room
    if (!room || this.state.role !== 'host') return
    const currentPos = patch.posMs ?? this.state.positionMs
    const playing = patch.playing ?? room.anchor.playing
    const nextTrack = room.queue[room.currentIndex]
    const anchor: PlaybackAnchor = buildHostAnchor({
      epochSeq: room.anchor.epochSeq + 1,
      trackUid: patch.trackUid !== undefined ? patch.trackUid : (nextTrack?.uid ?? null),
      playing,
      enginePosMs: currentPos,
      hostOutputLatencyMs: this.effectiveOutputLatencyMs(),
      hostServerNowMs: this.clock.serverNow(),
    })
    this.emit({
      room: { ...room, anchor },
      positionMs: Math.round(currentPos),
    })
    this.send({ v: 3, t: 'anchor.update', anchor })
    this.syncAudioSource()
  }

  private executeHostCommand(action: ControlAction, posMs?: number): void {
    const room = this.state.room
    if (!room || this.state.role !== 'host') return
    switch (action) {
      case 'play':
        this.emitHostAnchor({ playing: true })
        return
      case 'pause':
        this.emitHostAnchor({ playing: false })
        return
      case 'seek':
        this.emitHostAnchor({ posMs: posMs ?? 0 })
        return
      case 'next': {
        if (room.queue.length === 0) return
        const idx = Math.min(room.queue.length - 1, Math.max(0, room.currentIndex + 1))
        this.selectQueueIndex(idx)
        return
      }
      case 'prev': {
        if (room.queue.length === 0) return
        const idx = Math.max(0, room.currentIndex - 1)
        this.selectQueueIndex(idx)
        return
      }
    }
  }

  togglePlay(): void {
    const room = this.state.room
    if (!room) return
    const action: ControlAction = room.anchor.playing ? 'pause' : 'play'
    if (this.state.role === 'host') {
      this.executeHostCommand(action)
    } else {
      this.send({ v: 3, t: 'playback.control', action })
    }
  }

  seekTo(ms: number): void {
    const room = this.state.room
    if (!room) return
    const clamped = Math.max(0, Math.round(ms))
    if (this.state.role === 'host') {
      this.executeHostCommand('seek', clamped)
    } else {
      this.send({ v: 3, t: 'playback.control', action: 'seek', posMs: clamped })
    }
  }

  nextTrack(): void {
    const room = this.state.room
    if (!room) return
    if (this.state.role === 'host') {
      this.executeHostCommand('next')
    } else {
      this.send({ v: 3, t: 'playback.control', action: 'next' })
    }
  }

  prevTrack(): void {
    const room = this.state.room
    if (!room) return
    if (this.state.role === 'host') {
      this.executeHostCommand('prev')
    } else {
      this.send({ v: 3, t: 'playback.control', action: 'prev' })
    }
  }

  addTrack(track: CanonicalTrackInput, insert: 'next' | 'last'): void {
    this.send({ v: 3, t: 'queue.add', insert, tracks: [track] })
  }

  removeTrack(uid: string): void {
    this.send({ v: 3, t: 'queue.remove', uid })
  }

  moveTrack(fromIndex: number, toIndex: number): void {
    this.send({ v: 3, t: 'queue.move', fromIndex, toIndex })
  }

  selectQueueIndex(index: number): void {
    const room = this.state.room
    if (!room || index < 0 || index >= room.queue.length) return
    this.send({ v: 3, t: 'queue.select', index })
    if (this.state.role === 'host') {
      const target = room.queue[index]!
      const nextRoom: RoomState = { ...room, currentIndex: index }
      this.emit({ room: nextRoom, durationMs: target.durationMs })
      this.emitHostAnchor({ posMs: 0, trackUid: target.uid, playing: true })
    }
  }

  setRoomPermissions(patch: { allowGuestControl?: boolean; allowGuestAdd?: boolean }): void {
    this.send({ v: 3, t: 'room.permissions', ...patch })
  }

  setMemberCanAdd(targetCid: string, canAddTracks: boolean): void {
    this.send({ v: 3, t: 'room.memberPermission', targetCid, canAddTracks })
  }

  kickMember(targetCid: string): void {
    this.send({ v: 3, t: 'room.kick', targetCid })
  }

  leaveRoom(): void {
    this.send({ v: 3, t: 'room.leave' })
    this.teardownAudio()
    this.emit({ room: null, role: null, positionMs: 0, durationMs: 0 })
  }

  endRoom(): void {
    this.send({ v: 3, t: 'room.end' })
    this.teardownAudio()
    this.hostToken = null
    this.emit({ room: null, role: null, positionMs: 0, durationMs: 0 })
  }

  async tryDesktopHandoff(
    codeOverride?: string,
    opts?: { silentIfMissing?: boolean },
  ): Promise<boolean> {
    const code = codeOverride?.trim() || this.state.room?.code
    if (!code) return false
    for (const port of TRUSTED_LOOPBACK_PORTS) {
      try {
        const res = await this.fetchFn(
          `http://127.0.0.1:${port}/lunajam-join?code=${encodeURIComponent(code)}&server=${encodeURIComponent(this.hubUrl)}`,
          {
            method: 'POST',
            mode: 'cors',
            headers: { 'X-LunaJam-Join': '1' },
          },
        )
        if (res.ok) {
          this.emit({ notice: `Session ${code} sent to local desktop client on port ${port}` })
          return true
        }
      } catch {
        // Probe next port
      }
    }
    if (!opts?.silentIfMissing) {
      this.emit({
        notice: `No desktop client responded on localhost:24860-24869. Copy code ${code} into LunaJam or Spicetify.`,
      })
    }
    return false
  }

  inviteUrl(code = this.state.room?.code ?? ''): string {
    return `${this.hubUrl}/join/${encodeURIComponent(code)}`
  }
}

export function platformBadgeLabel(platform: CanonicalTrack['addedBy']['platform']): string {
  switch (platform) {
    case 'tidal':
      return 'TIDAL'
    case 'spotify':
      return 'Spotify'
    case 'youtube':
      return 'YTM'
    case 'soundcloud':
      return 'SoundCloud'
    case 'appleMusic':
      return 'Apple'
    case 'deezer':
      return 'Deezer'
    default:
      return 'Web'
  }
}
