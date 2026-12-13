import { describe, expect, it } from 'vitest'
import type { PlaybackAnchor } from '@everything-jam/protocol'
import {
  CONTROLLER_TICK_MS,
  ClockSync,
  DriftController,
  buildHostAnchor,
  clampManualTrimMs,
  computeExpectedEnginePosMs,
} from '../src/index.js'

describe('@everything-jam/sync-engine', () => {
  it('filters asymmetric RTT spikes, expires samples after 90s TTL, detects OS sleep, and estimates quartz skew', () => {
    let mono = 1_000
    let wall = 1_795_400_000_000
    const trueOffset = 5_000
    let skewRatio = 0 // server advances faster than client mono by skewRatio

    const clock = new ClockSync({
      nowWall: () => wall,
      nowMono: () => mono,
      windowSize: 16,
      sampleTtlMs: 90_000,
    })

    const sendPing = (seq: number, upMs: number, downMs: number) => {
      const t0 = clock.localNow()
      const srvTime = wall + trueOffset + (mono - 1_000) * skewRatio
      const t1 = srvTime + upMs
      const t2 = t1 + 1
      mono += upMs + 1 + downMs
      wall += upMs + 1 + downMs
      const t3 = clock.localNow()
      return clock.ingestPong({ seq, t0, t1, t2 }, t3)
    }

    // Seed clean low-RTT samples (~22ms RTT) mixed with asymmetric bufferbloat spikes (+200ms inbound)
    sendPing(1, 10, 11)
    sendPing(2, 11, 10)
    sendPing(3, 12, 210) // heavy asymmetric spike -> must be filtered out
    sendPing(4, 10, 12)
    sendPing(5, 180, 11) // heavy outbound spike -> must be filtered out
    sendPing(6, 11, 11)

    expect(clock.isLocked()).toBe(true)
    expect(Math.abs(clock.offsetMs() - trueOffset)).toBeLessThan(3)
    expect(clock.rttMs()).toBeLessThan(30)

    // Introduce +120 ppm quartz skew across a full 16-sample steady window (80 seconds)
    skewRatio = 120e-6
    for (let i = 0; i < 16; i++) {
      mono += 5_000
      wall += 5_000
      sendPing(10 + i, 10, 10)
    }
    expect(Math.abs(clock.skewPpm() - 120)).toBeLessThan(2)

    // Advance 95 seconds -> previous samples expire (> 90s TTL), test new offset
    mono += 95_000
    wall += 95_000
    const prevCount = clock.sampleCount()
    sendPing(30, 10, 10)
    expect(clock.sampleCount()).toBe(1)
    expect(prevCount).toBeGreaterThan(1)

    // Simulate OS sleep: wall clock advances 45s while monotonic timer stays frozen
    wall += 45_000
    const localAfterWake = clock.localNow()
    expect(localAfterWake).toBe(wall)
    expect(clock.suspendResetCount()).toBe(1)
    expect(clock.isLocked()).toBe(false)
    expect(clock.nextPingDelayMs()).toBe(0)
    expect(Math.abs(clock.offsetMs() - (trueOffset + (mono - 1_000) * skewRatio))).toBeLessThan(3)
  })

  it('keeps the last offset as its seed after a sleep until the next pong arrives', () => {
    let mono = 5_000
    let wall = 1_795_400_000_000
    const clock = new ClockSync({ nowWall: () => wall, nowMono: () => mono })
    const ping = (seq: number) => {
      const t0 = clock.localNow()
      const t1 = wall + 5_000 + 10
      mono += 21
      wall += 21
      return clock.ingestPong({ seq, t0, t1, t2: t1 + 1 }, clock.localNow())
    }

    expect(clock.offsetMs()).toBe(0)
    clock.seedFromWelcome(wall + 5_000)
    expect(clock.offsetMs()).toBe(5_000)

    ping(1)
    ping(2)
    expect(clock.isLocked()).toBe(true)
    const before = clock.offsetMs()

    mono += 10
    wall += 3_600_010
    expect(clock.localNow()).toBe(wall)
    expect(clock.isLocked()).toBe(false)
    expect(Math.abs(clock.offsetMs() - before)).toBeLessThan(1)

    ping(3)
    expect(clock.isLocked()).toBe(true)
    expect(Math.abs(clock.offsetMs() - before)).toBeLessThan(3)
  })

  it('aligns acoustic wavefronts across wired host and Bluetooth guest output latencies', () => {
    expect(clampManualTrimMs(197)).toBe(195)
    expect(clampManualTrimMs(-999)).toBe(-500)

    const hostServerNow = 1_795_400_100_000
    const anchor = buildHostAnchor({
      epochSeq: 1,
      trackUid: 't_1',
      playing: true,
      enginePosMs: 10_020, // Host wired output latency = 20ms -> acoustic wave is at 10_000ms
      hostOutputLatencyMs: 20,
      hostServerNowMs: hostServerNow,
    })

    expect(anchor.anchorPosMs).toBe(10_000)

    // Guest using Bluetooth headphones with 220ms output latency, 500ms later
    const expectedGuestEngine = computeExpectedEnginePosMs({
      anchor,
      guestServerNowMs: hostServerNow + 500,
      guestOutputLatencyMs: 220,
      mediaOffsetMs: 0,
      trackDurationMs: 240_000,
    })

    // Acoustic wave is at 10_500ms; guest decoder must sit at 10_720ms so wave arrives at 10_500ms
    expect(expectedGuestEngine).toBe(10_720)
  })

  it('converges pi-rate closed loop from +95ms error and +80ppm DAC drift with zero overshoot', () => {
    const controller = new DriftController('pi-rate')
    const anchor: PlaybackAnchor = {
      epochSeq: 1,
      trackUid: 't_1',
      playing: true,
      anchorPosMs: 50_000,
      anchorServerMs: 0,
    }

    let actualPosMs = 50_000 - 95 // +95ms behind expected
    let currentRate = 1.0
    const dacSlowdown = 80e-6 // guest DAC runs 80 ppm slow
    let minErrorMs = Infinity
    let convergedAtStep = -1

    for (let step = 0; step < 250; step++) {
      const nowMs = step * CONTROLLER_TICK_MS
      const expectedPosMs = anchor.anchorPosMs + nowMs
      const action = controller.step({
        nowMs,
        anchor,
        expectedPosMs,
        actualPosMs,
        currentRate,
        durationMs: 300_000,
      })

      if (action.kind === 'rate' || action.kind === 'hold') {
        expect(action.rate).toBeGreaterThanOrEqual(0.985)
        expect(action.rate).toBeLessThanOrEqual(1.015)
        if (action.shouldWriteRate) {
          currentRate = action.rate
        }
      } else if (action.kind === 'seek') {
        throw new Error(`unexpected seek during +95ms convergence at step ${step}`)
      }

      const rawErr = expectedPosMs - actualPosMs
      minErrorMs = Math.min(minErrorMs, rawErr)
      if (convergedAtStep === -1 && Math.abs(rawErr) < 8) {
        convergedAtStep = step
      }

      // Advance guest decoder over 200ms tick
      actualPosMs += CONTROLLER_TICK_MS * currentRate * (1 - dacSlowdown)
    }

    expect(convergedAtStep).toBeGreaterThan(0)
    expect(minErrorMs).toBeGreaterThanOrEqual(-8)
    const finalError = anchor.anchorPosMs + 250 * CONTROLLER_TICK_MS - actualPosMs
    expect(Math.abs(finalError)).toBeLessThan(8)
  })

  it('executes single-shot predictive seek for seek-only profile and stays steady for >100 ticks', () => {
    const controller = new DriftController('seek-only', 140)
    const anchor: PlaybackAnchor = {
      epochSeq: 1,
      trackUid: 't_1',
      playing: true,
      anchorPosMs: 10_000,
      anchorServerMs: 0,
    }

    let nowMs = 0
    let actualPosMs = 10_000 - 320 // +320ms error (> 250ms trigger)
    const action = controller.step({
      nowMs,
      anchor,
      expectedPosMs: 10_000,
      actualPosMs,
      currentRate: 1.0,
      durationMs: 240_000,
    })

    expect(action.kind).toBe('seek')
    if (action.kind !== 'seek') throw new Error('expected seek')
    expect(action.seekTargetMs).toBe(10_140)

    // Decoder finishes seek 135ms later at real time expected(135ms) + 4ms offset
    nowMs = 135
    actualPosMs = anchor.anchorPosMs + nowMs + 4
    controller.markSeekCompleted(nowMs)
    // Advance remaining 65ms up to first 200ms tick boundary
    actualPosMs += 65 * (1 - 30e-6)

    let subsequentSeeks = 0
    for (let tick = 1; tick <= 120; tick++) {
      nowMs = 200 * tick
      const expected = anchor.anchorPosMs + nowMs
      const stepAction = controller.step({
        nowMs,
        anchor,
        expectedPosMs: expected,
        actualPosMs,
        currentRate: 1.0,
        durationMs: 240_000,
      })
      if (stepAction.kind === 'seek') subsequentSeeks += 1
      expect(stepAction.shouldPreResolveNext).toBe(false)
      actualPosMs += CONTROLLER_TICK_MS * (1 - 30e-6) // 30 ppm crystal drift
    }

    expect(subsequentSeeks).toBe(0)
  })

  it('bypasses seek cooldown immediately on epochSeq bump, isolates ads, and flags pre-resolve at T-15s', () => {
    const controller = new DriftController('pi-rate', 90)
    const anchor1: PlaybackAnchor = {
      epochSeq: 1,
      trackUid: 't_1',
      playing: true,
      anchorPosMs: 10_000,
      anchorServerMs: 0,
    }

    const first = controller.step({
      nowMs: 0,
      anchor: anchor1,
      expectedPosMs: 10_000,
      actualPosMs: 9_000,
      currentRate: 1.0,
      durationMs: 120_000,
    })
    expect(first.kind).toBe('seek')

    // Host scrubs again just 100ms later with epochSeq: 2 -> must override seekInFlight immediately
    const anchor2: PlaybackAnchor = {
      epochSeq: 2,
      trackUid: 't_1',
      playing: true,
      anchorPosMs: 60_000,
      anchorServerMs: 100,
    }
    const second = controller.step({
      nowMs: 100,
      anchor: anchor2,
      expectedPosMs: 60_000,
      actualPosMs: 10_000,
      currentRate: 1.0,
      durationMs: 120_000,
    })
    expect(second.kind).toBe('seek')
    if (second.kind === 'seek') {
      expect(second.reason).toBe('epoch')
    }

    // Complete seek, then enter guest ad isolation & exit near end of track
    controller.markSeekCompleted(200)
    const duringAd = controller.step({
      nowMs: 400,
      anchor: anchor2,
      expectedPosMs: 106_000,
      actualPosMs: 106_000,
      currentRate: 1.0,
      durationMs: 120_000,
      adIsolated: true,
    })
    expect(duringAd.kind).toBe('hold-ad')
    expect(duringAd.shouldPreResolveNext).toBe(true)

    const afterAd = controller.step({
      nowMs: 600,
      anchor: anchor2,
      expectedPosMs: 106_200,
      actualPosMs: 500,
      currentRate: 1.0,
      durationMs: 120_000,
      adIsolated: false,
    })
    expect(afterAd.kind).toBe('seek')
    if (afterAd.kind === 'seek') {
      expect(afterAd.reason).toBe('ad-exit')
    }
  })
})
