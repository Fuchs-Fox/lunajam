import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esBuild } from 'esbuild'
import { makeBuildOpts, pluginBuildOptions } from 'luna/build'

const dir = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(dir, '../..')

process.chdir(dir)

const cfg = await pluginBuildOptions('./plugins/lunajam', {
  alias: {
    '@everything-jam/protocol': path.join(root, 'packages/protocol/src/index.ts'),
    '@everything-jam/sync-engine': path.join(root, 'packages/sync-engine/src/index.ts'),
  },
})

await esBuild(makeBuildOpts(cfg))

const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as {
  plugins?: string[]
  [key: string]: unknown
}
pkg.plugins ??= ['lunajam.mjs']
const dist = path.join(dir, 'dist')
await mkdir(dist, { recursive: true })
await writeFile(path.join(dist, 'store.json'), JSON.stringify(pkg))

const release = path.join(root, 'dist')
await mkdir(release, { recursive: true })
for (const name of ['lunajam.mjs', 'lunajam.mjs.map', 'lunajam.json', 'store.json']) {
  await copyFile(path.join(dist, name), path.join(release, name))
}
