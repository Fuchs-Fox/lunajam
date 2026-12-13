import type { LunaUnload } from '@luna/core'
import { ContextMenu, PlayState, redux } from '@luna/lib'
import type {
  CanonicalTrack,
  CanonicalTrackInput,
  ParticipantProfile,
  QueuePatchOp,
  RoomState,
  TrackEnrichPatch,
} from '@everything-jam/protocol'
import {
  buildCanonicalInputsFromTidalIds,
  isPlaceholderTrack,
  resolveCanonicalToTidalId,
  toNativeItemId,
  trackMetaFor,
} from './metadata'

interface PlayableEntry {
  roomIdx: number
  track: CanonicalTrack
  tidalId: string
}

const UNRESOLVABLE_RETRY_MS = 60_000
const MAX_PARALLEL_RESOLVE = 4

const QUEUE_MUTATION_ACTIONS: redux.ActionType[] = [
  'content/FETCH_AND_PLAY_MEDIA_ITEM',
  'homepage/PLAY_SINGLE_TRACK',
  'homepage/LOAD_AND_ENQUEUE_ALL_VIEW_ALL_TRACKS',
  'mix/PLAY_MIX',
  'trackPrompts/PLAY_MY_PICKS_ITEM',
  'playQueue/ADD_NEXT',
  'playQueue/ADD_AT_INDEX',
  'playQueue/ADD_LAST',
  'playQueue/ADD_NOW',
  'playQueue/ADD_NOW_REST_OF_TRACK_LIST',
  'playQueue/ADD_TRACK_LIST_TO_PLAY_QUEUE',
  'playQueue/ADD_ALREADY_LOADED_ITEMS_TO_QUEUE',
  'playQueue/ADD_MEDIA_ITEMS_TO_QUEUE',
  'playQueue/ADD_PROMO_ITEM_TO_QUEUE',
  'playQueue/PLAY_SOUNDTRACK_PROMPT_TRACK',
  'playQueue/FETCH_FIRST_PAGE_AND_ADD_TO_QUEUE',
  'playQueue/FETCH_REST_OF_THE_TRACKS_AND_ADD_TO_QUEUE',
  'playQueue/ADD_SHUFFLED_REST_OF_TRACK_LIST' as redux.ActionType,
  'playQueue/LOAD_TRACK_LIST_AND_ADD_TO_PLAY_QUEUE' as redux.ActionType,
  'playQueue/RESET',
  'playQueue/SET_CURRENT_INDEX',
  'playQueue/CLONE_TRACK',
  'playQueue/MOVE_TRACK',
  'playQueue/REMOVE_AT_INDEX',
  'playQueue/REMOVE_ELEMENT',
  'playQueue/CLEAR_QUEUE',
  'playQueue/CLEAR_ACTIVE_ITEMS',
  'playQueue/ENABLE_SHUFFLE_MODE',
  'playQueue/ENABLE_SHUFFLE_MODE_AND_SHUFFLE_ITEMS',
  'playQueue/TOGGLE_SHUFFLE',
  'playQueue/SET_REPEAT_MODE',
  'playQueue/TOGGLE_REPEAT_MODE',
  'cloudQueue/CREATE_CLOUD_QUEUE',
  'cloudQueue/ADD_ITEMS_TO_CLOUD_QUEUE',
  'cloudQueue/MOVE_TRACKS',
  'cloudQueue/REMOVE_ELEMENT',
  'cloudQueue/SET_CURRENT_ITEM',
  'cloudQueue/SET_SHUFFLED',
  'cloudQueueV2/CREATE_QUEUE' as redux.ActionType,
  'cloudQueueV2/UPDATE_CURRENT' as redux.ActionType,
  'cloudQueueV2/ADD_TO_FUTURE' as redux.ActionType,
  'cloudQueueV2/REMOVE_FROM_FUTURE' as redux.ActionType,
  'cloudQueueV2/REMOVE_MANY_FROM_FUTURE' as redux.ActionType,
  'cloudQueueV2/UPDATE_FUTURE' as redux.ActionType,
  'cloudQueueV2/CLEAR_QUEUE' as redux.ActionType,
]

const CLOUD_ADD_ACTIONS = new Set<string>(['cloudQueue/ADD_ITEMS_TO_CLOUD_QUEUE', 'cloudQueueV2/ADD_TO_FUTURE'])
const PLAY_NOW_ACTIONS = new Set<string>([
  'playQueue/ADD_NOW',
  'content/FETCH_AND_PLAY_MEDIA_ITEM',
  'homepage/PLAY_SINGLE_TRACK',
])

function extractIds(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return []
  const p = payload as Record<string, unknown>
  const out: string[] = []
  const pushId = (v: unknown) => {
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v).trim()
      if (s && !out.includes(s)) out.push(s)
    } else if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>
      pushId(obj.mediaItemId ?? obj.itemId ?? obj.id)
    }
  }
  for (const key of ['mediaItemIds', 'itemIds', 'items']) {
    const arr = p[key]
    if (Array.isArray(arr)) {
      for (const item of arr) pushId(item)
    }
  }
  if (out.length === 0) pushId(p.mediaItemId ?? p.itemId ?? p.id)
  return out
}

const MAX_SEED_ITEMS = 50

export class TidalQueueSync {
  private selfOps = 0
  private roomUidByNativeUid = new Map<string, string>()
  private nativeUidByRoomUid = new Map<string, string>()
  private roomTrackByNativeUid = new Map<string, CanonicalTrack>()
  private roomTrackByRoomUid = new Map<string, CanonicalTrack>()
  private resolvedTidalByRoomUid = new Map<string, string>()
  private resolvingUids = new Set<string>()
  private pendingHostReconcile = false
  private pendingGuestRestore = false
  private unresolvableAt = new Map<string, number>()
  private hostRoomUids = new Set<string>()
  private hostCurrentUid: string | null = null
  private lastObservedElements: unknown = null
  private lastReconcileSig = ''
  private ownReplaceEcho = false
  private contextBtn: ReturnType<typeof ContextMenu.addButton>

  constructor(
    unloads: Set<LunaUnload>,
    private hooks: {
      isActive: () => boolean
      getRole: () => 'host' | 'guest' | null
      canGuestEdit: () => boolean
      canGuestAdd: () => boolean
      getLocalProfile: () => ParticipantProfile
      getRoom: () => RoomState | null
      onGuestAdd: (trackIds: string[], insert: 'next' | 'last') => void
      onGuestMove: (fromIndex: number, toIndex: number) => void
      onGuestRemove: (roomUid: string) => void
      onGuestSelectIndex: (roomIndex: number) => void
      onHostReplaceQueue: (queue: CanonicalTrackInput[], currentIndex: number) => boolean
      onHostQueueReconciled?: (currentIndex: number) => void
      onEnrichTrack: (patch: TrackEnrichPatch) => void
      onUnresolvableTrack?: (track: CanonicalTrack) => void
      onStartJamWithTracks: (trackIds: string[]) => void
      onRestricted: () => void
      onAddRestricted: () => void
    },
  ) {
    this.lastObservedElements = PlayState.playQueue.elements
    this.contextBtn = ContextMenu.addButton(unloads)

    if (typeof (redux.store as { subscribe?: unknown }).subscribe === 'function') {
      const unsubStore = redux.store.subscribe(() => {
        if (!this.hooks.isActive() || this.selfOps > 0) return
        const role = this.hooks.getRole()
        const elements = PlayState.playQueue.elements
        if (elements === this.lastObservedElements) return
        this.lastObservedElements = elements
        if (role === 'host') this.scheduleHostReconcile()
        else if (role === 'guest') this.scheduleGuestRestore()
      })
      unloads.add(unsubStore)
    }

    redux.intercept(QUEUE_MUTATION_ACTIONS, unloads, (payload, actionName) => {
      if (!this.hooks.isActive() || this.selfOps > 0) return
      const role = this.hooks.getRole()
      if (role === 'host') {
        this.scheduleHostReconcile()
        return
      }
      if (role !== 'guest') return

      if (
        actionName === 'playQueue/ADD_NEXT' ||
        actionName === 'playQueue/ADD_LAST' ||
        actionName === 'playQueue/ADD_AT_INDEX'
      ) {
        if (!this.hooks.canGuestAdd()) {
          this.hooks.onAddRestricted()
          return true
        }
        const ids = ((payload as { mediaItemIds?: unknown } | null)?.mediaItemIds ?? []) as unknown[]
        const trackIds = ids.map(String).filter(Boolean)
        if (trackIds.length > 0) {
          const insert: 'next' | 'last' = actionName === 'playQueue/ADD_NEXT' ? 'next' : 'last'
          this.hooks.onGuestAdd(trackIds, insert)
        }
        return true
      }

      if (actionName === 'playQueue/MOVE_TRACK') {
        if (!this.hooks.canGuestEdit()) {
          this.hooks.onRestricted()
          return true
        }
        const p = payload as { fromIndex?: number; toIndex?: number } | null
        const nativeEl = typeof p?.fromIndex === 'number' ? PlayState.playQueue.elements[p.fromIndex] : undefined
        const roomUid = nativeEl ? this.roomUidByNativeUid.get(nativeEl.uid) : undefined
        const room = this.hooks.getRoom()
        if (roomUid && room && typeof p?.fromIndex === 'number' && typeof p?.toIndex === 'number') {
          const fromRoomIdx = room.queue.findIndex((t) => t.uid === roomUid)
          const targetNativeEl = PlayState.playQueue.elements[p.toIndex]
          const targetUid = targetNativeEl ? this.roomUidByNativeUid.get(targetNativeEl.uid) : undefined
          let toRoomIdx = targetUid ? room.queue.findIndex((t) => t.uid === targetUid) : room.queue.length - 1
          if (p.toIndex > p.fromIndex && targetUid) toRoomIdx -= 1
          if (fromRoomIdx >= 0 && toRoomIdx >= 0) {
            this.hooks.onGuestMove(fromRoomIdx, toRoomIdx)
          }
        }
        return true
      }

      if (actionName === 'playQueue/REMOVE_AT_INDEX' || actionName === 'playQueue/REMOVE_ELEMENT') {
        const p = payload as { index?: number; uid?: string } | null
        const nativeEl =
          typeof p?.index === 'number'
            ? PlayState.playQueue.elements[p.index]
            : p?.uid
              ? PlayState.playQueue.elements.find((el: redux.PlayQueueElement) => el.uid === p.uid)
              : undefined
        const roomTrack = nativeEl ? this.roomTrackByNativeUid.get(nativeEl.uid) : undefined
        const room = this.hooks.getRoom()
        const me = this.hooks.getLocalProfile()
        if (roomTrack && room && (this.hooks.canGuestEdit() || roomTrack.addedBy.cid === me.cid)) {
          this.hooks.onGuestRemove(roomTrack.uid)
        } else {
          this.hooks.onRestricted()
        }
        return true
      }

      if (actionName === 'playQueue/MOVE_TO' && typeof payload === 'number') {
        if (!this.hooks.canGuestEdit()) {
          this.hooks.onRestricted()
          return true
        }
        const nativeEl = PlayState.playQueue.elements[payload]
        const roomUid = nativeEl ? this.roomUidByNativeUid.get(nativeEl.uid) : undefined
        const room = this.hooks.getRoom()
        if (roomUid && room) {
          const idx = room.queue.findIndex((t) => t.uid === roomUid)
          if (idx >= 0) this.hooks.onGuestSelectIndex(idx)
        }
        return true
      }

      if (actionName === 'playQueue/ADD_MEDIA_ITEMS_TO_QUEUE') {
        const pos = (payload as { position?: string } | null)?.position
        const trackIds = extractIds(payload)
        if (pos === 'next' || pos === 'last') {
          if (!this.hooks.canGuestAdd()) this.hooks.onAddRestricted()
          else if (trackIds.length > 0) this.hooks.onGuestAdd(trackIds, pos)
          return true
        }
        if (trackIds.length > 0 && this.hooks.canGuestEdit() && this.hooks.canGuestAdd()) {
          this.hooks.onGuestAdd(trackIds, 'next')
        } else {
          this.hooks.onRestricted()
        }
        return true
      }

      if (CLOUD_ADD_ACTIONS.has(actionName as string)) {
        if (!this.hooks.canGuestAdd()) {
          this.hooks.onAddRestricted()
        } else {
          const trackIds = extractIds(payload)
          if (trackIds.length > 0) this.hooks.onGuestAdd(trackIds, 'last')
        }
        return true
      }

      if (PLAY_NOW_ACTIONS.has(actionName as string)) {
        const trackIds = extractIds(payload)
        if (trackIds.length > 0 && this.hooks.canGuestEdit() && this.hooks.canGuestAdd()) {
          this.hooks.onGuestAdd(trackIds, 'next')
        } else {
          this.hooks.onRestricted()
        }
        return true
      }

      this.hooks.onRestricted()
      return true
    })

    ContextMenu.onMediaItem(unloads, async ({ mediaCollection, contextMenu }) => {
      const ids: string[] = []
      try {
        for await (const item of await mediaCollection.mediaItems()) {
          ids.push(String(item.id))
          if (ids.length >= 50) break
        }
      } catch {
        return
      }
      if (ids.length === 0) return

      if (this.hooks.isActive()) {
        if (this.hooks.getRole() === 'guest' && !this.hooks.canGuestAdd()) return
        this.contextBtn.text = ids.length > 1 ? `Add ${ids.length} to Jam` : 'Add to Jam'
        this.contextBtn.onClick(() => this.hooks.onGuestAdd(ids, 'last'))
      } else {
        this.contextBtn.text = 'Start a Jam'
        this.contextBtn.onClick(() => this.hooks.onStartJamWithTracks(ids))
      }
      await this.contextBtn.show(contextMenu)
    })
  }

  getTidalIdForTrack(track: CanonicalTrack | undefined): string | null {
    if (!track) return null
    return track.ids.tidal ?? this.resolvedTidalByRoomUid.get(track.uid) ?? null
  }

  async resolveMissingTrack(track: CanonicalTrack): Promise<string | null> {
    const existing = this.getTidalIdForTrack(track)
    if (existing) return existing
    if (this.resolvingUids.has(track.uid)) return null
    this.resolvingUids.add(track.uid)
    try {
      const match = await resolveCanonicalToTidalId(track)
      if (!match) {
        if (!this.unresolvableAt.has(track.uid)) this.hooks.onUnresolvableTrack?.(track)
        this.unresolvableAt.set(track.uid, Date.now())
        return null
      }
      this.resolvedTidalByRoomUid.set(track.uid, match.tidalId)
      this.hooks.onEnrichTrack({
        uid: track.uid,
        ...(match.isrc ? { isrc: match.isrc } : {}),
        ids: { tidal: match.tidalId },
      })
      const latest = this.hooks.getRoom()
      if (latest) this.applyRoomToNative(latest)
      return match.tidalId
    } finally {
      this.resolvingUids.delete(track.uid)
      this.pumpUnresolved()
    }
  }

  snapshotSeedQueue(): { queue: CanonicalTrackInput[]; currentIndex: number } {
    const pq = PlayState.playQueue
    const all = pq.elements
    if (all.length === 0) return { queue: [], currentIndex: -1 }
    const start =
      all.length <= MAX_SEED_ITEMS ? 0 : Math.max(0, Math.min(pq.currentIndex - 5, all.length - MAX_SEED_ITEMS))
    const slice = all.slice(start, start + MAX_SEED_ITEMS)
    const adjustedIndex = Math.max(0, Math.min(slice.length - 1, pq.currentIndex - start))

    const ids = slice.map((el: redux.PlayQueueElement) => String(el.mediaItemId))
    const built = buildCanonicalInputsFromTidalIds(ids)
    const queue: CanonicalTrackInput[] = slice.map((el: redux.PlayQueueElement, i: number) => ({
      ...built[i]!,
      uid: `seed-${i}-${el.uid}`,
    }))
    return { queue, currentIndex: adjustedIndex }
  }

  snapshotInputsFromTrackIds(trackIds: string[]): CanonicalTrackInput[] {
    return buildCanonicalInputsFromTidalIds(trackIds)
  }

  applyRoomToNative(room: RoomState): void {
    this.roomTrackByRoomUid.clear()
    const playable: PlayableEntry[] = []

    room.queue.forEach((item, roomIdx) => {
      this.roomTrackByRoomUid.set(item.uid, item)
      const tidalId = this.getTidalIdForTrack(item)
      if (tidalId) playable.push({ roomIdx, track: item, tidalId })
    })

    this.pumpUnresolved()

    const targetPlayableIdx = Math.max(
      0,
      playable.findIndex((p) => p.roomIdx === room.currentIndex),
    )

    const pq = PlayState.playQueue
    const sameTracks =
      pq.elements.length === playable.length &&
      pq.elements.every((el: redux.PlayQueueElement, i: number) => String(el.mediaItemId) === playable[i]?.tidalId)
    const sameTrackSet =
      sameTracks &&
      (this.hooks.getRole() === 'guest' || playable.length === 0 || pq.currentIndex === targetPlayableIdx)

    if (sameTrackSet) {
      this.lastObservedElements = pq.elements
      this.rebuildNativeIndexMap(playable)
      if (this.hooks.getRole() === 'host') this.rememberHostRoom(room, playable)
      return
    }

    if (this.hooks.getRole() === 'host') {
      this.applyHostDeltas(room, playable, this.ownReplaceEcho)
      this.ownReplaceEcho = false
      this.rebuildNativeIndexMap(playable)
      return
    }

    const baseCounter = (pq.uniqueIdCounter ?? 0) + 1
    const elements = playable.map((entry, i) => ({
      mediaItemId: toNativeItemId(entry.tidalId),
      priority: 'priority_none' as const,
      context: { type: 'UNKNOWN' as const },
      uid: `lj_${entry.track.uid}_${baseCounter + i}`,
    }))

    this.ownOp(() => {
      PlayState.updatePlayQueue({
        elements,
        originalSource: elements,
        currentIndex: playable.length > 0 ? targetPlayableIdx : 0,
        uniqueIdCounter: baseCounter + elements.length,
      })
    })
    this.rebuildNativeIndexMap(playable)
  }

  trackByNativeUid(nativeUid: string): CanonicalTrack | undefined {
    return this.roomTrackByNativeUid.get(nativeUid)
  }

  trackByRoomUid(roomUid: string): CanonicalTrack | undefined {
    return this.roomTrackByRoomUid.get(roomUid)
  }

  clearMappings(): void {
    this.roomUidByNativeUid.clear()
    this.nativeUidByRoomUid.clear()
    this.roomTrackByNativeUid.clear()
    this.roomTrackByRoomUid.clear()
    this.resolvedTidalByRoomUid.clear()
    this.resolvingUids.clear()
    this.unresolvableAt.clear()
    this.hostRoomUids.clear()
    this.hostCurrentUid = null
    this.lastReconcileSig = ''
    this.ownReplaceEcho = false
  }

  private pumpUnresolved(): void {
    const room = this.hooks.getRoom()
    if (!room) return
    let slots = MAX_PARALLEL_RESOLVE - this.resolvingUids.size
    const now = Date.now()
    for (const item of room.queue) {
      if (slots <= 0) break
      const failedAt = this.unresolvableAt.get(item.uid)
      if (
        this.getTidalIdForTrack(item) ||
        this.resolvingUids.has(item.uid) ||
        (failedAt !== undefined && now - failedAt < UNRESOLVABLE_RETRY_MS)
      ) {
        continue
      }
      slots -= 1
      void this.resolveMissingTrack(item)
    }
  }

  applyQueueOp(op: QueuePatchOp): void {
    if (this.hooks.getRole() !== 'host') return
    this.ownReplaceEcho = op.kind === 'replace'
    const room = this.hooks.getRoom()
    const elements = PlayState.playQueue.elements
    if (op.kind === 'remove') {
      const nativeUid = this.nativeUidByRoomUid.get(op.uid)
      if (!nativeUid) return
      this.ownOp(() => {
        redux.actions['playQueue/REMOVE_ELEMENT']?.({ uid: nativeUid })
      })
      return
    }
    if (op.kind === 'move' && room) {
      const inSync =
        elements.length === room.queue.length &&
        elements.every((el, i) => this.roomUidByNativeUid.get(el.uid) === room.queue[i]?.uid)
      if (!inSync) return
      this.ownOp(() => {
        redux.actions['playQueue/MOVE_TRACK']?.({
          fromIndex: op.fromIndex,
          toIndex: op.toIndex > op.fromIndex ? op.toIndex + 1 : op.toIndex,
        })
      })
    }
  }

  private applyHostDeltas(room: RoomState, playable: PlayableEntry[], ownEcho: boolean): void {
    const pq = PlayState.playQueue
    const nativeIds = new Set(pq.elements.map((el) => String(el.mediaItemId)))
    const added = playable.filter((p) => !this.hostRoomUids.has(p.track.uid) && !nativeIds.has(p.tidalId))
    const windowed = pq.elements.length > playable.length
    const upNext = added.filter((p) => windowed || room.queue[room.currentIndex + 1]?.uid === p.track.uid)
    const toEnd = added.filter((p) => !windowed && room.queue[room.currentIndex + 1]?.uid !== p.track.uid)

    this.ownOp(() => {
      const context = { type: 'UNKNOWN' as const }
      if (upNext.length > 0) {
        redux.actions['playQueue/ADD_NEXT']?.({ context, mediaItemIds: upNext.map((p) => toNativeItemId(p.tidalId)) })
      }
      if (toEnd.length > 0) {
        redux.actions['playQueue/ADD_LAST']?.({ context, mediaItemIds: toEnd.map((p) => toNativeItemId(p.tidalId)) })
      }
    })

    const current = room.queue[room.currentIndex]
    const currentUid = current?.uid ?? null
    if (current && !ownEcho && currentUid !== this.hostCurrentUid) {
      const target = playable.find((p) => p.track.uid === currentUid)
      const idx = target
        ? PlayState.playQueue.elements.findIndex((el) => {
            const mapped = this.roomUidByNativeUid.get(el.uid)
            return mapped ? mapped === currentUid : String(el.mediaItemId) === target.tidalId
          })
        : -1
      const actualId = String(PlayState.playbackContext?.actualProductId ?? '')
      if (idx >= 0 && actualId !== String(PlayState.playQueue.elements[idx]?.mediaItemId)) {
        PlayState.moveTo(idx)
      }
    }
    this.rememberHostRoom(room, playable)
  }

  private rememberHostRoom(room: RoomState, playable: PlayableEntry[]): void {
    this.hostRoomUids = new Set(playable.map((p) => p.track.uid))
    this.hostCurrentUid = room.queue[room.currentIndex]?.uid ?? null
  }

  private rebuildNativeIndexMap(playable: PlayableEntry[]): void {
    const previous = this.roomUidByNativeUid
    this.roomUidByNativeUid = new Map()
    this.roomTrackByNativeUid.clear()
    const byId = new Map<string, PlayableEntry[]>()
    for (const p of playable) byId.set(p.tidalId, [...(byId.get(p.tidalId) ?? []), p])
    for (const el of PlayState.playQueue.elements) {
      const key = String(el.mediaItemId)
      const candidates = byId.get(key)
      if (!candidates || candidates.length === 0) continue
      const prevUid = previous.get(el.uid)
      const pick = candidates.find((c) => c.track.uid === prevUid) ?? candidates[0]!
      byId.set(
        key,
        candidates.filter((c) => c !== pick),
      )
      this.roomUidByNativeUid.set(el.uid, pick.track.uid)
      this.nativeUidByRoomUid.set(pick.track.uid, el.uid)
      this.roomTrackByNativeUid.set(el.uid, pick.track)
    }
  }

  private scheduleGuestRestore(): void {
    if (this.pendingGuestRestore) return
    this.pendingGuestRestore = true
    queueMicrotask(() => {
      this.pendingGuestRestore = false
      if (!this.hooks.isActive() || this.hooks.getRole() !== 'guest') return
      const room = this.hooks.getRoom()
      if (room) this.applyRoomToNative(room)
    })
  }

  scheduleHostReconcile(): void {
    if (this.pendingHostReconcile) return
    this.pendingHostReconcile = true
    queueMicrotask(async () => {
      this.pendingHostReconcile = false
      if (!this.hooks.isActive() || this.hooks.getRole() !== 'host') return
      const pq = PlayState.playQueue
      const existingByNative = new Map(this.roomTrackByNativeUid)
      const win = 80
      const start =
        pq.elements.length <= win ? 0 : Math.max(0, Math.min(pq.currentIndex - 10, pq.elements.length - win))
      const slices = pq.elements.slice(start, start + win)
      const relIndex =
        slices.length === 0 ? -1 : Math.max(0, Math.min(slices.length - 1, pq.currentIndex - start))

      const replacements: CanonicalTrackInput[] = await Promise.all(
        slices.map(async (el: redux.PlayQueueElement, i: number) => {
          const tidalId = String(el.mediaItemId)
          const existing = existingByNative.get(el.uid)
          if (existing && (existing.ids.tidal === tidalId || this.getTidalIdForTrack(existing) === tidalId)) {
            const fresh = isPlaceholderTrack(existing) ? trackMetaFor(tidalId) : undefined
            const album = fresh?.album ?? existing.album
            const isrc = existing.isrc ?? fresh?.isrc
            const coverUrl = existing.coverUrl ?? fresh?.coverUrl
            return {
              uid: existing.uid,
              title: fresh?.title ?? existing.title,
              artist: fresh?.artist ?? existing.artist,
              ...(album ? { album } : {}),
              durationMs: fresh?.durationMs || existing.durationMs,
              ...(isrc ? { isrc } : {}),
              ids: { ...existing.ids, tidal: tidalId },
              ...(coverUrl ? { coverUrl } : {}),
              ...(existing.previewUrl ? { previewUrl: existing.previewUrl } : {}),
            }
          }
          const meta = trackMetaFor(tidalId)
          return {
            uid: `host-${el.uid}-${i}`,
            title: meta?.title ?? `Track ${tidalId}`,
            artist: meta?.artist ?? 'TIDAL',
            ...(meta?.album ? { album: meta.album } : {}),
            durationMs: meta?.durationMs ?? 0,
            ...(meta?.isrc ? { isrc: meta.isrc } : {}),
            ids: { tidal: tidalId },
            ...(meta?.coverUrl ? { coverUrl: meta.coverUrl } : {}),
          }
        }),
      )

      const sig = JSON.stringify([
        relIndex,
        replacements.map((t) => [t.uid, t.ids, t.title, t.artist, t.durationMs, t.isrc ?? '', t.album ?? '', t.coverUrl ?? '']),
      ])
      if (sig === this.lastReconcileSig) return

      if (this.hooks.onHostReplaceQueue(replacements, relIndex)) this.lastReconcileSig = sig
      this.hooks.onHostQueueReconciled?.(relIndex)
    })
  }

  private ownOp(fn: () => void): void {
    this.selfOps++
    try {
      fn()
    } finally {
      this.lastObservedElements = PlayState.playQueue.elements
      this.selfOps--
    }
  }
}
