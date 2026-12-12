import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ParticipantProfile } from '@everything-jam/protocol'
import { SessionClient, type WsLike } from '../plugins/lunajam/src/session/client'

interface FakeWs {
  readyState: number
  sent: string[]
  send(data: string): void
  close: Mock<() => void>
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null
  onerror: ((ev: unknown) => void) | null
}

function makeFactory() {
  const sockets: FakeWs[] = []
  const factory = vi.fn((): WsLike => {
    const ws: FakeWs = {
      readyState: 0,
      sent: [],
      send: (data: string) => {
        ws.sent.push(data)
      },
      close: vi.fn(() => {
        ws.readyState = 3
      }),
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }
    sockets.push(ws)
    return ws
  })
  return { sockets, factory }
}

const open = (ws: FakeWs) => {
  ws.readyState = 1
  ws.onopen?.({})
}

const drop = (ws: FakeWs) => {
  ws.readyState = 3
  ws.onclose?.({ code: 1006 })
}

const profile: ParticipantProfile = { cid: '', name: 'Host', avatarUrl: null, platform: 'tidal' }
const standby = {
  serverUrl: 'https://jam.example',
  profile,
  syncProfile: 'pi-rate' as const,
  track: null,
}

describe('SessionClient connection handling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens one socket and sends one standby.open while a standby is already pending', async () => {
    const { sockets, factory } = makeFactory()
    const client = new SessionClient(factory, fetch)

    client.openStandby(standby)
    client.openStandby(standby)
    client.openStandby(standby)
    expect(factory).toHaveBeenCalledTimes(1)

    open(sockets[0]!)
    await vi.advanceTimersByTimeAsync(1)
    client.openStandby(standby)
    await vi.advanceTimersByTimeAsync(1)

    const opens = sockets[0]!.sent.map((raw) => JSON.parse(raw) as { t: string }).filter((m) => m.t === 'standby.open')
    expect(opens).toHaveLength(1)
    expect(factory).toHaveBeenCalledTimes(1)
    client.dispose()
  })

  it('keeps backing off when sockets open and close without ever reaching a session', async () => {
    const { sockets, factory } = makeFactory()
    const client = new SessionClient(factory, fetch)

    client.openStandby(standby)
    open(sockets[0]!)
    drop(sockets[0]!)
    await vi.advanceTimersByTimeAsync(599)
    expect(factory).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(factory).toHaveBeenCalledTimes(2)

    open(sockets[1]!)
    drop(sockets[1]!)
    await vi.advanceTimersByTimeAsync(1199)
    expect(factory).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(factory).toHaveBeenCalledTimes(3)

    open(sockets[2]!)
    drop(sockets[2]!)
    await vi.advanceTimersByTimeAsync(2399)
    expect(factory).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(factory).toHaveBeenCalledTimes(4)
    client.dispose()
  })

  it('closes a socket that stops answering pings and keeps one that answers', async () => {
    const { sockets, factory } = makeFactory()
    const client = new SessionClient(factory, fetch)

    client.openStandby(standby)
    open(sockets[0]!)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(sockets[0]!.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledTimes(2)
    client.dispose()

    const live = new SessionClient(factory, fetch)
    live.openStandby(standby)
    const ws = sockets[2]!
    open(ws)
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(5000)
      const ping = JSON.parse(ws.sent.filter((raw) => raw.includes('clock.ping')).at(-1)!) as {
        seq: number
        t0: number
      }
      ws.onmessage?.({
        data: JSON.stringify({ v: 3, t: 'clock.pong', seq: ping.seq, t0: ping.t0, t1: Date.now(), t2: Date.now() }),
      })
    }

    expect(ws.close).not.toHaveBeenCalled()
    expect(live.snapshot().status).not.toBe('reconnecting')
    live.dispose()
  })

  it('gives the standby lookup a timeout and shows a pending state on demand', async () => {
    const { factory } = makeFactory()
    const fetchFn = vi.fn(async () => new Response('{}', { status: 404 }))
    const client = new SessionClient(factory, fetchFn as unknown as typeof fetch)

    client.markConnecting()
    expect(client.snapshot().status).toBe('connecting')

    const joined = await client.joinRoom({
      input: 's_abcdefghijklmnop',
      serverUrl: 'https://jam.example',
      profile,
      syncProfile: 'pi-rate',
      audioMode: 'synced',
    })

    expect(joined).toBe(false)
    expect(client.snapshot().status).toBe('idle')
    expect(fetchFn).toHaveBeenCalledWith(
      'https://jam.example/api/rooms/s_abcdefghijklmnop',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    client.dispose()
  })
})
