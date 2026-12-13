import crypto from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  DEFAULT_HUB_URL,
  LEGACY_LUNAJAM_URL,
  decodeClientMsg,
  encodeMsg,
  type ClientMsg,
  type ServerMsg,
} from '@everything-jam/protocol'
import type { RelayConfig } from './config.js'
import { injectOgIntoSpaHtml, renderFallbackJoinHtml } from './ogPage.js'
import type { ResolveResponse, TrackResolver } from './resolver.js'
import { RoomManager } from './rooms.js'
import type { TrackStore } from './store.js'

const MAX_WS_PAYLOAD = 262_144
const MAX_HTTP_BODY = 8_192
const MAX_HTTP_RATE_ENTRIES = 4_096
const HTTP_RATE_WINDOW_MS = 10_000
const HTTP_RATE_MAX = 80
const PING_INTERVAL_MS = 25_000
const MAX_SEND_BACKLOG_BYTES = 4_194_304
const PRUNE_INTERVAL_MS = 86_400_000
const RATE_TOKEN_BYTES = 8_192
const ROOM_STATE_REBROADCAST = new Set<ClientMsg['t']>(['room.join', 'room.mode', 'profile.update'])

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
}

const SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data:; media-src 'self' https:; connect-src 'self' ws: wss: http://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

interface ConnState {
  cid: string
  ws: WebSocket
  ip: string
  tokens: number
  lastRefill: number
  alive: boolean
  lastActiveAt: number
}

function expandIpv6Words(raw: string): number[] | null {
  const halves = raw.toLowerCase().split('::')
  if (halves.length > 2) return null
  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const segs = part.split(':')
    const out: number[] = []
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null
      out.push(Number.parseInt(seg, 16))
    }
    return out
  }
  const left = parsePart(halves[0] ?? '')
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parsePart(halves[1] ?? '')
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

export function normalizeIpKey(rawIp: string): string {
  const s = rawIp.trim().replace(/^::ffff:/i, '')
  const ver = isIP(s)
  if (ver === 4) return s
  if (ver === 6) {
    const words = expandIpv6Words(s)
    if (!words) return s.toLowerCase()
    const isLoopback =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 1
    if (isLoopback) return '::1'
    return `${words.slice(0, 4).map((w) => w.toString(16)).join(':')}::/64`
  }
  return s
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let num = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    num = ((num << 8) | octet) >>> 0
  }
  return num
}

function ipv6ToBigInt(ip: string): bigint | null {
  const words = expandIpv6Words(ip)
  if (!words) return null
  let val = 0n
  for (const word of words) {
    val = (val << 16n) | BigInt(word)
  }
  return val
}

const CLOUDFLARE_V4_RANGES: Array<[number, number]> = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
].map((cidr) => {
  const [net, bitsStr] = cidr.split('/')
  const prefix = Number(bitsStr)
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const base = ((ipv4ToUint32(net!) ?? 0) & mask) >>> 0
  return [base, mask]
})

const CLOUDFLARE_V6_RANGES: Array<[bigint, bigint]> = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
].map((cidr) => {
  const [net, bitsStr] = cidr.split('/')
  const prefix = BigInt(bitsStr!)
  const full = (1n << 128n) - 1n
  const mask = prefix === 0n ? 0n : (full << (128n - prefix)) & full
  const base = (ipv6ToBigInt(net!) ?? 0n) & mask
  return [base, mask]
})

export function isCloudflareIp(rawIp: string): boolean {
  const s = rawIp.trim().replace(/^::ffff:/i, '')
  const ver = isIP(s)
  if (ver === 4) {
    const val = ipv4ToUint32(s)
    if (val === null) return false
    return CLOUDFLARE_V4_RANGES.some(([base, mask]) => ((val & mask) >>> 0) === base)
  }
  if (ver === 6) {
    const val = ipv6ToBigInt(s)
    if (val === null) return false
    return CLOUDFLARE_V6_RANGES.some(([base, mask]) => (val & mask) === base)
  }
  return false
}

function isTrustedProxyRemote(raw: string): boolean {
  const s = raw.replace(/^::ffff:/i, '')
  if (s === '::1' || s === '127.0.0.1') return true
  if (s.startsWith('10.') || s.startsWith('192.168.')) return true
  if (s.startsWith('172.')) {
    const second = Number.parseInt(s.split('.')[1] ?? '', 10)
    return second >= 16 && second <= 31
  }
  return false
}

export function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  const rawRemote = req.socket.remoteAddress ?? 'unknown'
  const cleanRemote = rawRemote.replace(/^::ffff:/i, '')

  if (trustProxy && (isTrustedProxyRemote(rawRemote) || isCloudflareIp(cleanRemote))) {
    const xff = req.headers['x-forwarded-for']
    const fwdRaw = Array.isArray(xff) ? xff[xff.length - 1] : xff
    const hopsRightToLeft: string[] = []
    if (typeof fwdRaw === 'string') {
      const parts = fwdRaw.split(',')
      for (let i = parts.length - 1; i >= 0; i--) {
        const seg = parts[i]!.trim().replace(/^::ffff:/i, '')
        if (seg && isIP(seg) !== 0) hopsRightToLeft.push(seg)
      }
    }

    const lastHop = hopsRightToLeft[0] ?? cleanRemote
    if (isCloudflareIp(lastHop)) {
      const cfRaw = req.headers['cf-connecting-ip']
      const cfStr = Array.isArray(cfRaw) ? cfRaw[cfRaw.length - 1] : cfRaw
      if (typeof cfStr === 'string') {
        const cfClean = cfStr.trim().replace(/^::ffff:/i, '')
        if (isIP(cfClean) !== 0) return normalizeIpKey(cfClean)
      }
      const firstReal = hopsRightToLeft.find((hop) => !isCloudflareIp(hop))
      if (firstReal) return normalizeIpKey(firstReal)
    }

    if (hopsRightToLeft[0]) {
      return normalizeIpKey(hopsRightToLeft[0])
    }
  }
  return normalizeIpKey(cleanRemote)
}

function safeDecodeSegment(raw: string): string | null {
  if (!raw || raw.length > 96) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function originOf(raw: string): string | null {
  try {
    const { origin } = new URL(raw)
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

function runSafely(what: string, run: () => void): void {
  try {
    run()
  } catch (err) {
    console.error(`Unhandled error while ${what}`, err)
  }
}

export function rebroadcastExtra(type: ClientMsg['t'] | undefined, rateLimitPerSec: number): number {
  return type !== undefined && ROOM_STATE_REBROADCAST.has(type) ? Math.ceil(rateLimitPerSec / 5) : 0
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false

    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
        if (size > MAX_HTTP_BODY) {
          done = true
          req.resume()
          resolve(null)
          return
        }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolve(null)
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => {
      if (!done) {
        done = true
        resolve(null)
      }
    })
  })
}

export class JamHub {
  private readonly server: http.Server
  private readonly wss: WebSocketServer
  private readonly conns = new Map<string, ConnState>()
  private readonly ipConnCount = new Map<string, number>()
  private readonly httpRate = new Map<string, { windowStart: number; count: number }>()
  private readonly rooms: RoomManager
  private readonly sweepTimer: ReturnType<typeof setInterval>
  private readonly pingTimer: ReturnType<typeof setInterval>
  private spaIndexHtml: string | null = null
  private pruneAt = 0
  private shuttingDown = false

  constructor(
    private readonly cfg: RelayConfig,
    private readonly store: TrackStore,
    private readonly resolver: TrackResolver,
  ) {
    if (cfg.webDistDir) {
      const idxPath = path.join(cfg.webDistDir, 'index.html')
      if (fs.existsSync(idxPath)) {
        this.spaIndexHtml = fs.readFileSync(idxPath, 'utf8')
      }
    }

    this.rooms = new RoomManager(cfg, store, {
      send: (cid, msg) => this.send(cid, msg),
      broadcast: (cids, msg, excludeCid) => this.broadcast(cids, msg, excludeCid),
      peerIp: (cid) => this.conns.get(cid)?.ip,
      isConnected: (cid) => this.isConnected(cid),
    })

    this.server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((err: unknown) => {
        console.error('Unhandled error while handling HTTP request', err)
        if (res.headersSent) {
          res.destroy()
          return
        }
        res.writeHead(500, { ...BASE_SECURITY_HEADERS, 'content-type': 'text/plain' }).end('Internal Server Error')
      })
    })

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD,
    })

    this.server.on('upgrade', (req, socket, head) => {
      const pathname = (req.url ?? '/').split('?')[0]
      if (pathname !== '/' && pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      if (!this.isAllowedOrigin(req.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const ip = extractClientIp(req, this.cfg.trustProxy)
      if (this.conns.size >= this.cfg.maxConnections) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      if ((this.ipConnCount.get(ip) ?? 0) >= this.cfg.maxConnsPerIp) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.attachWs(ws, ip))
    })

    this.store.prune()
    this.pruneAt = Date.now() + PRUNE_INTERVAL_MS

    this.sweepTimer = setInterval(() => {
      runSafely('sweeping expired rooms', () => this.rooms.sweepExpired())
      if (Date.now() < this.pruneAt) return
      this.pruneAt = Date.now() + PRUNE_INTERVAL_MS
      runSafely('pruning the track store', () => this.store.prune())
    }, 30_000)
    this.pingTimer = setInterval(
      () => runSafely('checking connections', () => this.heartbeat()),
      PING_INTERVAL_MS,
    )
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.cfg.port, this.cfg.host, () => {
        this.server.off('error', reject)
        const addr = this.server.address()
        resolve(typeof addr === 'object' && addr ? addr.port : this.cfg.port)
      })
    })
  }

  close(): Promise<void> {
    clearInterval(this.sweepTimer)
    clearInterval(this.pingTimer)
    this.shuttingDown = true
    for (const c of this.conns.values()) {
      try {
        c.ws.close(1001, 'Server shutting down')
      } catch {
        // Ignore close errors
      }
    }
    this.conns.clear()
    this.ipConnCount.clear()
    this.httpRate.clear()
    runSafely('saving rooms', () => this.rooms.flush())
    return new Promise((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve())
      })
      this.server.closeIdleConnections()
      setTimeout(() => this.server.closeAllConnections(), 400).unref()
    })
  }

  getHttpRateSize(): number {
    return this.httpRate.size
  }

  send(cid: string, msg: ServerMsg): void {
    const conn = this.conns.get(cid)
    if (conn) this.deliver(conn, encodeMsg(msg))
  }

  broadcast(cids: Iterable<string>, msg: ServerMsg, excludeCid?: string): void {
    const raw = encodeMsg(msg)
    for (const cid of cids) {
      if (cid === excludeCid) continue
      const conn = this.conns.get(cid)
      if (conn) this.deliver(conn, raw)
    }
  }

  isConnected(cid: string): boolean {
    const conn = this.conns.get(cid)
    return conn !== undefined && conn.ws.readyState === conn.ws.OPEN
  }

  isAllowedOrigin(originHeader: string | undefined): boolean {
    if (originHeader === undefined) return true
    if (this.cfg.allowedOrigins.has('*')) return true
    const header = originHeader.trim().toLowerCase()
    if (this.cfg.allowedOrigins.has(header)) return true
    let url: URL
    try {
      url = new URL(header)
    } catch {
      return false
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const hostname = url.hostname
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') return true
    if (url.protocol === 'https:' && (hostname === 'tidal.com' || hostname.endsWith('.tidal.com'))) {
      return true
    }
    return [this.cfg.publicUrl, DEFAULT_HUB_URL, LEGACY_LUNAJAM_URL].some((raw) => originOf(raw) === url.origin)
  }

  private deliver(conn: ConnState, raw: string): void {
    const ws = conn.ws
    if (ws.readyState !== ws.OPEN) return
    if (ws.bufferedAmount > MAX_SEND_BACKLOG_BYTES) {
      const backlog = ws.bufferedAmount
      console.warn(
        `Dropping slow connection ${conn.cid}: ${backlog} bytes of unsent data exceed ${MAX_SEND_BACKLOG_BYTES}`,
      )
      ws.terminate()
      return
    }
    ws.send(raw)
  }

  private attachWs(ws: WebSocket, ip: string): void {
    const cid = `c_${crypto.randomBytes(8).toString('base64url')}`
    const state: ConnState = {
      cid,
      ws,
      ip,
      tokens: this.cfg.rateLimitPerSec,
      lastRefill: Date.now(),
      alive: true,
      lastActiveAt: Date.now(),
    }
    this.conns.set(cid, state)
    this.ipConnCount.set(ip, (this.ipConnCount.get(ip) ?? 0) + 1)

    this.send(cid, { v: 3, t: 'welcome', cid, serverTs: Date.now() })

    ws.on('pong', () => {
      state.alive = true
    })

    ws.on('message', (data) => {
      const t1 = Date.now()
      state.alive = true

      const elapsedSec = (t1 - state.lastRefill) / 1000
      if (elapsedSec > 0) {
        state.tokens = Math.min(
          this.cfg.rateLimitPerSec,
          state.tokens + elapsedSec * this.cfg.rateLimitPerSec,
        )
        state.lastRefill = t1
      }
      const raw = typeof data === 'string' ? data : data.toString('utf8')
      const cost = 1 + Math.floor(raw.length / RATE_TOKEN_BYTES)
      if (state.tokens < cost) {
        this.send(cid, { v: 3, t: 'error', code: 'rate_limited', message: 'Too many messages' })
        return
      }
      state.tokens -= cost

      const msg = decodeClientMsg(raw)
      if (!msg) return
      if (ROOM_STATE_REBROADCAST.has(msg.t)) state.tokens -= rebroadcastExtra(msg.t, this.cfg.rateLimitPerSec)

      if (msg.t === 'clock.ping') {
        const t2 = Date.now()
        this.send(cid, { v: 3, t: 'clock.pong', seq: msg.seq, t0: msg.t0, t1, t2 })
        return
      }

      try {
        this.rooms.handleMessage(cid, msg)
      } catch (err) {
        console.error('Unhandled error while handling relay message', err)
        this.send(cid, { v: 3, t: 'error', code: 'internal_error', message: 'Internal server error' })
      }
    })

    ws.on('close', () => {
      this.conns.delete(cid)
      const count = (this.ipConnCount.get(ip) ?? 1) - 1
      if (count <= 0) this.ipConnCount.delete(ip)
      else this.ipConnCount.set(ip, count)
      if (!this.shuttingDown) runSafely('cleaning up a disconnect', () => this.rooms.onDisconnect(cid))
    })

    ws.on('error', () => {
      ws.close()
    })
  }

  private heartbeat(): void {
    const now = Date.now()
    for (const c of Array.from(this.conns.values())) {
      if (!c.alive) {
        c.ws.terminate()
        continue
      }
      c.alive = false
      c.ws.ping()
      if (this.rooms.hasSession(c.cid)) {
        c.lastActiveAt = now
      } else if (now - c.lastActiveAt >= this.cfg.idleTimeoutMs) {
        c.ws.close(1000, 'Idle')
      }
    }
  }

  private corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin
    return {
      vary: 'Origin',
      ...(origin && this.isAllowedOrigin(origin) ? { 'access-control-allow-origin': origin } : {}),
    }
  }

  private allowHttp(ip: string): boolean {
    const now = Date.now()
    let entry = this.httpRate.get(ip)
    if (entry && now - entry.windowStart >= HTTP_RATE_WINDOW_MS) {
      this.httpRate.delete(ip)
      entry = undefined
    }
    if (!entry) {
      if (this.httpRate.size >= MAX_HTTP_RATE_ENTRIES) {
        for (const [k, v] of this.httpRate) {
          if (now - v.windowStart >= HTTP_RATE_WINDOW_MS) this.httpRate.delete(k)
        }
        while (this.httpRate.size >= MAX_HTTP_RATE_ENTRIES) {
          const oldest = this.httpRate.keys().next().value
          if (oldest === undefined) break
          this.httpRate.delete(oldest)
        }
      }
      this.httpRate.set(ip, { windowStart: now, count: 1 })
      return true
    }
    entry.count += 1
    return entry.count <= HTTP_RATE_MAX
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'

    if (urlPath === '/health') {
      res
        .writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        .end(
          method === 'HEAD'
            ? undefined
            : JSON.stringify({
                ok: true,
                service: 'everything-jam',
                version: '0.1.0',
                rooms: this.rooms.roomCount(),
                connections: this.conns.size,
              }),
        )
      return
    }

    const ip = extractClientIp(req, this.cfg.trustProxy)

    if (urlPath === '/api/tracks/resolve') {
      const jsonHeaders = {
        ...BASE_SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        ...this.corsHeaders(req),
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'cache-control': 'no-store',
      }
      if (method === 'OPTIONS') {
        res.writeHead(204, jsonHeaders).end()
        return
      }
      if (method !== 'POST') {
        res.writeHead(405, jsonHeaders).end(JSON.stringify({ error: 'method_not_allowed' }))
        return
      }
      if (!this.allowHttp(ip)) {
        res.writeHead(429, { ...jsonHeaders, 'retry-after': '10' }).end(JSON.stringify({ error: 'rate_limited' }))
        return
      }
      const body = await readJsonBody(req)
      const query = typeof body?.query === 'string' ? body.query.trim() : ''
      if (!query) {
        res.writeHead(400, jsonHeaders).end(JSON.stringify({ error: 'invalid_query' }))
        return
      }
      const result: ResolveResponse | null = await this.resolver.resolve(query)
      if (!result) {
        res.writeHead(404, jsonHeaders).end(JSON.stringify({ error: 'track_not_found' }))
        return
      }
      res.writeHead(200, jsonHeaders).end(JSON.stringify({ ok: true, ...result }))
      return
    }

    if (urlPath.startsWith('/api/rooms/')) {
      const jsonHeaders = {
        ...BASE_SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        ...this.corsHeaders(req),
        'cache-control': 'no-store',
      }
      if (!this.allowHttp(ip)) {
        res.writeHead(429, { ...jsonHeaders, 'retry-after': '10' }).end(JSON.stringify({ error: 'rate_limited' }))
        return
      }
      const token = safeDecodeSegment(urlPath.slice('/api/rooms/'.length))
      if (!token) {
        res.writeHead(400, jsonHeaders).end(JSON.stringify({ error: 'invalid_token' }))
        return
      }
      const summary = this.rooms.resolveSummary(token)
      if (!summary) {
        res.writeHead(404, jsonHeaders).end(JSON.stringify({ error: 'not_found' }))
        return
      }
      res.writeHead(200, jsonHeaders).end(method === 'HEAD' ? undefined : JSON.stringify(summary))
      return
    }

    if (urlPath.startsWith('/join/')) {
      if (!this.allowHttp(ip)) {
        res
          .writeHead(429, { ...BASE_SECURITY_HEADERS, 'content-type': 'text/plain', 'retry-after': '10' })
          .end('too many requests')
        return
      }
      const token = safeDecodeSegment(urlPath.slice('/join/'.length))
      const summary = token ? this.rooms.resolveSummary(token) : null

      const html = this.spaIndexHtml
        ? injectOgIntoSpaHtml(this.spaIndexHtml, summary, this.cfg.publicUrl, token ?? '')
        : renderFallbackJoinHtml(summary, this.cfg.publicUrl, token ?? '')

      res
        .writeHead(summary || this.spaIndexHtml ? 200 : 404, {
          ...BASE_SECURITY_HEADERS,
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': SPA_CSP,
        })
        .end(method === 'HEAD' ? undefined : html)
      return
    }

    if ((method === 'GET' || method === 'HEAD') && this.cfg.webDistDir) {
      const cleanPath = safeDecodeSegment(urlPath) ?? '/'
      const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '')
      const resolved = path.resolve(this.cfg.webDistDir, rel)
      const rootWithSep = this.cfg.webDistDir.endsWith(path.sep)
        ? this.cfg.webDistDir
        : `${this.cfg.webDistDir}${path.sep}`

      if (resolved.startsWith(rootWithSep) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const ext = path.extname(resolved).toLowerCase()
        const mime = MIME_TYPES[ext] ?? 'application/octet-stream'
        const isAsset = rel.startsWith('assets/')
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'content-type': mime,
          'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-store',
          ...(ext === '.html' ? { 'content-security-policy': SPA_CSP } : {}),
        })
        res.end(method === 'HEAD' ? undefined : fs.readFileSync(resolved))
        return
      }

      if (this.spaIndexHtml && !path.extname(rel)) {
        res
          .writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': SPA_CSP,
          })
          .end(method === 'HEAD' ? undefined : this.spaIndexHtml)
        return
      }
    }

    res.writeHead(404, { ...BASE_SECURITY_HEADERS, 'content-type': 'text/plain' }).end('Not Found')
  }
}
