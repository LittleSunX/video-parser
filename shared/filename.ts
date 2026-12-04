const ILLEGAL_FILENAME_CHARS =
  /[<>:"/\\|?*\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

function trimEdgeDotsAndSpaces(value: string, trimLeading: boolean): string {
  let start = 0
  let end = value.length
  if (trimLeading) {
    while (start < end && (value[start] === '.' || value[start] === ' ')) start += 1
  }
  while (end > start && (value[end - 1] === '.' || value[end - 1] === ' ')) end -= 1
  return value.slice(start, end)
}

/** 保持原有 UTF-16 长度上限，避免截断代理对；替换原本就不完整的代理项。 */
export function truncateFilename(value: string, maxLength: number): string {
  let result = ''
  for (const character of value) {
    const code = character.charCodeAt(0)
    const safeCharacter =
      character.length === 1 && code >= 0xd800 && code <= 0xdfff ? '\uFFFD' : character
    if (result.length + safeCharacter.length > maxLength) break
    result += safeCharacter
  }
  return result
}

/** 清理文件名片段中的控制字符、Bidi 控制符、路径分隔符与非法符号，并限制长度。 */
export function sanitizeFilenamePart(value: string | undefined, maxLength = 48): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(ILLEGAL_FILENAME_CHARS, '').replace(/\s+/g, ' ').trim()
  return trimEdgeDotsAndSpaces(truncateFilename(cleaned, maxLength), false)
}

/** 清理完整下载文件名，拒绝点路径、隐藏名前缀、Bidi 欺骗字符与 Windows 保留设备名。 */
export function sanitizeDownloadFilename(value: string | undefined, maxLength = 180): string {
  if (typeof value !== 'string') return 'download'
  const cleaned = trimEdgeDotsAndSpaces(
    value.replace(ILLEGAL_FILENAME_CHARS, '').replace(/\s+/g, ' ').trim(),
    true,
  )
  let result = trimEdgeDotsAndSpaces(truncateFilename(cleaned, maxLength), true)
  if (!result) return 'download'
  const dot = result.indexOf('.')
  const stem = dot >= 0 ? result.slice(0, dot) : result
  if (WINDOWS_RESERVED_NAME.test(stem)) {
    result = trimEdgeDotsAndSpaces(truncateFilename('_' + result, maxLength), true)
  }
  return result || 'download'
}

/** RFC 8187 / RFC 5987 兼容的 filename* 编码。 */
export function encodeRfc8187Value(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
  )
}
