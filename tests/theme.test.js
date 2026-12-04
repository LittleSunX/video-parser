import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

function loadStyles(entryUrl) {
  const source = readFileSync(entryUrl, 'utf8')
  return source.replace(/@import\s+['"]([^'"]+)['"]\s*;/g, (_match, relativePath) =>
    loadStyles(new URL(relativePath, entryUrl)),
  )
}

const styles = loadStyles(new URL('../frontend/src/styles.css', import.meta.url))

function declarations(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const block = styles.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`))?.[1]
  if (!block) throw new Error(`Missing CSS rule: ${selector}`)
  return Object.fromEntries(
    block
      .split(';')
      .map((declaration) => declaration.trim())
      .filter(Boolean)
      .map((declaration) => {
        const colon = declaration.indexOf(':')
        return [declaration.slice(0, colon), declaration.slice(colon + 1).trim()]
      }),
  )
}

function resolveColor(value, root = declarations(':root')) {
  const match = value?.match(/^var\((--[^)]+)\)$/)
  return match ? root[match[1]] : value
}

function contrastRatio(hexA, hexB) {
  const luminance = (hex) => {
    const channels = [1, 3, 5]
      .map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
  }
  const lighter = Math.max(luminance(hexA), luminance(hexB))
  const darker = Math.min(luminance(hexA), luminance(hexB))
  return (lighter + 0.05) / (darker + 0.05)
}

test('the shared palette uses the approved neutral-light colors and semantic tokens', () => {
  expect(declarations(':root')).toMatchObject({
    color: 'var(--ink)',
    background: 'var(--page)',
    '--page': '#f5f6f7',
    '--paper': '#ffffff',
    '--ink': '#25282d',
    '--muted': '#656b74',
    '--line': '#e4e7ea',
    '--accent': '#25282d',
    '--accent-hover': '#3a3f46',
    '--soft': '#eceef0',
    '--focus-border': '#5b636d',
    '--status-ok': '#4f8a68',
    '--error-ink': '#983f2d',
    '--warning-ink': '#805d31',
  })
})

test('interactive and translucent surfaces do not retain the previous warm palette and meet focus contrast', () => {
  const root = declarations(':root')
  const focus = declarations('.input-row:focus-within')
  expect(focus).toMatchObject({
    'border-color': 'var(--focus-border)',
    'box-shadow': '0 0 0 3px var(--focus-ring)',
  })
  expect(contrastRatio(resolveColor(focus['border-color'], root), root['--paper'])).toBeGreaterThan(
    3,
  )
  expect(declarations('.parse-button:hover:not(:disabled)').background).toBe('var(--accent-hover)')
  expect(styles).not.toMatch(
    /#(?:fffcf6|ded8cc|423223|322e28|191713|231f1b|fffaf4)(?:[0-9a-f]{2})?\b/i,
  )
  expect(resolveColor(declarations('.error-card').color, root)).toBe('#983f2d')
  expect(resolveColor(declarations('.warning-card').color, root)).toBe('#805d31')
  expect(resolveColor(declarations('.download-task.is-failed .task-heading').color, root)).toBe(
    '#983f2d',
  )
})

test('only the platform support dot uses muted green, leaving its label and other status dots unchanged', () => {
  const root = declarations(':root')
  expect(resolveColor(declarations('.platform-support > span').background, root)).toBe('#4f8a68')
  expect(declarations('.platform-support').color).toBe('var(--muted)')
  expect(declarations('.result-status > span').background).toBe('var(--accent)')
})

test('toast overlay sits above the fixed mobile download bar and dialog padding stays inside dialog-shell', () => {
  expect(Number(declarations('.toast-region')['z-index'])).toBeGreaterThan(
    Number(declarations('.mobile-download-bar')['z-index'] ?? 20),
  )
  expect(declarations('.image-dialog').padding).toBe('0')
  expect(declarations('.dialog-shell').padding).toBe('18px')
})

test('browser chrome, referrer policy, and startup recovery use the same neutral palette', () => {
  const html = readFileSync(new URL('../frontend/index.html', import.meta.url), 'utf8')
  const favicon = readFileSync(new URL('../frontend/public/favicon.svg', import.meta.url), 'utf8')
  const themeColor = html.match(/<meta name="theme-color" content="([^"]+)"/)?.[1]
  expect(themeColor).toBe(declarations(':root')['--page'])
  expect(html).toContain('<meta name="referrer" content="no-referrer" />')
  expect(html).toMatch(/id="app-startup"[^>]*style="[^"]*color: #25282d;/)
  expect(html).toContain('<a href="./" style="color: #25282d">刷新页面</a>')
  expect([...favicon.matchAll(/fill="(#[a-f0-9]+)"/g)].map((match) => match[1])).toEqual([
    '#25282d',
    '#ffffff',
    '#cbd0d6',
  ])
})
