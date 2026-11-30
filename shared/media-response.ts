type MediaResponse = Pick<Response, 'status' | 'headers'>
type MediaRange = { valid: true; length?: number } | { valid: false }

/** 全量下载的 206 必须可证明覆盖完整文件。 */
export function validateFullMediaRange(response: MediaResponse): MediaRange {
  return validateMediaRange(response, true)
}

/** 续传只需要验证返回的字节范围，允许上游不知道文件总长。 */
export function validatePartialMediaRange(response: MediaResponse): MediaRange {
  return validateMediaRange(response, false)
}

function validateMediaRange(response: MediaResponse, requireFull: boolean): MediaRange {
  if (response.status !== 206) return { valid: true }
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
