import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const dir = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(dir, '../..')

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@everything-jam/protocol': path.join(root, 'packages/protocol/src/index.ts'),
      '@everything-jam/sync-engine': path.join(root, 'packages/sync-engine/src/index.ts'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
})
