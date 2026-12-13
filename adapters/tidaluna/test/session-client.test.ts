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

  it('drops a standby that the relay closed once the join ends in a terminal error', async () => {
    const { sockets, factory } = makeFactory()
    const client = new SessionClient(factory, fetch)
    const server = (msg: Record<string, unknown>) =>
      sockets[0]!.onmessage?.({ data: JSON.stringify({ v: 3, ...msg }) })

    client.openStandby(standby)
    open(sockets[0]!)
    server({ t: 'standby.ready', standbyId: 's_room123456', code: 'K7M4P9Q2' })
    expect(client.snapshot().standbyId).toBe('s_room123456')

    expect(
      await client.joinRoom({
        input: 'WXYZ-2345',
        serverUrl: standby.serverUrl,
        profile,
        syncProfile: 'pi-rate',
        audioMode: 'synced',
      }),
    ).toBe(true)
    server({ t: 'error', code: 'room_not_found', message: 'Session does not exist or has ended' })

    expect(client.snapshot()).toMatchObject({
      status: 'idle',
      standbyId: null,
      standbyCode: null,
      error: 'Session does not exist or has ended',
    })
    client.openStandby(standby)
    expect(factory).toHaveBeenCalledTimes(2)
    client.dispose()
  })

  it('drops a relay error that does not end the session by itself', async () => {
    const { sockets, factory } = makeFactory()
    const client = new SessionClient(factory, fetch)
    const server = (msg: Record<string, unknown>) =>
      sockets[0]!.onmessage?.({ data: JSON.stringify({ v: 3, ...msg }) })

    client.createRoom({
      serverUrl: standby.serverUrl,
      profile,
      syncProfile: 'pi-rate',
      allowGuestControl: true,
      queue: [],
      currentIndex: -1,
      anchor: { epochSeq: 1, trackUid: null, playing: false, anchorPosMs: 0, anchorServerMs: 1 },
    })
    open(sockets[0]!)
    server({
      t: 'room.joined',
      role: 'host',
      hostToken: 'token',
      state: {
        code: 'K7M4P9Q2',
        hostCid: 'c_1',
        allowGuestControl: true,
        allowGuestAdd: true,
        participants: [
          {
            cid: 'c_1',
            name: 'Host',
            avatarUrl: null,
            platform: 'tidal',
            role: 'host',
            audioMode: 'synced',
            syncProfile: 'pi-rate',
            canAddTracks: true,
          },
        ],
        queue: [],
        queueRev: 1,
        currentIndex: -1,
        anchor: { epochSeq: 1, trackUid: null, playing: false, anchorPosMs: 0, anchorServerMs: 1 },
      },
    })
    expect(client.snapshot().status).toBe('connected')

    server({ t: 'error', code: 'rate_limited', message: 'Too many messages' })
    expect(client.snapshot().error).toBe('Too many messages')
    expect(client.snapshot().status).toBe('connected')
    await vi.advanceTimersByTimeAsync(7999)
    expect(client.snapshot().error).toBe('Too many messages')
    await vi.advanceTimersByTimeAsync(1)
    expect(client.snapshot().error).toBeNull()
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

  it('sends the device id with every join, again after a reconnect, and refuses another Jam while one is open', async () => {
    const { sockets, factory } = makeFactory()
    const client = new SessionClient(factory)
    const joins = (index: number) =>
      sockets[index]!.sent.filter((raw) => raw.includes('"room.join"')).map((raw) => JSON.parse(raw))
    const join = {
      input: 'K7M4-P9Q2',
      serverUrl: 'https://jam.example',
      profile,
      syncProfile: 'passive' as const,
      audioMode: 'speaker' as const,
    }
    const guestRoom = {
      code: 'K7M4P9Q2',
      hostCid: 'c_host',
      allowGuestControl: true,
      allowGuestAdd: true,
      participants: [
        {
          cid: 'c_host',
          name: 'Host',
          avatarUrl: null,
          platform: 'tidal',
          role: 'host',
          audioMode: 'synced',
          syncProfile: 'pi-rate',
          canAddTracks: true,
        },
      ],
      queue: [],
      queueRev: 1,
      currentIndex: -1,
      anchor: { epochSeq: 1, trackUid: null, playing: false, anchorPosMs: 0, anchorServerMs: 1 },
    }

    expect(await client.joinRoom({ ...join, peerId: 'peer_device_0001' })).toBe(true)
    open(sockets[0]!)
    await vi.advanceTimersByTimeAsync(1)
    expect(joins(0)).toEqual([expect.objectContaining({ t: 'room.join', code: 'K7M4P9Q2', peerId: 'peer_device_0001' })])

    sockets[0]!.onmessage?.({ data: JSON.stringify({ v: 3, t: 'welcome', cid: 'c_me', serverTs: 1 }) })
    sockets[0]!.onmessage?.({ data: JSON.stringify({ v: 3, t: 'room.joined', role: 'guest', state: guestRoom }) })
    expect(client.snapshot().room?.code).toBe('K7M4P9Q2')

    drop(sockets[0]!)
    await vi.advanceTimersByTimeAsync(600)
    open(sockets[1]!)
    await vi.advanceTimersByTimeAsync(1)
    expect(joins(1)).toEqual(joins(0))

    expect(await client.joinRoom({ ...join, input: 'ABCD-EFGH', peerId: 'peer_device_0002' })).toBe(false)
    expect(await client.joinRoom({ ...join, input: 's_abcdefghijklmnop' })).toBe(false)
    expect(client.snapshot()).toMatchObject({ error: 'Leave the current Jam first', room: { code: 'K7M4P9Q2' } })
    expect(factory).toHaveBeenCalledTimes(2)
    expect(sockets[1]!.sent.filter((raw) => raw.includes('"room.join"'))).toHaveLength(1)

    expect(await client.joinRoom({ ...join, input: 'K7M4-P9Q2', peerId: 'peer_device_0001' })).toBe(true)
    expect(client.snapshot().error).toBeNull()
    client.dispose()
  })
})
