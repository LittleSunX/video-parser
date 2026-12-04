type MediaResponse = Pick<Response, 'status' | 'headers'>
type MediaRange = { valid: true; length?: number } | { valid: false }

/** 全量下载的 206 必须可证明覆盖完整文件。 */
export function validateFullMediaRange(response: MediaResponse): MediaRange {
  return validateMediaRange(response, true, false)
}

/** 续传只需要验证返回的字节范围，允许上游不知道文件总长。 */
export function validatePartialMediaRange(response: MediaResponse): MediaRange {
  return validateMediaRange(response, false, false)
}

/** 服务端代理可读取全部响应头：对 200 也严格校验 Content-Length 格式并核对完整字节数。 */
export function validateProxyMediaRange(response: MediaResponse, partial: boolean): MediaRange {
  return validateMediaRange(response, !partial, true)
}

function validateMediaRange(
  response: MediaResponse,
  requireFull: boolean,
  strictFullLength: boolean,
): MediaRange {
  if (response.status !== 206) {
    if (!strictFullLength) return { valid: true }
    const lengthHeader = response.headers.get('Content-Length')
    if (lengthHeader === null) return { valid: true }
    const trimmed = lengthHeader.trim()
    if (!/^\d+$/.test(trimmed)) return { valid: false }
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return { valid: false }
    const encoding = response.headers.get('Content-Encoding')?.trim().toLowerCase()
    if (encoding && encoding !== 'identity') return { valid: false }
    return { valid: true, length: parsed }
  }
  const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
    response.headers.get('Content-Range')?.trim() ?? '',
  )
  if (!range) return { valid: false }
  const start = Number(range[1])
  const end = Number(range[2])
  const total = range[3] === '*' ? undefined : Number(range[3])
  const rangeLength = end - start + 1
  if (
    ![start, end, rangeLength].every(Number.isSafeInteger) ||
    end < start ||
    (total !== undefined && (!Number.isSafeInteger(total) || end >= total)) ||
    (requireFull && (start !== 0 || total !== rangeLength))
  )
    return { valid: false }

  const encoding = response.headers.get('Content-Encoding')?.trim().toLowerCase()
  const length = response.headers.get('Content-Length')
  // 范围描述编码后的字节；不能用浏览器解码后的内容冒充该范围。
  if (
    (encoding && encoding !== 'identity') ||
    (length !== null && (!/^\d+$/.test(length.trim()) || Number(length) !== rangeLength))
  )
    return { valid: false }
  return { valid: true, length: rangeLength }
}
