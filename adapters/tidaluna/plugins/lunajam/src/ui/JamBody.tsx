import QRCode from 'qrcode'
import { Fragment, useEffect, useId, useRef, useState, useSyncExternalStore, type FC } from 'react'
import { createPortal } from 'react-dom'
import {
  copyText,
  formatCode,
  type AudioMode,
  type CanonicalTrack,
  type ParticipantProfile,
  type RoomState,
} from '@everything-jam/protocol'
import { normalizeServerUrl } from '../session/settings'
import {
  openTrackAlbum,
  openTrackArtist,
  subscribeTrackStore,
  trackAlbumLink,
  trackArtistLinks,
  trackArtists,
} from '../tidal/metadata'
import { Avatar, AvatarStack, platformLabel } from './Avatar'
import { hideTip, showTip } from './tooltip'
import { useReflow } from './useReflow'
import { IconBan, IconCheck, IconCopy, IconHeadphones, IconQr, IconSpeaker } from './icons'

const copyShortcut = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent) ? '⌘C' : 'Ctrl+C'

const QueueRow: FC<{
  track: CanonicalTrack
  index: number
  isCurrent: boolean
  canSelect: boolean
  onSelectTrack?: (index: number) => void
  onClose?: () => void
}> = ({ track, index, isCurrent, canSelect, onSelectTrack, onClose }) => {
  const titleId = useId()
  const artistId = useId()
  const stored = useSyncExternalStore(subscribeTrackStore, () => trackArtists(track.ids?.tidal))
  const artists = trackArtistLinks(track, stored)
  const album = trackAlbumLink(track)
  const platform = platformLabel(track.addedBy.platform)
  const cover = track.coverUrl ? (
    <img
      src={track.coverUrl}
      alt=""
      width={36}
      height={36}
      referrerPolicy="no-referrer"
      decoding="async"
      loading="lazy"
      onError={(ev) => {
        ev.currentTarget.style.visibility = 'hidden'
      }}
    />
  ) : null

  return (
    <div className={`lj-mini-row${isCurrent ? ' is-current' : ''}`}>
      {album ? (
        <button
          type="button"
          className="lj-mini-cover"
          aria-label={`Album ${album.title}`}
          onMouseEnter={(ev) => showTip(ev.currentTarget, album.title)}
          onMouseLeave={hideTip}
          onFocus={(ev) => showTip(ev.currentTarget, album.title, 0)}
          onBlur={hideTip}
          onClick={() => {
            hideTip()
            void openTrackAlbum(track).then((opened) => {
              if (opened) onClose?.()
            })
          }}
        >
          {cover}
        </button>
      ) : (
        <span className="lj-mini-cover" aria-hidden="true">
          {cover}
        </span>
      )}
      <div className="lj-mini-title" id={titleId}>
        {track.title || 'Track'}
      </div>
      <div className="lj-mini-artist" id={artistId}>
        {artists.length > 0
          ? artists.map((artist, at) => (
              <Fragment key={artist.id ?? artist.name}>
                {at > 0 ? ', ' : null}
                <button
                  type="button"
                  className="lj-mini-artist-link"
                  onClick={() => {
                    void openTrackArtist(track, artist.name).then((opened) => {
                      if (opened) onClose?.()
                    })
                  }}
                >
                  {artist.name}
                </button>
              </Fragment>
            ))
          : track.artist || 'TIDAL'}
        {platform ? ` · ${platform}` : ''}
      </div>
      <button
        type="button"
        className="lj-mini-pick"
        aria-labelledby={`${titleId} ${artistId}`}
        disabled={!canSelect || !onSelectTrack}
        onClick={() => {
          if (canSelect && onSelectTrack) onSelectTrack(index)
        }}
      />
    </div>
  )
}

export interface JamBodyProps {
  room: RoomState | null
  cid: string | null
  status: string
  role: 'host' | 'guest' | null
  audioMode: AudioMode
  serverUrl: string
  error: string | null
  localDriftMs?: number | null
  showQueuePreview?: boolean
  onLeave: () => void
  onEnd: () => void
  onTogglePermissions: (patch: { allowGuestControl?: boolean; allowGuestAdd?: boolean }) => void
  onChangeAudioMode: (mode: AudioMode) => void
  onKick: (cid: string) => void
  onKickAll: () => void
  onSelectTrack?: (index: number) => void
  onInspectParticipant?: (profile: ParticipantProfile, anchor: HTMLElement) => void
  onClose?: () => void
}

export const JamBody: FC<JamBodyProps> = ({
  room,
  cid,
  status,
  role,
  audioMode,
  serverUrl,
  error,
  localDriftMs,
  showQueuePreview = false,
  onLeave,
  onEnd,
  onTogglePermissions,
  onChangeAudioMode,
  onKick,
  onKickAll,
  onSelectTrack,
  onInspectParticipant,
  onClose,
}) => {
  const [inviteOpen, setInviteOpen] = useState(false)
  const [rosterOpen, setRosterOpen] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'manual'>('idle')
  const [qrSvg, setQrSvg] = useState('')
  const [qrBig, setQrBig] = useState(false)
  const urlRef = useRef<HTMLParagraphElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const qrBtnRef = useRef<HTMLButtonElement>(null)
  const qrBigBtnRef = useRef<HTMLButtonElement>(null)

  const origin = normalizeServerUrl(serverUrl)
  const joinUrl = room ? `${origin}/join/${room.code}` : ''
  const count = room?.participants.length ?? 0
  const qrSrc = qrSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}` : ''

  useReflow(listRef, room?.currentIndex ?? -1, room?.queue)

  useEffect(() => {
    setQrSvg('')
    if (!joinUrl) return
    let active = true
    QRCode.toString(joinUrl, {
      type: 'svg',
      margin: 1,
      width: 120,
      color: { dark: '#0a0a0c', light: '#ffffff' },
    })
      .then((svg) => {
        if (active) setQrSvg(svg)
      })
      .catch(() => {
        if (active) setQrSvg('')
      })
    return () => {
      active = false
    }
  }, [joinUrl])

  useEffect(() => {
    if (inviteOpen) return
    setCopyState('idle')
  }, [inviteOpen])

  useEffect(() => {
    if (!qrBig) return
    qrBigBtnRef.current?.focus()
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Tab') ev.preventDefault()
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        setQrBig(false)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      qrBtnRef.current?.focus()
    }
  }, [qrBig])

  if (!room) {
    return (
      <div className="lj-top-row">
        <div className="lj-title-group">
          <h3 className="lj-heading">{status === 'reconnecting' ? 'Reconnecting...' : 'Connecting...'}</h3>
        </div>
        <button type="button" className="lj-btn lj-btn-sm" onClick={onLeave}>
          Cancel
        </button>
      </div>
    )
  }

  const isHost = role === 'host'
  const hostProfile = room.participants.find((p) => p.role === 'host') ?? room.participants[0]
  const guests = room.participants.filter((p) => p.role === 'guest')
  const me = cid ? room.participants.find((p) => p.cid === cid) : undefined

  const copyInvite = () => {
    void copyText(joinUrl).then((ok) => {
      if (!ok) {
        setCopyState('manual')
        const selection = window.getSelection()
        if (urlRef.current && selection) {
          const range = document.createRange()
          range.selectNodeContents(urlRef.current)
          selection.removeAllRanges()
          selection.addRange(range)
        }
        return
      }
      setCopyState('copied')
      setTimeout(() => setCopyState((state) => (state === 'copied' ? 'idle' : state)), 1800)
    })
  }

  return (
    <div>
      <div className="lj-top-row">
        <div className="lj-title-group">
          <h3 className="lj-heading">Jam · <span key={count} className="lj-count-pop">{count}</span></h3>
          {typeof localDriftMs === 'number' && role === 'guest' && audioMode === 'synced' ? (
            <span className="lj-drift-meta" title="Sync offset">
              {localDriftMs >= 0 ? `+${localDriftMs}` : localDriftMs} ms
            </span>
          ) : null}
          <AvatarStack
            profiles={room.participants}
            expanded={rosterOpen}
            onClick={() => setRosterOpen((v) => !v)}
          />
        </div>

        <div className="lj-btn-group">
          <button
            type="button"
            className="lj-btn lj-btn-sm"
            aria-expanded={inviteOpen}
            onClick={() => setInviteOpen((v) => !v)}
          >
            <IconQr />
            <span>Invite</span>
          </button>
          {isHost ? (
            <button type="button" className="lj-btn lj-btn-sm lj-btn-danger" onClick={onEnd}>
              End
            </button>
          ) : (
            <button type="button" className="lj-btn lj-btn-sm" onClick={onLeave}>
              Leave
            </button>
          )}
        </div>
      </div>

      <div className={`lj-fold${inviteOpen ? ' is-open' : ''}`}>
        <div className="lj-fold-clip" inert={!inviteOpen}>
          <div className="lj-invite-panel">
            <button
              type="button"
              className="lj-qr-frame"
              aria-label="Enlarge QR code"
              aria-expanded={qrBig}
              ref={qrBtnRef}
              onClick={() => setQrBig(true)}
            >
              {qrSrc ? <img src={qrSrc} width={120} height={120} alt="" /> : null}
            </button>
            <div className="lj-invite-meta">
              <p className="lj-room-code">{formatCode(room.code)}</p>
              <p className="lj-room-url" title={joinUrl} ref={urlRef}>
                {joinUrl}
              </p>
              <button type="button" className="lj-btn lj-btn-sm" onClick={copyInvite}>
                {copyState === 'copied' ? <IconCheck /> : <IconCopy />}
                <span key={copyState} className="lj-copy-label">
                  {copyState === 'copied'
                    ? 'Copied'
                    : copyState === 'manual'
                      ? `Press ${copyShortcut}`
                      : 'Copy link'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className={`lj-fold${rosterOpen ? ' is-open' : ''}`}>
        <div className="lj-fold-clip" inert={!rosterOpen}>
          <div className="lj-roster">
            <div className="lj-roster-head">
              <span>Listeners ({count})</span>
              {isHost && guests.length > 0 && (
                <button type="button" className="lj-btn lj-btn-sm lj-btn-danger" onClick={onKickAll}>
                  Ban all
                </button>
              )}
            </div>
            {room.participants.map((p, idx) => (
              <div key={p.cid || `${p.name}-${idx}`} className="lj-roster-row" style={{ ['--lj-i' as string]: idx }}>
                <Avatar
                  profile={p}
                  size={26}
                  mutedAdd={p.role === 'guest' && !p.canAddTracks}
                  onClick={onInspectParticipant ? (ev) => onInspectParticipant(p, ev.currentTarget) : undefined}
                />
                <div className="lj-roster-info">
                  <div className="lj-roster-name">
                    {p.name}
                    {p.cid === cid ? ' (you)' : ''}
                    {platformLabel(p.platform) ? (
                      <span className="lj-platform-meta">· {platformLabel(p.platform)}</span>
                    ) : null}
                  </div>
                  <div className={`lj-roster-role${p.role === 'host' ? ' is-host' : ''}`}>
                    {p.role === 'host'
                      ? 'Host'
                      : `${p.audioMode === 'speaker' ? 'Host speaker' : 'This device'}${
                          p.telemetry ? ` · ${p.telemetry.driftMs >= 0 ? '+' : ''}${p.telemetry.driftMs} ms` : ''
                        }${!p.canAddTracks ? ' · Add off' : ''}`}
                  </div>
                </div>
                {isHost && p.role === 'guest' && (
                  <button
                    type="button"
                    className="lj-btn lj-btn-icon"
                    aria-label={`Ban ${p.name}`}
                    title="Ban until Jam is recreated"
                    onClick={() => onKick(p.cid)}
                  >
                    <IconBan />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {isHost ? (
        <div className="lj-switch-group">
          <div className="lj-switch-row">
            <span className="lj-switch-label">Let others add tracks</span>
            <button
              type="button"
              role="switch"
              aria-checked={room.allowGuestAdd}
              aria-label="Let others add tracks"
              className={`lj-switch${room.allowGuestAdd ? ' is-on' : ''}`}
              onClick={() => onTogglePermissions({ allowGuestAdd: !room.allowGuestAdd })}
            >
              <span className="lj-switch-knob" />
            </button>
          </div>
          <div className="lj-switch-row">
            <span className="lj-switch-label">Let others change what's playing</span>
            <button
              type="button"
              role="switch"
              aria-checked={room.allowGuestControl}
              aria-label="Let others change what's playing"
              className={`lj-switch${room.allowGuestControl ? ' is-on' : ''}`}
              onClick={() => onTogglePermissions({ allowGuestControl: !room.allowGuestControl })}
            >
              <span className="lj-switch-knob" />
            </button>
          </div>
        </div>
      ) : (
        <div style={{ marginTop: 12 }}>
          <div
            className="lj-segment"
            role="group"
            aria-label="Audio output"
            style={{ ['--seg-idx' as string]: audioMode === 'synced' ? 0 : 1 }}
          >
            <span className="lj-seg-thumb" aria-hidden="true" />
            <button
              type="button"
              className={`lj-segment-btn${audioMode === 'synced' ? ' is-active' : ''}`}
              onClick={() => onChangeAudioMode('synced')}
            >
              <IconHeadphones />
              <span>This device</span>
            </button>
            <button
              type="button"
              className={`lj-segment-btn${audioMode === 'speaker' ? ' is-active' : ''}`}
              onClick={() => onChangeAudioMode('speaker')}
            >
              <IconSpeaker />
              <span>Host speaker</span>
            </button>
          </div>
          <div className={`lj-fold${audioMode === 'speaker' ? ' is-open' : ''}`}>
            <div className="lj-fold-clip" inert={audioMode !== 'speaker'}>
              <div className="lj-speaker-banner">Playing on {hostProfile?.name ?? 'Host'}'s speaker</div>
            </div>
          </div>
          <div className={`lj-fold${me && !me.canAddTracks ? ' is-open' : ''}`}>
            <div className="lj-fold-clip" inert={!(me && !me.canAddTracks)}>
              <div className="lj-muted-banner">Host turned off track additions for you</div>
            </div>
          </div>
        </div>
      )}

      {showQueuePreview && room.queue.length > 0 && (
        <div className="lj-mini-queue" ref={listRef}>
          {room.queue
            .slice(Math.max(0, room.currentIndex), Math.max(0, room.currentIndex) + 12)
            .map((item, offset) => {
              const absIdx = Math.max(0, room.currentIndex) + offset
              const isCurrent = absIdx === room.currentIndex
              const canSelect = isHost || room.allowGuestControl
              const adderMember = room.participants.find((p) => p.cid === item.addedBy.cid)
              return (
                <div
                  key={item.uid}
                  data-lj-key={item.uid}
                  className={`lj-mini-item${isCurrent ? ' is-current' : ''}`}
                >
                  <QueueRow
                    track={item}
                    index={absIdx}
                    isCurrent={isCurrent}
                    canSelect={canSelect}
                    onSelectTrack={onSelectTrack}
                    onClose={onClose}
                  />
                  <Avatar
                    profile={item.addedBy}
                    size={20}
                    mutedAdd={Boolean(adderMember && adderMember.role === 'guest' && !adderMember.canAddTracks)}
                    onClick={onInspectParticipant ? (ev) => onInspectParticipant(item.addedBy, ev.currentTarget) : undefined}
                  />
                </div>
              )
            })}
          <div className="lj-mini-ghosts" />
        </div>
      )}

      {error && (
        <div className="lj-grow">
          <p className="lj-error">{error}</p>
        </div>
      )}

      {qrBig
        ? createPortal(
            <div className="lj-root lj-modal-layer">
              <div className="lj-modal-backdrop" onClick={() => setQrBig(false)}>
                <div className="lj-qr-big" role="dialog" aria-modal="true" aria-label="Invite QR code">
                  <button
                    type="button"
                    className="lj-qr-big-frame"
                    aria-label="Close QR code"
                    ref={qrBigBtnRef}
                    onClick={() => setQrBig(false)}
                  >
                    {qrSrc ? <img src={qrSrc} width={240} height={240} alt="" /> : null}
                  </button>
                  <p className="lj-room-code">{formatCode(room.code)}</p>
                  <p className="lj-room-url" title={joinUrl}>
                    {joinUrl}
                  </p>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
