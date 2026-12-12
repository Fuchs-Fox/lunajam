// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeMsg, type ClientMsg, type RoomState, type ServerMsg } from '@everything-jam/protocol'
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
})
