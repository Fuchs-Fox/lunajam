import { useEffect, useLayoutEffect, useRef, useState, type FC, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AudioMode } from '@everything-jam/protocol'
import type { SessionClient, SessionState } from '../session/client'
import { storage } from '../tidal/storage'
import { JamBody } from './JamBody'
import { IconClose, IconHeadphones, IconSpeaker } from './icons'
import { openParticipantMenu } from './participantMenu'

export interface PopoverHandlers {
  session: SessionClient
  onStartJam: () => void
  onJoinJam: (input: string, mode: AudioMode) => void
  onSelectTrack: (index: number) => void
}

const IdleBody: FC<{
  error: string | null
  onStart: () => void
  onJoin: (input: string, mode: AudioMode) => void
  onClose: () => void
}> = ({ error, onStart, onJoin, onClose }) => {
  const [input, setInput] = useState('')
  const [mode, setMode] = useState<AudioMode>(storage.get().defaultGuestAudioMode)

  const submitJoin = (e: React.FormEvent) => {
    e.preventDefault()
    if (input.trim()) onJoin(input.trim(), mode)
  }

  return (
    <div>
      <div className="lj-top-row" style={{ marginBottom: 14 }}>
        <h3 className="lj-heading">Listen together</h3>
        <button type="button" className="lj-btn lj-btn-icon" aria-label="Close" onClick={onClose}>
          <IconClose />
        </button>
      </div>

      <button type="button" className="lj-btn lj-btn-primary" onClick={onStart}>
        Start a Jam
      </button>

      <hr className="lj-divider" />

      <form onSubmit={submitJoin}>
        <label className="lj-field-label" htmlFor="lj-join-input">
          Join with code or link
        </label>
        <div className="lj-input-row">
          <input
            id="lj-join-input"
            className="lj-input"
            placeholder="ABCD-EFGH"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" className="lj-btn" disabled={!input.trim()}>
            Join
          </button>
        </div>

        <div style={{ marginTop: 12 }}>
          <span className="lj-field-label">Audio output</span>
          <div
            className="lj-segment"
            role="group"
            aria-label="Audio output"
            style={{ ['--seg-idx' as string]: mode === 'synced' ? 0 : 1 }}
          >
            <span className="lj-seg-thumb" aria-hidden="true" />
            <button
              type="button"
              className={`lj-segment-btn${mode === 'synced' ? ' is-active' : ''}`}
              onClick={() => setMode('synced')}
            >
              <IconHeadphones />
              <span>This device</span>
            </button>
            <button
              type="button"
              className={`lj-segment-btn${mode === 'speaker' ? ' is-active' : ''}`}
              onClick={() => setMode('speaker')}
            >
              <IconSpeaker />
              <span>Host speaker</span>
            </button>
          </div>
        </div>
      </form>

      {error && (
        <div className="lj-grow">
          <p className="lj-error">{error}</p>
        </div>
      )}
    </div>
  )
}

const STAGE_EXIT_MS = 320

function useLingeringState(state: SessionState): SessionState {
  const last = useRef(state)
  const [stale, setStale] = useState(true)

  useEffect(() => {
    if (state.room) {
      last.current = state
      setStale(false)
      return
    }
    const timer = setTimeout(() => setStale(true), STAGE_EXIT_MS)
    return () => clearTimeout(timer)
  }, [state])

  return state.room || stale ? state : last.current
}

function useErrorShake(error: string | null, attempt: number): boolean {
  const [shaking, setShaking] = useState(false)

  useLayoutEffect(() => {
    if (!error) {
      setShaking(false)
      return
    }
    setShaking(true)
    const timer = setTimeout(() => setShaking(false), 420)
    return () => clearTimeout(timer)
  }, [error, attempt])

  return shaking
}

const StageRow: FC<{ open: boolean; children: ReactNode }> = ({ open, children }) => (
  <div className={`lj-stage-row${open ? ' is-open' : ''}`} aria-hidden={!open}>
    <div className="lj-stage-clip" inert={!open}>
      {children}
    </div>
  </div>
)

const PopoverView: FC<{
  handlers: PopoverHandlers
  leaving: boolean
  onClose: () => void
}> = ({ handlers, leaving, onClose }) => {
  const [state, setState] = useState<SessionState>(() => handlers.session.snapshot())
  const [attempt, setAttempt] = useState(0)

  useEffect(() => handlers.session.subscribe(setState), [handlers.session])

  const shown = useLingeringState(state)
  const shaking = useErrorShake(state.error, attempt)
  const live = Boolean(state.room)
  const waiting = !live && (state.status === 'connecting' || state.status === 'reconnecting')
  const idle = !live && !waiting

  const renderJam = (s: SessionState) => (
    <JamBody
      room={s.room}
      cid={s.cid}
      status={s.status}
      role={s.role}
      audioMode={s.audioMode}
      serverUrl={s.serverUrl}
      error={s.error}
      localDriftMs={s.localDriftMs}
      showQueuePreview={true}
      onLeave={() => handlers.session.leaveRoom()}
      onEnd={() => handlers.session.endRoom()}
      onTogglePermissions={(patch) => handlers.session.setPermissions(patch)}
      onChangeAudioMode={(mode) => handlers.session.setAudioMode(mode)}
      onKick={(cid) => handlers.session.kick(cid)}
      onKickAll={() => handlers.session.kickAll()}
      onSelectTrack={handlers.onSelectTrack}
      onInspectParticipant={(profile, anchor) =>
        openParticipantMenu({ anchor, target: profile, session: handlers.session })
      }
      onClose={onClose}
    />
  )

  return (
    <div
      className={`lj-popover${leaving ? ' is-leaving' : ''}${shaking ? ' is-shaking' : ''}`}
      role="dialog"
      aria-label="LunaJam"
    >
      <div className="lj-stage">
        <StageRow open={idle}>
          <IdleBody
            error={state.error}
            onStart={handlers.onStartJam}
            onJoin={(input, mode) => {
              setAttempt((n) => n + 1)
              handlers.onJoinJam(input, mode)
            }}
            onClose={onClose}
          />
        </StageRow>
        <StageRow open={waiting}>{renderJam({ ...state, room: null })}</StageRow>
        <StageRow open={live}>{shown.room ? renderJam(shown) : null}</StageRow>
      </div>
    </div>
  )
}

export class PopoverController {
  private layer: HTMLDivElement | null = null
  private root: Root | null = null
  private openState = false
  private closeTimer: ReturnType<typeof setTimeout> | null = null
  private anchor: HTMLElement | null = null

  constructor(private handlers: PopoverHandlers) {}

  isOpen(): boolean {
    return this.openState
  }

  open(anchor: HTMLElement | null): void {
    if (typeof document === 'undefined' || !document.body) return
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer)
      this.closeTimer = null
    }
    this.anchor = anchor
    if (!this.layer) {
      this.layer = document.createElement('div')
      this.layer.className = 'lj-root lj-popover-layer'
      document.body.appendChild(this.layer)
      this.root = createRoot(this.layer)
      document.addEventListener('mousedown', this.onDocDown, true)
      document.addEventListener('keydown', this.onKeyDown, true)
    }
    this.positionLayer()
    this.openState = true
    this.root?.render(<PopoverView handlers={this.handlers} leaving={false} onClose={() => this.close()} />)
  }

  close(): void {
    if (!this.openState || !this.layer || !this.root) return
    this.openState = false
    this.root.render(<PopoverView handlers={this.handlers} leaving={true} onClose={() => this.close()} />)
    if (this.closeTimer !== null) clearTimeout(this.closeTimer)
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null
      this.unmount()
    }, 160)
  }

  toggle(anchor: HTMLElement | null): void {
    if (this.openState) this.close()
    else this.open(anchor)
  }

  unmount(): void {
    this.openState = false
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer)
      this.closeTimer = null
    }
    document.removeEventListener('mousedown', this.onDocDown, true)
    document.removeEventListener('keydown', this.onKeyDown, true)
    this.root?.unmount()
    this.root = null
    this.layer?.remove()
    this.layer = null
  }

  private positionLayer(): void {
    if (!this.layer) return
    const rect = this.anchor?.getBoundingClientRect()
    if (rect && rect.width > 0 && rect.height > 0) {
      const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 10))
      const right = Math.max(12, Math.round(window.innerWidth - rect.right))
      this.layer.style.bottom = `${bottom}px`
      this.layer.style.right = `${right}px`
    } else {
      this.layer.style.bottom = '92px'
      this.layer.style.right = '20px'
    }
  }

  private onDocDown = (ev: MouseEvent): void => {
    const target = ev.target as Node | null
    if (!target || !this.layer) return
    if (this.layer.contains(target)) return
    if (this.anchor && this.anchor.contains(target)) return
    if ((target as Element).closest?.('.lj-ctx-layer, .lj-modal-layer')) return
    this.close()
  }

  private onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') this.close()
  }
}
