// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeMsg, type CanonicalTrack, type ClientMsg, type RoomState, type ServerMsg } from '@everything-jam/protocol'
import { App } from '../src/App.js'
import { JamWebClient, type WsLike } from '../src/lib/jamClient.js'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class FakeWs implements WsLike {
  readyState = 1
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  sent: ClientMsg[] = []

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientMsg)
  }

  close(): void {
    this.readyState = 3
  }

  emitServer(msg: ServerMsg): void {
    this.onmessage?.({ data: encodeMsg(msg) })
  }
}

class FakeAudio {
  static blocked = false
  src = ''
  paused = true
  duration = 30
  currentTime = 0
  readyState = 4
  playbackRate = 1
  preservesPitch = true
  preload = ''
  crossOrigin = ''
  playCalls = 0

  addEventListener(): void {}
  removeAttribute(): void {}
  load(): void {}
  pause(): void {
    this.paused = true
  }
  play(): Promise<void> {
    this.playCalls += 1
    if (FakeAudio.blocked) return Promise.reject(new DOMException('NotAllowedError'))
    this.paused = false
    return Promise.resolve()
  }
}

async function withFakeAudio(run: () => Promise<void>): Promise<void> {
  const scope = globalThis as unknown as { Audio?: unknown }
  const original = scope.Audio
  scope.Audio = FakeAudio
  try {
    await run()
  } finally {
    scope.Audio = original
    FakeAudio.blocked = false
  }
}

async function typeInto(field: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function buttonNamed(container: HTMLElement, text: string): HTMLButtonElement {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!
}

function setClipboard(api: Clipboard | undefined): void {
  Object.defineProperty(navigator, 'clipboard', { value: api, configurable: true })
}

const hostRoom: RoomState = {
  code: 'K7M4P9Q2',
  hostCid: 'c_host',
  allowGuestControl: true,
  allowGuestAdd: true,
  participants: [
    {
      cid: 'c_host',
      name: 'Studio Listener',
      avatarUrl: null,
      platform: 'web',
      role: 'host',
      audioMode: 'speaker',
      syncProfile: 'passive',
      canAddTracks: true,
    },
  ],
  queue: [],
  queueRev: 1,
  currentIndex: -1,
  anchor: { epochSeq: 1, trackUid: null, playing: false, anchorPosMs: 0, anchorServerMs: 1_795_400_000_000 },
}

describe('@everything-jam/web studio console', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('renders lobby, joins room via mock WS/fetch, resolves tracks, adjusts latency trim, and opens QR without em dashes', async () => {
    let activeWs: FakeWs | null = null
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/tracks/resolve')) {
        return new Response(
          JSON.stringify({
            ok: true,
            cached: false,
            track: {
              uid: 'tr_found',
              title: 'Harder, Better, Faster, Stronger',
              artist: 'Daft Punk',
              album: 'Discovery',
              durationMs: 224_000,
              isrc: 'GBDUW0000059',
              ids: { deezer: '3135556', spotify: '4cOdK2wGLETKBW3PvgPWqT' },
              coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/xyz/500x500.jpg',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const client = new JamWebClient(() => {
      const ws = new FakeWs()
      activeWs = ws
      queueMicrotask(() => ws.onopen?.({}))
      return ws
    }, mockFetch, 'https://jam.sn0w13.de')

    await act(async () => {
      root.render(<App client={client} />)
    })

    expect(container.textContent).not.toContain('—')
    expect(container.textContent).toContain('Everything-Jam')

    const joinInput = container.querySelector('#join-code-input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(joinInput, 'K7M4-P9Q2')
      joinInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const joinBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Join Session'),
    )!
    await act(async () => {
      joinBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(activeWs).not.toBeNull()
    await act(async () => {
      activeWs!.emitServer({ v: 3, t: 'welcome', cid: 'c_guest', serverTs: 1_795_400_000_000 })
      activeWs!.emitServer({
        v: 3,
        t: 'room.joined',
        role: 'guest',
        state: {
          code: 'K7M4P9Q2',
          hostCid: 'c_host',
          allowGuestControl: true,
          allowGuestAdd: true,
          participants: [
            {
              cid: 'c_host',
              name: 'Snowie',
              avatarUrl: null,
              platform: 'tidal',
              role: 'host',
              audioMode: 'synced',
              syncProfile: 'pi-rate',
              canAddTracks: true,
            },
            {
              cid: 'c_guest',
              name: 'Studio Listener',
              avatarUrl: null,
              platform: 'web',
              role: 'guest',
              audioMode: 'speaker',
              syncProfile: 'passive',
              canAddTracks: true,
            },
          ],
          queue: [],
          queueRev: 1,
          currentIndex: -1,
          anchor: {
            epochSeq: 1,
            trackUid: null,
            playing: false,
            anchorPosMs: 0,
            anchorServerMs: 1_795_400_000_000,
          },
        },
      })
    })

    expect(container.querySelector('[data-testid="room-code"]')?.textContent).toBe('K7M4-P9Q2')

    const resolveField = container.querySelector(
      'input[aria-label="Resolve track by link, ISRC, or text"]',
    ) as HTMLInputElement
    const findBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Find',
    )!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(resolveField, 'Daft Punk Harder Better')
      resolveField.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      findBtn.click()
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(container.querySelector('[data-testid="resolved-preview"]')?.textContent).toContain(
      'Harder, Better, Faster, Stronger',
    )

    const addLastBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Add to Queue'),
    )!
    await act(async () => {
      addLastBtn.click()
    })
    expect(activeWs!.sent.some((m) => m.t === 'queue.add')).toBe(true)

    const trimSlider = container.querySelector('#bt-trim-slider') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(trimSlider, '185')
      trimSlider.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[data-testid="trim-value"]')?.textContent).toBe('+185 ms')
    expect(localStorage.getItem('ej:manualTrimMs')).toBe('185')

    const qrBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'QR',
    )!
    await act(async () => {
      qrBtn.click()
      await new Promise((r) => setTimeout(r, 30))
    })
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(container.textContent).not.toContain('—')

    client.dispose()
  })

  it('reports a track link that the relay cannot resolve', async () => {
    let activeWs: FakeWs | null = null
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'track_not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    const client = new JamWebClient(() => {
      const ws = new FakeWs()
      activeWs = ws
      queueMicrotask(() => ws.onopen?.({}))
      return ws
    }, mockFetch, 'https://jam.sn0w13.de')

    await act(async () => {
      root.render(<App client={client} />)
    })
    await typeInto(container.querySelector('#join-code-input') as HTMLInputElement, 'K7M4-P9Q2')
    await act(async () => {
      buttonNamed(container, 'Join Session').click()
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      activeWs!.emitServer({ v: 3, t: 'welcome', cid: 'c_host', serverTs: 1_795_400_000_000 })
      activeWs!.emitServer({ v: 3, t: 'room.joined', role: 'host', state: hostRoom })
    })

    const resolveField = container.querySelector(
      'input[aria-label="Resolve track by link, ISRC, or text"]',
    ) as HTMLInputElement
    await typeInto(resolveField, 'https://tidal.com/browse/track/77654321')
    await act(async () => {
      buttonNamed(container, 'Find').click()
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(container.textContent).toContain('No matching track found for this query or URL.')
    expect(container.querySelector('[data-testid="resolved-preview"]')).toBeNull()
    client.dispose()
  })

  it('resolveTrack returns null for failed lookups and the track otherwise', async () => {
    const responses: Array<[number, unknown]> = [
      [404, { error: 'track_not_found' }],
      [429, { error: 'rate_limited' }],
      [200, { ok: true, track: { uid: 'tr_ok', title: 'Ok', artist: 'A', durationMs: 0, ids: {} } }],
    ]
    const client = new JamWebClient(
      () => new FakeWs(),
      async () => {
        const [status, body] = responses.shift()!
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      },
      'https://jam.sn0w13.de',
    )

    expect(await client.resolveTrack('https://tidal.com/browse/track/1')).toBeNull()
    expect(await client.resolveTrack('limited')).toBeNull()
    expect(await client.resolveTrack('found')).toMatchObject({ uid: 'tr_ok' })
    client.dispose()
  })

  async function openHostRoom(ws: FakeWs): Promise<JamWebClient> {
    const client = new JamWebClient(
      () => {
        queueMicrotask(() => ws.onopen?.({}))
        return ws
      },
      async () => new Response('not found', { status: 404 }),
      'https://jam.sn0w13.de',
    )
    await act(async () => {
      root.render(<App client={client} />)
    })
    await typeInto(container.querySelector('#join-code-input') as HTMLInputElement, 'K7M4-P9Q2')
    await act(async () => {
      buttonNamed(container, 'Join Session').click()
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      ws.emitServer({ v: 3, t: 'welcome', cid: 'c_host', serverTs: 1_795_400_000_000 })
      ws.emitServer({ v: 3, t: 'room.joined', role: 'host', state: hostRoom })
    })
    return client
  }

  it('copies through a hidden field when the clipboard API is missing or refuses', async () => {
    const client = await openHostRoom(new FakeWs())
    const original = { clipboard: navigator.clipboard, execCommand: document.execCommand }
    const copied: string[] = []
    document.execCommand = () => {
      copied.push((document.activeElement as HTMLTextAreaElement).value)
      return true
    }
    vi.useFakeTimers()

    try {
      setClipboard({ writeText: () => Promise.reject(new DOMException('NotAllowedError')) })
      await act(async () => {
        buttonNamed(container, 'Invite URL').click()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(copied).toEqual(['https://jam.sn0w13.de/join/K7M4P9Q2'])
      expect(container.textContent).toContain('Copied URL')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600)
      })
      expect(buttonNamed(container, 'Invite URL').textContent).toBe('Invite URL')

      setClipboard(undefined)
      await act(async () => {
        buttonNamed(container, 'Code').click()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(copied).toEqual(['https://jam.sn0w13.de/join/K7M4P9Q2', 'K7M4-P9Q2'])
      expect(container.textContent).toContain('Copied')
      expect(document.querySelector('textarea')).toBeNull()
    } finally {
      vi.useRealTimers()
      setClipboard(original.clipboard)
      document.execCommand = original.execCommand
    }
    client.dispose()
  })

  it('asks for a manual copy when every clipboard path fails', async () => {
    const client = await openHostRoom(new FakeWs())
    const original = { clipboard: navigator.clipboard, execCommand: document.execCommand }
    const prompt = vi.spyOn(window, 'prompt').mockImplementation(() => null)
    setClipboard(undefined)
    document.execCommand = () => false

    try {
      await act(async () => {
        buttonNamed(container, 'Invite URL').click()
        await new Promise((r) => setTimeout(r, 10))
      })
      expect(prompt).toHaveBeenCalledWith('Copy it from here:', 'https://jam.sn0w13.de/join/K7M4P9Q2')
      expect(buttonNamed(container, 'Invite URL').textContent).toBe('Invite URL')
    } finally {
      prompt.mockRestore()
      setClipboard(original.clipboard)
      document.execCommand = original.execCommand
    }
    client.dispose()
  })

  const shortTrack = (uid: string, durationMs = 60_000): CanonicalTrack => ({
    uid,
    title: 'Short One',
    artist: 'Someone',
    durationMs,
    isrc: 'USRC17607839',
    ids: { tidal: '77654321' },
    coverUrl: 'https://resources.tidal.com/images/abc/320x320.jpg',
    previewUrl: 'https://cdns-preview-0.dzcdn.net/stream/abc.mp3',
    addedBy: { cid: 'c_host', name: 'Studio Listener', avatarUrl: null, platform: 'web' },
  })
  const roomAt = (anchorPosMs: number, queue: CanonicalTrack[], currentIndex = 0): RoomState => ({
    ...hostRoom,
    queue,
    currentIndex,
    anchor: {
      epochSeq: 1,
      trackUid: queue[currentIndex]!.uid,
      playing: true,
      anchorPosMs,
      anchorServerMs: Date.now(),
    },
  })
  const anchorsSent = (ws: FakeWs) =>
    ws.sent.flatMap((m) => (m.t === 'anchor.update' ? [m.anchor] : []))

  it('moves a browser host on when a track ends, pauses at the end of the last one, and follows a track change it did not make', async () => {
    const ws = new FakeWs()
    const client = new JamWebClient(
      () => ws,
      async () => new Response('not found', { status: 404 }),
      'https://jam.sn0w13.de',
    )
    vi.useFakeTimers()

    try {
      act(() => {
        void client.joinSession('K7M4P9Q2')
      })
      act(() => {
        ws.onopen?.({})
      })
      const enter = (state: RoomState) => {
        act(() => {
          ws.emitServer({ v: 3, t: 'room.joined', role: 'host', state })
        })
      }
      const tick = async () => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250)
        })
      }

      enter(roomAt(0, [shortTrack('t_1'), shortTrack('t_2')]))
      await tick()
      expect(anchorsSent(ws)).toHaveLength(0)

      enter(roomAt(60_000, [shortTrack('t_1'), shortTrack('t_2')]))
      await tick()
      expect(ws.sent.filter((m) => m.t === 'queue.select')).toEqual([{ v: 3, t: 'queue.select', index: 1 }])
      expect(anchorsSent(ws)).toEqual([expect.objectContaining({ trackUid: 't_2', playing: true, anchorPosMs: 0 })])

      enter(roomAt(60_000, [shortTrack('t_1'), shortTrack('t_2')], 1))
      await tick()
      expect(anchorsSent(ws)).toHaveLength(2)
      expect(anchorsSent(ws)[1]).toMatchObject({ trackUid: 't_2', playing: false })
      expect(client.snapshot().positionMs).toBe(60_000)

      act(() => {
        ws.emitServer({ v: 3, t: 'queue.patch', rev: 2, op: { kind: 'select', currentIndex: 0 } })
      })
      expect(client.snapshot().room?.currentIndex).toBe(0)
      expect(anchorsSent(ws)).toHaveLength(3)
      expect(anchorsSent(ws)[2]).toMatchObject({ trackUid: 't_1', anchorPosMs: 0, playing: false })
    } finally {
      vi.useRealTimers()
    }
    client.dispose()
  })

  it('leaves the anchor alone when a guest sees the current track change', async () => {
    const ws = new FakeWs()
    const client = new JamWebClient(
      () => ws,
      async () => new Response('not found', { status: 404 }),
      'https://jam.sn0w13.de',
    )
    vi.useFakeTimers()

    try {
      act(() => {
        void client.joinSession('K7M4P9Q2')
      })
      act(() => {
        ws.onopen?.({})
        ws.emitServer({ v: 3, t: 'room.joined', role: 'guest', state: roomAt(0, [shortTrack('t_1'), shortTrack('t_2')]) })
      })
      act(() => {
        ws.emitServer({ v: 3, t: 'queue.patch', rev: 2, op: { kind: 'select', currentIndex: 1 } })
      })
      expect(client.snapshot().room?.currentIndex).toBe(1)
      expect(anchorsSent(ws)).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
    client.dispose()
  })

  it('says so and stops the preview when the connection drops inside a room', async () => {
    const ws = new FakeWs()
    const client = await openHostRoom(ws)

    act(() => {
      ws.onclose?.({})
    })

    expect(client.snapshot().connection).toBe('disconnected')
    expect(client.snapshot().room).not.toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Connection to the hub was lost. Leave and join again.',
    )
    expect(buttonNamed(container, 'End Jam').disabled).toBe(false)
    client.dispose()
  })

  it('offers Play to unlock preview audio the browser blocked, even for a guest without control', async () => {
    const ws = new FakeWs()
    let client!: JamWebClient
    await withFakeAudio(async () => {
      client = new JamWebClient(
        () => ws,
        async () => new Response('not found', { status: 404 }),
        'https://jam.sn0w13.de',
      )
      await act(async () => {
        root.render(<App client={client} />)
      })
      vi.useFakeTimers()
      FakeAudio.blocked = true

      try {
        act(() => {
          void client.joinSession('K7M4P9Q2', 'synced')
        })
        await act(async () => {
          ws.onopen?.({})
          await vi.advanceTimersByTimeAsync(0)
        })
        act(() => {
          ws.emitServer({
            v: 3,
            t: 'room.joined',
            role: 'guest',
            state: { ...roomAt(0, [shortTrack('t_1')]), allowGuestControl: false },
          })
        })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250)
        })

        expect(client.snapshot().audioStatus).toBe('autoplay-blocked')
        const play = buttonNamed(container, 'Play')
        expect(play.disabled).toBe(false)

        await act(async () => {
          FakeAudio.blocked = false
          play.click()
          await vi.advanceTimersByTimeAsync(0)
        })

        expect(client.snapshot().audioStatus).toBe('preview-playing')
        expect(buttonNamed(container, 'Pause')).toBe(play)
        expect(ws.sent.filter((m) => m.t === 'playback.control')).toHaveLength(0)
      } finally {
        vi.useRealTimers()
      }
    })
    client.dispose()
  })

  it('sends one seek for a whole scrubber drag', async () => {
    const ws = new FakeWs()
    const client = await openHostRoom(ws)
    await act(async () => {
      ws.emitServer({ v: 3, t: 'room.state', state: roomAt(0, [shortTrack('t_1')]) })
    })
    const range = container.querySelector('input[aria-label="Playback position"]') as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!

    await act(async () => {
      for (const value of ['10000', '20000', '30000']) {
        setValue.call(range, value)
        range.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    expect(anchorsSent(ws)).toHaveLength(0)
    expect(container.querySelector('.ej-time-row')?.textContent).toContain('0:30.0')

    await act(async () => {
      range.dispatchEvent(new Event('pointerup', { bubbles: true }))
    })
    expect(anchorsSent(ws)).toEqual([expect.objectContaining({ trackUid: 't_1', anchorPosMs: 30_000 })])
    client.dispose()
  })

  it('keeps working on a join link with broken percent-encoding', async () => {
    window.history.replaceState({}, '', '/join/100%')
    const client = new JamWebClient(
      () => new FakeWs(),
      async () => new Response('not found', { status: 404 }),
      'https://jam.sn0w13.de',
    )

    try {
      await act(async () => {
        root.render(<App client={client} />)
      })
      expect((container.querySelector('#join-code-input') as HTMLInputElement).value).toBe('100%')
      expect(container.textContent).toContain('Everything-Jam')
    } finally {
      window.history.replaceState({}, '', '/')
    }
    client.dispose()
  })

  it('starts a new room on the page hub after an invite link pointed somewhere else', async () => {
    const sockets: FakeWs[] = []
    const urls: string[] = []
    const client = new JamWebClient(
      (url) => {
        const ws = new FakeWs()
        urls.push(url)
        sockets.push(ws)
        return ws
      },
      async () => new Response('not found', { status: 404 }),
      'https://jam.example',
    )

    await act(async () => {
      void client.joinSession('https://other-hub.example/join/K7M4P9Q2')
    })
    await act(async () => {
      sockets[0]!.onopen?.({})
    })
    await act(async () => {
      sockets[0]!.emitServer({ v: 3, t: 'error', code: 'room_not_found', message: 'Session does not exist or has ended' })
    })
    expect(client.snapshot().error).toBe('Session does not exist or has ended')

    await act(async () => {
      void client.createRoom({ allowGuestControl: true, allowGuestAdd: true })
    })
    await act(async () => {
      sockets[1]!.onopen?.({})
    })

    expect(urls).toEqual(['wss://other-hub.example/ws', 'wss://jam.example/ws'])
    expect(sockets[0]!.readyState).toBe(3)
    expect(sockets[1]!.sent.some((m) => m.t === 'room.create')).toBe(true)
    client.dispose()
  })

  it('gives up on a hub that never answers', async () => {
    const client = new JamWebClient(
      () => new FakeWs(),
      async () => new Response('not found', { status: 404 }),
      'https://jam.example',
    )
    vi.useFakeTimers()

    try {
      let outcome = 'pending'
      act(() => {
        void client.joinSession('K7M4P9Q2').then((ok) => (outcome = String(ok)))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7999)
      })
      expect(outcome).toBe('pending')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(outcome).toBe('false')
      expect(client.snapshot()).toMatchObject({ connection: 'disconnected', error: 'Unable to reach Jam hub' })
    } finally {
      vi.useRealTimers()
    }
    client.dispose()
  })

  it('tells a removed guest with an alert instead of a notice', async () => {
    const ws = new FakeWs()
    const client = await openHostRoom(ws)

    await act(async () => {
      ws.emitServer({ v: 3, t: 'room.ended', reason: 'banned' })
    })

    expect(client.snapshot()).toMatchObject({
      room: null,
      error: 'You were removed from this session',
      notice: null,
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('You were removed from this session')
    client.dispose()
  })

  it('sends nothing new to the page while a paused room stands still', async () => {
    const ws = new FakeWs()
    let client!: JamWebClient
    await withFakeAudio(async () => {
      client = new JamWebClient(
        () => ws,
        async () => new Response('not found', { status: 404 }),
        'https://jam.sn0w13.de',
      )
      vi.useFakeTimers()

      try {
        act(() => {
          void client.joinSession('K7M4P9Q2', 'synced')
        })
        await act(async () => {
          ws.onopen?.({})
          await vi.advanceTimersByTimeAsync(0)
        })
        const live = roomAt(0, [shortTrack('t_1')])
        act(() => {
          ws.emitServer({
            v: 3,
            t: 'room.joined',
            role: 'guest',
            state: { ...live, anchor: { ...live.anchor, playing: false } },
          })
        })
        const updates: number[] = []
        client.subscribe(() => updates.push(1))

        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000)
        })

        expect(updates).toHaveLength(0)
      } finally {
        vi.useRealTimers()
      }
    })
    client.dispose()
  })

  it('says so instead of opening an empty room when the starter track cannot be resolved', async () => {
    const ws = new FakeWs()
    const client = new JamWebClient(
      () => ws,
      async () =>
        new Response(JSON.stringify({ error: 'track_not_found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      'https://jam.sn0w13.de',
    )

    await act(async () => {
      root.render(<App client={client} />)
    })
    await typeInto(container.querySelector('#starter-track') as HTMLInputElement, 'no such song anywhere')
    await act(async () => {
      buttonNamed(container, 'Start Jam Room').click()
      await new Promise((r) => setTimeout(r, 10))
    })

    expect(container.textContent).toContain('No matching track found for this query or URL.')
    expect(client.snapshot().room).toBeNull()
    expect(ws.sent).toHaveLength(0)
    expect(buttonNamed(container, 'Start Jam Room').disabled).toBe(false)
    client.dispose()
  })

  it('sends one stored device id with every join', async () => {
    const sockets: FakeWs[] = []
    const make = () =>
      new JamWebClient(
        () => {
          const socket = new FakeWs()
          sockets.push(socket)
          queueMicrotask(() => socket.onopen?.({}))
          return socket
        },
        async () => new Response('not found', { status: 404 }),
        'https://jam.example',
      )
    const joinSent = (socket: FakeWs) => socket.sent.find((m) => m.t === 'room.join')

    localStorage.setItem('ej:peerId', 'peer_web_device_01')
    const first = make()
    expect(await first.joinSession('K7M4P9Q2')).toBe(true)
    expect(joinSent(sockets[0]!)).toMatchObject({ peerId: 'peer_web_device_01' })
    first.dispose()

    localStorage.removeItem('ej:peerId')
    const second = make()
    expect(await second.joinSession('K7M4P9Q2')).toBe(true)
    const minted = localStorage.getItem('ej:peerId')
    expect(minted).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(joinSent(sockets[1]!)).toMatchObject({ peerId: minted })
    second.dispose()
  })

  it('takes its own room back as host while the relay still has it, and joins as a listener once it is gone', async () => {
    const sockets: FakeWs[] = []
    const lookups: string[] = []
    let roomOnRelay = true
    const make = () =>
      new JamWebClient(
        () => {
          const socket = new FakeWs()
          sockets.push(socket)
          queueMicrotask(() => socket.onopen?.({}))
          return socket
        },
        async (input) => {
          const url = String(input)
          if (url.includes('/api/rooms/')) {
            lookups.push(url)
            return roomOnRelay ? new Response('{}') : new Response('not found', { status: 404 })
          }
          return new Response('not found', { status: 404 })
        },
        'https://jam.example',
      )
    const sent = (socket: FakeWs) => socket.sent.find((m) => m.t === 'room.join' || m.t === 'room.create')

    localStorage.setItem(
      'ej:hostSession',
      JSON.stringify({ code: 'K7M4P9Q2', hostToken: 'tok_own_room_1234567890abcdefghij' }),
    )
    const first = make()
    expect(await first.joinSession('K7M4-P9Q2')).toBe(true)
    expect(sent(sockets[0]!)).toMatchObject({
      t: 'room.create',
      code: 'K7M4P9Q2',
      hostToken: 'tok_own_room_1234567890abcdefghij',
    })
    act(() => {
      sockets[0]!.emitServer({ v: 3, t: 'room.ended', reason: 'host_ended' })
    })
    expect(localStorage.getItem('ej:hostSession')).toBe('')
    first.dispose()

    roomOnRelay = false
    localStorage.setItem(
      'ej:hostSession',
      JSON.stringify({ code: 'K7M4P9Q2', hostToken: 'tok_own_room_1234567890abcdefghij' }),
    )
    const second = make()
    expect(await second.joinSession('K7M4-P9Q2')).toBe(true)
    expect(sent(sockets[1]!)).toMatchObject({ t: 'room.join', code: 'K7M4P9Q2' })
    expect(lookups).toEqual([
      'https://jam.example/api/rooms/K7M4P9Q2',
      'https://jam.example/api/rooms/K7M4P9Q2',
    ])
    second.dispose()

    const other = make()
    expect(await other.joinSession('ABCD-EFGH')).toBe(true)
    expect(sent(sockets[2]!)).toMatchObject({ t: 'room.join', code: 'ABCDEFGH' })
    expect(lookups).toHaveLength(2)
    other.dispose()
  })
})
