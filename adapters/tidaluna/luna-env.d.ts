declare module 'file://*' {
  const value: string
  export default value
}

declare module '@luna/core' {
  export type LunaUnload = () => unknown

  export interface TracerResult {
    errSignal: { _: unknown }
    trace: {
      log: (...args: unknown[]) => void
      warn: (...args: unknown[]) => void
      err: ((...args: unknown[]) => void) & {
        withContext: (ctx: unknown) => (...args: unknown[]) => void
      }
    }
  }

  export function Tracer(name: string): TracerResult

  export const ReactiveStore: {
    getPluginStorage<T extends object>(name: string, defaults: T): Promise<T>
  }
}

declare module '@luna/lib' {
  import type { LunaUnload } from '@luna/core'

  export class StyleTag {
    constructor(id: string, unloads: Set<LunaUnload>, css?: string)
    add(): void
    remove(): void
  }

  export namespace redux {
    export type ItemId = string | number
    export type ActionType = string
    export interface PlayQueueElement {
      uid: string
      mediaItemId: ItemId
      priority?: string
      context?: { type: string }
    }
    export interface Track {
      id?: ItemId
      title?: string
      version?: string | null
      duration?: number
      isrc?: string | null
      artists?: Array<{ id?: ItemId; name?: string }>
      album?: { id?: ItemId; title?: string; cover?: string }
    }
    export interface StoredMediaItem {
      type: string
      item?: Track
    }
  }

  export const redux: {
    store: {
      getState(): unknown
      subscribe(cb: () => void): () => void
    }
    actions: Record<string, ((payload?: unknown) => void) | undefined>
    intercept(
      types: redux.ActionType | redux.ActionType[],
      unloads: Set<LunaUnload>,
      cb: (payload: unknown, actionName: redux.ActionType) => boolean | void,
    ): () => void
  }

  export interface PlayQueueState {
    elements: redux.PlayQueueElement[]
    originalSource?: redux.PlayQueueElement[]
    currentIndex: number
    shuffleModeEnabled?: boolean
    uniqueIdCounter?: number
  }

  export const PlayState: {
    readonly playQueue: PlayQueueState
    readonly playbackControls?: Record<string, unknown>
    readonly playbackContext?: {
      actualProductId?: redux.ItemId | null
      actualDuration?: number
    }
    readonly currentTime?: number
    readonly playTime?: number
    readonly playing: boolean
    readonly state?: string
    play(itemId?: redux.ItemId): void
    pause(): void
    next(): void
    previous(): void
    moveTo(index: number): void
    seek(seconds: number): void
    updatePlayQueue(pq: Partial<PlayQueueState>): void
    onState(unloads: Set<LunaUnload>, cb: (state: string) => void): () => void
  }

  export interface MediaItemInstance {
    id: redux.ItemId
    duration?: number
    tidalItem?: redux.Track
    title(): Promise<string>
    artists(): Promise<Array<Promise<{ name?: string }> | { name?: string }>>
    album(): Promise<
      | {
          tidalAlbum?: { title?: string }
          title(): Promise<string>
        }
      | undefined
    >
    coverUrl(opts?: { res?: string }): Promise<string | undefined>
  }

  export const MediaItem: {
    fromId(itemId?: redux.ItemId, contentType?: 'track' | 'video'): Promise<MediaItemInstance | undefined>
    fromIsrc?(isrc: string): Promise<MediaItemInstance | undefined>
    fromPlaybackContext(): Promise<MediaItemInstance | undefined>
    onMediaTransition(unloads: Set<LunaUnload>, cb: (item: unknown) => void): () => void
  }

  export const TidalApi: {
    fetch<T>(url: string): Promise<T | undefined>
    queryArgs(): string
    getAuthHeaders(): Promise<Record<string, string>>
  }

  export const ContextMenu: {
    addButton(unloads: Set<LunaUnload>): {
      text: string
      onClick(cb: () => void): void
      show(contextMenu: unknown): Promise<void>
      hide(): void
    }
    onMediaItem(
      unloads: Set<LunaUnload>,
      cb: (ctx: {
        mediaCollection: { mediaItems(): Promise<AsyncIterable<{ id: redux.ItemId }> | Iterable<{ id: redux.ItemId }>> }
        contextMenu: unknown
      }) => Promise<void> | void,
    ): void
  }

  export const ipcRenderer: {
    onOpenUrl(unloads: Set<LunaUnload>, cb: (rawUrl: string) => void): void
  }
}

declare module '@luna/ui' {
  import type { ReactNode } from 'react'

  export const LunaSettings: (props: { children?: ReactNode }) => ReactNode

  export const LunaSwitchSetting: (props: {
    title: string
    desc?: string
    checked: boolean
    disabled?: boolean
    onChange: (ev: unknown, checked: boolean) => void
  }) => ReactNode

  export function LunaSelectSetting<T = string>(props: {
    title: string
    desc?: string
    value: T
    onChange: (ev: { target: { value: unknown } }) => void
    children?: ReactNode
  }): ReactNode

  export const LunaSelectItem: (props: { value: string; children?: ReactNode }) => ReactNode

  export const LunaTextSetting: (props: {
    title: string
    desc?: string
    value: string
    onChange: (ev: { target: { value: string } }) => void
    onBlur?: () => void
    onKeyDown?: (ev: { key: string; currentTarget: { blur?: () => void } }) => void
  }) => ReactNode
}
