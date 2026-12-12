import type { LunaUnload } from '@luna/core'
import { useEffect, useRef, useState, type FC } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SessionClient, SessionState } from '../session/client'
import { JamBody } from './JamBody'
import { openParticipantMenu } from './participantMenu'
import { useHeightChange } from './useReflow'

export function findPlayQueueAside(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const pqHeader = document.querySelector<HTMLElement>('[data-test="playqueue-header"]')
  if (pqHeader?.parentElement) return pqHeader.parentElement
  const pqContainer = document.querySelector<HTMLElement>('[data-test="playqueue"]')
  if (pqContainer) return pqContainer
  const titleEl = document.querySelector<HTMLElement>('[data-test="playqueue-title"]')
  if (titleEl) {
    const panel =
      titleEl.closest<HTMLElement>(
        '[data-test="playqueue"], [class*="_playQueueItemsContainer_"], [class*="_container_"], aside',
      ) ?? titleEl.parentElement?.parentElement
    if (panel) return panel
  }
  const direct = document.querySelector<HTMLElement>(
    '[data-test="play-queue"], [data-lj-play-queue], aside[aria-label*="queue" i], [class*="_playQueueWrapper_"], [class*="_playQueue_"]',
  )
  if (direct) return direct
  const item = document.querySelector<HTMLElement>(
    '[data-test="playqueue-item"], [data-test="play-queue-item"], [data-lj-queue-row]',
  )
  if (!item) return null
  return item.closest<HTMLElement>(
    '[data-test="playqueue"], aside, [role="complementary"], section, [class*="_playQueueWrapper_"], [class*="_sidebar_"]',
  )
}

const QueueHeaderCard: FC<{
  session: SessionClient
  pulsing: boolean
  onSelectTrack: (index: number) => void
}> = ({ session, pulsing, onSelectTrack }) => {
  const [state, setState] = useState<SessionState>(() => session.snapshot())
  const last = useRef(state)
  const card = useRef<HTMLDivElement>(null)
  if (state.room || state.status === 'connecting' || state.status === 'reconnecting') last.current = state
  const live = Boolean(last.current.room)

  useHeightChange(card, live)
  useEffect(() => session.subscribe(setState), [session])

  return (
    <div ref={card} className={`lj-queue-card${pulsing ? ' is-pulsing' : ''}`}>
      <JamBody
        room={last.current.room}
        cid={last.current.cid}
        status={last.current.status}
        role={last.current.role}
        audioMode={last.current.audioMode}
        serverUrl={last.current.serverUrl}
        error={last.current.error}
        localDriftMs={last.current.localDriftMs}
        showQueuePreview={false}
        onLeave={() => session.leaveRoom()}
        onEnd={() => session.endRoom()}
        onTogglePermissions={(patch) => session.setPermissions(patch)}
        onChangeAudioMode={(mode) => session.setAudioMode(mode)}
        onKick={(cid) => session.kick(cid)}
        onKickAll={() => session.kickAll()}
        onSelectTrack={onSelectTrack}
        onInspectParticipant={(profile, anchor) => openParticipantMenu({ anchor, target: profile, session })}
      />
    </div>
  )
}

export class QueueHeaderMount {
  private container: HTMLDivElement | null = null
  private root: Root | null = null
  private observer: MutationObserver | null = null
  private pulseTimer: ReturnType<typeof setTimeout> | null = null
  private leaveTimer: ReturnType<typeof setTimeout> | null = null
  private pulsing = false
  private lastRenderedPulsing = false
  private syncing = false

  constructor(
    unloads: Set<LunaUnload>,
    private session: SessionClient,
    private onSelectTrack: (index: number) => void,
  ) {
    const unsub = this.session.subscribe(() => this.sync())
    unloads.add(unsub)
    unloads.add(() => this.dispose())
    this.sync()
  }

  private ensureObserver(active: boolean): void {
    if (active) {
      if (!this.observer && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
        this.observer = new MutationObserver((mutations) => {
          if (this.syncing) return
          const relevant = mutations.some(
            (m) => !(m.target as Element | null)?.closest?.('.lj-queue-mount, .lj-ctx-layer'),
          )
          if (relevant) this.sync()
        })
        this.observer.observe(document.body, { childList: true, subtree: true })
      }
      return
    }
    this.observer?.disconnect()
    this.observer = null
  }

  pulse(): void {
    if (!this.container || !this.root) return
    this.pulsing = true
    this.render()
    if (this.pulseTimer !== null) clearTimeout(this.pulseTimer)
    this.pulseTimer = setTimeout(() => {
      this.pulseTimer = null
      this.pulsing = false
      this.render()
    }, 650)
  }

  sync(): void {
    if (this.syncing) return
    this.syncing = true
    try {
      const state = this.session.snapshot()
      const active = Boolean(state.room) || state.status === 'connecting' || state.status === 'reconnecting'
      this.ensureObserver(active)
      const aside = active ? findPlayQueueAside() : null

      if (!active || !aside) {
        if (this.root && !active) this.leaveCard()
        else this.unmountCard()
        return
      }

      if (this.leaveTimer !== null) {
        clearTimeout(this.leaveTimer)
        this.leaveTimer = null
        this.container?.classList.remove('is-leaving')
      }

      if (
        this.container?.isConnected &&
        this.container.parentElement === aside &&
        this.root &&
        this.lastRenderedPulsing === this.pulsing
      ) {
        return
      }

      if (!this.container) {
        this.container = document.createElement('div')
        this.container.className = 'lj-root lj-queue-mount is-entering'
      }

      if (!this.container.isConnected || this.container.parentElement !== aside) {
        const directHeader = aside.querySelector<HTMLElement>(':scope > [data-test="playqueue-header"]')
        const titleParent = aside.querySelector<HTMLElement>('[data-test="playqueue-title"]')?.parentElement
        const headerEl =
          directHeader ??
          (titleParent && titleParent.parentElement === aside ? titleParent : null) ??
          aside.querySelector<HTMLElement>(
            ':scope > [data-test="play-queue-header"], :scope > header, :scope > [class*="_header_"]',
          )
        if (headerEl && headerEl.parentElement === aside) {
          headerEl.insertAdjacentElement('afterend', this.container)
        } else {
          aside.prepend(this.container)
        }
      }

      if (!this.root) {
        this.root = createRoot(this.container)
      }
      this.render()
    } finally {
      this.syncing = false
    }
  }

  private render(): void {
    this.lastRenderedPulsing = this.pulsing
    this.root?.render(
      <QueueHeaderCard session={this.session} pulsing={this.pulsing} onSelectTrack={this.onSelectTrack} />,
    )
  }

  private leaveCard(): void {
      if (!this.container || this.leaveTimer !== null) return
      this.container.classList.remove('is-entering')
      this.container.classList.add('is-leaving')
    this.leaveTimer = setTimeout(() => {
      this.leaveTimer = null
      this.unmountCard()
    }, 160)
  }

  private unmountCard(): void {
    if (this.leaveTimer !== null) {
      clearTimeout(this.leaveTimer)
      this.leaveTimer = null
    }
    if (this.root) {
      this.root.unmount()
      this.root = null
    }
    if (this.container) {
      this.container.remove()
      this.container = null
    }
  }

  private dispose(): void {
    if (this.pulseTimer !== null) clearTimeout(this.pulseTimer)
    this.observer?.disconnect()
    this.observer = null
    this.unmountCard()
  }
}
