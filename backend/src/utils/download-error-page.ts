import type { Diagnostics } from './diagnostics'

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char] ?? char)
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** 原生下载无法由 fetch 观察，错误文档在下载框架中向发起页面回报。 */
export async function downloadErrorPage(
  response: Response,
  token: string,
  trace: Diagnostics,
): Promise<Response> {
  let code = 'DOWNLOAD_FAILED'
  let errorMessage = '暂时无法下载该资源，请重新解析后重试'
  try {
    const payload = (await response.json()) as {
      error?: { code?: unknown; message?: unknown }
    }
    if (typeof payload?.error?.code === 'string' && payload.error.code) code = payload.error.code
    if (typeof payload?.error?.message === 'string' && payload.error.message)
      errorMessage = payload.error.message
  } catch {
    /* 使用默认错误载荷，避免损坏的错误响应导致二次失败。 */
  }
  const message = {
    type: 'video-parser-download-error',
    token,
    code,
    message: errorMessage,
    requestId: trace.requestId,
    retryAfter: response.headers.get('Retry-After'),
  }
  const nonce = crypto.randomUUID()
  const encoded = escapeInlineJson(message)
  const escapedMessage = escapeHtml(errorMessage)
  const escapedRequestId = escapeHtml(trace.requestId)
  const headers = new Headers(response.headers)
  headers.delete('Content-Length')
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; base-uri 'none'; script-src 'nonce-${nonce}'`,
  )
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>下载失败</title><body><p>${escapedMessage}</p><p>请求编号：${escapedRequestId}</p><script nonce="${nonce}">parent.postMessage(${encoded}, '*')</script></body></html>`,
    { status: response.status, headers },
  )
}
