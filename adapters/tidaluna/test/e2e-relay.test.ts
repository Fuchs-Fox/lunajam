import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { CanonicalTrackInput, ControlAction, PlaybackAnchor } from '@everything-jam/protocol'
import { startRelayServer, type RunningRelay } from '../../../apps/relay/src/main.js'
import { drainLoopbackJoins, startLoopback, stopLoopback } from '../plugins/lunajam/src/discord/loopback.native'
import { SessionClient, type WsLike } from '../plugins/lunajam/src/session/client'
import { resetLunaMock } from './helpers/lunaMock'

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((r) => setTimeout(r, 20))
  }
}

const seedTrack: CanonicalTrackInput = {
  uid: 'seed-0',
  title: 'Solaris',
  artist: 'Vesper',
  durationMs: 210000,
  isrc: 'USRC11112222',
  ids: { tidal: '550011' },
}

describe('adapters/tidaluna loopback & live relay e2e', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  beforeEach(() => {
    resetLunaMock()
  })

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
    await stopLoopback()
  })

  it('accepts jam.sn0w13.de loopback handoff and rejects untrusted origins', async () => {
    const port = await startLoopback([0], ['https://jam.sn0w13.de'])
    expect(port).not.toBeNull()

    const okRes = await fetch(`http://127.0.0.1:${port}/lunajam-join?code=ABCD-EFGH`, {
      method: 'POST',
      headers: {
        Origin: 'https://jam.sn0w13.de',
        'X-LunaJam-Join': '1',
      },
    })
    expect(okRes.status).toBe(200)
    const drained = await drainLoopbackJoins()
    expect(drained).toHaveLength(1)
    expect(drained[0]?.code).toBe('ABCD-EFGH')

    const badRes = await fetch(`http://127.0.0.1:${port}/lunajam-join?code=ABCD-EFGH`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'X-LunaJam-Join': '1',
      },
    })
    expect(badRes.status).toBe(403)
  })

  it('synchronizes SessionClient host and guest live against @everything-jam/relay over Protocol v3', async () => {
    const relay: RunningRelay = await startRelayServer({
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://jam.sn0w13.de',
      dbPath: ':memory:',
      trustProxy: true,
      hostGraceMs: 500,
      maxConnsPerIp: 32,
    })
    cleanups.push(() => relay.close())

    const wsFactory = (url: string): WsLike => new WebSocket(url) as unknown as WsLike
    const hostClient = new SessionClient(wsFactory, fetch)
    const guestClient = new SessionClient(wsFactory, fetch)
    cleanups.push(() => hostClient.dispose(), () => guestClient.dispose())

    const commands: Array<{ action: ControlAction; posMs?: number }> = []
    const guestAnchors: PlaybackAnchor[] = []
    hostClient.onCommand((action, posMs) => commands.push({ action, posMs }))
    guestClient.onAnchor((anchor) => guestAnchors.push(anchor))

    const serverUrl = `http://127.0.0.1:${relay.port}`
    hostClient.createRoom({
      serverUrl,
      profile: { cid: '', name: 'HostTidal', avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      allowGuestControl: true,
      allowGuestAdd: true,
      queue: [seedTrack],
      currentIndex: 0,
      anchor: {
        epochSeq: 1,
        trackUid: 'seed-0',
        playing: true,
        anchorPosMs: 12000,
        anchorServerMs: Date.now(),
      },
    })

    await waitFor(() => Boolean(hostClient.snapshot().room))
    const code = hostClient.snapshot().room!.code

    const joined = await guestClient.joinRoom({
      input: code,
      serverUrl,
      profile: { cid: '', name: 'GuestTidal', avatarUrl: null, platform: 'tidal' },
      syncProfile: 'pi-rate',
      audioMode: 'synced',
    })
    expect(joined).toBe(true)
    await waitFor(() => Boolean(guestClient.snapshot().room) && hostClient.snapshot().room!.participants.length === 2)

    guestClient.addTracks(
      [
        {
          uid: 'sp-foreign',
          title: 'Starlight',
          artist: 'Muse',
          durationMs: 240000,
          ids: { spotify: '3skn2lauGk7Dx6bVIt5DVj' },
        },
      ],
      'last',
    )

    await waitFor(() => (hostClient.snapshot().room?.queue.length ?? 0) === 2)
    const foreign = hostClient.snapshot().room!.queue[1]!
    expect(foreign.ids.spotify).toBe('3skn2lauGk7Dx6bVIt5DVj')

    hostClient.enrichTrack({
      uid: foreign.uid,
      isrc: 'GBAHT0600003',
      ids: { tidal: '991122' },
    })

    await waitFor(() => guestClient.snapshot().room?.queue[1]?.ids.tidal === '991122')

    hostClient.sendAnchor({
      epochSeq: 2,
      trackUid: 'seed-0',
      playing: true,
      anchorPosMs: 25000,
      anchorServerMs: hostClient.clock.serverNow(),
    })

    await waitFor(() => guestAnchors.some((a) => a.epochSeq === 2 && a.anchorPosMs === 25000))

    guestClient.sendControl('seek', 30500)
    await waitFor(() => commands.some((c) => c.action === 'seek' && c.posMs === 30500))
  })

  it('delivers queue.patch before the new room state and keeps a room when its host re-joins it', async () => {
    const hostGraceMs = 300
    const relay: RunningRelay = await startRelayServer({
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://jam.sn0w13.de',
      dbPath: ':memory:',
      trustProxy: true,
      hostGraceMs,
      maxConnsPerIp: 32,
    })
    cleanups.push(() => relay.close())

    const wsFactory = (url: string): WsLike => new WebSocket(url) as unknown as WsLike
    const hostClient = new SessionClient(wsFactory, fetch)
    const guestClient = new SessionClient(wsFactory, fetch)
    cleanups.push(() => hostClient.dispose(), () => guestClient.dispose())

    const serverUrl = `http://127.0.0.1:${relay.port}`
    const profile = { cid: '', name: 'HostTidal', avatarUrl: null, platform: 'tidal' as const }
    hostClient.createRoom({
      serverUrl,
      profile,
      syncProfile: 'pi-rate',
      allowGuestControl: true,
      allowGuestAdd: true,
      queue: [seedTrack],
      currentIndex: 0,
      anchor: {
        epochSeq: 1,
        trackUid: 'seed-0',
        playing: true,
        anchorPosMs: 12000,
        anchorServerMs: Date.now(),
      },
    })
    await waitFor(() => Boolean(hostClient.snapshot().room))
    const code = hostClient.snapshot().room!.code

    expect(
      await guestClient.joinRoom({
        input: code,
        serverUrl,
        profile: { cid: '', name: 'GuestTidal', avatarUrl: null, platform: 'tidal' },
        syncProfile: 'pi-rate',
        audioMode: 'synced',
      }),
    ).toBe(true)
    await waitFor(() => guestClient.snapshot().room?.participants.length === 2)

    const order: string[] = []
    guestClient.onQueuePatch((op) => {
      if (op.kind === 'add') order.push(`patch:${guestClient.snapshot().room!.queue.length}`)
    })
    guestClient.subscribe(() => {
      const room = guestClient.snapshot().room
      if (room?.queue.length === 2) order.push(`state:${room.queue.length}`)
    })
    hostClient.addTracks(
      [{ uid: 'yt-1', title: 'Nightdrive', artist: 'Kavinsky', durationMs: 250000, ids: {} }],
      'last',
    )
    await waitFor(() => order.length >= 2)
    expect(order.slice(0, 2)).toEqual(['patch:1', 'state:2'])

    const rejoined = await hostClient.joinRoom({
      input: code,
      serverUrl,
      profile,
      syncProfile: 'pi-rate',
      audioMode: 'synced',
    })
    expect(rejoined).toBe(true)
    await waitFor(() => hostClient.snapshot().status === 'connected' && hostClient.snapshot().room !== null)
    await new Promise((r) => setTimeout(r, hostGraceMs * 3))

    const room = hostClient.snapshot().room
    expect(room?.code).toBe(code)
    expect(hostClient.snapshot().role).toBe('host')
    expect(room?.participants.filter((p) => p.role === 'host')).toHaveLength(1)
    expect(guestClient.snapshot().room?.participants.length).toBe(2)
    expect(guestClient.snapshot().endReason).toBeNull()
  })
})
