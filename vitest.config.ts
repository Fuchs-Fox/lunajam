import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [
    {
      name: 'luna-file-url',
      resolveId(id) {
        if (id.startsWith('file://ui/')) return id
        return null
      },
      load(id) {
        if (id.startsWith('file://ui/')) {
          const rel = id.slice('file://ui/'.length).split('?')[0]!
          const target = path.join(rootDir, 'adapters/tidaluna/plugins/lunajam/src/ui', rel)
          const raw = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
          return `export default ${JSON.stringify(raw)}`
        }
        return null
      },
    },
  ],
  resolve: {
    alias: {
      '@everything-jam/protocol': path.join(rootDir, 'packages/protocol/src/index.ts'),
      '@everything-jam/sync-engine': path.join(rootDir, 'packages/sync-engine/src/index.ts'),
      '@luna/core': path.join(rootDir, 'adapters/tidaluna/test/helpers/lunaMock.ts'),
      '@luna/lib': path.join(rootDir, 'adapters/tidaluna/test/helpers/lunaMock.ts'),
      '@luna/ui': path.join(rootDir, 'adapters/tidaluna/test/helpers/lunaMock.ts'),
    },
  },
  test: {
    include: [
      'packages/**/*.test.ts',
      'apps/**/*.test.{ts,tsx}',
      'adapters/**/test/**/*.test.{ts,tsx}',
    ],
    testTimeout: 15000,
  },
})
