import { describe, expect, it } from 'vitest'
import { isPreviewTextItem } from '../src/components/file-preview-dialog'

/**
 * 「这个文件能不能当文本预览」的判据。
 *
 * 2026-12-03 的回归点：工作区里的 `.mjs` 被判成二进制（右栏预览直接说「不支持在线预览」）。
 * 根因是两份白名单同时不够长 —— `file-explorer` 的 `mediaTypeOf` 只认十来个扩展名（其余的
 * 一律 `application/octet-stream`），`TEXT_EXTENSIONS` 又没列 `.mjs`。这个用例把两边合起来
 * 的效果钉住：**扩展名 / 无扩展名的约定文件名都算文本**，真二进制仍然拦住。
 */
const item = (filename: string, mediaType = 'application/octet-stream') => ({
  filename,
  mediaType,
})

describe('isPreviewTextItem', () => {
  it.each([
    'index.mjs',
    'index.cjs',
    'index.mts',
    'index.cts',
    'app.tsx',
    'main.go',
    'deploy.tf',
    'README.md',
    'data.jsonl',
  ])('把开发里常见的文本扩展名当文本：%s', (name) => {
    expect(isPreviewTextItem(item(name))).toBe(true)
  })

  it.each(['Dockerfile', 'Makefile', 'LICENSE', '.gitignore', '.env', 'apps/web/Dockerfile'])(
    '没有扩展名的约定文件名也算文本：%s',
    (name) => {
      expect(isPreviewTextItem(item(name))).toBe(true)
    },
  )

  it('真二进制仍然拦住', () => {
    expect(isPreviewTextItem(item('cover.png', 'image/png'))).toBe(false)
    expect(isPreviewTextItem(item('manual.pdf', 'application/pdf'))).toBe(false)
    expect(isPreviewTextItem(item('bundle.zip'))).toBe(false)
    expect(isPreviewTextItem(item('payload.bin'))).toBe(false)
  })

  it('后端直接给了 text/* 时以它为准', () => {
    expect(isPreviewTextItem(item('weird.ext', 'text/plain'))).toBe(true)
  })
})
