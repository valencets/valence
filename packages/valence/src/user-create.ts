import { Writable } from 'node:stream'
import { ResultAsync } from '@valencets/resultkit'
import type { DbPool } from '@valencets/db'
import { askWithDefault, createPromptQueue } from './init-steps.js'

export interface AdminAnswers {
  readonly email: string
  readonly password: string
  readonly name: string
}

interface LineSource {
  on (event: 'line', fn: (line: string) => void): unknown
  on (event: 'close', fn: () => void): unknown
}

/**
 * Asks for email, password and name. Piped stdin answers in order (the
 * old readline loop lost buffered lines and exited 0 having done
 * nothing); `setMuted` stops terminal echo while the password is typed.
 */
export async function collectAdminAnswers (
  input: LineSource,
  write: (prompt: string) => void,
  setMuted: (muted: boolean) => void
): Promise<AdminAnswers> {
  const queue = createPromptQueue(input, write)
  const email = await askWithDefault(queue, 'Email', 'admin@localhost')
  const passwordAnswer = askWithDefault(queue, 'Password (hidden)', '')
  setMuted(true)
  const password = await passwordAnswer
  setMuted(false)
  const name = await askWithDefault(queue, 'Name', 'Admin')
  return { email, password, name }
}

export interface MutableOutput {
  readonly stream: Writable
  readonly setMuted: (muted: boolean) => void
}

/** Output for readline that can swallow echoed keystrokes. */
export function createMutableOutput (target: NodeJS.WritableStream): MutableOutput {
  let muted = false
  const stream = new Writable({
    write (chunk: Buffer | string, _encoding, callback) {
      if (!muted) target.write(chunk)
      callback()
    }
  })
  return {
    stream,
    setMuted: (next: boolean) => {
      if (muted && !next) target.write('\n')
      muted = next
    }
  }
}

export interface AdminRow {
  readonly email: string
  readonly passwordHash: string
  readonly name: string
}

export interface UserCreateError {
  readonly message: string
}

export function insertAdminUser (pool: DbPool, row: AdminRow): ResultAsync<void, UserCreateError> {
  return ResultAsync.fromPromise(
    pool.sql`
      INSERT INTO "users" ("id", "email", "password_hash", "name", "role")
      VALUES (gen_random_uuid(), ${row.email}, ${row.passwordHash}, ${row.name}, 'admin')
    `,
    (cause) => ({ message: String(Reflect.get(Object(cause), 'message') ?? 'unknown error') })
  ).map(() => undefined)
}
