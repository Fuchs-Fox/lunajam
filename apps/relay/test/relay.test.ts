import crypto from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  decodeServerMsg,
  encodeMsg,
  type CanonicalTrackInput,
  type ClientMsg,
  type ServerMsg,
} from '@everything-jam/protocol'
import { loadConfig } from '../src/config.js'
import { extractClientIp, isCloudflareIp, JamHub, normalizeIpKey, rebroadcastExtra } from '../src/hub.js'
import { startRelayServer, type RunningRelay } from '../src/main.js'
import { TrackResolver } from '../src/resolver.js'
import { RoomManager } from '../src/rooms.js'
import { TrackStore } from '../src/store.js'

interface TestPeer {
  ws: WebSocket
  queue: ServerMsg[]
  send(msg: ClientMsg): void
  next(pred?: (m: ServerMsg) => boolean, timeoutMs?: number): Promise<ServerMsg>
  close(): Promise<void>
}

async function connectPeer(port: number, headers?: Record<string, string>): Promise<TestPeer> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, headers ? { headers } : undefined)
  const queue: ServerMsg[] = []
  const waiters: Array<{
    pred: (m: ServerMsg) => boolean
    resolve: (m: ServerMsg) => void
    reject: (e: Error) => void
  }> = []

  ws.on('message', (data) => {
    const raw = typeof data === 'string' ? data : data.toString('utf8')
    const msg = decodeServerMsg(raw)
    if (!msg) return
    const idx = waiters.findIndex((w) => w.pred(msg))
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1)
      w!.resolve(msg)
    } else {
      queue.push(msg)
    }
  })

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })

  return {
    ws,
    queue,
    send(msg) {
      ws.send(encodeMsg(msg))
    },
    next(pred = () => true, timeoutMs = 4000) {
      const hit = queue.findIndex(pred)
      if (hit >= 0) return Promise.resolve(queue.splice(hit, 1)[0]!)
      return new Promise<ServerMsg>((resolve, reject) => {
        const entry = {
          pred,
          resolve: (m: ServerMsg) => {
            clearTimeout(timer)
            resolve(m)
          },
          reject: (e: Error) => {
            clearTimeout(timer)
            reject(e)
          },
        }
        const timer = setTimeout(() => {
          const i = waiters.indexOf(entry)
          if (i >= 0) waiters.splice(i, 1)
          reject(new Error('Timed out waiting for relay message'))
        }, timeoutMs)
        waiters.push(entry)
      })
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close()
      })
    },
  }
}

interface HubInternals {
  conns: Map<string, { cid: string; ws: WebSocket; lastActiveAt: number }>
  rooms: RoomManager
  heartbeat(): void
}

interface RoomRecordView {
  hostCid: string
  hostToken: string
  allowGuestControl: boolean
  allowGuestAdd: boolean
  participants: Map<string, unknown>
  queue: unknown[]
  queueRev: number
  currentIndex: number
  anchor: unknown
  bannedIps: Set<string>
  bannedPeers: Set<string>
  knownPeers: Set<string>
  graceTimer: ReturnType<typeof setTimeout> | null
}

function hubInternals(hub: JamHub): HubInternals {
  return hub as unknown as HubInternals
}

function roomSnapshot(hub: JamHub, code: string) {
  const manager = hubInternals(hub).rooms as unknown as { rooms: Map<string, RoomRecordView> }
  const room = manager.rooms.get(code)
  if (!room) throw new Error(`Room ${code} does not exist`)
  return structuredClone({
    hostCid: room.hostCid,
    hostToken: room.hostToken,
    allowGuestControl: room.allowGuestControl,
    allowGuestAdd: room.allowGuestAdd,
    participants: Array.from(room.participants.entries()),
    queue: room.queue,
    queueRev: room.queueRev,
    currentIndex: room.currentIndex,
    anchor: room.anchor,
    bannedIps: Array.from(room.bannedIps),
    bannedPeers: Array.from(room.bannedPeers),
    knownPeers: Array.from(room.knownPeers),
    graceArmed: room.graceTimer !== null,
  })
}

function roomCount(hub: JamHub): number {
  return (hubInternals(hub).rooms as unknown as { rooms: Map<string, unknown> }).rooms.size
}

function cidOf(peer: TestPeer): Promise<string> {
  return peer.next((m) => m.t === 'welcome').then((m) => (m.t === 'welcome' ? m.cid : ''))
}

function closeEventOf(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for socket close')), 4000)
    ws.once('close', (code, reason) => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString() })
    })
  })
}

function apiMock(responder: (url: string) => unknown): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    calls.push(url)
    const body = responder(url)
    return body === undefined
      ? new Response('not found', { status: 404 })
      : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetchFn, calls }
}

function spotifyApi(): { fetchFn: typeof fetch; calls: string[] } {
  return apiMock((url) => {
    if (url.startsWith('https://open.spotify.com/oembed')) {
      return { title: 'Daft Punk - Harder Better Faster Stronger', thumbnail_url: 'https://i.scdn.co/image/ab67616d0000b273' }
    }
    if (url.startsWith('https://api.deezer.com/search')) {
      return {
        data: [
          {
            id: 3135556,
            title: 'Harder, Better, Faster, Stronger',
            duration: 224,
            isrc: 'GBDUW0000059',
            artist: { name: 'Daft Punk' },
            album: { title: 'Discovery', cover_xl: 'https://e-cdns-images.dzcdn.net/images/cover/xyz/1000x1000.jpg' },
          },
        ],
      }
    }
    return undefined
  })
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const idleAnchor = () => ({ epochSeq: 1, trackUid: 'u_1', playing: false, anchorPosMs: 0, anchorServerMs: 1 })

const snowie = { cid: '', name: 'Snowie', avatarUrl: null, platform: 'tidal' } as const

function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: rawPath }, (res) => {
        let body = ''
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      .on('error', reject)
  })
}

describe('@everything-jam/relay integration', () => {
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
    vi.restoreAllMocks()
  })

  async function bootRelay(
    overrides: Partial<Parameters<typeof startRelayServer>[0]> = {},
    fetchFn?: typeof fetch,
  ): Promise<RunningRelay> {
    const srv = await startRelayServer(
      {
        port: 0,
        host: '127.0.0.1',
        publicUrl: 'https://jam.sn0w13.de',
        dbPath: ':memory:',
        webDistDir: undefined,
        trustProxy: true,
        hostGraceMs: 400,
        maxConnsPerIp: 32,
        ...overrides,
      },
      fetchFn,
    )
    cleanups.push(() => srv.close())
    return srv
  }

  const track: CanonicalTrackInput = {
    uid: 'u_1',
    title: 'Night Drive',
    artist: 'Subzero',
    durationMs: 210_000,
    ids: { tidal: '998877' },
  }

  let barrierSeq = 1_000_000

  async function settle(...peers: TestPeer[]): Promise<void> {
    const seqs = peers.map(() => barrierSeq++)
    peers.forEach((peer, i) => peer.send({ v: 3, t: 'clock.ping', seq: seqs[i]!, t0: 0 }))
    await Promise.all(peers.map((peer, i) => peer.next((m) => m.t === 'clock.pong' && m.seq === seqs[i]!)))
    for (const peer of peers) peer.queue.length = 0
  }

  async function expectQuiet(...peers: TestPeer[]): Promise<void> {
    await settle(...peers)
    for (const peer of peers) expect(peer.queue).toEqual([])
  }

  async function openRoom(
    srv: RunningRelay,
    opts: { allowGuestControl?: boolean; allowGuestAdd?: boolean } = {},
  ) {
    const host = await connectPeer(srv.port)
    cleanups.push(() => host.close())
    await host.next((m) => m.t === 'welcome')
    host.send({
      v: 3,
      t: 'room.create',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      allowGuestControl: opts.allowGuestControl ?? false,
      allowGuestAdd: opts.allowGuestAdd ?? true,
      queue: [track],
      currentIndex: 0,
      anchor: idleAnchor(),
    })
    const joined = await host.next((m) => m.t === 'room.joined')
    if (joined.t !== 'room.joined') throw new Error('expected room.joined')
    return { host, code: joined.state.code, hostCid: joined.state.hostCid, hostToken: joined.hostToken }
  }

  async function joinAsGuest(srv: RunningRelay, code: string, name: string) {
    const guest = await connectPeer(srv.port)
    cleanups.push(() => guest.close())
    await guest.next((m) => m.t === 'welcome')
    guest.send({
      v: 3,
      t: 'room.join',
      code,
      profile: { cid: '', name, avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      audioMode: 'speaker',
    })
    const joined = await guest.next((m) => m.t === 'room.joined')
    if (joined.t !== 'room.joined') throw new Error('expected room.joined')
    const cid = joined.state.participants.find((p) => p.name === name)?.cid ?? ''
    return { guest, cid }
  }

  async function enterAs(
    srv: RunningRelay,
    code: string,
    who: { ip: string; name: string; peerId?: string },
  ): Promise<TestPeer> {
    const peer = await connectPeer(srv.port, { 'X-Forwarded-For': who.ip })
    cleanups.push(() => peer.close())
    await peer.next((m) => m.t === 'welcome')
    peer.send({
      v: 3,
      t: 'room.join',
      code,
      profile: { cid: '', name: who.name, avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      audioMode: 'speaker',
      ...(who.peerId ? { peerId: who.peerId } : {}),
    })
    return peer
  }

  const resolveUrl = (srv: RunningRelay) => `http://127.0.0.1:${srv.port}/api/tracks/resolve`

  const postResolve = (srv: RunningRelay, query: string, headers: Record<string, string> = {}) =>
    fetch(resolveUrl(srv), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    })

  it('handles NTP ping/pong, anchor broadcast, delta queue patches, and in-memory track enrichment', async () => {
    const srv = await bootRelay()
    const host = await connectPeer(srv.port)
    const guest = await connectPeer(srv.port)
    cleanups.push(() => host.close(), () => guest.close())

    await host.next((m) => m.t === 'welcome')
    await guest.next((m) => m.t === 'welcome')

    host.send({ v: 3, t: 'clock.ping', seq: 7, t0: 123_456 })
    const pong = await host.next((m) => m.t === 'clock.pong')
    if (pong.t !== 'clock.pong') throw new Error('expected clock.pong')
    expect(pong.seq).toBe(7)
    expect(pong.t0).toBe(123_456)
    expect(pong.t2).toBeGreaterThanOrEqual(pong.t1)

    const initialTrack: CanonicalTrackInput = {
      uid: 'u_1',
      title: 'Night Drive',
      artist: 'Subzero',
      durationMs: 210_000,
      ids: { tidal: '998877' },
    }

    host.send({
      v: 3,
      t: 'room.create',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      allowGuestControl: true,
      allowGuestAdd: true,
      queue: [initialTrack],
      currentIndex: 0,
      anchor: {
        epochSeq: 1,
        trackUid: 'u_1',
        playing: true,
        anchorPosMs: 5_000,
        anchorServerMs: Date.now(),
      },
    })

    const created = await host.next((m) => m.t === 'room.joined')
    if (created.t !== 'room.joined') throw new Error('expected room.joined')
    const code = created.state.code

    guest.send({
      v: 3,
      t: 'room.join',
      code,
      profile: { cid: '', name: 'Mia', avatarUrl: null, platform: 'spotify' },
      syncProfile: 'seek-only',
      audioMode: 'synced',
    })
    const gJoined = await guest.next((m) => m.t === 'room.joined')
    expect(gJoined.t).toBe('room.joined')

    host.send({
      v: 3,
      t: 'anchor.update',
      anchor: {
        epochSeq: 2,
        trackUid: 'u_1',
        playing: true,
        anchorPosMs: 14_500,
        anchorServerMs: Date.now(),
      },
    })
    const anchorRx = await guest.next((m) => m.t === 'anchor.broadcast')
    if (anchorRx.t !== 'anchor.broadcast') throw new Error('expected anchor.broadcast')
    expect(anchorRx.anchor.epochSeq).toBe(2)

    guest.send({
      v: 3,
      t: 'queue.add',
      insert: 'last',
      tracks: [
        {
          uid: 'u_2',
          title: 'Driftline',
          artist: 'Monochrome',
          durationMs: 185_000,
          ids: { spotify: 'sp_22' },
        },
      ],
    })
    const patchAdd = await host.next((m) => m.t === 'queue.patch')
    if (patchAdd.t !== 'queue.patch') throw new Error('expected queue.patch')
    expect(patchAdd.rev).toBe(2)
    expect(patchAdd.op.kind).toBe('add')

    const upsertSpy = vi.spyOn(srv.store, 'upsertTrack')
    guest.send({
      v: 3,
      t: 'track.enrich',
      patch: { uid: 'u_1', isrc: 'USRC17607839', ids: { spotify: 'sp_11' } },
    })
    const enriched = await host.next((m) => m.t === 'track.updated')
    if (enriched.t !== 'track.updated') throw new Error('expected track.updated')
    expect(enriched.track.isrc).toBe('USRC17607839')
    expect(enriched.track.ids).toEqual({ tidal: '998877', spotify: 'sp_11' })
    const echoed = await guest.next((m) => m.t === 'track.updated')
    if (echoed.t !== 'track.updated') throw new Error('expected track.updated')
    expect(echoed.track.ids).toEqual({ tidal: '998877', spotify: 'sp_11' })

    guest.send({ v: 3, t: 'playback.control', action: 'seek', posMs: 32_000 })
    const cmd = await host.next((m) => m.t === 'command.execute')
    if (cmd.t !== 'command.execute') throw new Error('expected command.execute')
    expect(cmd.action).toBe('seek')
    expect(cmd.posMs).toBe(32_000)

    expect(upsertSpy).not.toHaveBeenCalled()
    expect(srv.store.findByPlatformId('tidal', '998877')).toBeNull()
    expect(srv.store.findByIsrc('USRC17607839')).toBeNull()
  })

  it('resolves Spotify URL via oEmbed + Deezer search and serves subsequent calls from SQLite cache', async () => {
    let fetchCalls = 0
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('https://open.spotify.com/oembed')) {
        return new Response(
          JSON.stringify({
            title: 'Daft Punk - Harder Better Faster Stronger',
            thumbnail_url: 'https://i.scdn.co/image/ab67616d0000b273',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.startsWith('https://api.deezer.com/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 3135556,
                title: 'Harder, Better, Faster, Stronger',
                duration: 224,
                isrc: 'GBDUW0000059',
                preview: 'https://cdns-preview-0.dzcdn.net/stream/sample.mp3',
                artist: { name: 'Daft Punk' },
                album: {
                  title: 'Discovery',
                  cover_xl: 'https://e-cdns-images.dzcdn.net/images/cover/xyz/1000x1000.jpg',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const srv = await bootRelay({}, mockFetch)

    const res1 = await fetch(`http://127.0.0.1:${srv.port}/api/tracks/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' }),
    })
    expect(res1.status).toBe(200)
    const body1 = (await res1.json()) as { ok: boolean; cached: boolean; track: CanonicalTrackInput }
    expect(body1.ok).toBe(true)
    expect(body1.cached).toBe(false)
    expect(body1.track.isrc).toBe('GBDUW0000059')
    expect(body1.track.ids.spotify).toBe('4cOdK2wGLETKBW3PvgPWqT')
    expect(body1.track.ids.deezer).toBe('3135556')
    expect(body1.track.durationMs).toBe(224_000)
    expect(fetchCalls).toBe(2)

    const res2 = await fetch(`http://127.0.0.1:${srv.port}/api/tracks/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'GBDUW0000059' }),
    })
    expect(res2.status).toBe(200)
    const body2 = (await res2.json()) as { cached: boolean; track: CanonicalTrackInput }
    expect(body2.cached).toBe(true)
    expect(body2.track.ids.spotify).toBe('4cOdK2wGLETKBW3PvgPWqT')
    expect(fetchCalls).toBe(2)
  })

  it('promotes a standby only when a listener joins, escapes OG tags, enforces IPv6 /64 bans, and caps httpRate', async () => {
    expect(normalizeIpKey('2001:db8:abcd:0001::5')).toBe(normalizeIpKey('2001:db8:abcd:1::9999'))

    const srv = await bootRelay({ maxConnsPerIp: 2 })
    const solo = await connectPeer(srv.port, { 'X-Forwarded-For': '198.51.100.1' })
    cleanups.push(() => solo.close())
    await solo.next((m) => m.t === 'welcome')

    solo.send({
      v: 3,
      t: 'standby.open',
      profile: { cid: '', name: '<script>alert(1)</script>', avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      track: null,
    })
    const ready = await solo.next((m) => m.t === 'standby.ready')
    if (ready.t !== 'standby.ready') throw new Error('expected standby.ready')

    const botFetch = await fetch(`http://127.0.0.1:${srv.port}/join/${ready.standbyId}`, {
      headers: { 'User-Agent': 'Discordbot/2.0' },
    })
    expect(botFetch.status).toBe(200)
    const botHtml = await botFetch.text()
    expect(botHtml).not.toContain('<script>alert(1)</script>')
    expect(botHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(srv.hub.getHttpRateSize()).toBeGreaterThan(0)

    const humanFetch = await fetch(`http://127.0.0.1:${srv.port}/join/${ready.standbyId}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    })
    expect(humanFetch.status).toBe(200)
    const lookedUp = await fetch(`http://127.0.0.1:${srv.port}/api/rooms/${ready.standbyId}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    })
    expect(await lookedUp.json()).toMatchObject({ kind: 'standby', code: ready.code, participantCount: 1 })
    await expectQuiet(solo)

    const badGuest = await connectPeer(srv.port, {
      'X-Forwarded-For': '2001:db8:1111:2222::1',
      'X-Real-IP': '198.51.100.55',
    })
    cleanups.push(() => badGuest.close())
    await badGuest.next((m) => m.t === 'welcome')
    badGuest.send({
      v: 3,
      t: 'room.join',
      code: ready.code,
      profile: { cid: '', name: 'Bad', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      audioMode: 'speaker',
    })
    const promoted = await solo.next((m) => m.t === 'standby.promoted')
    if (promoted.t !== 'standby.promoted') throw new Error('expected standby.promoted')
    expect(promoted.state.code).toBe(ready.code)
    const gJoined = await badGuest.next((m) => m.t === 'room.joined')
    if (gJoined.t !== 'room.joined') throw new Error('expected room.joined')
    const badCid = gJoined.state.participants.find((p) => p.name === 'Bad')!.cid

    solo.send({ v: 3, t: 'room.kick', targetCid: badCid })
    const kicked = await badGuest.next((m) => m.t === 'room.ended')
    expect(kicked.t === 'room.ended' && kicked.reason).toBe('banned')

    const retrySame64 = await connectPeer(srv.port, {
      'X-Forwarded-For': '2001:db8:1111:2222::99',
      'X-Real-IP': '198.51.100.88',
    })
    cleanups.push(() => retrySame64.close())
    await retrySame64.next((m) => m.t === 'welcome')
    retrySame64.send({
      v: 3,
      t: 'room.join',
      code: promoted.state.code,
      profile: { cid: '', name: 'Bad2', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      audioMode: 'speaker',
    })
    const banErr = await retrySame64.next((m) => m.t === 'error')
    expect(banErr.t === 'error' && banErr.code).toBe('room_banned')

    for (let start = 0; start < 4500; start += 100) {
      await Promise.all(
        Array.from({ length: 100 }, (_, offset) => {
          const i = start + offset
          const ip = `198.18.${Math.floor(i / 256)}.${i % 256}`
          return fetch(`http://127.0.0.1:${srv.port}/api/rooms/NOPE`, {
            headers: { 'X-Forwarded-For': ip },
          })
        }),
      )
    }
    expect(srv.hub.getHttpRateSize()).toBeLessThanOrEqual(4096)
  })

  it('trusts CF-Connecting-IP only when last proxy hop is a verified Cloudflare CIDR', () => {
    expect(isCloudflareIp('172.68.10.5')).toBe(true)
    expect(isCloudflareIp('2606:4700:4700::1111')).toBe(true)
    expect(isCloudflareIp('203.0.113.9')).toBe(false)

    const reqFromCf = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'x-forwarded-for': '198.51.100.77, 172.68.10.5',
        'cf-connecting-ip': '198.51.100.77',
      },
    } as unknown as IncomingMessage
    expect(extractClientIp(reqFromCf, true)).toBe('198.51.100.77')

    const reqForgedCf = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'x-forwarded-for': '203.0.113.9',
        'cf-connecting-ip': '1.1.1.1',
      },
    } as unknown as IncomingMessage
    expect(extractClientIp(reqForgedCf, true)).toBe('203.0.113.9')
  })

  it('broadcasts one message to every participant except the excluded connection', async () => {
    const srv = await bootRelay()
    const peers = await Promise.all(Array.from({ length: 4 }, () => connectPeer(srv.port)))
    for (const peer of peers) cleanups.push(() => peer.close())
    const cids = await Promise.all(peers.map(cidOf))

    srv.hub.broadcast(cids, { v: 3, t: 'clock.pong', seq: 900, t0: 1, t1: 2, t2: 3 }, cids[0])
    const received = await Promise.all(
      peers.slice(1).map((p) => p.next((m) => m.t === 'clock.pong' && m.seq === 900)),
    )
    expect(received).toHaveLength(3)
    await expectQuiet(peers[0]!)

    const { host, code } = await openRoom(srv)
    const mia = await joinAsGuest(srv, code, 'Mia')
    const zoe = await joinAsGuest(srv, code, 'Zoe')
    await settle(host, mia.guest, zoe.guest)
    const sendSpy = vi.spyOn(srv.hub, 'send')
    const broadcastSpy = vi.spyOn(srv.hub, 'broadcast')

    host.send({
      v: 3,
      t: 'anchor.update',
      anchor: { epochSeq: 2, trackUid: 'u_1', playing: true, anchorPosMs: 0, anchorServerMs: Date.now() },
    })
    const anchors = await Promise.all(
      [mia.guest, zoe.guest].map((p) => p.next((m) => m.t === 'anchor.broadcast')),
    )
    for (const anchor of anchors) {
      expect(anchor.t === 'anchor.broadcast' && anchor.anchor.epochSeq).toBe(2)
    }
    expect(broadcastSpy).toHaveBeenCalledTimes(1)
    expect(sendSpy).not.toHaveBeenCalled()
    await expectQuiet(host)
  })

  it('terminates a connection whose socket stops draining past the send backlog limit', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const srv = await bootRelay()
    const victim = await connectPeer(srv.port)
    const witness = await connectPeer(srv.port)
    cleanups.push(() => victim.close(), () => witness.close())
    const victimCid = await cidOf(victim)
    await cidOf(witness)
    const socket = hubInternals(srv.hub).conns.get(victimCid)!.ws as unknown as {
      _socket: { cork(): void }
    }
    socket._socket.cork()

    const closed = closeEventOf(victim.ws)
    const chunk: ServerMsg = { v: 3, t: 'error', code: 'flood', message: 'x'.repeat(256 * 1024) }
    for (let sent = 0; sent < 64 && hubInternals(srv.hub).conns.has(victimCid); sent++) {
      if (sent % 2 === 0) srv.hub.send(victimCid, chunk)
      else srv.hub.broadcast([victimCid], chunk)
      await pause(5)
    }

    expect(hubInternals(srv.hub).conns.has(victimCid)).toBe(false)
    expect(await closed).toEqual({ code: 1006, reason: '' })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain(victimCid)
    expect(victim.queue).toEqual([])
    expect(hubInternals(srv.hub).conns.has(victimCid)).toBe(false)
    expect(srv.hub.isConnected(victimCid)).toBe(false)

    witness.send({ v: 3, t: 'clock.ping', seq: 77, t0: 1 })
    const pong = await witness.next((m) => m.t === 'clock.pong' && m.seq === 77)
    expect(pong.t).toBe('clock.pong')
  })

  it('keeps serving when a message handler throws or the HTTP resolver fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const srv = await bootRelay({}, apiMock(() => undefined).fetchFn)
    const host = await connectPeer(srv.port)
    const guest = await connectPeer(srv.port)
    cleanups.push(() => host.close(), () => guest.close())
    await host.next((m) => m.t === 'welcome')
    await guest.next((m) => m.t === 'welcome')
    const boom = new Error('boom')
    const handlerSpy = vi.spyOn(hubInternals(srv.hub).rooms, 'handleMessage').mockImplementation(() => {
      throw boom
    })

    host.send({ v: 3, t: 'standby.close' })
    const internal = await host.next((m) => m.t === 'error')
    expect(internal).toEqual({ v: 3, t: 'error', code: 'internal_error', message: 'Internal server error' })
    expect(errorSpy).toHaveBeenCalledWith('Unhandled error while handling relay message', boom)
    host.send({ v: 3, t: 'clock.ping', seq: 31, t0: 1 })
    const pong = await host.next((m) => m.t === 'clock.pong' && m.seq === 31)
    expect(pong.t).toBe('clock.pong')
    guest.send({ v: 3, t: 'clock.ping', seq: 32, t0: 1 })
    await guest.next((m) => m.t === 'clock.pong' && m.seq === 32)

    handlerSpy.mockRestore()
    host.send({
      v: 3,
      t: 'standby.open',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      track: null,
    })
    await host.next((m) => m.t === 'standby.ready')

    const resolveSpy = vi.spyOn(srv.resolver, 'resolve').mockRejectedValue(boom)
    const res = await postResolve(srv, 'Daft Punk')
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toBe('text/plain')
    expect(await res.text()).toBe('Internal Server Error')
    expect(errorSpy).toHaveBeenCalledWith('Unhandled error while handling HTTP request', boom)

    resolveSpy.mockRestore()
    const health = await fetch(`http://127.0.0.1:${srv.port}/health`)
    expect(health.status).toBe(200)
    const healthBody = (await health.json()) as { ok: boolean; connections: number }
    expect(healthBody).toMatchObject({ ok: true, connections: 2 })
  })

  it('keeps serving when a disconnect cleanup throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv)
    const { guest, cid } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)

    const hub = hubInternals(srv.hub)
    const boom = new Error('boom')
    vi.spyOn(hub.rooms, 'onDisconnect').mockImplementation(() => {
      throw boom
    })

    await guest.close()
    await vi.waitFor(() => expect(hub.conns.has(cid)).toBe(false))
    expect(errorSpy).toHaveBeenCalledWith('Unhandled error while cleaning up a disconnect', boom)

    host.send({ v: 3, t: 'clock.ping', seq: 91, t0: 1 })
    const pong = await host.next((m) => m.t === 'clock.pong' && m.seq === 91)
    expect(pong.t).toBe('clock.pong')
    const health = await fetch(`http://127.0.0.1:${srv.port}/health`)
    expect(health.status).toBe(200)
  })

  it('keeps its timers when the room sweep or the heartbeat throws', async () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const store = new TrackStore(':memory:')
      const hub = new JamHub(
        { ...loadConfig(), port: 0, host: '127.0.0.1', dbPath: ':memory:', webDistDir: undefined },
        store,
        new TrackResolver(store),
      )
      const internals = hubInternals(hub)
      const boom = new Error('boom')
      const sweepSpy = vi.spyOn(internals.rooms, 'sweepExpired').mockImplementation(() => {
        throw boom
      })
      const beatSpy = vi.spyOn(internals, 'heartbeat').mockImplementation(() => {
        throw boom
      })

      await vi.advanceTimersByTimeAsync(55_000)
      expect(sweepSpy).toHaveBeenCalledTimes(1)
      expect(beatSpy).toHaveBeenCalledTimes(2)
      expect(errorSpy).toHaveBeenCalledWith('Unhandled error while sweeping expired rooms', boom)
      expect(errorSpy).toHaveBeenCalledWith('Unhandled error while checking connections', boom)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(sweepSpy).toHaveBeenCalledTimes(2)
      expect(beatSpy).toHaveBeenCalledTimes(2)

      await hub.close()
      store.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes connections without a room or standby after the idle timeout', async () => {
    const srv = await bootRelay({ idleTimeoutMs: 1000 })
    const idle = await connectPeer(srv.port)
    const owner = await connectPeer(srv.port)
    const host = await connectPeer(srv.port)
    cleanups.push(() => idle.close(), () => owner.close(), () => host.close())
    const [idleCid, ownerCid, hostCid] = await Promise.all([idle, owner, host].map(cidOf))
    owner.send({
      v: 3,
      t: 'standby.open',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      track: null,
    })
    await owner.next((m) => m.t === 'standby.ready')
    host.send({
      v: 3,
      t: 'room.create',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      allowGuestControl: false,
      queue: [track],
      currentIndex: 0,
      anchor: idleAnchor(),
    })
    await host.next((m) => m.t === 'room.joined')

    const hub = hubInternals(srv.hub)
    const pongsReceived = (...cids: string[]) =>
      Promise.all(
        cids.map(
          (cid) => new Promise<void>((resolve) => hub.conns.get(cid)!.ws.once('pong', () => resolve())),
        ),
      )

    hub.heartbeat()
    await pongsReceived(idleCid!, ownerCid!, hostCid!)
    expect(idle.ws.readyState).toBe(WebSocket.OPEN)

    idle.send({ v: 3, t: 'clock.ping', seq: 5, t0: 1 })
    await idle.next((m) => m.t === 'clock.pong' && m.seq === 5)

    const idleClosed = closeEventOf(idle.ws)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
    hub.heartbeat()
    clock.mockRestore()
    const sessionPongs = pongsReceived(ownerCid!, hostCid!)
    expect(await idleClosed).toEqual({ code: 1000, reason: 'Idle' })
    await sessionPongs

    for (let round = 0; round < 3; round++) {
      hub.heartbeat()
      await pongsReceived(ownerCid!, hostCid!)
    }
    expect(owner.ws.readyState).toBe(WebSocket.OPEN)
    expect(host.ws.readyState).toBe(WebSocket.OPEN)

    host.send({ v: 3, t: 'room.end' })
    await host.next((m) => m.t === 'room.ended')
    const hostClosed = closeEventOf(host.ws)
    const clockAfterLeave = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
    hub.heartbeat()
    clockAfterLeave.mockRestore()
    const ownerPong = pongsReceived(ownerCid!)
    expect(await hostClosed).toEqual({ code: 1000, reason: 'Idle' })
    await ownerPong

    owner.send({ v: 3, t: 'clock.ping', seq: 6, t0: 1 })
    const ownerPongMsg = await owner.next((m) => m.t === 'clock.pong' && m.seq === 6)
    expect(ownerPongMsg.t).toBe('clock.pong')
  })

  it('rejects WebSocket upgrades from foreign origins and echoes CORS only for allowed origins', async () => {
    const api = spotifyApi()
    const srv = await bootRelay({}, api.fetchFn)
    const publicOrigin = 'https://jam.sn0w13.de'

    expect(srv.hub.isAllowedOrigin(undefined)).toBe(true)
    for (const origin of [
      'https://tidal.com',
      'https://listen.tidal.com',
      publicOrigin,
      'https://lunajam.sn0w13.de',
      'http://127.0.0.1:5173',
      'http://localhost:3000',
      'https://[::1]:8443',
      'HTTPS://Jam.Sn0w13.DE',
    ]) {
      expect(srv.hub.isAllowedOrigin(origin), origin).toBe(true)
    }
    for (const origin of [
      'https://evil.example',
      'null',
      '',
      'https://tidal.com.evil.example',
      'https://eviltidal.com',
      'http://tidal.com',
      'https://jam.sn0w13.de.evil.example',
      'http://127.0.0.1.evil.example',
      'file://',
      'chrome-extension://abc',
      'wss://jam.sn0w13.de',
    ]) {
      expect(srv.hub.isAllowedOrigin(origin), origin).toBe(false)
    }

    for (const origin of ['https://tidal.com', 'https://listen.tidal.com', publicOrigin, 'http://127.0.0.1:5173']) {
      const peer = await connectPeer(srv.port, { Origin: origin })
      cleanups.push(() => peer.close())
      await cidOf(peer)
    }
    const headerless = await connectPeer(srv.port)
    cleanups.push(() => headerless.close())
    await cidOf(headerless)
    await expect(connectPeer(srv.port, { Origin: 'https://evil.example' })).rejects.toThrow('403')
    await expect(connectPeer(srv.port, { Origin: 'null' })).rejects.toThrow('403')

    const spotifyUrl = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'
    const allowed = await postResolve(srv, spotifyUrl, { origin: publicOrigin })
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('access-control-allow-origin')).toBe(publicOrigin)
    expect(allowed.headers.get('vary')).toBe('Origin')
    const allowedTrack = ((await allowed.json()) as { track: CanonicalTrackInput }).track

    const foreign = await postResolve(srv, spotifyUrl, { origin: 'https://evil.example' })
    expect(foreign.status).toBe(200)
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()
    expect(foreign.headers.get('vary')).toBe('Origin')
    const foreignTrack = ((await foreign.json()) as { track: CanonicalTrackInput }).track
    expect(foreignTrack.title).toBe(allowedTrack.title)
    expect(foreignTrack.ids).toEqual(allowedTrack.ids)
    expect(foreignTrack.isrc).toBe(allowedTrack.isrc)

    const preflight = await fetch(resolveUrl(srv), {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull()

    const { host, code } = await openRoom(srv)
    const summary = await fetch(`http://127.0.0.1:${srv.port}/api/rooms/${code}`, {
      headers: { origin: 'https://listen.tidal.com' },
    })
    expect(summary.status).toBe(200)
    expect(summary.headers.get('access-control-allow-origin')).toBe('https://listen.tidal.com')
    const foreignSummary = await fetch(`http://127.0.0.1:${srv.port}/api/rooms/${code}`, {
      headers: { origin: 'http://evil.example' },
    })
    expect(foreignSummary.status).toBe(200)
    expect(foreignSummary.headers.get('access-control-allow-origin')).toBeNull()
    expect(foreignSummary.headers.get('vary')).toBe('Origin')
    await settle(host)
  })

  it('adds origins from JAM_ALLOWED_ORIGINS and can disable the check with *', async () => {
    const previous = process.env.JAM_ALLOWED_ORIGINS
    const previousUrl = process.env.JAM_PUBLIC_URL
    try {
      process.env.JAM_ALLOWED_ORIGINS = ' https://Studio.Example.com/ , other.example'
      expect(loadConfig().allowedOrigins).toEqual(new Set(['https://studio.example.com', 'https://other.example']))
      process.env.JAM_PUBLIC_URL = 'jam.example.com/'
      expect(loadConfig().publicUrl).toBe('https://jam.example.com')

      const srv = await bootRelay()
      const extra = await connectPeer(srv.port, { Origin: 'https://studio.example.com' })
      cleanups.push(() => extra.close())
      await cidOf(extra)
      expect(srv.hub.isAllowedOrigin('https://other.example')).toBe(true)
      expect(srv.hub.isAllowedOrigin('https://tidal.com')).toBe(true)
      await expect(connectPeer(srv.port, { Origin: 'https://evil.example' })).rejects.toThrow('403')

      process.env.JAM_ALLOWED_ORIGINS = '*'
      const open = await bootRelay()
      const anyone = await connectPeer(open.port, { Origin: 'https://evil.example' })
      cleanups.push(() => anyone.close())
      await cidOf(anyone)
      expect(open.hub.isAllowedOrigin('null')).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.JAM_ALLOWED_ORIGINS
      else process.env.JAM_ALLOWED_ORIGINS = previous
      if (previousUrl === undefined) delete process.env.JAM_PUBLIC_URL
      else process.env.JAM_PUBLIC_URL = previousUrl
    }
  })

  it('resolves TIDAL and Apple Music links without an Odesli key', async () => {
    const api = apiMock((url) => {
      if (url === 'https://tidal.com/smart-links/track-77654321') {
        return {
          links: [{ storeId: 'spotify', status: 'ACTIVE', url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' }],
        }
      }
      if (url === 'https://itunes.apple.com/lookup?id=1440858897') {
        return {
          results: [{ wrapperType: 'track', trackId: 1440858897, trackName: 'Weights', artistName: 'Dustin Tebbetts' }],
        }
      }
      if (url.startsWith('https://open.spotify.com/oembed')) {
        return { title: 'Daft Punk - Harder Better Faster Stronger' }
      }
      if (url.startsWith('https://api.deezer.com/search')) {
        return {
          data: [
            {
              id: 3135556,
              title: 'Harder, Better, Faster, Stronger',
              duration: 224,
              isrc: 'GBDUW0000059',
              artist: { name: 'Daft Punk' },
            },
            {
              id: 9,
              title: 'Weights',
              duration: 200,
              isrc: 'USDWA1240501',
              artist: { name: 'Dustin Tebbetts' },
            },
          ],
        }
      }
    })
    const srv = await bootRelay({}, api.fetchFn)

    const tidal = await postResolve(srv, 'https://tidal.com/browse/track/77654321')
    expect(tidal.status).toBe(200)
    expect(((await tidal.json()) as { track: CanonicalTrackInput }).track).toMatchObject({
      title: 'Harder Better Faster Stronger',
      artist: 'Daft Punk',
      isrc: 'GBDUW0000059',
      ids: { tidal: '77654321', spotify: '4cOdK2wGLETKBW3PvgPWqT', deezer: '3135556' },
    })

    const apple = await postResolve(srv, 'https://music.apple.com/us/song/weights/1440858897')
    expect(apple.status).toBe(200)
    expect(((await apple.json()) as { track: CanonicalTrackInput }).track).toMatchObject({
      title: 'Weights',
      artist: 'Dustin Tebbetts',
      isrc: 'USDWA1240501',
      ids: { appleMusic: '1440858897', deezer: '9' },
    })

    const missing = await postResolve(srv, 'https://tidal.com/browse/track/12345678')
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'track_not_found' })
    expect(api.calls.some((url) => url.startsWith('https://api.song.link/'))).toBe(false)
  })

  it('prunes the track store once at startup and at most once a day afterwards', async () => {
    vi.useFakeTimers()
    try {
      const store = new TrackStore(':memory:')
      const pruneSpy = vi.spyOn(store, 'prune')
      const hub = new JamHub(
        { ...loadConfig(), port: 0, host: '127.0.0.1', dbPath: ':memory:', webDistDir: undefined },
        store,
        new TrackResolver(store),
      )
      expect(pruneSpy).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30_000)
      expect(pruneSpy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(86_400_000)
      expect(pruneSpy).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(43_200_000)
      expect(pruneSpy).toHaveBeenCalledTimes(2)

      await hub.close()
      store.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets guests enrich only missing fields and refuses guests without add permission', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv)
    const { guest, cid } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)

    guest.send({
      v: 3,
      t: 'track.enrich',
      patch: { uid: 'u_1', isrc: 'USRC17607839', ids: { spotify: 'sp_new', tidal: 'tidal_evil' }, mediaOffsetMs: 1500 },
    })
    const enriched = await host.next((m) => m.t === 'track.updated')
    if (enriched.t !== 'track.updated') throw new Error('expected track.updated')
    expect(enriched.track).toMatchObject({
      uid: 'u_1',
      isrc: 'USRC17607839',
      ids: { tidal: '998877', spotify: 'sp_new' },
    })
    expect(enriched.track.mediaOffsetMs).toBeUndefined()
    await settle(host, guest)

    host.send({ v: 3, t: 'track.enrich', patch: { uid: 'u_1', mediaOffsetMs: 700, ids: { spotify: 'sp_evil' } } })
    const hostEnriched = await host.next((m) => m.t === 'track.updated')
    if (hostEnriched.t !== 'track.updated') throw new Error('expected track.updated')
    expect(hostEnriched.track.mediaOffsetMs).toBe(700)
    expect(hostEnriched.track.ids.spotify).toBe('sp_new')
    await settle(host, guest)

    guest.send({ v: 3, t: 'track.enrich', patch: { uid: 'u_1', isrc: 'USRC17607839', ids: { spotify: 'sp_new' } } })
    host.send({ v: 3, t: 'track.enrich', patch: { uid: 'u_1', mediaOffsetMs: 700 } })
    await expectQuiet(host, guest)

    host.send({ v: 3, t: 'room.memberPermission', targetCid: cid, canAddTracks: false })
    await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.canAddTracks === false,
    )
    await settle(host, guest)
    const before = roomSnapshot(srv.hub, code)

    guest.send({ v: 3, t: 'track.enrich', patch: { uid: 'u_1', ids: { deezer: 'dz_1' }, mediaOffsetMs: 9999 } })
    expect(await guest.next((m) => m.t === 'error')).toEqual({
      v: 3,
      t: 'error',
      code: 'forbidden',
      message: 'Host disabled editing tracks',
    })
    await expectQuiet(host)
    expect(roomSnapshot(srv.hub, code)).toEqual(before)

    host.send({ v: 3, t: 'room.memberPermission', targetCid: cid, canAddTracks: true })
    await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.canAddTracks === true,
    )
    host.send({ v: 3, t: 'room.permissions', allowGuestAdd: false })
    await guest.next((m) => m.t === 'room.state' && m.state.allowGuestAdd === false)
    await settle(host, guest)
    const locked = roomSnapshot(srv.hub, code)

    guest.send({
      v: 3,
      t: 'track.enrich',
      patch: { uid: 'u_1', ids: { deezer: 'dz_2' }, coverUrl: 'https://i.scdn.co/image/cover' },
    })
    expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    await expectQuiet(host)
    expect(roomSnapshot(srv.hub, code)).toEqual(locked)
  })

  it('drops the sync readings of a listener who switches to speaker mode', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv)
    const { guest, cid } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)
    const readings = (who: string) =>
      roomSnapshot(srv.hub, code).participants
        .find(([id]) => id === who)?.[1]
        .telemetry

    guest.send({ v: 3, t: 'room.mode', audioMode: 'synced', syncProfile: 'passive' })
    await host.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.audioMode === 'synced',
    )
    guest.send({
      v: 3,
      t: 'peer.telemetry',
      telemetry: { driftMs: 12, rttMs: 40, skewPpm: 0, outputLatencyMs: 0, buffering: false, adIsolated: false, updatedAtMs: Date.now() },
    })
    await host.next((m) => m.t === 'peer.telemetry.broadcast' && m.cid === cid)
    expect(readings(cid)).toMatchObject({ driftMs: 12, rttMs: 40 })

    guest.send({ v: 3, t: 'room.mode', audioMode: 'speaker' })
    const speaker = await host.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.audioMode === 'speaker',
    )
    if (speaker.t !== 'room.state') throw new Error('expected room.state')
    expect(speaker.state.participants.find((p) => p.cid === cid)?.telemetry).toBeUndefined()
    expect(readings(cid)).toBeUndefined()
  })

  it('answers an oversized HTTP body with 400 instead of dropping the connection', async () => {
    const srv = await bootRelay({}, apiMock(() => undefined).fetchFn)
    const res = await postResolve(srv, 'x'.repeat(9_000))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_query' })
    expect((await postResolve(srv, 'Daft Punk')).status).toBe(404)
  })

  it('refuses a new room instead of handing out a code that is already taken', async () => {
    const srv = await bootRelay()
    const first = await openRoom(srv)
    const taken = Buffer.from([...first.code].map((ch) => ROOM_CODE_ALPHABET.indexOf(ch)))
    const real = crypto.randomBytes.bind(crypto)
    const unlucky = vi
      .spyOn(crypto, 'randomBytes')
      .mockImplementation(((size: number) =>
        size === ROOM_CODE_LENGTH ? Buffer.from(taken) : real(size)) as typeof crypto.randomBytes)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const second = await connectPeer(srv.port)
      cleanups.push(() => second.close())
      await second.next((m) => m.t === 'welcome')
      second.send({
        v: 3,
        t: 'room.create',
        profile: { cid: '', name: 'Rae', avatarUrl: null, platform: 'web' },
        syncProfile: 'passive',
        allowGuestControl: false,
        allowGuestAdd: true,
        queue: [track],
        currentIndex: 0,
        anchor: idleAnchor(),
      })

      expect(await second.next((m) => m.t === 'error')).toMatchObject({ code: 'internal_error' })
      expect(errors).toHaveBeenCalledWith(
        'Unhandled error while handling relay message',
        expect.objectContaining({ message: 'No free room code found' }),
      )
      expect(hubInternals(srv.hub).rooms.rooms.size).toBe(1)
      expect(roomSnapshot(srv.hub, first.code).hostCid).toBe(first.hostCid)
    } finally {
      unlucky.mockRestore()
      errors.mockRestore()
    }
  })

  it('takes a returning host out of the room it was listening in', async () => {
    const srv = await bootRelay()
    const other = await openRoom(srv)
    const mine = await openRoom(srv)
    const { guest } = await joinAsGuest(srv, mine.code, 'Mia')
    const cids = (code: string) => roomSnapshot(srv.hub, code).participants.map(([cid]) => cid)
    const me = { cid: '', name: 'Snowie', avatarUrl: null, platform: 'tidal' }

    mine.host.send({ v: 3, t: 'room.leave' })
    await guest.next((m) => m.t === 'room.state' && m.state.participants.length === 1)
    mine.host.send({
      v: 3,
      t: 'room.join',
      code: other.code,
      profile: me,
      syncProfile: 'passive',
      audioMode: 'speaker',
    })
    const listening = await mine.host.next((m) => m.t === 'room.joined')
    if (listening.t !== 'room.joined') throw new Error('expected room.joined')
    expect(listening.role).toBe('guest')
    expect(cids(other.code)).toEqual(expect.arrayContaining([other.hostCid, mine.hostCid]))

    mine.host.send({
      v: 3,
      t: 'room.join',
      code: mine.code,
      profile: me,
      syncProfile: 'pi-rate',
      audioMode: 'synced',
    })
    const back = await mine.host.next((m) => m.t === 'room.joined')
    if (back.t !== 'room.joined') throw new Error('expected room.joined')
    expect(back.role).toBe('host')
    expect(cids(mine.code)).toEqual(expect.arrayContaining([mine.hostCid]))
    expect(cids(other.code)).not.toContain(mine.hostCid)
    expect(
      (await other.host.next((m) => m.t === 'room.state' && !m.state.participants.some((p) => p.cid === mine.hostCid)))
        .t,
    ).toBe('room.state')
  })

  it('bans the removed device without locking other devices on the same network address', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv)
    const home = '203.0.113.7'
    const cidNamed = (name: string) =>
      roomSnapshot(srv.hub, code).participants.find(([, p]) => (p as { name: string }).name === name)![0]
    const refusal = (peer: TestPeer) => peer.next((m) => m.t === 'error')

    const troll = await enterAs(srv, code, { ip: home, name: 'Troll', peerId: 'peer_troll_0001' })
    const roommate = await enterAs(srv, code, { ip: home, name: 'Roomie', peerId: 'peer_roomie_01' })
    expect((await troll.next((m) => m.t === 'room.joined')).t).toBe('room.joined')
    expect((await roommate.next((m) => m.t === 'room.joined')).t).toBe('room.joined')
    host.send({ v: 3, t: 'room.kick', targetCid: cidNamed('Troll') })
    expect(await troll.next((m) => m.t === 'room.ended')).toMatchObject({ reason: 'banned' })
    expect(roomSnapshot(srv.hub, code).bannedPeers).toEqual(['peer_troll_0001'])

    const sameDevice = await enterAs(srv, code, { ip: '198.51.100.9', name: 'Troll', peerId: 'peer_troll_0001' })
    expect(await refusal(sameDevice)).toMatchObject({ code: 'room_banned' })
    const wipedDevice = await enterAs(srv, code, { ip: home, name: 'Troll', peerId: 'peer_troll_0002' })
    expect(await refusal(wipedDevice)).toMatchObject({
      code: 'room_banned',
      message: 'This network address was removed from this session',
    })
    const oldClient = await enterAs(srv, code, { ip: home, name: 'Troll' })
    expect(await refusal(oldClient)).toMatchObject({ code: 'room_banned' })

    await roommate.close()
    const back = await enterAs(srv, code, { ip: home, name: 'Roomie', peerId: 'peer_roomie_01' })
    const rejoined = await back.next((m) => m.t === 'room.joined')
    expect(rejoined.t).toBe('room.joined')
    expect((rejoined.t === 'room.joined' && rejoined.state.participants) || []).toContainEqual(
      expect.objectContaining({ name: 'Roomie' }),
    )
  })

  it('brings rooms back after a restart with their queue, bans and host token', async () => {
    const dbPath = path.join(os.tmpdir(), `lj-rooms-${process.pid}-${Date.now()}.sqlite`)
    const wipe = () => {
      fs.rmSync(dbPath, { force: true })
      fs.rmSync(`${dbPath}-wal`, { force: true })
      fs.rmSync(`${dbPath}-shm`, { force: true })
    }
    const me = { cid: '', name: 'Snowie', avatarUrl: null, platform: 'tidal' }
    try {
      wipe()
      const first = await bootRelay({ dbPath, hostGraceMs: 4000 })
      cleanups.pop()
      const { host, code, hostToken } = await openRoom(first)
      const mia = await enterAs(first, code, { ip: '198.51.100.20', name: 'Mia', peerId: 'peer_mia_000001' })
      const bad = await enterAs(first, code, { ip: '198.51.100.21', name: 'Bad', peerId: 'peer_bad_000001' })
      expect((await mia.next((m) => m.t === 'room.joined')).t).toBe('room.joined')
      const badJoined = await bad.next((m) => m.t === 'room.joined')
      const badCid = badJoined.t === 'room.joined' ? badJoined.state.participants.find((p) => p.name === 'Bad')!.cid : ''
      host.send({ v: 3, t: 'queue.add', insert: 'last', tracks: [{ ...track, uid: 'u_2', title: 'Second' }] })
      await mia.next((m) => m.t === 'queue.patch')
      host.send({ v: 3, t: 'queue.select', index: 1 })
      await mia.next((m) => m.t === 'queue.patch' && m.op.kind === 'select')
      host.send({ v: 3, t: 'room.permissions', allowGuestAdd: false })
      await mia.next((m) => m.t === 'room.state' && m.state.allowGuestAdd === false)
      host.send({
        v: 3,
        t: 'anchor.update',
        anchor: { epochSeq: 3, trackUid: 'u_2', playing: true, anchorPosMs: 4242, anchorServerMs: Date.now() },
      })
      await mia.next((m) => m.t === 'anchor.broadcast')
      host.send({ v: 3, t: 'room.kick', targetCid: badCid })
      expect(await bad.next((m) => m.t === 'room.ended')).toMatchObject({ reason: 'banned' })
      await first.close()

      const second = await bootRelay({ dbPath, hostGraceMs: 4000 })
      const before = roomSnapshot(second.hub, code)
      expect(before.participants).toHaveLength(0)
      expect(before.graceArmed).toBe(true)
      expect(before.queue.map((t) => (t as { uid: string }).uid)).toEqual(['u_1', 'u_2'])
      expect(before.currentIndex).toBe(1)
      expect(before.allowGuestAdd).toBe(false)
      expect(before.anchor).toMatchObject({ epochSeq: 3, trackUid: 'u_2', anchorPosMs: 4242, playing: true })
      expect(before.bannedIps).toEqual(['198.51.100.21'])
      expect(before.bannedPeers).toEqual(['peer_bad_000001'])
      expect(before.knownPeers).toEqual(['peer_mia_000001', 'peer_bad_000001'])

      const host2 = await connectPeer(second.port)
      cleanups.push(() => host2.close())
      await host2.next((m) => m.t === 'welcome')
      host2.send({
        v: 3,
        t: 'room.create',
        profile: me,
        syncProfile: 'pi-rate',
        allowGuestControl: false,
        queue: [],
        currentIndex: -1,
        anchor: idleAnchor(),
        code,
        hostToken,
      })
      const reattached = await host2.next((m) => m.t === 'room.joined')
      if (reattached.t !== 'room.joined') throw new Error('expected room.joined')
      expect(reattached.role).toBe('host')
      expect(reattached.hostToken).toBe(hostToken)
      expect(reattached.state.queue.map((t) => t.uid)).toEqual(['u_1', 'u_2'])
      expect(reattached.state.currentIndex).toBe(1)
      expect(reattached.state.allowGuestAdd).toBe(false)
      expect(roomSnapshot(second.hub, code).graceArmed).toBe(false)

      const mia2 = await enterAs(second, code, { ip: '198.51.100.20', name: 'Mia', peerId: 'peer_mia_000001' })
      const miaBack = await mia2.next((m) => m.t === 'room.joined')
      expect(miaBack.t === 'room.joined' && miaBack.state.queue.map((t) => t.uid)).toEqual(['u_1', 'u_2'])
      const bad2 = await enterAs(second, code, { ip: '203.0.113.5', name: 'Bad', peerId: 'peer_bad_000001' })
      expect(await bad2.next((m) => m.t === 'error')).toMatchObject({ code: 'room_banned' })
      const newcomer = await enterAs(second, code, { ip: '198.51.100.21', name: 'New', peerId: 'peer_new_0000001' })
      expect(await newcomer.next((m) => m.t === 'error')).toMatchObject({
        code: 'room_banned',
        message: 'This network address was removed from this session',
      })

      host2.send({ v: 3, t: 'room.end' })
      await mia2.next((m) => m.t === 'room.ended')
      await second.close()
      cleanups.pop()

      const third = await bootRelay({ dbPath, hostGraceMs: 4000 })
      expect(roomCount(third.hub)).toBe(0)
      const again = await connectPeer(third.port)
      cleanups.push(() => again.close())
      await again.next((m) => m.t === 'welcome')
      again.send({
        v: 3,
        t: 'room.create',
        profile: me,
        syncProfile: 'pi-rate',
        allowGuestControl: false,
        queue: [track],
        currentIndex: 0,
        anchor: idleAnchor(),
        code,
        hostToken,
      })
      const anew = await again.next((m) => m.t === 'room.joined')
      if (anew.t !== 'room.joined') throw new Error('expected room.joined')
      expect(anew.state.code).toBe(code)
      expect(anew.state.queue).toHaveLength(1)
    } finally {
      wipe()
    }
  })

  it('drops a restored room whose host does not return, and rows it cannot read', async () => {
    const dbPath = path.join(os.tmpdir(), `lj-rooms-${process.pid}-${Date.now()}-grace.sqlite`)
    const wipe = () => {
      fs.rmSync(dbPath, { force: true })
      fs.rmSync(`${dbPath}-wal`, { force: true })
      fs.rmSync(`${dbPath}-shm`, { force: true })
    }
    try {
      wipe()
      const first = await bootRelay({ dbPath, hostGraceMs: 150 })
      cleanups.pop()
      await openRoom(first)
      await first.close()

      const second = await bootRelay({ dbPath, hostGraceMs: 150 })
      expect(roomCount(second.hub)).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(roomCount(second.hub)).toBe(0)
      expect(second.store.loadRooms()).toEqual([])

      second.store.saveRoom('BROKEN1', '{not json')
      second.store.saveRoom('BROKEN2', JSON.stringify({ state: { code: 'BROKEN2' }, hostToken: 'short' }))
      await second.close()
      cleanups.pop()

      const third = await bootRelay({ dbPath, hostGraceMs: 150 })
      expect(roomCount(third.hub)).toBe(0)
      expect(third.store.loadRooms()).toEqual([])
    } finally {
      wipe()
    }
  })

  it('keeps the room alive when the host re-joins its own room on the same connection', async () => {
    const srv = await bootRelay()
    const { host, code, hostToken } = await openRoom(srv)
    const { guest } = await joinAsGuest(srv, code, 'Mia')
    const rejoin = (name: string) =>
      host.send({
        v: 3,
        t: 'room.join',
        code,
        profile: { cid: '', name, avatarUrl: null, platform: 'tidal' },
        syncProfile: 'pi-rate',
        audioMode: 'synced',
      })
    await settle(host, guest)

    host.send({ v: 3, t: 'room.leave' })
    await guest.next((m) => m.t === 'room.state' && m.state.participants.length === 1)
    expect(roomSnapshot(srv.hub, code).graceArmed).toBe(true)

    rejoin('Snowie')
    const rejoined = await host.next((m) => m.t === 'room.joined')
    if (rejoined.t !== 'room.joined') throw new Error('expected room.joined')
    expect(rejoined.role).toBe('host')
    expect(rejoined.hostToken).toBe(hostToken)
    expect(rejoined.state.participants.map((p) => `${p.role}:${p.name}`).sort()).toEqual([
      'guest:Mia',
      'host:Snowie',
    ])
    expect(roomSnapshot(srv.hub, code).graceArmed).toBe(false)
    expect(
      (await guest.next((m) => m.t === 'room.state' && m.state.participants.some((p) => p.role === 'host'))).t,
    ).toBe('room.state')

    await pause(650)
    expect(roomSnapshot(srv.hub, code)).toMatchObject({ graceArmed: false, queueRev: 1 })
    await expectQuiet(guest)

    host.send({
      v: 3,
      t: 'anchor.update',
      anchor: { epochSeq: 4, trackUid: 'u_1', playing: true, anchorPosMs: 0, anchorServerMs: Date.now() },
    })
    const anchor = await guest.next((m) => m.t === 'anchor.broadcast')
    expect(anchor.t === 'anchor.broadcast' && anchor.anchor.epochSeq).toBe(4)
    guest.send({
      v: 3,
      t: 'queue.add',
      insert: 'last',
      tracks: [{ uid: 'u_2', title: 'Driftline', artist: 'Monochrome', durationMs: 1000, ids: {} }],
    })
    const patch = await host.next((m) => m.t === 'queue.patch')
    expect(patch.t === 'queue.patch' && patch.op.kind).toBe('add')
    await settle(host, guest)

    const unchanged = roomSnapshot(srv.hub, code)
    rejoin('Snowie')
    await host.next((m) => m.t === 'room.joined')
    await expectQuiet(guest)
    expect(roomSnapshot(srv.hub, code)).toEqual(unchanged)

    rejoin('Snowie Jr')
    await host.next((m) => m.t === 'room.joined')
    const renamed = await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.some((p) => p.name === 'Snowie Jr'),
    )
    expect(renamed.t).toBe('room.state')

    await guest.close()
    await host.next((m) => m.t === 'room.state' && m.state.participants.length === 1)
    rejoin('Snowie Jr')
    await host.next((m) => m.t === 'room.joined')
    expect(hubInternals(srv.hub).rooms.roomCount()).toBe(1)

    const late = await joinAsGuest(srv, code, 'Late')
    expect(late.cid).not.toBe('')
    expect(
      (await host.next((m) => m.t === 'room.state' && m.state.participants.length === 2)).t,
    ).toBe('room.state')
  })

  it('never sweeps a standby while its owner is connected', async () => {
    const srv = await bootRelay()
    const owner = await connectPeer(srv.port)
    cleanups.push(() => owner.close())
    const ownerCid = await cidOf(owner)
    owner.send({
      v: 3,
      t: 'standby.open',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      track: null,
    })
    const ready = await owner.next((m) => m.t === 'standby.ready')
    if (ready.t !== 'standby.ready') throw new Error('expected standby.ready')
    const manager = hubInternals(srv.hub).rooms
    const beyondTtl = Date.now() + 365 * 86_400_000

    manager.sweepExpired(beyondTtl)
    expect(manager.resolveSummary(ready.standbyId, false)).toMatchObject({
      kind: 'standby',
      code: ready.code,
    })
    expect(srv.hub.isConnected(ownerCid)).toBe(true)

    await owner.close()
    expect(srv.hub.isConnected(ownerCid)).toBe(false)
    manager.sweepExpired(beyondTtl)
    expect(manager.resolveSummary(ready.standbyId, false)).toBeNull()
    expect(manager.resolveSummary(ready.code, false)).toBeNull()
  })

  it('sweeps an expired standby once the hub reports its owner disconnected', () => {
    let connected = true
    const sent: ServerMsg[] = []
    const store = new TrackStore(':memory:')
    const manager = new RoomManager(
      { ...loadConfig(), port: 0, host: '127.0.0.1', dbPath: ':memory:', webDistDir: undefined },
      store,
      {
        send: (_cid, msg) => sent.push(msg),
        broadcast: () => {},
        peerIp: () => undefined,
        isConnected: () => connected,
      },
    )
    manager.handleMessage('c_owner', {
      v: 3,
      t: 'standby.open',
      profile: { cid: '', name: 'Snowie', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      track: null,
    })
    const ready = sent[0]
    if (!ready || ready.t !== 'standby.ready') throw new Error('expected standby.ready')
    const beyondTtl = Date.now() + 10 * 86_400_000

    manager.sweepExpired(beyondTtl)
    expect(manager.resolveSummary(ready.code, false)).toMatchObject({ kind: 'standby' })

    connected = false
    manager.sweepExpired(beyondTtl)
    expect(manager.resolveSummary(ready.code, false)).toBeNull()
    store.close()
  })

  it('ignores host-only actions from a guest and leaves the room untouched', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv, { allowGuestControl: false, allowGuestAdd: true })
    const mia = await joinAsGuest(srv, code, 'Mia')
    const zoe = await joinAsGuest(srv, code, 'Zoe')
    await settle(host, mia.guest, zoe.guest)
    const before = roomSnapshot(srv.hub, code)

    const silent: ClientMsg[] = [
      { v: 3, t: 'room.end' },
      { v: 3, t: 'room.kick', targetCid: zoe.cid },
      { v: 3, t: 'room.kickAll' },
      { v: 3, t: 'room.permissions', allowGuestControl: true, allowGuestAdd: false },
      { v: 3, t: 'room.memberPermission', targetCid: mia.cid, canAddTracks: false },
      {
        v: 3,
        t: 'anchor.update',
        anchor: { epochSeq: 77, trackUid: 'u_1', playing: true, anchorPosMs: 0, anchorServerMs: 1 },
      },
    ]
    for (const msg of silent) {
      mia.guest.send(msg)
      await expectQuiet(mia.guest)
    }
    await expectQuiet(host, zoe.guest)
    expect(roomSnapshot(srv.hub, code)).toEqual(before)

    const refused: ClientMsg[] = [
      { v: 3, t: 'queue.clear' },
      { v: 3, t: 'queue.replace', queue: [], currentIndex: -1 },
      { v: 3, t: 'queue.select', index: 0 },
      { v: 3, t: 'playback.control', action: 'play' },
    ]
    for (const msg of refused) {
      mia.guest.send(msg)
      expect(await mia.guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
      await expectQuiet(host, zoe.guest)
    }
    expect(roomSnapshot(srv.hub, code)).toEqual(before)
    expect(hubInternals(srv.hub).rooms.roomCount()).toBe(1)

    await expectQuiet(mia.guest)
  })

  it('gates guest queue edits on both the room flag and the member flag', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv, { allowGuestAdd: true })
    const { guest, cid } = await joinAsGuest(srv, code, 'Mia')
    const edit: ClientMsg[] = [
      {
        v: 3,
        t: 'queue.add',
        insert: 'last',
        tracks: [{ uid: 'u_2', title: 'Driftline', artist: 'Monochrome', durationMs: 1000, ids: {} }],
      },
      { v: 3, t: 'queue.remove', uid: 'u_1' },
      { v: 3, t: 'queue.move', fromIndex: 0, toIndex: 0 },
    ]

    guest.send(edit[0]!)
    const added = await host.next((m) => m.t === 'queue.patch')
    expect(added.t === 'queue.patch' && added.op.kind).toBe('add')
    await settle(host, guest)

    host.send({ v: 3, t: 'room.memberPermission', targetCid: cid, canAddTracks: false })
    await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.canAddTracks === false,
    )
    await settle(host, guest)
    const memberLocked = roomSnapshot(srv.hub, code)
    for (const msg of edit) {
      guest.send(msg)
      expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    }
    await expectQuiet(host)
    expect(roomSnapshot(srv.hub, code)).toEqual(memberLocked)

    host.send({ v: 3, t: 'room.memberPermission', targetCid: cid, canAddTracks: true })
    await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.canAddTracks === true,
    )
    host.send({ v: 3, t: 'room.permissions', allowGuestAdd: false })
    await guest.next((m) => m.t === 'room.state' && m.state.allowGuestAdd === false)
    await settle(host, guest)
    const roomLocked = roomSnapshot(srv.hub, code)
    for (const msg of edit) {
      guest.send(msg)
      expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    }
    await expectQuiet(host)
    expect(roomSnapshot(srv.hub, code)).toEqual(roomLocked)

    host.send(edit[0]!)
    const hostAdded = await guest.next((m) => m.t === 'queue.patch')
    expect(hostAdded.t === 'queue.patch' && hostAdded.op.kind).toBe('add')
  })

  it('lets guests select tracks and control playback only when allowGuestControl is on', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv, { allowGuestControl: false })
    const { guest, cid } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)
    const before = roomSnapshot(srv.hub, code)

    guest.send({ v: 3, t: 'playback.control', action: 'play' })
    expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    guest.send({ v: 3, t: 'queue.select', index: 0 })
    expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    await expectQuiet(host)
    expect(roomSnapshot(srv.hub, code)).toEqual(before)

    host.send({ v: 3, t: 'room.permissions', allowGuestControl: true })
    await guest.next((m) => m.t === 'room.state' && m.state.allowGuestControl === true)
    host.send({ v: 3, t: 'room.memberPermission', targetCid: cid, canAddTracks: false })
    await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.find((p) => p.cid === cid)?.canAddTracks === false,
    )
    await settle(host, guest)

    guest.send({ v: 3, t: 'playback.control', action: 'seek', posMs: 30_000 })
    const command = await host.next((m) => m.t === 'command.execute')
    expect(command).toEqual({ v: 3, t: 'command.execute', action: 'seek', posMs: 30_000, fromCid: cid })
    guest.send({ v: 3, t: 'queue.select', index: 0 })
    const selected = await host.next((m) => m.t === 'queue.patch')
    expect(selected.t === 'queue.patch' && selected.op.kind).toBe('select')

    guest.send({
      v: 3,
      t: 'queue.add',
      insert: 'last',
      tracks: [{ uid: 'u_2', title: 'Driftline', artist: 'Monochrome', durationMs: 1000, ids: {} }],
    })
    expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    guest.send({ v: 3, t: 'queue.clear' })
    expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'forbidden' })
    guest.send({ v: 3, t: 'room.end' })
    await expectQuiet(guest)
    await expectQuiet(host)
    expect(hubInternals(srv.hub).rooms.roomCount()).toBe(1)
  })

  it('re-attaches the host only with the right host token and cancels the grace timer', async () => {
    const srv = await bootRelay()
    const { host, code, hostToken } = await openRoom(srv)
    const { guest } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)
    const before = roomSnapshot(srv.hub, code)
    const createWith = (token: string, name: string): ClientMsg => ({
      v: 3,
      t: 'room.create',
      profile: { cid: '', name, avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      allowGuestControl: true,
      queue: [],
      currentIndex: -1,
      anchor: idleAnchor(),
      code,
      hostToken: token,
    })

    const impostor = await connectPeer(srv.port)
    cleanups.push(() => impostor.close())
    await cidOf(impostor)
    impostor.send(createWith('wrong-token', 'Impostor'))
    const hijack = await impostor.next((m) => m.t === 'room.joined')
    if (hijack.t !== 'room.joined') throw new Error('expected room.joined')
    expect(hijack.state.code).not.toBe(code)
    expect(hijack.state.participants.map((p) => p.name)).toEqual(['Impostor'])
    await expectQuiet(host, guest)
    expect(roomSnapshot(srv.hub, code)).toEqual(before)
    expect(hubInternals(srv.hub).rooms.roomCount()).toBe(2)

    await host.close()
    await guest.next((m) => m.t === 'room.state' && m.state.participants.length === 1)
    expect(roomSnapshot(srv.hub, code).graceArmed).toBe(true)

    const returning = await connectPeer(srv.port)
    cleanups.push(() => returning.close())
    await cidOf(returning)
    returning.send(createWith(hostToken ?? '', 'Snowie'))
    const reattached = await returning.next((m) => m.t === 'room.joined')
    if (reattached.t !== 'room.joined') throw new Error('expected room.joined')
    expect(reattached.role).toBe('host')
    expect(reattached.state.code).toBe(code)
    expect(reattached.state.hostCid).not.toBe(before.hostCid)
    expect(reattached.hostToken).toBe(hostToken)
    expect(
      (await guest.next((m) => m.t === 'room.state' && m.state.participants.some((p) => p.role === 'host'))).t,
    ).toBe('room.state')
    expect(roomSnapshot(srv.hub, code).graceArmed).toBe(false)

    await pause(650)
    expect(roomSnapshot(srv.hub, code).hostCid).toBe(reattached.state.hostCid)
    await expectQuiet(guest)

    guest.send({
      v: 3,
      t: 'queue.add',
      insert: 'last',
      tracks: [{ uid: 'u_2', title: 'Driftline', artist: 'Monochrome', durationMs: 1000, ids: {} }],
    })
    const patch = await returning.next((m) => m.t === 'queue.patch')
    expect(patch.t === 'queue.patch' && patch.op.kind).toBe('add')
  })

  it('charges the message budget by payload size and by room-state fan-out', async () => {
    expect(rebroadcastExtra('room.join', 120)).toBe(24)
    expect(rebroadcastExtra('room.mode', 120)).toBe(24)
    expect(rebroadcastExtra('profile.update', 120)).toBe(24)
    expect(rebroadcastExtra('anchor.update', 120)).toBe(0)
    expect(rebroadcastExtra('queue.replace', 120)).toBe(0)
    expect(rebroadcastExtra(undefined, 120)).toBe(0)

    const srv = await bootRelay({ rateLimitPerSec: 6 })
    const bulky = await connectPeer(srv.port)
    const small = await connectPeer(srv.port)
    cleanups.push(() => bulky.close(), () => small.close())
    await cidOf(bulky)
    await cidOf(small)
    const ping = (peer: TestPeer, seq: number) => peer.send({ v: 3, t: 'clock.ping', seq, t0: 0 })

    bulky.ws.send('x'.repeat(2 * 8192))
    for (let i = 0; i < 3; i++) {
      ping(bulky, 900_000 + i)
      expect((await bulky.next((m) => m.t === 'clock.pong')).t).toBe('clock.pong')
    }
    ping(bulky, 900_003)
    expect(await bulky.next((m) => m.t === 'error')).toMatchObject({ code: 'rate_limited' })

    for (let i = 0; i < 6; i++) {
      ping(small, 910_000 + i)
      expect((await small.next((m) => m.t === 'clock.pong')).t).toBe('clock.pong')
    }
    ping(small, 910_006)
    expect(await small.next((m) => m.t === 'error')).toMatchObject({ code: 'rate_limited' })

    const { host, code } = await openRoom(srv)
    const { guest } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)

    guest.send({ v: 3, t: 'room.mode', audioMode: 'synced', syncProfile: 'passive' })
    await host.next((m) => m.t === 'room.state')
    ping(guest, 920_001)
    expect(await guest.next((m) => m.t === 'error')).toMatchObject({ code: 'rate_limited' })

    ping(host, 930_001)
    expect((await host.next((m) => m.t === 'clock.pong')).t).toBe('clock.pong')
  })

  it('removes a connection from the room it came from when it becomes a host elsewhere', async () => {
    const srv = await bootRelay()
    const first = await openRoom(srv)
    const mia = await joinAsGuest(srv, first.code, 'Mia')
    const zoe = await joinAsGuest(srv, first.code, 'Zoe')
    const second = await openRoom(srv)
    await settle(first.host, mia.guest, zoe.guest, second.host)

    mia.guest.send({
      v: 3,
      t: 'room.create',
      profile: { cid: '', name: 'Mia', avatarUrl: null, platform: 'web' },
      syncProfile: 'passive',
      allowGuestControl: false,
      queue: [],
      currentIndex: -1,
      anchor: idleAnchor(),
      code: second.code,
      hostToken: second.hostToken,
    })
    const taken = await mia.guest.next((m) => m.t === 'room.joined')
    if (taken.t !== 'room.joined') throw new Error('expected room.joined')
    expect(taken.role).toBe('host')
    expect(taken.state.code).toBe(second.code)
    expect(
      (await first.host.next((m) => m.t === 'room.state' && m.state.participants.length === 2)).t,
    ).toBe('room.state')
    expect(roomSnapshot(srv.hub, first.code).participants).toHaveLength(2)

    const rejoin = (code: string) =>
      first.host.send({
        v: 3,
        t: 'room.join',
        code,
        profile: snowie,
        syncProfile: 'pi-rate',
        audioMode: 'synced',
      })
    rejoin(second.code)
    expect((await first.host.next((m) => m.t === 'room.joined')).role).toBe('guest')
    expect(
      (await mia.guest.next((m) => m.t === 'room.state' && m.state.participants.length === 2)).t,
    ).toBe('room.state')

    rejoin(first.code)
    const back = await first.host.next((m) => m.t === 'room.joined')
    if (back.t !== 'room.joined') throw new Error('expected room.joined')
    expect(back.role).toBe('host')
    expect(
      (await mia.guest.next((m) => m.t === 'room.state' && m.state.participants.length === 1)).t,
    ).toBe('room.state')
    expect(roomSnapshot(srv.hub, second.code).participants).toHaveLength(1)
    expect(roomSnapshot(srv.hub, first.code).participants).toHaveLength(2)
    expect(roomSnapshot(srv.hub, first.code).graceArmed).toBe(false)
  })

  it('gives a host who was alone the same room code back when the token is right', async () => {
    const srv = await bootRelay()
    const { host, code, hostToken } = await openRoom(srv)
    const createWith = (hostToken: string): ClientMsg => ({
      v: 3,
      t: 'room.create',
      profile: snowie,
      syncProfile: 'pi-rate',
      allowGuestControl: false,
      queue: [track],
      currentIndex: 0,
      anchor: idleAnchor(),
      code,
      hostToken,
    })

    await host.close()
    await pause(50)
    expect(hubInternals(srv.hub).rooms.roomCount()).toBe(0)

    const stranger = await connectPeer(srv.port)
    cleanups.push(() => stranger.close())
    await cidOf(stranger)
    stranger.send(createWith('made-up-token'))
    const elsewhere = await stranger.next((m) => m.t === 'room.joined')
    if (elsewhere.t !== 'room.joined') throw new Error('expected room.joined')
    expect(elsewhere.state.code).not.toBe(code)

    const returning = await connectPeer(srv.port)
    cleanups.push(() => returning.close())
    await cidOf(returning)
    returning.send(createWith(hostToken ?? ''))
    const back = await returning.next((m) => m.t === 'room.joined')
    if (back.t !== 'room.joined') throw new Error('expected room.joined')
    expect(back.state.code).toBe(code)
    expect(back.hostToken).toBe(hostToken)

    const guest = await joinAsGuest(srv, code, 'Mia')
    expect(guest.cid).not.toBe('')
  })

  it('keeps who added each track when the host replaces the queue', async () => {
    const srv = await bootRelay()
    const { host, code, hostCid } = await openRoom(srv)
    const { guest, cid } = await joinAsGuest(srv, code, 'Mia')
    const driftline = { uid: 'u_2', title: 'Driftline', artist: 'Monochrome', durationMs: 1000, ids: {} }
    guest.send({ v: 3, t: 'queue.add', insert: 'last', tracks: [driftline] })
    await host.next((m) => m.t === 'queue.patch')
    host.send({ v: 3, t: 'profile.update', profileUrl: 'https://tidal.com/@snowie' })
    await guest.next(
      (m) => m.t === 'room.state' && m.state.participants.some((p) => p.profileUrl === 'https://tidal.com/@snowie'),
    )
    await settle(host, guest)

    host.send({ v: 3, t: 'queue.replace', queue: [track, driftline], currentIndex: 0 })
    const patch = await guest.next((m) => m.t === 'queue.patch')
    if (patch.t !== 'queue.patch' || patch.op.kind !== 'replace') throw new Error('expected replace')

    expect(patch.op.queue.map((t) => [t.uid, t.addedBy.cid, t.addedBy.profileUrl])).toEqual([
      ['u_1', hostCid, 'https://tidal.com/@snowie'],
      ['u_2', cid, undefined],
    ])
  })

  it('keeps the current index right through every remove and move', () => {
    const sent: ServerMsg[] = []
    const store = new TrackStore(':memory:')
    const manager = new RoomManager(
      { ...loadConfig(), port: 0, host: '127.0.0.1', dbPath: ':memory:', webDistDir: undefined },
      store,
      {
        send: (_cid, msg) => sent.push(msg),
        broadcast: (_cids, msg) => sent.push(msg),
        peerIp: () => undefined,
        isConnected: () => true,
      },
    )
    const openWith = (queue: CanonicalTrackInput[]) =>
      manager.handleMessage('c_host', {
        v: 3,
        t: 'room.create',
        profile: snowie,
        syncProfile: 'pi-rate',
        allowGuestControl: false,
        queue,
        currentIndex: Math.min(1, queue.length - 1),
        anchor: idleAnchor(),
      })
    const currentIndexAfter = (queue: CanonicalTrackInput[], op: ClientMsg): number | undefined => {
      openWith(queue)
      sent.length = 0
      manager.handleMessage('c_host', op)
      const patch = sent[0]
      return patch?.t === 'queue.patch' ? patch.op.currentIndex : undefined
    }
    const four = ['a', 'b', 'c', 'd'].map((uid) => ({ ...track, uid }))
    const remove = (uid: string): ClientMsg => ({ v: 3, t: 'queue.remove', uid })
    const move = (fromIndex: number, toIndex: number): ClientMsg => ({ v: 3, t: 'queue.move', fromIndex, toIndex })

    expect(['a', 'b', 'c', 'd'].map((uid) => currentIndexAfter(four, remove(uid)))).toEqual([0, 1, 1, 1])
    expect(currentIndexAfter(four.slice(0, 1), remove('a'))).toBe(-1)
    expect(
      [
        [0, 2],
        [3, 0],
        [1, 3],
        [3, 2],
        [0, 1],
        [2, 3],
        [2, 0],
      ].map(([from, to]) => currentIndexAfter(four, move(from!, to!))),
    ).toEqual([0, 2, 3, 1, 0, 1, 2])
    store.close()
  })

  it('ends the room for the guests when the host does not return before the grace window closes', async () => {
    const srv = await bootRelay({ hostGraceMs: 150 })
    const { host, code } = await openRoom(srv)
    const { guest } = await joinAsGuest(srv, code, 'Mia')
    await settle(host, guest)

    await host.close()
    expect(
      (await guest.next((m) => m.t === 'room.state' && m.state.participants.length === 1)).t,
    ).toBe('room.state')
    expect(roomSnapshot(srv.hub, code).graceArmed).toBe(true)
    expect(await guest.next((m) => m.t === 'room.ended')).toEqual({ v: 3, t: 'room.ended', reason: 'host_left' })
    expect(hubInternals(srv.hub).rooms.roomCount()).toBe(0)
  })

  it('removes every guest when the host bans all', async () => {
    const srv = await bootRelay()
    const { host, code } = await openRoom(srv)
    const mia = await joinAsGuest(srv, code, 'Mia')
    const zoe = await joinAsGuest(srv, code, 'Zoe')
    await settle(host, mia.guest, zoe.guest)

    host.send({ v: 3, t: 'room.kickAll' })
    expect(await mia.guest.next((m) => m.t === 'room.ended')).toEqual({ v: 3, t: 'room.ended', reason: 'kicked_all' })
    expect(await zoe.guest.next((m) => m.t === 'room.ended')).toEqual({ v: 3, t: 'room.ended', reason: 'kicked_all' })
    expect(
      (await host.next((m) => m.t === 'room.state' && m.state.participants.length === 1)).t,
    ).toBe('room.state')
    expect(hubInternals(srv.hub).rooms.hasSession(mia.cid)).toBe(false)
    expect(hubInternals(srv.hub).rooms.hasSession(zoe.cid)).toBe(false)
  })

  it('serves the web client from webDistDir and keeps paths outside it unreadable', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ej-web-'))
    cleanups.push(async () => fs.rmSync(webDistDir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(webDistDir, 'assets'))
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<html><body>LunaJam web client</body></html>')
    fs.writeFileSync(path.join(webDistDir, 'assets', 'app.js'), 'console.log(1)')
    const srv = await bootRelay({ webDistDir })
    const base = `http://127.0.0.1:${srv.port}`

    const index = await fetch(base)
    expect(index.status).toBe(200)
    expect(index.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(await index.text()).toContain('LunaJam web client')

    const asset = await fetch(`${base}/assets/app.js`)
    expect(asset.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    expect(await (await fetch(`${base}/join/K7M4P9Q2`)).text()).toContain('LunaJam web client')
    expect((await rawGet(srv.port, '/missing.js')).status).toBe(404)
    expect((await rawGet(srv.port, '/%2e%2e%2fpackage.json')).status).toBe(404)
  })

  it('never lets a room hold more listeners than the clients can decode', () => {
    const previous = process.env.JAM_MAX_PARTICIPANTS
    try {
      process.env.JAM_MAX_PARTICIPANTS = '70'
      expect(loadConfig().maxParticipants).toBe(64)
      process.env.JAM_MAX_PARTICIPANTS = '12'
      expect(loadConfig().maxParticipants).toBe(12)
    } finally {
      if (previous === undefined) delete process.env.JAM_MAX_PARTICIPANTS
      else process.env.JAM_MAX_PARTICIPANTS = previous
    }
  })
})
