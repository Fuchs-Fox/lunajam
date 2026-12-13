import fs from 'node:fs'
import path from 'node:path'
import { MAX_PARTICIPANTS } from '@everything-jam/protocol'

export interface RelayConfig {
  port: number
  host: string
  publicUrl: string
  dbPath: string
  webDistDir?: string
  trustProxy: boolean
  maxParticipants: number
  hostGraceMs: number
  roomTtlMs: number
  rateLimitPerSec: number
  maxConnections: number
  maxConnsPerIp: number
  idleTimeoutMs: number
  maxRooms: number
  allowedOrigins: Set<string>
  odesliApiKey?: string
}

function intEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= min ? n : fallback
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  if (raw === 'true' || raw === '1' || raw === 'yes') return true
  if (raw === 'false' || raw === '0' || raw === 'no') return false
  return fallback
}

function detectWebDistDir(): string | undefined {
  const explicit = process.env.JAM_WEB_DIST?.trim()
  if (explicit) return path.resolve(explicit)
  const candidates = [
    path.resolve(process.cwd(), 'apps/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(process.cwd(), 'web/dist'),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir
    }
  }
  return undefined
}

function withScheme(raw: string): string {
  if (!raw || raw === '*') return raw
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
}

export function loadConfig(): RelayConfig {
  const publicUrl =
    withScheme((process.env.JAM_PUBLIC_URL ?? 'https://jam.sn0w13.de').trim()).replace(/\/+$/, '') ||
    'https://jam.sn0w13.de'
  const webDistDir = detectWebDistDir()
  const odesliApiKey = process.env.ODESLI_API_KEY?.trim()

  return {
    port: intEnv('PORT', 8788, 0),
    host: process.env.HOST?.trim() || '0.0.0.0',
    publicUrl,
    dbPath: process.env.JAM_DB_PATH?.trim() || './data/everything-jam.sqlite',
    ...(webDistDir ? { webDistDir } : {}),
    trustProxy: boolEnv('JAM_TRUST_PROXY', true),
    maxParticipants: Math.min(intEnv('JAM_MAX_PARTICIPANTS', MAX_PARTICIPANTS, 2), MAX_PARTICIPANTS),
    hostGraceMs: intEnv('JAM_HOST_GRACE_MS', 90_000, 50),
    roomTtlMs: intEnv('JAM_ROOM_TTL_MS', 7_200_000, 1_000),
    rateLimitPerSec: intEnv('JAM_RATE_LIMIT_PER_SEC', 120, 10),
    maxConnections: intEnv('JAM_MAX_CONNECTIONS', 2048, 4),
    maxConnsPerIp: intEnv('JAM_MAX_CONNS_PER_IP', 32, 1),
    idleTimeoutMs: intEnv('JAM_IDLE_TIMEOUT_MS', 60_000, 1_000),
    maxRooms: intEnv('JAM_MAX_ROOMS', 2000, 1),
    allowedOrigins: new Set(
      (process.env.JAM_ALLOWED_ORIGINS ?? '')
        .split(',')
        .map((item) => withScheme(item.trim().toLowerCase().replace(/\/+$/, '')))
        .filter(Boolean),
    ),
    ...(odesliApiKey ? { odesliApiKey } : {}),
  }
}
