#!/usr/bin/env node
// Type-checks the TypeScript examples in the user-facing docs against the
// built packages, so a renamed export or option breaks CI instead of readers.
//
// Checked: every ```ts / ```typescript block that imports from '@valencets/*'.
// Blocks that are deliberately partial (signatures, interface excerpts) carry
// no such import and are skipped. Put `<!-- snippet-check: skip -->` on the
// line before a fence to skip a block that does import.
//
// Relative imports in a snippet stand for files in the reader's own project,
// so they become `any`-typed declarations. Requires `pnpm build` (types come
// from each package's dist/ through its exports map).
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, '.doc-snippets')
const DOCS = [
  'README.md',
  'docs/GETTING-STARTED.md',
  'docs/USING-VALENCE.md',
  'docs/DEVELOPER-GUIDE.md',
  'docs/STORES.md',
  'docs/TROUBLESHOOTING.md',
  'docs/ARCHITECTURE.md'
]
const SKIP_MARK = '<!-- snippet-check: skip -->'
const FENCE_OPEN = /^```(ts|typescript)\s*$/
const PKG_IMPORT = /from\s+['"]@valencets\//
const REL_IMPORT = /^import\s+(type\s+)?\{([^}]*)\}\s+from\s+['"]\.{1,2}\/[^'"]*['"]\s*;?\s*$/

function extractBlocks (doc) {
  const lines = readFileSync(join(ROOT, doc), 'utf8').split('\n')
  const blocks = []
  let open = null
  lines.forEach((line, i) => {
    if (open === null && FENCE_OPEN.test(line)) {
      open = { start: i + 2, body: [], skip: (lines[i - 1] ?? '').trim() === SKIP_MARK }
      return
    }
    if (open !== null && line.startsWith('```')) {
      blocks.push(open)
      open = null
      return
    }
    if (open !== null) open.body.push(line)
  })
  return blocks
}

// `import { a, b as c } from './x.js'` -> `declare const a: any` ...
function stubRelativeImport (line) {
  const m = REL_IMPORT.exec(line)
  if (m === null) return line
  const isType = m[1] !== undefined
  const names = m[2].split(',').map(s => s.trim()).filter(Boolean)
    .map(s => s.replace(/^type\s+/, '').split(/\s+as\s+/).pop())
  return names.map(n => isType ? `type ${n} = any` : `declare const ${n}: any`).join('; ')
}

function buildPaths () {
  const paths = {}
  for (const dir of readdirSync(join(ROOT, 'packages'))) {
    const pkgFile = join(ROOT, 'packages', dir, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    for (const [sub, target] of Object.entries(pkg.exports ?? {})) {
      const types = typeof target === 'object' ? target.types : undefined
      if (types === undefined) continue
      const spec = sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`
      paths[spec] = [relative(OUT, join(ROOT, 'packages', dir, types))]
    }
  }
  return paths
}

function main () {
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  const origin = new Map()
  let count = 0
  for (const doc of DOCS) {
    for (const block of extractBlocks(doc)) {
      const source = block.body.join('\n')
      if (block.skip || !PKG_IMPORT.test(source)) continue
      count++
      const name = `${doc.replace(/[/.]/g, '_')}_L${block.start}.ts`
      const body = block.body.map(stubRelativeImport).join('\n')
      writeFileSync(join(OUT, name), `${body}\nexport {}\n`)
      origin.set(name, { doc, start: block.start })
    }
  }
  // valence.config.ts reads process.env; Node's types are not a root dependency.
  writeFileSync(join(OUT, 'globals.d.ts'), 'declare const process: { readonly env: { readonly [key: string]: string | undefined } }\n')
  writeFileSync(join(OUT, 'tsconfig.json'), JSON.stringify({
    extends: '../tsconfig.json',
    compilerOptions: {
      noEmit: true,
      skipLibCheck: true,
      declaration: false,
      declarationMap: false,
      sourceMap: false,
      types: [],
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      paths: buildPaths()
    },
    include: ['*.ts']
  }, null, 2))

  const tsc = spawnSync(join(ROOT, 'node_modules/.bin/tsc'), ['-p', join(OUT, 'tsconfig.json')], { cwd: OUT, encoding: 'utf8' })
  const failed = tsc.status !== 0
  const output = `${tsc.stdout ?? ''}${tsc.stderr ?? ''}${tsc.error?.message ?? ''}`
  // Map "<file>(line,col)" back to the doc and its line number.
  const mapped = output.replace(/^(\S+\.ts)\((\d+),(\d+)\)/gm, (all, file, line, col) => {
    const o = origin.get(file)
    return o === undefined ? all : `${o.doc}:${o.start + Number(line) - 1}:${col}`
  })
  rmSync(OUT, { recursive: true, force: true })
  if (failed) {
    process.stderr.write(mapped)
    process.stderr.write(`\ncheck-doc-snippets: errors in ${count} checked snippet(s)\n`)
    process.exit(1)
  }
  console.log(`check-doc-snippets: ${count} snippet(s) type-check`)
}

main()
