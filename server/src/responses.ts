import type { ApiVersion } from '@video-parser/backend/runtime'
import {
  CORS_HEADERS,
  createDiagnostics,
  downloadErrorPage,
  ERROR_TOKEN_PATTERN,
  withDiagnostics,
} from '@video-parser/backend/http'

/** Adapter errors use the same diagnostics and native-download protocol as the core. */
export async function publicError(
  version: ApiVersion,
  status: number,
  code: string,
  message: string,
  request?: Request,
): Promise<Response> {
  const trace = createDiagnostics(version)
  const headers = new Headers(CORS_HEADERS)
  if (status === 503) headers.set('Retry-After', '1')
  let response = Response.json({ success: false, error: { code, message } }, { status, headers })
  if (request?.method === 'GET') {
    let url: URL | undefined
    try {
      url = new URL(request.url)
    } catch {
      url = undefined
    }
    const token = url?.searchParams.get('errorToken') ?? ''
    if (url?.pathname === '/api/download' && ERROR_TOKEN_PATTERN.test(token)) {
      response = await downloadErrorPage(response, token, trace)
    }
  }
  return withDiagnostics(response, trace)
}
