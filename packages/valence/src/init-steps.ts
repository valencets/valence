// Testable building blocks for `valence init`. The command must survive
// every stdin it meets — a terminal, a heredoc, CI — and must never claim
// success it didn't earn.

export interface InitFlags {
  readonly useDefaults: boolean
  readonly learnMode: boolean
  readonly noInstall: boolean
  readonly noDb: boolean
  readonly noMigrate: boolean
  readonly noSeed: boolean
  readonly noGit: boolean
}

export function parseInitFlags (args: ReadonlyArray<string>): InitFlags {
  return {
    useDefaults: args.includes('--yes') || args.includes('-y'),
    learnMode: args.includes('--learn'),
    noInstall: args.includes('--no-install'),
    noDb: args.includes('--no-db'),
    noMigrate: args.includes('--no-migrate'),
    noSeed: args.includes('--no-seed'),
    noGit: args.includes('--no-git')
  }
}

interface PromptSource {
  question: (prompt: string) => Promise<string>
  once: (event: string, fn: () => void) => void
}

/**
 * readline/promises rejects pending questions when stdin closes — piped
 * input that runs dry must resolve to the default, not hang or silently
 * exit with half a project scaffolded.
 */
export function askWithDefault (rl: PromptSource, question: string, fallback: string): Promise<string> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (value: string): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    rl.once('close', () => { settle(fallback) })
    const hint = fallback === '' ? '' : ` (${fallback})`
    rl.question(`  ${question}${hint}: `).then(
      (answer) => { settle(answer.trim() === '' ? fallback : answer.trim()) },
      () => { settle(fallback) }
    )
  })
}

export async function confirmWithDefault (rl: PromptSource, question: string, defaultYes: boolean): Promise<boolean> {
  const hint = defaultYes ? 'Y/n' : 'y/N'
  const answer = await askWithDefault(rl, `${question} (${hint})`, defaultYes ? 'y' : 'n')
  const normalized = answer.trim().toLowerCase()
  if (normalized === '') return defaultYes
  return normalized === 'y' || normalized === 'yes'
}

export interface DbConnectionAnswers {
  readonly dbName: string
  readonly dbHost: string
  readonly dbPort: string
  readonly dbUser: string
  readonly dbPassword: string
}

export interface MigrationTarget {
  readonly host: string
  readonly port: number
  readonly database: string
  readonly username: string
  readonly password: string
  readonly max: number
  readonly idle_timeout: number
  readonly connect_timeout: number
}

export function migrationTargets (answers: DbConnectionAnswers): readonly MigrationTarget[] {
  const base = {
    host: answers.dbHost,
    port: Number(answers.dbPort),
    username: answers.dbUser,
    password: answers.dbPassword,
    max: 5,
    idle_timeout: 10,
    connect_timeout: 10
  }
  return [
    { ...base, database: answers.dbName },
    { ...base, database: `${answers.dbName}_dev` }
  ]
}

export type PackageManager = 'npm' | 'pnpm' | 'yarn'

const USER_AGENT_PREFIXES: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm/', 'pnpm'],
  ['yarn/', 'yarn']
]

/**
 * `npx`, `pnpm dlx` and `yarn dlx` all set npm_config_user_agent. Init
 * installs with, and its messages speak, whichever one the user ran —
 * npm otherwise, because Node ships it and corepack is gone from Node 25.
 */
export function detectInvokingPackageManager (userAgent: string | undefined): PackageManager {
  const agent = userAgent ?? ''
  const match = USER_AGENT_PREFIXES.find(([prefix]) => agent.startsWith(prefix))
  return match?.[1] ?? 'npm'
}

export function runScriptCommand (pm: PackageManager, script: string): string {
  return pm === 'npm' ? `npm run ${script}` : `${pm} ${script}`
}

function nextSteps (projectName: string, serverPort: number | string, learnUrl: string, pm: PackageManager): string {
  return `    cd ${projectName}
    ${runScriptCommand(pm, 'user:create')}   # your admin user for /admin (email, password, name)
    ${runScriptCommand(pm, 'dev')}

  Site:  http://localhost:${serverPort}
  Admin: http://localhost:${serverPort}/admin  (sign in with the user you just created)${learnUrl}
`
}

/** The closing message earns its optimism: any failed step turns it into
 *  an honest checklist instead of "your project is ready". */
export function initSummary (projectName: string, serverPort: number | string, failures: readonly string[], learnMode: boolean, pm: PackageManager = 'npm'): string {
  const learnUrl = learnMode ? `\n  Tutorial: http://localhost:${serverPort}/_learn` : ''
  if (failures.length === 0) {
    return `
  Done. Your project is ready.

${nextSteps(projectName, serverPort, learnUrl, pm)}`
  }
  const list = failures.map(f => `    - ${f}`).join('\n')
  return `
  Scaffolding finished, but some steps failed:

${list}

  Fix these before running the project:

${nextSteps(projectName, serverPort, learnUrl, pm)}`
}

interface LineSource {
  on (event: 'line', fn: (line: string) => void): unknown
  on (event: 'close', fn: () => void): unknown
}

export interface PromptQueue {
  question (prompt: string): Promise<string>
  once (event: string, fn: () => void): void
}

/**
 * readline consumes piped stdin instantly and fires 'close' before later
 * questions ever run — buffered lines would be lost and every remaining
 * prompt would fall back to its default. This queue owns the lines:
 * buffered input answers questions in order regardless of when EOF
 * arrived; a dry buffer after close rejects so askWithDefault falls back.
 */
export function createPromptQueue (input: LineSource, write: (prompt: string) => void): PromptQueue {
  const lines: string[] = []
  const waiters: Array<{ resolve: (value: string) => void; reject: (cause: Error) => void }> = []
  let closed = false

  input.on('line', (line: string) => {
    const waiter = waiters.shift()
    if (waiter !== undefined) waiter.resolve(line)
    else lines.push(line)
  })

  input.on('close', () => {
    closed = true
    for (const waiter of waiters.splice(0)) waiter.reject(new Error('input closed'))
  })

  return {
    question (prompt: string): Promise<string> {
      write(prompt)
      const buffered = lines.shift()
      if (buffered !== undefined) return Promise.resolve(buffered)
      if (closed) return Promise.reject(new Error('input closed'))
      return new Promise((resolve, reject) => { waiters.push({ resolve, reject }) })
    },
    // EOF reaches askWithDefault as a rejected question, never as a
    // 'close' callback: a line that already answered a question must win
    // over a close that arrives before the answer's promise settles.
    once (_event: string, _fn: () => void): void {}
  }
}

const PLATFORM_PACKAGES = [
  '@valencets/cms',
  '@valencets/db',
  '@valencets/store',
  '@valencets/reactive',
  '@valencets/ui',
  '@valencets/resultkit'
] as const

/**
 * Scaffolded projects install the whole platform, pinned to the versions
 * this CLI shipped with. The published package.json carries exact sibling
 * versions (pnpm rewrites workspace links at publish), so the pins come
 * from our own dependency map; unrewritten workspace links only occur in
 * monorepo development, where `latest` is a harmless placeholder.
 */
export function scaffoldDependencies (
  cliVersion: string,
  ownDependencies: Readonly<{ [name: string]: string }>
): { [name: string]: string } {
  const pin = (declared: string | undefined): string => {
    if (declared === undefined || declared.startsWith('workspace')) return 'latest'
    if (declared.startsWith('^') || declared.startsWith('~')) return declared
    return `^${declared}`
  }

  const deps: { [name: string]: string } = {
    '@valencets/valence': `^${cliVersion}`
  }
  for (const name of PLATFORM_PACKAGES) {
    deps[name] = pin(ownDependencies[name])
  }
  deps.tsx = pin(ownDependencies.tsx)
  return deps
}
