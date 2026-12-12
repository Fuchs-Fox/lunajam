import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfig, type RelayConfig } from './config.js'
import { JamHub } from './hub.js'
import { TrackResolver } from './resolver.js'
import { TrackStore } from './store.js'

export interface RunningRelay {
  port: number
  hub: JamHub
  store: TrackStore
  resolver: TrackResolver
  close: () => Promise<void>
}

export async function startRelayServer(
  overrides: Partial<RelayConfig> = {},
  fetchFn?: typeof fetch,
): Promise<RunningRelay> {
  const cfg: RelayConfig = { ...loadConfig(), ...overrides }
  const store = new TrackStore(cfg.dbPath)
  const resolver = new TrackResolver(store, fetchFn, cfg.odesliApiKey)
  const hub = new JamHub(cfg, store, resolver)
  const port = await hub.listen()

  return {
    port,
    hub,
    store,
    resolver,
    close: async () => {
      await hub.close()
      store.close()
    },
  }
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const resolved = fs.realpathSync(path.resolve(entry))
    return import.meta.url === pathToFileURL(resolved).href
  } catch {
    return false
  }
}

if (isDirectCliRun()) {
  const running = await startRelayServer()
  console.log(`Everything-Jam relay listening on port ${running.port}`)
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection in relay', reason)
  })
  const shutdown = async () => {
    await running.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}
