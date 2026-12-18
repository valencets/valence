import { fromThrowable } from '@valencets/resultkit'
import { graphql } from 'graphql'
import type { GraphQLSchema, ExecutionResult } from 'graphql'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { safeReadBody, CmsErrorCode } from '@valencets/cms'
import type { RestRouteEntry, CmsInstance, CmsError } from '@valencets/cms'
import { generateGraphQLSchema } from './schema-generator.js'

interface JsonErrorResponse {
  readonly errors: ReadonlyArray<{ readonly message: string }>
}

type JsonResponse = ExecutionResult | JsonErrorResponse

interface GraphQLRequestBody {
  readonly query: string
  readonly variables?: Record<string, string | number | boolean | null> | undefined
  readonly operationName?: string | undefined
}

function isGraphQLRequestBody (value: object): value is GraphQLRequestBody {
  const obj = value as { query?: unknown }
  return typeof obj.query === 'string'
}

function sendJson (res: ServerResponse, status: number, data: JsonResponse): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(body)
}

// The body read failed: 413 above the cms body cap (1 MB), 400 for a broken
// stream. Connection: close on 413 because the rest of that body is never read.
function sendBodyError (res: ServerResponse, error: CmsError): void {
  if (res.headersSent || res.writableEnded) return
  const tooLarge = error.code === CmsErrorCode.PAYLOAD_TOO_LARGE
  const message = tooLarge ? 'Request body too large.' : 'Could not read request body.'
  res.writeHead(tooLarge ? 413 : 400, {
    'Content-Type': 'application/json',
    ...(tooLarge ? { Connection: 'close' } : {})
  })
  res.end(JSON.stringify({ errors: [{ message }] }))
}

export function createGraphQLHandler (schema: GraphQLSchema): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { errors: [{ message: 'Method not allowed. Use POST.' }] })
      return
    }

    // safeReadBody caps at 1 MB and settles on every outcome, so a dropped
    // client cannot reject inside the server's request callback.
    const read = await safeReadBody(req)
    if (read.isErr()) {
      sendBodyError(res, read.error)
      return
    }
    const rawBody = read.value

    if (rawBody.trim() === '') {
      sendJson(res, 400, { errors: [{ message: 'Request body is required.' }] })
      return
    }

    const safeJsonParse = fromThrowable(JSON.parse, () => null)
    const parseResult = safeJsonParse(rawBody)
    if (parseResult.isErr() || parseResult.value === null) {
      sendJson(res, 400, { errors: [{ message: 'Invalid JSON body.' }] })
      return
    }
    if (typeof parseResult.value !== 'object') {
      sendJson(res, 400, { errors: [{ message: 'Request body must be a JSON object.' }] })
      return
    }
    const parsed: object = parseResult.value as object

    if (!isGraphQLRequestBody(parsed)) {
      sendJson(res, 400, { errors: [{ message: 'Missing required field: query.' }] })
      return
    }

    const result = await graphql({
      schema,
      source: parsed.query,
      variableValues: parsed.variables,
      operationName: parsed.operationName
    })

    sendJson(res, 200, result)
  }
}

export function createGraphQLRoutes (cms: CmsInstance): Map<string, RestRouteEntry> {
  const schema = generateGraphQLSchema(cms.collections.getAll(), cms.api, { localization: cms.localization })
  const handler = createGraphQLHandler(schema)

  const routeEntry: RestRouteEntry = {
    POST: async (req, res, _params) => {
      await handler(req, res)
    }
  }

  const routes = new Map<string, RestRouteEntry>()
  routes.set('/graphql', routeEntry)
  return routes
}
