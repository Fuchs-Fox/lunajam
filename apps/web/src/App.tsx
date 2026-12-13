import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  copyText as copyToClipboard,
  formatCode,
  type AudioMode,
  type CanonicalTrack,
  type CanonicalTrackInput,
} from '@everything-jam/protocol'
import {
  IconCheck,
  IconCopy,
  IconDesktop,
  IconDiscPlaceholder,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconQr,
  IconTrash,
} from './components/Icons.js'
import { QrModal } from './components/QrModal.js'
import {
  JamWebClient,
  defaultWebHubUrl,
  platformBadgeLabel,
  type WebSessionSnapshot,
} from './lib/jamClient.js'

function formatTimeMs(rawMs: number, withTenths = false): string {
  const safe = Math.max(0, Math.round(rawMs))
  const totalSec = Math.floor(safe / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  const base = `${mins}:${String(secs).padStart(2, '0')}`
  if (!withTenths) return base
  const tenths = Math.floor((safe % 1000) / 100)
  return `${base}.${tenths}`
}

function initialJoinTokenFromUrl(): string {
  if (typeof window === 'undefined') return ''
  const path = window.location.pathname
  if (path.startsWith('/join/')) {
    const raw = path.slice('/join/'.length).split('/')[0] ?? ''
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  return ''
}

function buildPlatformLinks(track: CanonicalTrack): Array<{ label: string; href: string }> {
  const out: Array<{ label: string; href: string }> = []
  if (track.ids.tidal) {
    out.push({ label: 'TIDAL', href: `https://tidal.com/browse/track/${encodeURIComponent(track.ids.tidal)}` })
  }
  if (track.ids.spotify) {
    out.push({ label: 'Spotify', href: `https://open.spotify.com/track/${encodeURIComponent(track.ids.spotify)}` })
  }
  if (track.ids.youtube) {
    out.push({ label: 'YTM', href: `https://music.youtube.com/watch?v=${encodeURIComponent(track.ids.youtube)}` })
  }
  if (track.ids.soundcloud) {
    out.push({ label: 'SoundCloud', href: `https://soundcloud.com/${track.ids.soundcloud}` })
  }
  if (track.ids.deezer) {
    out.push({ label: 'Deezer', href: `https://www.deezer.com/track/${encodeURIComponent(track.ids.deezer)}` })
  }
  if (track.ids.appleMusic) {
    out.push({ label: 'Apple', href: `https://music.apple.com/song/${encodeURIComponent(track.ids.appleMusic)}` })
  }
  return out
}

function driftLedClass(snap: WebSessionSnapshot): string {
  if (snap.connection !== 'connected') return 'ej-led-idle'
  if (snap.audioMode !== 'synced') return 'ej-led-lock'
  const abs = Math.abs(snap.driftMs)
  if (abs <= 15) return 'ej-led-lock'
  if (abs <= 60) return 'ej-led-warn'
  return 'ej-led-fault'
}

export interface AppProps {
  client?: JamWebClient
}

export function App({ client: injectedClient }: AppProps = {}) {
  const ownedClient = useMemo(() => injectedClient ?? null, [injectedClient])
  const client = useMemo(() => ownedClient ?? new JamWebClient(), [ownedClient])
  const [snap, setSnap] = useState<WebSessionSnapshot>(() => client.snapshot())

  const [joinInput, setJoinInput] = useState<string>(() => initialJoinTokenFromUrl())
  const [lobbyAudioMode, setLobbyAudioMode] = useState<AudioMode>('speaker')
  const [allowGuestAdd, setAllowGuestAdd] = useState(true)
  const [allowGuestControl, setAllowGuestControl] = useState(false)
  const [starterQuery, setStarterQuery] = useState('')
  const [busyAction, setBusyAction] = useState(false)

  const [resolveInput, setResolveInput] = useState('')
  const [resolvingTrack, setResolvingTrack] = useState(false)
  const [resolvedCandidate, setResolvedCandidate] = useState<CanonicalTrackInput | null>(null)
  const [resolveFeedback, setResolveFeedback] = useState<string | null>(null)

  const [copiedField, setCopiedField] = useState<'code' | 'link' | null>(null)
  const [qrOpen, setQrOpen] = useState(false)
  const [scrubMs, setScrubMs] = useState<number | null>(null)
  const autoHandoffFired = useRef(false)

  useEffect(() => {
    const unsub = client.subscribe(setSnap)
    return () => {
      unsub()
      if (!injectedClient) {
        client.dispose()
      }
    }
  }, [client, injectedClient])

  useEffect(() => {
    if (autoHandoffFired.current) return
    const initialToken = initialJoinTokenFromUrl()
    if (!initialToken) return
    autoHandoffFired.current = true
    void client.tryDesktopHandoff(initialToken, { silentIfMissing: true })
  }, [client])

  const hubHostLabel = useMemo(() => {
    try {
      return new URL(defaultWebHubUrl()).host
    } catch {
      return 'jam.sn0w13.de'
    }
  }, [])

  const copyText = async (text: string, which: 'code' | 'link') => {
    if (!(await copyToClipboard(text))) {
      window.prompt('Copy it from here:', text)
      return
    }
    setCopiedField(which)
    setTimeout(() => setCopiedField((prev) => (prev === which ? null : prev)), 1600)
  }

  const handleJoinSubmit = async (ev: FormEvent) => {
    ev.preventDefault()
    if (!joinInput.trim()) return
    setBusyAction(true)
    try {
      await client.joinSession(joinInput, lobbyAudioMode)
    } finally {
      setBusyAction(false)
    }
  }

  const handleCreateSubmit = async (ev: FormEvent) => {
    ev.preventDefault()
    setBusyAction(true)
    try {
      let starter: CanonicalTrackInput | null = null
      if (starterQuery.trim()) {
        starter = await client.resolveTrack(starterQuery)
        if (!starter) {
          setResolveFeedback('No matching track found for this query or URL.')
          return
        }
      }
      await client.createRoom({
        allowGuestControl,
        allowGuestAdd,
        starterTrack: starter,
        audioMode: lobbyAudioMode,
      })
    } finally {
      setBusyAction(false)
    }
  }

  const handleTrackSearch = async (ev: FormEvent) => {
    ev.preventDefault()
    if (!resolveInput.trim()) return
    setResolvingTrack(true)
    setResolveFeedback(null)
    try {
      const found = await client.resolveTrack(resolveInput)
      if (!found) {
        setResolvedCandidate(null)
        setResolveFeedback('No matching track found for this query or URL.')
      } else {
        setResolvedCandidate(found)
      }
    } finally {
      setResolvingTrack(false)
    }
  }

  const room = snap.room
  const isHost = snap.role === 'host'
  const selfParticipant = room?.participants.find((p) => p.cid === snap.cid)
  const canAdd = Boolean(room && (isHost || (room.allowGuestAdd && selfParticipant?.canAddTracks)))
  const canControl = Boolean(room && (isHost || room.allowGuestControl))
  const currentTrack = room && room.currentIndex >= 0 ? room.queue[room.currentIndex] : undefined
  const formattedCode = room ? formatCode(room.code) : ''
  const audioBlocked = snap.audioMode === 'synced' && snap.audioStatus === 'autoplay-blocked'
  const showPause = Boolean(room?.anchor.playing) && !audioBlocked
  const scrubMax = Math.max(1000, snap.durationMs || 1000)

  const commitScrub = () => {
    if (scrubMs === null) return
    client.seekTo(scrubMs)
    setScrubMs(null)
  }

  return (
    <div className="ej-shell">
      <header className="ej-topbar">
        <div className="ej-brand">
          <div className="ej-brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="1.7" />
              <circle cx="9" cy="9" r="2.2" fill="currentColor" />
            </svg>
          </div>
          <div>
            <h1 className="ej-brand-title">Everything-Jam</h1>
            <div className="ej-brand-host">{hubHostLabel}</div>
          </div>
        </div>

        <div className="ej-header-actions">
          {room ? (
            <>
              <span className="ej-code-keycap" data-testid="room-code">
                {formattedCode}
              </span>
              <button
                type="button"
                className="ej-btn"
                onClick={() => void copyText(formattedCode, 'code')}
              >
                {copiedField === 'code' ? <IconCheck /> : <IconCopy />}
                <span>{copiedField === 'code' ? 'Copied' : 'Code'}</span>
              </button>
              <button
                type="button"
                className="ej-btn"
                onClick={() => void copyText(client.inviteUrl(room.code), 'link')}
              >
                {copiedField === 'link' ? <IconCheck /> : <IconCopy />}
                <span>{copiedField === 'link' ? 'Copied URL' : 'Invite URL'}</span>
              </button>
              <button type="button" className="ej-btn" onClick={() => setQrOpen(true)}>
                <IconQr />
                <span>QR</span>
              </button>
              <button
                type="button"
                className="ej-btn"
                onClick={() => void client.tryDesktopHandoff()}
              >
                <IconDesktop />
                <span>Send to Desktop</span>
              </button>
              {isHost ? (
                <button
                  type="button"
                  className="ej-btn ej-btn-danger"
                  onClick={() => client.endRoom()}
                >
                  End Jam
                </button>
              ) : (
                <button type="button" className="ej-btn" onClick={() => client.leaveRoom()}>
                  Leave
                </button>
              )}
            </>
          ) : (
            <div className="ej-status-pill" aria-live="polite">
              <span
                className={`ej-led ${
                  snap.connection === 'connected' ? 'ej-led-lock' : 'ej-led-idle'
                }`}
              />
              <span>
                {snap.connection === 'connected'
                  ? `Hub online (${snap.rttMs} ms)`
                  : snap.connection === 'connecting'
                    ? 'Connecting to hub'
                    : 'Hub standby'}
              </span>
            </div>
          )}
        </div>
      </header>

      {snap.error ? (
        <div className="ej-banner-error" role="alert">
          <span>{snap.error}</span>
          <button
            type="button"
            className="ej-btn ej-btn-icon"
            onClick={() => client.clearMessages()}
            aria-label="Dismiss alert"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {snap.notice ? (
        <div
          className="ej-banner-error"
          style={{
            background: 'rgba(46, 230, 166, 0.08)',
            borderColor: 'rgba(46, 230, 166, 0.3)',
            color: '#d1fae5',
          }}
          role="status"
        >
          <span>{snap.notice}</span>
          <button
            type="button"
            className="ej-btn"
            onClick={() => client.clearMessages()}
          >
            OK
          </button>
        </div>
      ) : null}

      {!room ? (
        <>
          <main className="ej-lobby-grid">
            <section className="ej-panel" aria-labelledby="join-heading">
              <h2 id="join-heading" className="ej-hero-title">
                Synchronized listening across players
              </h2>
              <p className="ej-hero-sub">
                One acoustic room clock. Clients resolve tracks by ISRC on their own native player
                (TIDAL, Spotify, YouTube Music, SoundCloud) or join via this studio remote.
              </p>

              <form onSubmit={(e) => void handleJoinSubmit(e)}>
                <div className="ej-field">
                  <label className="ej-label" htmlFor="join-name">
                    Display name
                  </label>
                  <input
                    id="join-name"
                    className="ej-input"
                    value={snap.displayName}
                    onChange={(e) => client.setDisplayName(e.target.value)}
                    placeholder="Your name in session"
                    maxLength={48}
                    required
                  />
                </div>

                <div className="ej-field">
                  <label className="ej-label" htmlFor="join-code-input">
                    Room code or invite link
                  </label>
                  <input
                    id="join-code-input"
                    className="ej-input"
                    style={{ fontFamily: 'var(--font-mono)' }}
                    value={joinInput}
                    onChange={(e) => setJoinInput(e.target.value)}
                    placeholder="K7M4-P9Q2 or https://jam.sn0w13.de/join/..."
                    required
                  />
                </div>

                <div className="ej-field">
                  <span className="ej-label">Browser audio role</span>
                  <div className="ej-row-wrap">
                    <button
                      type="button"
                      className={`ej-btn ${lobbyAudioMode === 'speaker' ? 'ej-btn-primary' : ''}`}
                      onClick={() => setLobbyAudioMode('speaker')}
                    >
                      Speaker Remote (control only)
                    </button>
                    <button
                      type="button"
                      className={`ej-btn ${lobbyAudioMode === 'synced' ? 'ej-btn-primary' : ''}`}
                      onClick={() => setLobbyAudioMode('synced')}
                    >
                      Synced Browser Preview Audio
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  className="ej-btn ej-btn-primary"
                  style={{ width: '100%' }}
                  disabled={busyAction}
                >
                  {busyAction ? 'Connecting...' : 'Join Session'}
                </button>
              </form>
            </section>

            <section className="ej-panel" aria-labelledby="create-heading">
              <div className="ej-panel-header">
                <h2 id="create-heading" className="ej-panel-title">
                  Open New Studio Room
                </h2>
              </div>

              <form onSubmit={(e) => void handleCreateSubmit(e)}>
                <div className="ej-field">
                  <label className="ej-label" htmlFor="starter-track">
                    Initial track (optional link, ISRC, or Artist - Title)
                  </label>
                  <input
                    id="starter-track"
                    className="ej-input"
                    value={starterQuery}
                    onChange={(e) => setStarterQuery(e.target.value)}
                    placeholder="https://open.spotify.com/track/... or Daft Punk Discovery"
                  />
                  {resolveFeedback ? (
                    <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--led-warn)' }}>
                      {resolveFeedback}
                    </p>
                  ) : null}
                </div>

                <label className="ej-toggle-row">
                  <span>Allow guests to add tracks</span>
                  <input
                    type="checkbox"
                    checked={allowGuestAdd}
                    onChange={(e) => setAllowGuestAdd(e.target.checked)}
                  />
                </label>

                <label className="ej-toggle-row">
                  <span>Allow guests to control playback</span>
                  <input
                    type="checkbox"
                    checked={allowGuestControl}
                    onChange={(e) => setAllowGuestControl(e.target.checked)}
                  />
                </label>

                <button
                  type="submit"
                  className="ej-btn"
                  style={{ width: '100%', marginTop: 6 }}
                  disabled={busyAction}
                >
                  {busyAction ? 'Creating room...' : 'Start Jam Room'}
                </button>
              </form>
            </section>
          </main>

          <footer className="ej-adapters-strip">
            <span>Protocol v3</span>
            <span>·</span>
            <span>TIDAL (LunaJam)</span>
            <span>·</span>
            <span>Spotify (Spicetify)</span>
            <span>·</span>
            <span>YouTube Music (Web Ext)</span>
            <span>·</span>
            <span>SoundCloud (Web Ext)</span>
            <span>·</span>
            <span>4-Timestamp NTP + PI-Rate</span>
          </footer>
        </>
      ) : (
        <main className="ej-studio-grid">
          <div className="ej-column">
            <section className="ej-panel" aria-label="Playback deck">
              {currentTrack?.coverUrl ? (
                <div
                  className="ej-deck-backdrop"
                  style={{ backgroundImage: `url("${currentTrack.coverUrl}")` }}
                />
              ) : null}

              <div className="ej-deck-content">
                <div className="ej-panel-header">
                  <h2 className="ej-panel-title">Now Playing Deck</h2>
                  <span className="ej-status-pill">
                    <span className={`ej-led ${driftLedClass(snap)}`} />
                    <span>
                      {snap.audioMode === 'speaker'
                        ? 'Speaker Remote'
                        : snap.audioStatus === 'preview-playing'
                          ? 'Synced Preview'
                          : snap.audioStatus === 'autoplay-blocked'
                            ? 'Tap Play to unlock audio'
                            : snap.audioStatus === 'no-preview'
                              ? 'Open native link below'
                              : 'Preview Paused'}
                    </span>
                  </span>
                </div>

                <div className="ej-now-playing">
                  <div className="ej-cover-box">
                    {currentTrack?.coverUrl ? (
                      <img src={currentTrack.coverUrl} alt={`${currentTrack.title} cover`} />
                    ) : (
                      <IconDiscPlaceholder />
                    )}
                  </div>

                  <div className="ej-track-meta">
                    <h3 className="ej-track-title">
                      {currentTrack ? currentTrack.title : 'Queue is empty'}
                    </h3>
                    <p className="ej-track-artist">
                      {currentTrack
                        ? `${currentTrack.artist}${currentTrack.album ? ` · ${currentTrack.album}` : ''}`
                        : 'Resolve a track link or ISRC on the right panel'}
                    </p>

                    {currentTrack ? (
                      <div className="ej-chip-row">
                        {currentTrack.isrc ? (
                          <span className="ej-chip">ISRC {currentTrack.isrc}</span>
                        ) : null}
                        {buildPlatformLinks(currentTrack).map((link) => (
                          <a
                            key={link.label}
                            href={link.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ej-chip"
                          >
                            {link.label}
                          </a>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="ej-scrub-wrap">
                  <input
                    aria-label="Playback position"
                    type="range"
                    className="ej-range"
                    min={0}
                    max={scrubMax}
                    value={scrubMs ?? Math.min(snap.positionMs, scrubMax)}
                    disabled={!canControl || !currentTrack}
                    onChange={(e) => setScrubMs(Number(e.target.value))}
                    onPointerUp={commitScrub}
                    onKeyUp={commitScrub}
                  />
                  <div className="ej-time-row">
                    <span>{formatTimeMs(scrubMs ?? snap.positionMs, true)}</span>
                    <span>{formatTimeMs(snap.durationMs)}</span>
                  </div>
                </div>

                <div className="ej-transport-bar">
                  <div className="ej-row-wrap">
                    <button
                      type="button"
                      className="ej-btn ej-btn-icon"
                      disabled={!canControl || room.queue.length === 0}
                      onClick={() => client.prevTrack()}
                      aria-label="Previous track"
                    >
                      <IconPrev />
                    </button>
                    <button
                      type="button"
                      className="ej-btn ej-btn-primary"
                      disabled={!audioBlocked && (!canControl || !currentTrack)}
                      onClick={() => (audioBlocked ? client.unlockAudio() : client.togglePlay())}
                    >
                      {showPause ? <IconPause /> : <IconPlay />}
                      <span>{showPause ? 'Pause' : 'Play'}</span>
                    </button>
                    <button
                      type="button"
                      className="ej-btn ej-btn-icon"
                      disabled={!canControl || room.queue.length === 0}
                      onClick={() => client.nextTrack()}
                      aria-label="Next track"
                    >
                      <IconNext />
                    </button>
                  </div>

                  <div className="ej-row-wrap">
                    <button
                      type="button"
                      className={`ej-btn ${snap.audioMode === 'speaker' ? 'ej-btn-primary' : ''}`}
                      onClick={() => client.setAudioMode('speaker')}
                    >
                      Remote
                    </button>
                    <button
                      type="button"
                      className={`ej-btn ${snap.audioMode === 'synced' ? 'ej-btn-primary' : ''}`}
                      onClick={() => client.setAudioMode('synced')}
                    >
                      Synced Audio
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section className="ej-panel" aria-label="Acoustic synchronization telemetry">
              <div className="ej-panel-header">
                <h2 className="ej-panel-title">Acoustic Sync Telemetry</h2>
                <span className="ej-brand-host">epoch #{room.anchor.epochSeq}</span>
              </div>

              <div className="ej-telemetry-grid">
                <div className="ej-metric-cell">
                  <div className="ej-metric-label">Phase Drift</div>
                  <div className="ej-metric-value" data-testid="metric-drift">
                    {snap.driftMs >= 0 ? `+${snap.driftMs}` : snap.driftMs} ms
                  </div>
                </div>
                <div className="ej-metric-cell">
                  <div className="ej-metric-label">Server RTT</div>
                  <div className="ej-metric-value">{snap.rttMs} ms</div>
                </div>
                <div className="ej-metric-cell">
                  <div className="ej-metric-label">Clock Offset</div>
                  <div className="ej-metric-value">{snap.offsetMs} ms</div>
                </div>
                <div className="ej-metric-cell">
                  <div className="ej-metric-label">Quartz Skew</div>
                  <div className="ej-metric-value">{snap.skewPpm} ppm</div>
                </div>
              </div>

              <div className="ej-trim-box">
                <div className="ej-trim-head">
                  <label htmlFor="bt-trim-slider">
                    Bluetooth / Output Latency Trim (OS {snap.hardwareLatencyMs} ms)
                  </label>
                  <strong style={{ fontFamily: 'var(--font-mono)' }} data-testid="trim-value">
                    {snap.manualTrimMs >= 0 ? `+${snap.manualTrimMs}` : snap.manualTrimMs} ms
                  </strong>
                </div>
                <input
                  id="bt-trim-slider"
                  type="range"
                  className="ej-range"
                  min={-500}
                  max={500}
                  step={5}
                  value={snap.manualTrimMs}
                  onChange={(e) => client.setManualTrimMs(Number(e.target.value))}
                />
              </div>
            </section>
          </div>

          <div className="ej-column">
            <section className="ej-panel" aria-label="Track search and queue">
              <div className="ej-panel-header">
                <h2 className="ej-panel-title">Track Resolver & Queue</h2>
                <span className="ej-brand-host">
                  rev {room.queueRev} · {room.queue.length} tracks
                </span>
              </div>

              <form className="ej-search-bar" onSubmit={(e) => void handleTrackSearch(e)}>
                <input
                  aria-label="Resolve track by link, ISRC, or text"
                  className="ej-input"
                  value={resolveInput}
                  onChange={(e) => setResolveInput(e.target.value)}
                  placeholder="Paste Spotify, YTM, SC, TIDAL link, ISRC, or search..."
                  disabled={!canAdd}
                />
                <button
                  type="submit"
                  className="ej-btn ej-btn-primary"
                  disabled={!canAdd || resolvingTrack}
                >
                  {resolvingTrack ? 'Resolving...' : 'Find'}
                </button>
              </form>

              {resolveFeedback ? (
                <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--led-warn)' }}>
                  {resolveFeedback}
                </p>
              ) : null}

              {resolvedCandidate ? (
                <div className="ej-preview-card" data-testid="resolved-preview">
                  <div className="ej-queue-info">
                    <div className="ej-queue-title">{resolvedCandidate.title}</div>
                    <div className="ej-queue-sub">
                      {resolvedCandidate.artist}
                      {resolvedCandidate.isrc ? ` · ISRC ${resolvedCandidate.isrc}` : ''}
                      {resolvedCandidate.durationMs > 0
                        ? ` · ${formatTimeMs(resolvedCandidate.durationMs)}`
                        : ''}
                    </div>
                  </div>
                  <div className="ej-row-wrap">
                    <button
                      type="button"
                      className="ej-btn"
                      onClick={() => {
                        client.addTrack(resolvedCandidate, 'next')
                        setResolvedCandidate(null)
                        setResolveInput('')
                      }}
                    >
                      Play Next
                    </button>
                    <button
                      type="button"
                      className="ej-btn ej-btn-primary"
                      onClick={() => {
                        client.addTrack(resolvedCandidate, 'last')
                        setResolvedCandidate(null)
                        setResolveInput('')
                      }}
                    >
                      Add to Queue
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="ej-queue-list">
                {room.queue.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-muted)' }}>
                    No tracks queued yet. Resolve any song above to start.
                  </p>
                ) : (
                  room.queue.map((item, idx) => {
                    const active = idx === room.currentIndex
                    return (
                      <div
                        key={item.uid}
                        className={`ej-queue-row ${active ? 'ej-queue-row-active' : ''}`}
                      >
                        <div className="ej-queue-thumb">
                          {item.coverUrl ? (
                            <img src={item.coverUrl} alt="" />
                          ) : (
                            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                              {idx + 1}
                            </span>
                          )}
                        </div>
                        <div className="ej-queue-info">
                          <div className="ej-queue-title">{item.title}</div>
                          <div className="ej-queue-sub">
                            {item.artist} · by {item.addedBy.name} ({platformBadgeLabel(item.addedBy.platform)})
                          </div>
                        </div>
                        {canControl ? (
                          <button
                            type="button"
                            className="ej-btn"
                            onClick={() => client.selectQueueIndex(idx)}
                          >
                            {active ? 'Active' : 'Play'}
                          </button>
                        ) : null}
                        {canAdd ? (
                          <button
                            type="button"
                            className="ej-btn ej-btn-icon"
                            aria-label={`Remove ${item.title}`}
                            onClick={() => client.removeTrack(item.uid)}
                          >
                            <IconTrash />
                          </button>
                        ) : null}
                      </div>
                    )
                  })
                )}
              </div>
            </section>

            <section className="ej-panel" aria-label="Session participants">
              <div className="ej-panel-header">
                <h2 className="ej-panel-title">Participants ({room.participants.length})</h2>
              </div>

              {isHost ? (
                <div style={{ marginBottom: 12 }}>
                  <label className="ej-toggle-row">
                    <span>Guests can add tracks</span>
                    <input
                      type="checkbox"
                      checked={room.allowGuestAdd}
                      onChange={(e) =>
                        client.setRoomPermissions({ allowGuestAdd: e.target.checked })
                      }
                    />
                  </label>
                  <label className="ej-toggle-row">
                    <span>Guests can control playback</span>
                    <input
                      type="checkbox"
                      checked={room.allowGuestControl}
                      onChange={(e) =>
                        client.setRoomPermissions({ allowGuestControl: e.target.checked })
                      }
                    />
                  </label>
                </div>
              ) : null}

              {room.participants.map((peer) => (
                <div key={peer.cid} className="ej-peer-row">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>
                      {peer.name}{' '}
                      <span
                        className="ej-chip"
                        style={
                          peer.role === 'host'
                            ? { borderColor: 'var(--accent-signal)', color: 'var(--accent-signal)' }
                            : undefined
                        }
                      >
                        {peer.role === 'host' ? 'Host' : 'Guest'}
                      </span>
                    </div>
                    <div className="ej-queue-sub" style={{ marginTop: 4 }}>
                      {platformBadgeLabel(peer.platform)} · {peer.syncProfile}
                      {peer.telemetry
                        ? ` · ${peer.telemetry.driftMs >= 0 ? '+' : ''}${peer.telemetry.driftMs} ms drift · ${peer.telemetry.rttMs} ms RTT`
                        : ''}
                    </div>
                  </div>

                  {isHost && peer.role !== 'host' ? (
                    <div className="ej-row-wrap">
                      <button
                        type="button"
                        className="ej-btn"
                        onClick={() => client.setMemberCanAdd(peer.cid, !peer.canAddTracks)}
                      >
                        {peer.canAddTracks ? 'Can add' : 'Add blocked'}
                      </button>
                      <button
                        type="button"
                        className="ej-btn ej-btn-danger"
                        onClick={() => client.kickMember(peer.cid)}
                      >
                        Remove
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </section>
          </div>
        </main>
      )}

      <QrModal
        open={qrOpen && Boolean(room)}
        codeLabel={formattedCode}
        inviteUrl={room ? client.inviteUrl(room.code) : ''}
        onClose={() => setQrOpen(false)}
      />
    </div>
  )
}
