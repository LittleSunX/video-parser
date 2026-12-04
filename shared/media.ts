const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
}

const MEDIA_FALLBACK_EXTENSIONS: Record<string, string> = {
  ...IMAGE_EXTENSIONS,
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
}

const TRAILING_FILE_EXTENSION = /\.[a-z][a-z0-9]{0,5}$/i

const DANGEROUS_DOWNLOAD_EXTENSION =
  /\.(?:html?|xhtml|svgz?|xml|m?js|cjs|exe|bat|cmd|sh|ps1|vbs|scr|msi|dll|com|pif|hta|jar)$/i

function stripTrailingDots(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '.') end -= 1
  return value.slice(0, end)
}

/** 仅根据明确的图片 MIME 修正后缀；保留数字版本段（如 v2.0）并仅替换明确扩展名。 */
export function imageFilename(filename: string, contentType: string | null): string {
  const mime = contentType?.split(';')[0].trim().toLowerCase() ?? ''
  const extension = IMAGE_EXTENSIONS[mime]
  if (!extension) return filename
  const clean = stripTrailingDots(filename)
  const base = clean.replace(TRAILING_FILE_EXTENSION, '') || 'image'
  return base + '.' + extension
}

/** 下载响应头使用：保留图片 MIME 修正，同时防止透传可执行或网页后缀（如 .html/.svg/.exe）。 */
export function safeDownloadFilename(filename: string, contentType: string | null): string {
  let neutralized = stripTrailingDots(filename)
  while (DANGEROUS_DOWNLOAD_EXTENSION.test(neutralized)) {
    neutralized = stripTrailingDots(neutralized.replace(DANGEROUS_DOWNLOAD_EXTENSION, ''))
  }
  const strippedDangerous = neutralized !== stripTrailingDots(filename)
  const baseName = neutralized || 'download'
  const adjusted = imageFilename(baseName, contentType)
  if (!strippedDangerous) return adjusted
  if (adjusted !== baseName) return adjusted
  const mime = contentType?.split(';')[0].trim().toLowerCase() ?? ''
  const extension = MEDIA_FALLBACK_EXTENSIONS[mime] ?? 'bin'
  return baseName + '.' + extension
}
