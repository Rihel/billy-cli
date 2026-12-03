'use client'

import { useMemo } from 'react'
import { Button } from '@repo/ui'
import { AlertCircleIcon, CheckIcon, WandSparklesIcon } from 'lucide-react'
import { MonacoTextEditor } from './monaco-text-editor'

/** JSON 合法性：空串视为合法（很多字段"留空 = 用默认值"） */
const parseState = (value: string): { ok: boolean; message?: string } => {
  if (value.trim() === '') return { ok: true }
  try {
    JSON.parse(value)
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * JSON 编辑器（Monaco）—— 后台所有 JSON 输入统一用它，不再用 `<Textarea>` / 单行 `<Input>`。
 *
 * 为什么换掉 textarea：JSON 有括号 / 引号 / 缩进，纯文本框里改一段配置只能靠眼睛数括号；
 * Monaco 自带高亮、括号配对、缩进与折叠，同一个东西出错时也更容易一眼看到位置。
 *
 * 三条边界：
 * 1. **受控的是字符串**：编辑过程中允许出现非法 JSON（否则打字打一半就被"修正"），
 *    合法性只用来显示提示 + 保存前由调用方校验；
 * 2. **动态加载**：Monaco 体积大，只在真正打开表单时才拉 chunk（见 `MonacoTextEditor`）；
 * 3. **不自己拍板尺寸**：`height` 由调用方按场景给（弹窗里 240、卡片里 160），默认 220。
 */
export function JsonEditor({
  value,
  onChange,
  height = 220,
  readOnly = false,
  placeholder,
  className,
  /** 关闭自带的格式化按钮（表单里空间紧张时可关） */
  showToolbar = true,
  /** 保存前的校验提示：由调用方传入，比如"必须是数组" */
  extraHint,
}: {
  value: string
  onChange?: (next: string) => void
  height?: number
  readOnly?: boolean
  placeholder?: string
  className?: string
  showToolbar?: boolean
  extraHint?: string
}) {
  const state = useMemo(() => parseState(value), [value])

  const handleFormat = (): void => {
    if (!onChange) return
    try {
      onChange(JSON.stringify(JSON.parse(value), null, 2))
    } catch {
      // 非法 JSON 不格式化：保持原样，让用户先修
    }
  }

  return (
    <MonacoTextEditor
      value={value}
      onChange={onChange}
      language="json"
      height={height}
      readOnly={readOnly}
      placeholder={placeholder}
      className={className}
      footer={
        <div className="flex items-center justify-between gap-2">
          <span
            className={
              state.ok
                ? 'flex min-w-0 items-center gap-1 text-muted-foreground'
                : 'flex min-w-0 items-center gap-1 text-destructive'
            }
          >
            {state.ok ? (
              <CheckIcon className="size-3 shrink-0" />
            ) : (
              <AlertCircleIcon className="size-3 shrink-0" />
            )}
            <span className="truncate">
              {state.ok ? (extraHint ?? 'JSON 合法') : `JSON 不合法：${state.message}`}
            </span>
          </span>
          {showToolbar && !readOnly ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 shrink-0 px-2 text-[11px]"
              disabled={!state.ok || !onChange}
              onClick={handleFormat}
            >
              <WandSparklesIcon className="size-3" />
              格式化
            </Button>
          ) : null}
        </div>
      }
    />
  )
}
