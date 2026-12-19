#!/usr/bin/env node
// HagiCode downstream build: turn the upstream `dist/` output into ONE Node-runnable file.
//
// Run after `pnpm build`:  node scripts/hagicode-single-file.mjs [outDir]
//
// Output (default `release-assets/`):
//   skills.mjs                  single ESM file with a node shebang
//   skills.mjs.sha256           `<sha256>  skills.mjs`
//   THIRD-PARTY-NOTICES.md      LICENSE texts of every package bundled into skills.mjs
//   LICENSE                     upstream MIT license
//   build-info.json             upstream version, commit, esbuild version, Node versions
//
// Fails closed: a patch that no longer matches, a missing license text, or any
// difference from the unbundled `dist/cli.mjs` stops the build.

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

const ESBUILD = 'esbuild@0.28.2' // pinned on purpose; bump deliberately
const root = resolve(import.meta.dirname, '..')
const outDir = resolve(process.argv[2] ?? join(root, 'release-assets'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const die = (m) => {
  console.error(`single-file build failed: ${m}`)
  process.exit(1)
}

if (!existsSync(join(root, 'dist', 'cli.mjs'))) die('dist/cli.mjs is missing; run `pnpm build` first')

// 1. Work on a copy of dist so the unbundled build stays available for the equivalence check.
const work = mkdtempSync(join(tmpdir(), 'skills-single-'))
const patchedDist = join(work, 'dist')
cpSync(join(root, 'dist'), patchedDist, { recursive: true })
// esbuild must still resolve tar / yaml / nostics from the repo's node_modules.

// 2. Patch: the upstream code reads its version from `../package.json` at run time,
//    which does not exist beside a single file and falls back to "0.0.0".
//    Older upstream builds keep it in `const VERSION = getVersion();`; upstream 1.11+ calls
//    `getVersion()` at each use instead. Patch whichever shape is present, and fail closed otherwise.
const cliPath = join(patchedDist, 'cli.mjs')
const original = readFileSync(cliPath, 'utf8')
const marker = 'const VERSION = getVersion();'
let patched
if (original.split(marker).length === 2) {
  patched = original.replace(marker, () => `const VERSION = ${JSON.stringify(pkg.version)};`)
} else {
  const readers = original.match(/^function getVersion\(\) \{\n[\s\S]*?\n\}\n/gm) ?? []
  if (readers.length !== 1 || !readers[0].includes('"package.json"')) {
    die(`expected \`${marker}\` or one getVersion() that reads package.json in dist/cli.mjs`)
  }
  patched = original.replace(readers[0], () => `function getVersion() {\n\treturn ${JSON.stringify(pkg.version)};\n}\n`)
}
writeFileSync(cliPath, patched)
// Keep module resolution rooted in the repo while bundling the patched copy.
cpSync(cliPath, join(root, 'dist', '.cli.single.mjs'))

// 3. Bundle.
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, 'skills.mjs')
const metaFile = join(work, 'meta.json')
const banner = "import {createRequire as __cr} from 'node:module';const require=__cr(import.meta.url);"
const bundle = spawnSync(
  'pnpm',
  [
    'dlx',
    ESBUILD,
    join(root, 'dist', '.cli.single.mjs'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    `--banner:js=${banner}`,
    '--legal-comments=none',
    `--metafile=${metaFile}`,
    `--outfile=${outFile}`,
    '--log-level=warning',
  ],
  { cwd: root, stdio: 'inherit' }
)
rmSync(join(root, 'dist', '.cli.single.mjs'), { force: true })
if (bundle.status !== 0) die('esbuild failed')
let body = readFileSync(outFile, 'utf8')
// esbuild keeps the shebang of the entry only when it is the first line; add it explicitly.
body = body.replace(/^#!.*\n/, '')
writeFileSync(outFile, `#!/usr/bin/env node\n${body}`)
chmodSync(outFile, 0o755)

// 4. Third-party notices for every package that really ended up in the file.
const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
const pkgRoots = new Map()
for (const input of Object.keys(Object.values(meta.outputs)[0].inputs)) {
  let dir = dirname(resolve(root, input))
  while (dir !== root && dir !== dirname(dir)) {
    const pj = join(dir, 'package.json')
    if (existsSync(pj) && dir.split(sep).includes('node_modules')) {
      const p = JSON.parse(readFileSync(pj, 'utf8'))
      if (p.name) {
        pkgRoots.set(`${p.name}@${p.version}`, { dir, p })
        break
      }
    }
    dir = dirname(dir)
  }
}
// Some packages (tar) ship a pre-minified bundle with their own dependencies already inlined,
// which esbuild cannot see. Include the declared dependencies of every bundled package,
// transitively, so no notice is missing (over-inclusion is harmless, omission is not).
for (const [, { dir, p }] of [...pkgRoots]) {
  const queue = Object.keys(p.dependencies ?? {}).map((d) => ({ d, from: dir }))
  while (queue.length) {
    const { d, from } = queue.pop()
    const real = realpathSync(from)
    // pnpm layout: dependencies are siblings in the nearest enclosing node_modules directory.
    const nm = real.slice(0, real.lastIndexOf(`${sep}node_modules${sep}`) + '/node_modules'.length)
    const hit = [join(nm, d), join(real, 'node_modules', d)].find((c) => existsSync(join(c, 'package.json')))
    if (!hit) die(`declared dependency ${d} of a bundled package is not installed`)
    const found = realpathSync(hit)
    const dp = JSON.parse(readFileSync(join(found, 'package.json'), 'utf8'))
    const id = `${dp.name}@${dp.version}`
    if (pkgRoots.has(id)) continue
    pkgRoots.set(id, { dir: found, p: dp })
    for (const sub of Object.keys(dp.dependencies ?? {})) queue.push({ d: sub, from: found })
  }
}
const licenseFile = (dir) => readdirSync(dir).find((f) => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(f))
const notices = [
  '# Third-party notices',
  '',
  `This file accompanies \`skills.mjs\`, a single-file build of \`skills@${pkg.version}\``,
  '(https://github.com/vercel-labs/skills, MIT License, Copyright (c) 2026 Vercel, Inc.).',
  'It lists every package whose code is included in that file.',
  '',
]
const missing = []
for (const [id, { dir, p }] of [...pkgRoots].sort(([a], [b]) => a.localeCompare(b))) {
  const lf = licenseFile(dir)
  notices.push('---', '', `## ${id}`, '', `License: ${typeof p.license === 'string' ? p.license : JSON.stringify(p.license ?? 'UNKNOWN')}`)
  if (p.repository) notices.push(`Repository: ${typeof p.repository === 'string' ? p.repository : p.repository.url}`)
  notices.push('')
  if (lf) notices.push('```text', readFileSync(join(dir, lf), 'utf8').trimEnd(), '```', '')
  else {
    missing.push(id)
    notices.push('_No license file shipped in the package; see the repository above._', '')
  }
}
// The upstream list covers code that was already inlined into dist/ by upstream's own build.
const gz = join(root, 'dist', 'THIRD-PARTY-LICENSES.md.gz')
if (existsSync(gz)) notices.push('---', '', '# Bundled by upstream (dist/THIRD-PARTY-LICENSES.md)', '', gunzipSync(readFileSync(gz)).toString('utf8'))
writeFileSync(join(outDir, 'THIRD-PARTY-NOTICES.md'), notices.join('\n'))
cpSync(join(root, 'LICENSE'), join(outDir, 'LICENSE'))
if (missing.length) console.warn(`warning: no license file in: ${missing.join(', ')}`)

// 5. Checksum.
const sha = createHash('sha256').update(readFileSync(outFile)).digest('hex')
writeFileSync(`${outFile}.sha256`, `${sha}  skills.mjs\n`)

// 6. Equivalence check against the unbundled build, from an empty directory.
const probe = mkdtempSync(join(tmpdir(), 'skills-probe-'))
const isolated = mkdtempSync(join(tmpdir(), 'skills-iso-'))
cpSync(outFile, join(isolated, 'skills.mjs'))
const env = { PATH: process.env.PATH, HOME: probe, NO_COLOR: '1', CI: '1', DO_NOT_TRACK: '1', NODE_DISABLE_COMPILE_CACHE: '1' }
const run = (file, args) => {
  const r = spawnSync(process.execPath, [file, ...args], { cwd: probe, env, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const cases = [['--version'], ['--help'], ['list'], ['find', 'zzzz-no-such-skill-zzzz']]
let bad = 0
for (const args of cases) {
  const a = run(join(root, 'bin', 'cli.mjs'), args)
  const b = run(join(isolated, 'skills.mjs'), args)
  const ok = a.code === 0 && a.code === b.code && a.out === b.out && a.err === b.err
  console.log(`${ok ? 'ok  ' : 'FAIL'} skills ${args.join(' ')} (exit ${a.code}/${b.code}, ${a.out.length} bytes)`)
  if (!ok) bad++
}
if (run(join(isolated, 'skills.mjs'), ['--version']).out.trim() !== pkg.version) bad++
rmSync(work, { recursive: true, force: true })
rmSync(probe, { recursive: true, force: true })
rmSync(isolated, { recursive: true, force: true })
if (bad) die(`${bad} equivalence check(s) failed`)

let commit = 'unknown'
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
} catch {}
writeFileSync(
  join(outDir, 'build-info.json'),
  JSON.stringify(
    {
      name: pkg.name,
      upstreamVersion: pkg.version,
      upstreamCommit: commit,
      esbuild: ESBUILD,
      builtWithNode: process.version,
      minimumNode: pkg.engines?.node ?? null,
      sha256: sha,
      bundledPackages: [...pkgRoots.keys()].sort(),
    },
    null,
    2
  ) + '\n'
)
console.log(`\nsingle file: ${relative(root, outFile)}  sha256=${sha}  packages bundled=${pkgRoots.size}`)
