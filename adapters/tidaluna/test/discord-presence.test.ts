// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiscordPresenceController } from '../plugins/lunajam/src/discord/presence'
import { SessionClient, type WsLike } from '../plugins/lunajam/src/session/client'
import { redux, resetLunaMock, setFakePlaybackContext } from './helpers/lunaMock'

const mocks = vi.hoisted(() => ({
  setActivity: vi.fn(),
  disconnect: vi.fn(async () => {}),
  toast: vi.fn(),
}))

vi.mock('../plugins/lunajam/src/discord/rpc.native', () => ({
  rpcSetActivity: mocks.setActivity,
  rpcDisconnect: mocks.disconnect,
}))

vi.mock('../plugins/lunajam/src/discord/loopback.native', () => ({
  startLoopback: vi.fn(async () => null),
  stopLoopback: vi.fn(async () => {}),
  setLoopbackAllowedOrigins: vi.fn(async () => {}),
  drainLoopbackJoins: vi.fn(async () => []),
}))

vi.mock('../plugins/lunajam/src/ui/toast', () => ({
  showToast: mocks.toast,
  unmountToast: vi.fn(),
}))

describe('DiscordPresenceController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetLunaMock()
    mocks.setActivity.mockReset()
    mocks.toast.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('tells the user once when the Discord Application ID is rejected', async () => {
    setFakePlaybackContext('777')
    redux.actions['playbackControls/PLAY']?.()
    mocks.setActivity.mockResolvedValue({ connected: false, transport: null, error: 'Invalid Client ID' })
    const factory = vi.fn(
      (): WsLike => ({ readyState: 0, send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null, onerror: null }),
    )
    const unloads = new Set<() => void>()
    const session = new SessionClient(factory, fetch)
    const controller = new DiscordPresenceController(unloads, session, { onJoinLink: () => {} })

    controller.schedule()
    await vi.advanceTimersByTimeAsync(2000)

    expect(mocks.setActivity).toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledTimes(1)
    expect(mocks.toast.mock.calls[0]?.[0]).toContain('Discord Application ID')

    controller.schedule()
    await vi.advanceTimersByTimeAsync(2000)

    expect(mocks.setActivity.mock.calls.length).toBeGreaterThan(1)
    expect(mocks.toast).toHaveBeenCalledTimes(1)

    mocks.setActivity.mockResolvedValue({ connected: true, transport: 'ipc:test' })
    controller.schedule()
    await vi.advanceTimersByTimeAsync(2000)
    expect(mocks.toast).toHaveBeenCalledTimes(1)

    for (const fn of unloads) fn()
    session.dispose()
  })
})
