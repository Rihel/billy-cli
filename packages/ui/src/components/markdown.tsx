'use client'

import * as React from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'

import { cn } from '#lib/utils'

export type MarkdownProps = {
  /** Markdown 源文本 */
  content: string
  /** 容器 className */
  className?: string
  /** 覆盖默认元素渲染（按元素名与内置样式合并，传入同名元素即整体替换） */
  components?: Components
}

/**
 * 每个 markdown 元素的渲染样式（Tailwind + shadcn 主题 token，统一 radius 体系：
 * 代码块 / 引用 / 图片用 rounded-lg，行内代码用 rounded-md）。
 */
const markdownComponents: Components = {
  h1: ({ children }) => (
    <h1 className="mb-4 mt-8 scroll-m-20 border-b border-border pb-2 text-2xl font-semibold tracking-tight">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mb-3 mt-8 scroll-m-20 border-b border-border pb-2 text-xl font-semibold tracking-tight">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mb-2 mt-6 scroll-m-20 text-lg font-semibold tracking-tight">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mb-2 mt-6 scroll-m-20 text-base font-semibold tracking-tight">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="mb-2 mt-6 scroll-m-20 text-sm font-semibold tracking-tight">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="mb-2 mt-6 scroll-m-20 text-sm font-semibold tracking-tight">{children}</h6>
  ),
  p: ({ children }) => <p className="my-4 leading-[1.75]">{children}</p>,
  a: ({ href, children }) => {
    const external = typeof href === 'string' && /^https?:\/\//i.test(href)
    return (
      <a
        href={href}
        className="break-words font-medium text-foreground underline decoration-brand/40 underline-offset-[3px] transition-colors hover:text-brand hover:decoration-brand"
        {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
      >
        {children}
      </a>
    )
  },
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="line-through">{children}</del>,
  hr: () => <hr className="my-8 border-border" />,
  ul: ({ className, children, ...props }) => (
    <ul
      className={cn(
        'my-4 list-disc pl-6',
        className?.includes('contains-task-list') && 'list-none pl-1',
        className,
      )}
      {...props}
    >
      {children}
    </ul>
  ),
  ol: ({ className, children, ...props }) => (
    <ol className={cn('my-4 list-decimal pl-6', className)} {...props}>
      {children}
    </ol>
  ),
  li: ({ className, children, ...props }) => (
    <li
      className={cn(
        'my-1.5 leading-relaxed',
        className?.includes('task-list-item') && 'flex items-start gap-2',
        className,
      )}
      {...props}
    >
      {children}
    </li>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-4 rounded-r-md border-l-4 border-border bg-muted/40 py-1 pl-4 pr-4 text-muted-foreground">
      {children}
    </blockquote>
  ),
  code: ({ className, children, ...props }) => {
    // 代码块（rehype-highlight 会附加 hljs / language-* 类），否则为行内代码
    const isBlock = /language-|hljs/.test(className ?? '')
    if (isBlock) {
      return (
        <code
          className={cn(
            'block bg-transparent p-0 font-mono text-[0.8125rem] leading-relaxed',
            className,
          )}
          {...props}
        >
          {children}
        </code>
      )
    }
    return (
      <code
        className={cn(
          'rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[0.875em]',
          className,
        )}
        {...props}
      >
        {children}
      </code>
    )
  },
  pre: ({ children }) => (
    <pre className="my-4 overflow-x-auto rounded-lg border border-border bg-muted p-4 text-[0.8125rem] leading-relaxed">
      {children}
    </pre>
  ),
  // 与聊天正文同一套：短列不折行、长列封顶 22rem，超宽横向滚动；
  // `scroll-x-hint` 给左右边缘的浅阴影提示（能滚才出现，见 globals.css）
  table: ({ children }) => (
    <div className="scroll-x-hint my-4 w-full overflow-x-auto">
      <table className="w-max min-w-full table-auto border-collapse text-sm">{children}</table>
    </div>
  ),
  thead: ({ className, children, ...props }) => (
    <thead className={cn('border-border/60 border-b text-muted-foreground', className)} {...props}>
      {children}
    </thead>
  ),
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ className, children, ...props }) => (
    <tr className={cn('border-border/60 border-b last:border-0', className)} {...props}>
      {children}
    </tr>
  ),
  th: ({ className, children, ...props }) => (
    <th
      className={cn('px-3 py-2 text-left align-top font-semibold whitespace-nowrap', className)}
      {...props}
    >
      {children}
    </th>
  ),
  td: ({ className, children, ...props }) => (
    <td className={cn('px-3 py-2 align-top', className)} {...props}>
      <div className="max-w-[22rem] whitespace-normal break-words">{children}</div>
    </td>
  ),
  input: ({ className, ...props }) => (
    <input className={cn('mt-1 size-4 shrink-0 accent-primary', className)} {...props} />
  ),
  img: ({ src, alt }) => <img src={src} alt={alt} className="my-4 max-w-full rounded-lg" />,
}

/**
 * Markdown 文档渲染组件。
 *
 * - 基于 react-markdown，默认支持 GFM（表格 / 任务列表 / 删除线 / 自动链接）；
 * - 每个元素都有内置渲染样式（见 markdownComponents），支持按元素覆盖；
 * - 代码块经 rehype-highlight（highlight.js）语法高亮，token 色在 globals.css
 *   的 `--md-hl-*` 变量，随明暗模式切换；
 * - 出于安全默认不渲染原始 HTML（react-markdown 默认剥离），如确需渲染请自行
 *   接入 rehype-raw 并做好消毒。
 */
export function Markdown({ content, className, components }: MarkdownProps) {
  return (
    <div className={cn('markdown min-w-0 text-sm', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{ ...markdownComponents, ...components }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}
