'use client'

import dynamic from 'next/dynamic'
import type { ReactNode } from 'react'
import { cn } from '@repo/ui'
import { useTheme } from '@/stores/theme.store'
// 副作用 import：把 Monaco 的 AMD loader 指到本站 `/monaco/vs`（本地资源，不走 CDN）
import './monaco-loader'

/**
 * Monaco 编辑器（可编辑 / 只读）—— 后台所有**代码与 JSON** 的统一入口。
 *
 * 为什么要统一：同一个后台里出现过三种编辑面（CodeMirror / textarea / 单行 input），
 * 快捷键、行号、括号配对、主题各不一样；换成同一个 Monaco 之后，用户只要学一次，
 * 也不再多维护一份"代码编辑器"的实现。
 *
 * 取舍：
 * - 体积：Monaco 是 IDE 级（~MB + worker），所以 `dynamic(ssr:false)`，只有真正打开编辑面才拉 chunk；
 * - 主题：跟随后台的明暗（`vs` / `vs-dark`），不自己定义配色；
 * - **受控字符串**：编辑中允许暂时非法（JSON 的合法性由调用方用 `footer` 提示，不在打字时纠正）。
 */
const MonacoEditor = dynamic(() => import('@monaco-editor/react').then((mod) => mod.Editor), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
      正在加载编辑器…
    </div>
  ),
})

export function MonacoTextEditor({
  value,
  onChange,
  language = 'plaintext',
  height = 260,
  readOnly = false,
  placeholder,
  className,
  /** 编辑器下方一行：状态 / 提示 / 格式化按钮（JSON 用它，纯代码不需要） */
  footer,
  /** ⌘S / Ctrl+S：Monaco 会先吃掉这个组合键，必须从编辑器里转出来 */
  onSave,
  /** 铺满父容器（父级要是 flex 且有确定高度）：技能编辑器用它占满正文画布 */
  fill = false,
}: {
  value: string
  onChange?: (next: string) => void
  /** Monaco 语言 id（`json` / `typescript` / `python` / `markdown` …），未知按纯文本 */
  language?: string
  /** 高度：数字按 px，也接受 `'62vh'` 这类相对值（技能编辑器用它铺满画布） */
  height?: number | string
  readOnly?: boolean
  placeholder?: string
  className?: string
  footer?: ReactNode
  onSave?: () => void
  fill?: boolean
}) {
  const { dark } = useTheme()
  return (
    <div className={cn('flex flex-col gap-1.5', fill && 'min-h-0 flex-1', className)}>
      <div
        className={cn(
          'overflow-hidden rounded-lg bg-surface-2 ring-1 ring-inset ring-border',
          fill && 'min-h-0 flex-1',
        )}
      >
        <div
          style={{ height: fill ? '100%' : typeof height === 'number' ? `${height}px` : height }}
        >
          <MonacoEditor
            height="100%"
            language={language}
            value={value}
            theme={dark ? 'vs-dark' : 'vs'}
            onMount={(editor, monaco) => {
              if (!onSave) return
              editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSave())
            }}
            onChange={(next) => onChange?.(next ?? '')}
            options={{
              readOnly,
              domReadOnly: readOnly,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              wordWrap: 'on',
              fontSize: 12,
              tabSize: 2,
              lineNumbers: 'on',
              renderLineHighlight: 'none',
              automaticLayout: true,
              folding: true,
              padding: { top: 10, bottom: 10 },
              scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
              ...(placeholder ? { placeholder } : {}),
            }}
          />
        </div>
      </div>
      {footer ? <div className="text-[11px]">{footer}</div> : null}
    </div>
  )
}
