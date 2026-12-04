'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  cn,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@repo/ui'
import type { AiAvailableModelModel } from '@repo/shared'
import { CheckIcon, ChevronsUpDownIcon, SearchIcon } from 'lucide-react'
import { useAvailableModels } from './use-available-models'

/**
 * 输入模态标记（图片 / 文件）。
 *
 * 为什么要显示出来："这个模型能不能收图"是**选了之后才知道就太晚**的信息 ——
 * 用户粘了图、点了发送，才被告知"当前模型读不了图片"，等于让他白做一遍。
 *
 * **未声明（`null`）不标**：不写"不支持"，也不写"支持" —— 我们确实不知道，
 * 标了反而让人以为结论有依据（会话页那边也一样，未声明只提醒、不拦）。
 */
function ModelModalityBadges({ inputModalities }: { inputModalities: string[] | null }) {
  const modalities = inputModalities ?? []
  const hasImage = modalities.includes('image')
  const hasFile = modalities.includes('file')
  if (!hasImage && !hasFile) return null
  return (
    <span className="flex shrink-0 items-center gap-1">
      {hasImage ? (
        <Badge variant="outline" className="px-1 py-0 text-[10px]">
          图
        </Badge>
      ) : null}
      {hasFile ? (
        <Badge variant="outline" className="px-1 py-0 text-[10px]">
          文件
        </Badge>
      ) : null}
    </span>
  )
}

/** 供应商首字母色片：不加载 models.dev 的远程图标，离线也不会有半张空白 */
const ProviderGlyph = ({ name }: { name: string }) => (
  <span
    aria-hidden
    className="grid size-5 shrink-0 place-items-center rounded-md bg-surface-3 text-[10px] font-medium text-muted-foreground"
  >
    {Array.from(name)[0] ?? '?'}
  </span>
)

/**
 * 模型选择器（输入区右侧）—— **只列后台配过且启用的模型**。
 *
 * 数据源是 `POST /agent/models`（服务端按"供应商启用 + 模型启用"过滤，见设计文档 §4.9）：
 * 选择器里能看到的每一个模型都是确定能用的，不存在"选了之后才发现不能用"。
 *
 * 形态（2026-12-04 用户口径）：**气泡里按供应商分组，每家是一个可展开的折叠项**，
 * 展开才看它的模型清单 —— 模型多起来时（一家十几条）平铺会把整屏占满、也看不出"这是哪家的"。
 * 默认展开**当前选中模型所在的那一家**，其余收着；搜索时自动展开命中的家。
 */
export function ModelPicker({
  value,
  onChange,
  disabled,
}: {
  /** 当前选中的 `ai_models.id`（未选 = 用服务端默认） */
  value?: string
  onChange: (modelId: string) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  /** 打开弹层时把焦点放到搜索框：模型多时用户第一件事就是搜 */
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    // 等 popover 完成挂载再聚焦（Base UI 的弹层是异步插入的）
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  const { models, current, isFetching, isError, error, refetch } = useAvailableModels(value)

  /** 按供应商分组（保持服务端返回顺序，不做二次排序） */
  const grouped = useMemo(() => {
    const byProvider = new Map<string, AiAvailableModelModel[]>()
    for (const model of models) {
      const list = byProvider.get(model.providerName)
      if (list) list.push(model)
      else byProvider.set(model.providerName, [model])
    }
    return [...byProvider.entries()]
  }, [models])

  const searching = keyword.trim() !== ''
  /** 搜索时只留命中的模型与它们的供应商；没命中的家不出现 */
  const visibleGroups = useMemo(() => {
    if (!searching) return grouped
    const needle = keyword.trim().toLowerCase()
    return grouped
      .map(
        ([providerName, items]) =>
          [
            providerName,
            items.filter((model) =>
              `${model.displayName} ${model.modelRef}`.toLowerCase().includes(needle),
            ),
          ] as [string, AiAvailableModelModel[]],
      )
      .filter(([, items]) => items.length > 0)
  }, [grouped, keyword, searching])

  /**
   * 展开哪几家：默认是"当前选中模型所在的那一家"（没有选中就第一家）；
   * 搜索时全部展开（否则用户还得再点一次才知道命中在哪家）。
   */
  const defaultExpanded = useMemo(() => {
    const owner = grouped.find(([, items]) => items.some((model) => model.id === current?.id))
    const first = owner ?? grouped[0]
    return first ? [first[0]] : []
  }, [grouped, current?.id])
  const [expanded, setExpanded] = useState<string[] | null>(null)
  const expandedValue = searching
    ? visibleGroups.map(([providerName]) => providerName)
    : (expanded ?? defaultExpanded)

  /**
   * 三种状态必须分清（踩过）：**加载失败** ≠ **确实没配模型**。
   *
   * 早先只判断"空数组"，于是 401（AI 接口曾只认前台用户守卫）也被显示成
   * "还没有可用的模型：请到模型管理添加" —— 把真实的鉴权错误伪装成配置问题，
   * 用户会跑去后台白折腾一圈。现在错误单独提示并给重试。
   */
  if (isError) {
    return (
      <Button
        variant="destructive"
        size="xs"
        onClick={refetch}
        title={error instanceof Error ? error.message : String(error)}
      >
        模型清单加载失败，点击重试
      </Button>
    )
  }
  if (isFetching && models.length === 0) {
    return (
      <Badge variant="outline" className="text-muted-foreground">
        正在加载模型…
      </Badge>
    )
  }
  if (models.length === 0) {
    return (
      <Badge variant="outline" className="text-muted-foreground">
        还没有可用的模型：请到「模型管理」添加供应商并启用模型
      </Badge>
    )
  }

  const choose = (model: AiAvailableModelModel): void => {
    onChange(model.id)
    setOpen(false)
    setKeyword('')
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setKeyword('')
          setExpanded(null)
        }
      }}
    >
      <PopoverTrigger
        render={
          /**
           * 390px 的输入区 footer 只有 ~346px，模型按钮原来的 224px（`max-w-56`）加上
           * 文件权限、附件按钮就没有余量了 —— 窄屏收到 160px（`max-w-40`），名字本就
           * `truncate`，完整名字在下拉里。`sm:` 起仍按 224px，桌面（≥1024）一字未变。
           */
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            className="max-w-40 gap-2 sm:max-w-56"
          />
        }
      >
        <span className="truncate">{current?.displayName ?? '选择模型'}</span>
        {current ? <ModelModalityBadges inputModalities={current.inputModalities} /> : null}
        <ChevronsUpDownIcon className="size-3.5 shrink-0 opacity-60" />
      </PopoverTrigger>

      <PopoverContent side="top" align="end" sideOffset={6} className="w-80 gap-0 p-0">
        <div className="flex items-center gap-2 border-b border-border/60 px-2.5 py-2">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <Input
            ref={searchRef}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索模型 / 标识…"
            aria-label="搜索模型"
            className="h-6 bg-transparent px-1 ring-0 focus-visible:ring-0"
          />
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {visibleGroups.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">没有匹配的模型</p>
          ) : (
            <Accordion
              className="gap-0"
              value={expandedValue}
              onValueChange={(next) => setExpanded(next as string[])}
            >
              {visibleGroups.map(([providerName, items]) => {
                const holdsCurrent = items.some((model) => model.id === current?.id)
                return (
                  <AccordionItem key={providerName} value={providerName} className="not-last:pb-0">
                    <AccordionTrigger className="gap-2 rounded-md px-2 py-2 text-xs font-normal hover:bg-surface-2 hover:no-underline">
                      <span className="flex min-w-0 items-center gap-2">
                        <ProviderGlyph name={providerName} />
                        <span className="truncate font-medium">{providerName}</span>
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {items.length}
                        </span>
                        {/* 收起来的时候也要能看出"当前用的是这家的" */}
                        {holdsCurrent && expandedValue.includes(providerName) === false ? (
                          <span className="shrink-0 rounded bg-brand/12 px-1 text-[10px] text-brand">
                            当前
                          </span>
                        ) : null}
                      </span>
                    </AccordionTrigger>
                    <AccordionContent className="pb-1">
                      <div className="flex flex-col">
                        {items.map((model) => {
                          const selected = current?.id === model.id
                          return (
                            <button
                              key={model.id}
                              type="button"
                              onClick={() => choose(model)}
                              className={cn(
                                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                                selected ? 'bg-brand/10 text-brand' : 'hover:bg-surface-2',
                              )}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate">{model.displayName}</span>
                                <span
                                  className="block truncate font-mono text-[10px] text-muted-foreground"
                                  title={model.modelRef}
                                >
                                  {model.modelRef}
                                </span>
                              </span>
                              <ModelModalityBadges inputModalities={model.inputModalities} />
                              {model.contextWindow ? (
                                <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                                  {Math.round(model.contextWindow / 1000)}K
                                </span>
                              ) : null}
                              {selected ? (
                                <CheckIcon className="size-3.5 shrink-0" aria-hidden />
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                )
              })}
            </Accordion>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
