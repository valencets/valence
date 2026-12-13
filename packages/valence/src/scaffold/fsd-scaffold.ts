import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { CollectionConfig } from '@valencets/cms'
import { generateEntityInterface } from '../codegen/type-generator.js'
import { generateApiClient } from '../codegen/api-client-generator.js'
import { generateBaseClient } from '../codegen/base-client-generator.js'
import { generateHomePage, generateHomeScript } from './home-page.js'
import { generateListPage, generateListScript } from './list-page.js'
import { generateDetailPage, generateDetailScript } from './detail-page.js'
import { generateAppStyles } from './app-styles.js'

interface ScaffoldOptions {
  readonly projectDir: string
  readonly collections: readonly CollectionConfig[]
}

export async function scaffoldFsd (options: ScaffoldOptions): Promise<void> {
  const { projectDir, collections } = options
  const srcDir = join(projectDir, 'src')

  // Create FSD directory structure
  await mkdir(join(srcDir, 'app'), { recursive: true })
  await mkdir(join(srcDir, 'pages', 'home', 'ui'), { recursive: true })
  await mkdir(join(srcDir, 'features'), { recursive: true })
  await mkdir(join(srcDir, 'shared', 'api'), { recursive: true })
  await mkdir(join(srcDir, 'shared', 'ui'), { recursive: true })

  // Page scripts live in public/js: the default CSP allows only same-origin
  // script files, never inline <script> blocks.
  const scriptsDir = join(projectDir, 'public', 'js')
  await mkdir(scriptsDir, { recursive: true })

  // Create entity slices for non-auth collections
  const entityCollections = collections.filter(c => !c.auth)
  for (const col of entityCollections) {
    await mkdir(join(srcDir, 'entities', col.slug, 'api'), { recursive: true })
    await mkdir(join(srcDir, 'entities', col.slug, 'model'), { recursive: true })

    // Generate types
    const typesContent = generateEntityInterface(col)
    await writeFile(join(srcDir, 'entities', col.slug, 'model', 'types.ts'), typesContent)

    // Generate API client
    const clientContent = generateApiClient(col)
    await writeFile(join(srcDir, 'entities', col.slug, 'api', 'client.ts'), clientContent)

    // Generate page templates
    await mkdir(join(srcDir, 'pages', col.slug, 'ui'), { recursive: true })
    const listContent = generateListPage(col)
    await writeFile(join(srcDir, 'pages', col.slug, 'ui', 'index.html'), listContent)
    const detailContent = generateDetailPage(col)
    await writeFile(join(srcDir, 'pages', col.slug, 'ui', 'detail.html'), detailContent)
    await writeFile(join(scriptsDir, `${col.slug}-list.js`), generateListScript(col))
    await writeFile(join(scriptsDir, `${col.slug}-detail.js`), generateDetailScript(col))
  }

  // Generate shared base client
  const baseClientContent = generateBaseClient()
  await writeFile(join(srcDir, 'shared', 'api', 'base-client.ts'), baseClientContent)

  // Generate app styles
  const stylesContent = generateAppStyles()
  // Served from public/ — the dev server never serves src/
  await mkdir(join(projectDir, 'public'), { recursive: true })
  await writeFile(join(projectDir, 'public', 'styles.css'), stylesContent)

  // Generate home page
  const homeContent = generateHomePage()
  await writeFile(join(srcDir, 'pages', 'home', 'ui', 'index.html'), homeContent)
  await writeFile(join(scriptsDir, 'home.js'), generateHomeScript())
}
