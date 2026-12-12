import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const dir = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(dir, '../..')

await esbuild.build({
  entryPoints: [path.join(dir, 'src/main.ts')],
  outfile: path.join(dir, 'dist/server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: ['node:*'],
  alias: {
    '@everything-jam/protocol': path.join(root, 'packages/protocol/src/index.ts'),
    '@everything-jam/sync-engine': path.join(root, 'packages/sync-engine/src/index.ts'),
  },
  banner: {
    js: "import { createRequire as __ejCreateRequire } from 'node:module'; const require = __ejCreateRequire(import.meta.url);",
  },
})

console.log('Built apps/relay/dist/server.mjs')
