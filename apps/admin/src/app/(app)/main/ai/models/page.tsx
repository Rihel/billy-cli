'use client'

import { AI_MODALITIES, AiModality, AiModelMode, compactCount } from '@repo/shared'
import { useServerClient } from '@/lib/server-client'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Checkbox,
  cn,
  ConfirmAction,
  DictSelect,
  DictTag,
  DisplayValue,
  EllipsisText,
  IconText,
  Input,
  ModalForm,
  PageToolbar,
  RefreshButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tag,
  toastError,
  toastSuccess,
  useDisclosure,
  Label,
} from '@repo/ui'
import type { FormFieldContext, FormItem } from '@repo/ui'
import { AiModelSource, AiProviderKind } from '@repo/shared'
import type {
  AiModelCreateDto,
  AiModelModel,
  AiModelUpdateDto,
  AiProviderCreateDto,
  AiProviderModel,
  AiProviderSyncResultModel,
  AiProviderTestDto,
  AiProviderTestResultModel,
  AiProviderUpdateDto,
} from '@repo/shared'
import {
  BoxesIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudDownloadIcon,
  PencilIcon,
  PlugZapIcon,
  PlusIcon,
  SearchIcon,
} from 'lucide-react'

/** 供应商列表每页条数（供应商很少，固定 10 条；模型区另有自己的每页选择） */
const PROVIDER_PAGE_SIZE = 10

/**
 * 模型管理（`/main/ai/models`）—— AI 能力的入口：**agent 运行时只能使用这里启用过的模型**（设计 §4.9）。
 *
 * 两步走的工作流（这也是页面的上下两半）：
 * 1. **配供应商**（上半页）：哪家（`kind`）/ 什么地址（`baseUrl`）/ 什么密钥（`apiKey`，只进不出）；
 *    存之前可以先「连通性测试」，配错了当场就知道；
 * 2. **同步 + 启用模型**（下半页）：从供应商的「列模型」接口把明细拉回来（幂等 upsert），
 *    再逐条启用要用的模型。自建网关 `/models` 拉不全时用手工新增补齐（同步不覆盖手工模型）。
 *
 * 三条与后端约定绑定的口径：
 * - **密钥只有两个出口**：`apiKeyHint`（`sk-…abcd`）与 `hasApiKey`；明文永远不回传；
 * - **写密钥只有一条入口**：`apiKey` —— `update` 时省略 = 不改，空串 = 清空（本页留空 = 省略，
 *   勾选「清空已存密钥」= 空串）；
 * - **同步不动人的决定**：模型启停不被同步覆盖；本次未返回的模型只在列表里标注，绝不自动禁用。
 */

/** 供应商表单值 */
type ProviderForm = {
  name: string
  kind: string
  slug: string
  baseUrl: string
  apiKey: string
  /** 编辑时的显式动作：勾选 = 提交空串清空已存密钥（新建时不出现） */
  clearApiKey: boolean
  enabled: boolean
}

/** 模型表单值（手工新增 / 编辑共用；`modelKey` 不可改） */
type ModelForm = {
  modelKey: string
  displayName: string
  contextWindow?: number
  maxOutputTokens?: number
  enabled: boolean
  /** 模型类型（见 `AiModelMode`） */
  mode: string
  /**
   * 输入模态（多选）。
   *
   * `undefined` = **未声明**（供应商没给、人也没填）→ 附件不拦，只提醒；
   * `[]` = 明确声明什么输入都不支持 → 图片 / 文件会被拦下。
   */
  inputModalities?: string[]
  /** 输出模态（多选；我们只做对话，实际基本就是 `text`） */
  outputModalities?: string[]
  /**
   * 价格（币种见 `currency`，按 1M tokens / 每图 / 每秒计价）。
   *
   * `undefined` = 未配置（提交时按 `null` 落库，网关不估算成本）；
   * 价格只用于成本估算，不影响能否选用（§4.9 的选型只看启停）。
   */
  inputPricePer1m?: number
  outputPricePer1m?: number
  cacheReadPricePer1m?: number
  cacheWritePricePer1m?: number
  pricePerImage?: number
  pricePerSecond?: number
  /** 币种（三位代码，如 CNY / USD；缺省 CNY） */
  currency: string
}

/** 供应商表单初值（新建用） */
const PROVIDER_FORM_DEFAULTS: ProviderForm = {
  name: '',
  kind: AiProviderKind.OpenaiCompatible,
  slug: '',
  baseUrl: '',
  apiKey: '',
  clearApiKey: false,
  enabled: true,
}

/** 模型表单初值（新建用；输出模态默认声明「文本」，价格留空 = 未配置，币种默认 CNY） */
const MODEL_FORM_DEFAULTS: ModelForm = {
  modelKey: '',
  displayName: '',
  contextWindow: undefined,
  maxOutputTokens: undefined,
  enabled: true,
  mode: 'chat',
  inputModalities: undefined,
  outputModalities: ['text'],
  inputPricePer1m: undefined,
  outputPricePer1m: undefined,
  cacheReadPricePer1m: undefined,
  cacheWritePricePer1m: undefined,
  pricePerImage: undefined,
  pricePerSecond: undefined,
  currency: 'CNY',
}

/**
 * 编辑前的**清空值**（两个表单共用思路）。
 *
 * 为什么不能只靠 `values` 回填：`ModalForm` 会跳过值为 `undefined` 的键
 * （`packages/ui/src/components/modal-form.tsx`），于是"未声明"的字段会**保留上一条记录的值** ——
 * 编辑一个"输出模态未声明"的模型时，会把上一条的 `['text']` 静默写回去。
 * 所以编辑前先 `reset` 到这份全空值，再由 `values` 覆盖有值的键。
 */
const PROVIDER_FORM_BLANK: ProviderForm = {
  name: '',
  kind: '',
  slug: '',
  baseUrl: '',
  apiKey: '',
  clearApiKey: false,
  enabled: false,
}

const MODEL_FORM_BLANK: ModelForm = {
  modelKey: '',
  displayName: '',
  contextWindow: undefined,
  maxOutputTokens: undefined,
  enabled: false,
  mode: 'chat',
  inputModalities: undefined,
  outputModalities: undefined,
  inputPricePer1m: undefined,
  outputPricePer1m: undefined,
  cacheReadPricePer1m: undefined,
  cacheWritePricePer1m: undefined,
  pricePerImage: undefined,
  pricePerSecond: undefined,
  // 币种清空：有值时由 values 回填，避免上一条的币种串过来
  currency: '',
}

/** 模态多选（用复选框而不是下拉多选：取值少、一眼看清当前声明了什么） */
function ModalityPicker({
  value,
  onChange,
  disabled,
}: {
  value: string[] | undefined
  onChange: (next: string[] | undefined) => void
  disabled?: boolean
}) {
  const selected = value ?? []
  const isUndeclared = value === undefined
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-3">
        {AI_MODALITIES.map((modality) => (
          <Label key={modality} className="gap-1.5 text-sm font-normal">
            <Checkbox
              checked={selected.includes(modality)}
              disabled={disabled}
              onCheckedChange={(checked) => {
                const next = checked
                  ? [...selected, modality]
                  : selected.filter((item) => item !== modality)
                // 一个都不留 = 明确声明"什么输入都不支持"（与"未声明"是两件事）
                onChange(next)
              }}
            />
            <DictTag dict={AiModality} value={modality} />
          </Label>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {isUndeclared
            ? '当前：未声明（附件不会被拦下，只在会话页提醒）'
            : `当前：${selected.length ? selected.join(' / ') : '明确声明不支持任何输入'}`}
        </span>
        {!isUndeclared ? (
          <Button onClick={() => onChange(undefined)} size="sm" type="button" variant="ghost">
            撤回未声明
          </Button>
        ) : null}
      </div>
    </div>
  )
}

/** slug 规则与后端一致：小写字母 / 数字 / 连字符，且以字母或数字开头 */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 地址只做「像不像 URL」的前置校验，真正的可用性交给「连通性测试」 */
const URL_PATTERN = /^https?:\/\/\S+$/

/**
 * 取时间戳（定义里这两个时间字段是 `string | Date | undefined`，直接 `new Date(Date)` 过不了类型）。
 * 取不到（未同步 / 从未出现）返回 undefined —— 调用方据此不标注。
 */
const toTimestamp = (value?: string | Date | null): number | undefined => {
  if (value === null || value === undefined) return undefined
  return value instanceof Date ? value.getTime() : new Date(value).getTime()
}

/** 价格校验：留空 = 未配置；填了就必须是非负数（负数会被后端 400） */
const nonNegativeError = (value: unknown): string | undefined =>
  typeof value === 'number' && value < 0 ? '不能是负数' : undefined

export default function AiModelsPage() {
  const client = useServerClient()

  // 供应商列表分页
  const [page, setPage] = useState(1)
  /** 供应商每页固定 10 条（本来就很少）；模型区有自己的每页选择 */
  const pageSize = PROVIDER_PAGE_SIZE
  // 当前选中的供应商：下半页（模型明细）的作用域
  const [selectedProvider, setSelectedProvider] = useState<AiProviderModel>()
  // 模型列表分页 + 关键词
  const [modelPage, setModelPage] = useState(1)
  const [modelPageSize, setModelPageSize] = useState(10)
  const [keyword, setKeyword] = useState<string | undefined>()
  const [searchText, setSearchText] = useState('')
  // 连通性测试结果（对话内展示，不落库）
  const [testResult, setTestResult] = useState<AiProviderTestResultModel>()
  // 最近一次同步结果（只在对应供应商的模型表上方展示）
  const [syncResult, setSyncResult] = useState<AiProviderSyncResultModel>()
  /**
   * 编辑**回填值**（走 `ModalForm` 的 `values` 通道）。
   *
   * 为什么不能只靠 `form.reset(...)`：这套 UI 里 widget 的显示值取自 `form.store.values`，
   * 而自定义 `render`（本页的「模型类型」下拉与「输入 / 输出模态」）读的是 `field.state.value` ——
   * 它滞后于 reset，表现就是"点了编辑，下拉框和多选框还是空的"。
   * `ModalForm` 为此专门留了 `values`（打开时逐字段 `setFieldValue`），编辑一律走这里。
   */
  const [providerValues, setProviderValues] = useState<Partial<ProviderForm>>()
  const [modelValues, setModelValues] = useState<Partial<ModelForm>>()

  const createProviderDialog = useDisclosure()
  const editProviderDialog = useDisclosure<AiProviderModel>()
  const createModelDialog = useDisclosure()
  const editModelDialog = useDisclosure<AiModelModel>()

  const providersQuery = useQuery({
    queryKey: ['aiModel', 'provider', 'list', { page, pageSize }],
    queryFn: () => client.aiModel.provider.list({ page, size: pageSize }),
  })

  const modelsQuery = useQuery({
    enabled: Boolean(selectedProvider),
    queryKey: [
      'aiModel',
      'model',
      'list',
      {
        providerId: selectedProvider?.id,
        keyword,
        page: modelPage,
        pageSize: modelPageSize,
      },
    ],
    queryFn: () =>
      client.aiModel.model.list({
        providerId: selectedProvider!.id,
        keyword,
        page: modelPage,
        size: modelPageSize,
      }),
  })

  // 首次拿到供应商列表时默认选中第一个：不选就没有「模型明细」，进来看到空表会以为坏了
  const autoSelectedRef = useRef(false)
  useEffect(() => {
    if (autoSelectedRef.current || selectedProvider) return
    const first = providersQuery.data?.items[0]
    if (first) {
      autoSelectedRef.current = true
      setSelectedProvider(first)
    }
  }, [providersQuery.data, selectedProvider])

  const refetchProviders = providersQuery.refetch
  const refetchModels = modelsQuery.refetch

  // 列表 refetch（同步 / 编辑 / 启停）后刷新选中项快照：
  // 「本次未返回」的判断要用最新的 lastSyncedAt，不能拿旧对象比
  useEffect(() => {
    if (!selectedProvider) return
    const latest = providersQuery.data?.items.find((item) => item.id === selectedProvider.id)
    if (latest && latest !== selectedProvider) setSelectedProvider(latest)
  }, [providersQuery.data, selectedProvider])

  const createProviderMutation = useMutation({
    mutationFn: (input: AiProviderCreateDto) => client.aiModel.provider.create(input),
  })

  const updateProviderMutation = useMutation({
    mutationFn: (input: AiProviderUpdateDto) => client.aiModel.provider.update(input),
  })

  const removeProviderMutation = useMutation({
    mutationFn: (input: { providerId: string }) => client.aiModel.provider.remove(input),
  })

  const syncMutation = useMutation({
    mutationFn: (input: { providerId: string }) => client.aiModel.provider.sync(input),
  })

  const testMutation = useMutation({
    mutationFn: (input: AiProviderTestDto) => client.aiModel.provider.test(input),
    onSuccess(result) {
      setTestResult(result)
      if (result.ok) {
        toastSuccess(
          `连通成功：拉到 ${result.modelCount} 个模型`,
          `用时 ${result.durationMs}ms · ${result.endpoint}`,
        )
      } else {
        toastError('连通失败', result.error ?? result.endpoint)
      }
    },
  })

  const createModelMutation = useMutation({
    mutationFn: (input: AiModelCreateDto) => client.aiModel.model.create(input),
  })

  const updateModelMutation = useMutation({
    mutationFn: (input: AiModelUpdateDto) => client.aiModel.model.update(input),
  })

  const removeModelMutation = useMutation({
    mutationFn: (input: { modelId: string }) => client.aiModel.model.remove(input),
  })

  /** 选中供应商：切换作用域，并清掉上一家的分页 / 搜索 / 同步结果 */
  const handleSelectProvider = (provider: AiProviderModel) => {
    setSelectedProvider(provider)
    setModelPage(1)
    setKeyword(undefined)
    setSearchText('')
    setSyncResult(undefined)
  }

  const openCreateProvider = () => {
    providerForm.reset(PROVIDER_FORM_DEFAULTS)
    setProviderValues(undefined)
    setTestResult(undefined)
    createProviderDialog.open()
  }

  const openEditProvider = (provider: AiProviderModel) => {
    // 先清成空壳（避免上一次编辑的残留串过来），再由 ModalForm 的 `values` 回填
    providerForm.reset(PROVIDER_FORM_BLANK)
    setProviderValues({
      name: provider.name,
      kind: provider.kind,
      // slug 回显当前值：它是模型对外标识的前半段，改了要让人看见改的是什么
      slug: provider.slug,
      baseUrl: provider.baseUrl ?? '',
      // 明文永不回传：输入框只能从空开始，留空 = 不改
      apiKey: '',
      clearApiKey: false,
      enabled: provider.enabled,
    })
    setTestResult(undefined)
    editProviderDialog.open(provider)
  }

  const openCreateModel = () => {
    modelForm.reset(MODEL_FORM_DEFAULTS)
    setModelValues(undefined)
    createModelDialog.open()
  }

  const openEditModel = (model: AiModelModel) => {
    modelForm.reset(MODEL_FORM_BLANK)
    setModelValues({
      modelKey: model.modelKey,
      displayName: model.displayName,
      contextWindow: model.contextWindow ?? undefined,
      maxOutputTokens: model.maxOutputTokens ?? undefined,
      enabled: model.enabled,
      mode: model.mode,
      // `null` = 未声明（区别于"空数组 = 明确声明什么都不支持"）
      inputModalities: model.inputModalities ?? undefined,
      outputModalities: model.outputModalities ?? undefined,
      // 价格：`null` = 未配置（表单只能表达"空"，所以转 undefined）
      inputPricePer1m: model.inputPricePer1m ?? undefined,
      outputPricePer1m: model.outputPricePer1m ?? undefined,
      cacheReadPricePer1m: model.cacheReadPricePer1m ?? undefined,
      cacheWritePricePer1m: model.cacheWritePricePer1m ?? undefined,
      pricePerImage: model.pricePerImage ?? undefined,
      pricePerSecond: model.pricePerSecond ?? undefined,
      currency: model.currency || 'CNY',
    })
    editModelDialog.open(model)
  }

  /**
   * 连通性测试：**支持未保存先测** —— 表单里已填的 `kind` / `baseUrl` / `apiKey` 直接传。
   * 密钥留空且正在编辑已有供应商时，只传 `providerId`，由后端取库里已存的密钥（明文不出库）。
   */
  const handleTest = (values: ProviderForm) => {
    // 勾了「清空已存密钥」时输入框已禁用，其中残留的旧文本不算数（保存时也不会提交）
    const apiKey = values.clearApiKey ? '' : values.apiKey.trim()
    const baseUrl = values.baseUrl.trim()
    const providerId =
      editProviderDialog.isOpen && editProviderDialog.data ? editProviderDialog.data.id : undefined
    setTestResult(undefined)
    testMutation.mutate({
      kind: values.kind || AiProviderKind.OpenaiCompatible,
      baseUrl: baseUrl || undefined,
      apiKey: apiKey || undefined,
      // 填了新密钥就以新密钥为准；留空才退回「用库里已存的」
      providerId: apiKey ? undefined : providerId,
    })
  }

  const providerForm = useForm({
    // openai-compatible 是本工程主力（DeepSeek / 百炼兼容模式 / vLLM / 自建网关都是这个形态）
    defaultValues: PROVIDER_FORM_DEFAULTS,
    onSubmit: async ({ value }) => {
      const name = value.name.trim()
      const slug = value.slug.trim()
      const baseUrl = value.baseUrl.trim()
      const apiKey = value.apiKey.trim()

      if (editProviderDialog.isOpen && editProviderDialog.data) {
        await updateProviderMutation.mutateAsync({
          providerId: editProviderDialog.data.id,
          name,
          kind: value.kind,
          // 编辑时 slug 必填（已回显原值），提交的就是输入框里的值
          slug,
          // 传 null = 清空地址（回到该 kind 的官方默认地址）
          baseUrl: baseUrl || null,
          // 密钥三态：「省略 = 不改，空串 = 清空」——
          // 勾选「清空已存密钥」→ 空串；填了新密钥 → 新密钥；两者都没有 → 省略（不改）
          ...(value.clearApiKey ? { apiKey: '' } : apiKey ? { apiKey } : {}),
          enabled: value.enabled,
        })
        toastSuccess('供应商已更新')
        editProviderDialog.close()
      } else {
        await createProviderMutation.mutateAsync({
          name,
          kind: value.kind,
          slug: slug || undefined,
          baseUrl: baseUrl || undefined,
          apiKey: apiKey || undefined,
          enabled: value.enabled,
        })
        toastSuccess('供应商已创建', '下一步：测试连通性 → 同步模型')
        createProviderDialog.close()
      }
      setTestResult(undefined)
      void refetchProviders()
    },
  })

  const modelForm = useForm({
    defaultValues: MODEL_FORM_DEFAULTS,
    onSubmit: async ({ value }) => {
      const displayName = value.displayName.trim()

      if (editModelDialog.isOpen && editModelDialog.data) {
        await updateModelMutation.mutateAsync({
          modelId: editModelDialog.data.id,
          displayName: displayName || undefined,
          // 输入框清空 = 显式清掉窗口（传 null）；不填不动
          contextWindow: value.contextWindow ?? null,
          maxOutputTokens: value.maxOutputTokens ?? null,
          enabled: value.enabled,
          mode: value.mode as never,
          // 三态：`undefined` = 撤成"未声明"（传 null），数组就是明确声明
          inputModalities: (value.inputModalities ?? null) as never,
          outputModalities: (value.outputModalities ?? null) as never,
          // 价格：输入框清空 = 显式清掉（传 null）；不填不动
          inputPricePer1m: value.inputPricePer1m ?? null,
          outputPricePer1m: value.outputPricePer1m ?? null,
          cacheReadPricePer1m: value.cacheReadPricePer1m ?? null,
          cacheWritePricePer1m: value.cacheWritePricePer1m ?? null,
          pricePerImage: value.pricePerImage ?? null,
          pricePerSecond: value.pricePerSecond ?? null,
          currency: value.currency.trim().toUpperCase() || 'CNY',
        })
        toastSuccess('模型已更新')
        editModelDialog.close()
      } else {
        if (!selectedProvider) return
        await createModelMutation.mutateAsync({
          providerId: selectedProvider.id,
          modelKey: value.modelKey.trim(),
          displayName: displayName || undefined,
          contextWindow: value.contextWindow ?? undefined,
          maxOutputTokens: value.maxOutputTokens ?? undefined,
          enabled: value.enabled,
          // 价格：省略 = 未配置（不是传 null：创建时省略即可）
          inputPricePer1m: value.inputPricePer1m ?? undefined,
          outputPricePer1m: value.outputPricePer1m ?? undefined,
          cacheReadPricePer1m: value.cacheReadPricePer1m ?? undefined,
          cacheWritePricePer1m: value.cacheWritePricePer1m ?? undefined,
          pricePerImage: value.pricePerImage ?? undefined,
          pricePerSecond: value.pricePerSecond ?? undefined,
          currency: value.currency.trim().toUpperCase() || 'CNY',
        })
        toastSuccess('模型已新增', '手工模型不会被同步覆盖')
        createModelDialog.close()
      }
      void refetchModels()
    },
  })

  /** 连通性测试结果（成功 / 失败都留在表单里，便于对着原文改） */
  const testResultBlock = testResult ? (
    testResult.ok ? (
      <Alert>
        <PlugZapIcon />
        <AlertTitle>连通成功</AlertTitle>
        <AlertDescription>
          拉到 {testResult.modelCount} 个模型，用时 {testResult.durationMs}ms
          <br />
          请求地址：<span className="font-mono text-xs">{testResult.endpoint}</span>
        </AlertDescription>
      </Alert>
    ) : (
      <Alert variant="destructive">
        <PlugZapIcon />
        <AlertTitle>连通失败</AlertTitle>
        <AlertDescription>
          {testResult.error ?? '供应商没有返回可读原因'}
          <br />
          请求地址：<span className="font-mono text-xs">{testResult.endpoint}</span>
        </AlertDescription>
      </Alert>
    )
  ) : null

  const providerFormItems: FormItem<ProviderForm>[] = [
    {
      title: '接入信息',
      fields: [
        {
          name: 'name',
          label: '展示名',
          span: 2,
          required: '请输入展示名',
          hint: '便于识别的名字，全局唯一，如「DeepSeek 官方」「自建网关」',
        },
        {
          name: 'kind',
          label: '供应商类型',
          span: 2,
          required: true,
          hint: '决定用哪家的「列模型」接口拉明细；自建网关 / 代理 / 中转选「OpenAI 兼容」',
          render: ({ values, field }: FormFieldContext<ProviderForm>) => (
            <DictSelect
              dict={AiProviderKind}
              value={typeof values.kind === 'string' ? values.kind : null}
              triggerClassName="w-full"
              onValueChange={(next) => field.handleChange(next ?? '')}
            />
          ),
        },
        {
          name: 'slug',
          label: '标识（slug）',
          // 编辑时已回显原值，不允许清空：它是 <slug>/<modelKey> 的前半段，清掉会破坏已有标识
          required: editProviderDialog.isOpen ? '请输入标识（slug）' : undefined,
          hint: editProviderDialog.isOpen
            ? '模型标识的前半段，如 deepseek → deepseek/deepseek-chat'
            : '模型标识的前半段，如 deepseek → deepseek/deepseek-chat；留空由展示名生成',
          validate: (value) => {
            if (typeof value !== 'string' || value.length === 0) return undefined
            if (!SLUG_PATTERN.test(value)) {
              return '只能是小写字母 / 数字 / 连字符，且以字母或数字开头'
            }
            return value.length > 32 ? '最长 32 个字符' : undefined
          },
        },
        {
          name: 'baseUrl',
          label: '接口地址',
          hint: '留空用官方地址；自建网关必须填',
          validate: (value) =>
            typeof value === 'string' && value.length > 0 && !URL_PATTERN.test(value)
              ? '请输入以 http:// 或 https:// 开头的完整地址'
              : undefined,
        },
        {
          name: 'apiKey',
          label: '密钥',
          span: 2,
          widget: 'password',
          // 勾了「清空已存密钥」就没什么可填的了，直接禁用，避免「填了却不提交」的误解
          disabled: (values) => values.clearApiKey === true,
          hint: editProviderDialog.isOpen
            ? '留空表示不修改。明文不会回传，列表只显示提示（如 sk-…abcd）'
            : '加密存储，明文永不回传；列表只显示提示（如 sk-…abcd）',
        },
        {
          // 只在编辑时出现：新增没有「已存密钥」可清
          name: 'clearApiKey',
          span: 2,
          hidden: () => !editProviderDialog.isOpen,
          render: ({ values, field }: FormFieldContext<ProviderForm>) => {
            const checked = values.clearApiKey === true
            return (
              <Label className="items-start gap-2 text-sm font-normal">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(next) => field.handleChange(next === true)}
                />
                <span className="flex flex-col gap-0.5">
                  <span>清空已存密钥</span>
                  <span className="text-xs text-muted-foreground">
                    {checked
                      ? '保存后将删除已存密钥（上方输入框已禁用，填了也不会提交）；之后「同步模型」会失败，直到重新配好密钥'
                      : '勾选后保存将删除已存密钥；不勾选且上方留空 = 不修改'}
                  </span>
                </span>
              </Label>
            )
          },
        },
        {
          name: 'enabled',
          label: '启用',
          widget: 'switch',
          hint: '关闭后该供应商不参与运行时选型；它的模型明细仍可查看',
        },
        {
          name: 'connectTest',
          label: '连通性测试',
          span: 2,
          hint: '用当前填写的类型 / 地址 / 密钥请求供应商的「列模型」接口，只测不落库',
          render: ({ values }: FormFieldContext<ProviderForm>) => (
            <div className="flex flex-col gap-3">
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={testMutation.isPending}
                  onClick={() => handleTest(values)}
                >
                  <PlugZapIcon />
                  {testMutation.isPending ? '测试中…' : '测试连通性'}
                </Button>
              </div>
              {testResultBlock}
            </div>
          ),
        },
      ],
    },
  ]

  const modelFormItems = (isEdit: boolean): FormItem<ModelForm>[] => [
    {
      title: '模型信息',
      fields: [
        {
          name: 'modelKey',
          label: '模型标识',
          span: 2,
          required: isEdit ? undefined : '请输入模型标识',
          disabled: isEdit,
          props: isEdit ? { readOnly: true } : undefined,
          hint: isEdit
            ? '供应商侧的模型 id，创建后不可修改'
            : '供应商侧的模型 id，如 deepseek-chat；同一供应商下唯一',
          validate: (value) =>
            typeof value === 'string' && value.length > 0 && /\s/.test(value)
              ? '不能包含空格'
              : undefined,
        },
        {
          name: 'displayName',
          label: '展示名',
          hint: '给人看的名字；留空则同步时按供应商返回的名字回填',
        },
        {
          name: 'contextWindow',
          label: '上下文窗口（token）',
          widget: 'number',
          hint: '上下文裁剪与压缩的触发线就按它算。同步时供应商给了就用供应商的，没给就保留这里填的值；留空退回 32K 兜底并打一条 warn',
        },
        {
          name: 'maxOutputTokens',
          label: '最大输出（token）',
          widget: 'number',
          hint: '单次输出的上限，留空表示未知',
        },
        {
          name: 'enabled',
          label: '启用',
          widget: 'switch',
          hint: '只有启用的模型才能被 agent 运行时选用（关闭不被同步覆盖）',
        },
        {
          name: 'mode',
          label: '模型类型',
          hint: '只有对话 / 文本补全类会出现在会话页的模型选择器里（未声明的照列，真选错了报错也看得懂）',
          render: ({ field }: FormFieldContext<ModelForm>) => (
            <DictSelect
              dict={AiModelMode}
              onValueChange={(next) => field.handleChange(next ?? 'chat')}
              triggerClassName="w-full"
              value={(field.state.value as string) || 'chat'}
            />
          ),
        },
        {
          name: 'inputModalities',
          label: '输入模态',
          span: 2,
          render: ({ field }) => (
            <div className="flex flex-col gap-1">
              <ModalityPicker
                onChange={(next) => field.handleChange(next as never)}
                value={field.state.value as string[] | undefined}
              />
              <span className="text-xs text-muted-foreground">
                供应商的「列模型」接口多数不给这项；不声明时附件不会被拦下，只在会话页提醒
              </span>
            </div>
          ),
        },
        {
          name: 'outputModalities',
          label: '输出模态',
          span: 2,
          render: ({ field }) => (
            <div className="flex flex-col gap-1">
              <ModalityPicker
                onChange={(next) => field.handleChange(next as never)}
                value={field.state.value as string[] | undefined}
              />
              <span className="text-xs text-muted-foreground">我们只做对话，通常只勾「文本」</span>
            </div>
          ),
        },
      ],
    },
    {
      title: '价格（成本估算）',
      description:
        '可选：网关用这里的价格把用量折算成成本，并作为 key 池「日成本上限」的计量口径；留空 = 未配置，只计量 token 不估算成本',
      fields: [
        {
          name: 'inputPricePer1m',
          label: '输入价格（/1M tokens）',
          widget: 'number',
          props: { min: 0, step: 0.01 },
          hint: '每 100 万输入 token 的价格',
          validate: nonNegativeError,
        },
        {
          name: 'outputPricePer1m',
          label: '输出价格（/1M tokens）',
          widget: 'number',
          props: { min: 0, step: 0.01 },
          hint: '每 100 万输出 token 的价格',
          validate: nonNegativeError,
        },
        {
          name: 'cacheReadPricePer1m',
          label: '缓存读价格（/1M tokens）',
          widget: 'number',
          props: { min: 0, step: 0.01 },
          hint: '命中缓存（cache hit）的输入 token 单价；供应商没这项就留空',
          validate: nonNegativeError,
        },
        {
          name: 'cacheWritePricePer1m',
          label: '缓存写价格（/1M tokens）',
          widget: 'number',
          props: { min: 0, step: 0.01 },
          hint: '写入缓存的 token 单价；供应商没这项就留空',
          validate: nonNegativeError,
        },
        {
          name: 'pricePerImage',
          label: '每张图价格',
          widget: 'number',
          props: { min: 0, step: 0.01 },
          hint: '生图 / 视觉类模型的按图计价；纯文本模型留空',
          validate: nonNegativeError,
        },
        {
          name: 'pricePerSecond',
          label: '每秒价格',
          widget: 'number',
          props: { min: 0, step: 0.01 },
          hint: '按秒计价的模型（如语音 / 视频）；留空表示不适用',
          validate: nonNegativeError,
        },
        {
          name: 'currency',
          label: '币种',
          span: 2,
          hint: '三位币种代码，如 CNY / USD；留空按 CNY 保存',
          validate: (value) => {
            const code = typeof value === 'string' ? value.trim() : ''
            return code.length > 0 && !/^[A-Za-z]{3}$/.test(code)
              ? '请输入三位币种代码，如 CNY / USD'
              : undefined
          },
        },
      ],
    },
  ]

  /** 「本次未返回」：供应商最近一次成功同步之后，这个模型再没出现过（限流也会这样，故只提示不禁用） */
  const selectedSyncedAt = toTimestamp(selectedProvider?.lastSyncedAt)
  const isMissingInLastSync = (model: AiModelModel): boolean => {
    const seenAt = toTimestamp(model.lastSeenAt)
    if (selectedSyncedAt === undefined || seenAt === undefined) return false
    return seenAt < selectedSyncedAt
  }

  /**
   * 展开区：这家供应商的模型清单。
   *
   * 用**行清单**而不是表格：外面已经是卡片（再嵌一层表会变成"卡中卡"），
   * 而模型每行的字段其实只有两类 —— 身份（标识 / 展示名）与能力（窗口 / 输出 / 模态），
   * 两行文字 + 右侧开关就能读完，不需要列对齐。
   */
  const renderModels = () => {
    if (!selectedProvider) return null
    const models = modelsQuery.data?.items ?? []
    const total = modelsQuery.data?.total ?? 0
    const totalPages = Math.max(Math.ceil(total / modelPageSize), 1)
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>
              模型 <span className="font-mono tabular-nums text-foreground/80">{total}</span> 个
            </span>
            <span>agent 只能使用「供应商启用 + 模型启用」的模型</span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <div className="flex items-center gap-1 rounded-lg bg-surface-2 px-2 transition-colors focus-within:ring-2 focus-within:ring-ring/40">
              <SearchIcon className="ml-0.5 size-3.5 text-muted-foreground" />
              <Input
                placeholder="搜索模型标识 / 展示名..."
                value={searchText}
                onChange={(event) => {
                  setSearchText(event.target.value)
                  if (event.target.value === '') {
                    setKeyword(undefined)
                    setModelPage(1)
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    setKeyword(searchText.trim() || undefined)
                    setModelPage(1)
                  }
                }}
                className="h-7 w-44 bg-transparent px-1 ring-0 focus-visible:ring-0"
              />
            </div>
            <RefreshButton loading={modelsQuery.isFetching} onClick={() => void refetchModels()} />
            <Button size="sm" variant="outline" onClick={openCreateModel}>
              <PlusIcon />
              手工新增
            </Button>
          </div>
        </div>

        {syncResult && syncResult.providerId === selectedProvider.id ? (
          <Alert>
            <CloudDownloadIcon />
            <AlertTitle>最近一次同步结果</AlertTitle>
            <AlertDescription>
              供应商本次返回 {syncResult.total} 个模型：新增 {syncResult.created} / 更新{' '}
              {syncResult.updated} / 未变 {syncResult.unchanged} / 本次未返回 {syncResult.missing}
              <br />
              同步时间：
              <DisplayValue type="date" value={syncResult.syncedAt} />
              {syncResult.missing > 0
                ? '（「本次未返回」只提示，可能是下线或限流，不会自动禁用）'
                : ''}
            </AlertDescription>
          </Alert>
        ) : null}

        {modelsQuery.isLoading ? (
          <p className="px-1 text-xs text-muted-foreground">正在加载模型…</p>
        ) : models.length === 0 ? (
          <p className="rounded-lg bg-surface-1 px-3 py-6 text-center text-xs text-muted-foreground">
            这个供应商还没有模型：点「同步」从供应商接口拉明细；自建网关拉不全时用「手工新增」
          </p>
        ) : (
          <div className="flex flex-col overflow-hidden rounded-lg bg-surface-1/70">
            {models.map((model, index) => (
              <div
                key={model.id}
                className={cn(
                  'flex items-start gap-3 px-3 py-2.5',
                  index > 0 && 'border-t border-border/60',
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[13px] font-medium">
                      {model.displayName || model.modelKey}
                    </span>
                    <span className="truncate font-mono text-[11px] text-muted-foreground">
                      {model.modelKey}
                    </span>
                    <DictTag dict={AiModelMode} value={model.mode} />
                    <DictTag dict={AiModelSource} value={model.source} />
                    {isMissingInLastSync(model) ? <Tag color="warning">本次未返回</Tag> : null}
                    {model.enabled ? null : <Tag>已停用</Tag>}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                    {/* 窗口 / 输出是万级大数：数量级缩写（1M / 393K），精确值悬停看 */}
                    <span
                      title={
                        model.contextWindow === null
                          ? undefined
                          : model.contextWindow.toLocaleString()
                      }
                    >
                      窗口 {compactCount(model.contextWindow)}
                    </span>
                    <span
                      title={
                        model.maxOutputTokens === null
                          ? undefined
                          : model.maxOutputTokens.toLocaleString()
                      }
                    >
                      最大输出 {compactCount(model.maxOutputTokens)}
                    </span>
                    <span>
                      {/*
                        未声明（null）与"什么都不支持"（空数组）要分清：前者是"我们不知道"，
                        后者是明确声明不支持。混成一句会让人以为要去补配置，或者以为模型能收图。
                      */}
                      {model.inputModalities === null
                        ? '模态未声明'
                        : model.inputModalities.length === 0
                          ? '仅文本（明确声明）'
                          : model.inputModalities
                              .map((modality) => AiModality.getLabel(modality) ?? modality)
                              .join(' · ')}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      最后出现
                      <DisplayValue
                        type="date"
                        relative
                        value={model.lastSeenAt}
                        emptyText={<span>未在供应商列表出现</span>}
                      />
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3 pl-4">
                  <Switch
                    checked={model.enabled}
                    disabled={updateModelMutation.isPending}
                    aria-label="模型启用状态"
                    onCheckedChange={(checked) => {
                      updateModelMutation.mutate(
                        { modelId: model.id, enabled: checked },
                        {
                          onSuccess: () => {
                            toastSuccess(checked ? '模型已启用' : '模型已停用')
                            void refetchModels()
                          },
                        },
                      )
                    }}
                  />
                  <IconText
                    icon={<PencilIcon />}
                    size="small"
                    type="primary"
                    onClick={() => openEditModel(model)}
                  >
                    编辑
                  </IconText>
                  <ConfirmAction
                    title={`确认删除模型「${model.modelKey}」？`}
                    description="删除后 agent 不能再选它；下次同步如果供应商还返回它，会重新出现（未启用）。"
                    danger
                    onConfirm={() =>
                      removeModelMutation.mutate(
                        { modelId: model.id },
                        {
                          onSuccess: () => {
                            toastSuccess('模型已删除')
                            void refetchModels()
                          },
                        },
                      )
                    }
                  >
                    删除
                  </ConfirmAction>
                </div>
              </div>
            ))}
          </div>
        )}

        {total > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-mono tabular-nums text-foreground/80">共 {total} 条</span>
            <div className="flex items-center gap-1.5">
              <Select
                value={String(modelPageSize)}
                onValueChange={(value) => {
                  setModelPageSize(Number(value))
                  setModelPage(1)
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="h-7 w-auto gap-1 rounded-md bg-transparent px-1.5 text-muted-foreground ring-0 hover:bg-surface-2"
                >
                  <SelectValue />
                  <span className="font-mono">/页</span>
                </SelectTrigger>
                <SelectContent>
                  {[10, 20, 50].map((size) => (
                    <SelectItem key={size} value={String(size)}>
                      {size} 条/页
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="上一页"
                disabled={modelPage <= 1}
                onClick={() => setModelPage(modelPage - 1)}
              >
                <ChevronLeftIcon />
              </Button>
              <span className="px-1 font-mono tabular-nums text-foreground/70">
                {modelPage}
                <span className="mx-1 text-muted-foreground/50">/</span>
                {totalPages}
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="下一页"
                disabled={modelPage >= totalPages}
                onClick={() => setModelPage(modelPage + 1)}
              >
                <ChevronRightIcon />
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="flex h-full w-full flex-col gap-4 overflow-auto p-4 sm:py-6">
      <PageToolbar
        title="模型供应商"
        description="先配「哪家 / 地址 / 密钥」，再从它的接口同步模型明细；密钥只进不出，明文永不回传。同步与探测优先用「上游 Key」池里的 key，池空才用这里配的那把"
        extra={
          <>
            <RefreshButton
              loading={providersQuery.isFetching}
              onClick={() => void refetchProviders()}
            />
            <Button onClick={openCreateProvider}>
              <PlusIcon />
              新建供应商
            </Button>
          </>
        }
      />

      {/*
        供应商用**卡片列表**（不是表格）：一家供应商是一个"接入"，字段固定但少、且展开后要容纳
        它自己的模型清单 —— 表格做不了这种"行内展开子内容而且宽度不被父表列切碎"。
        卡片头部整块可点 = 展开/收起（a11y 交给 Accordion 的 trigger），右侧是启停与操作，互不误触。
      */}
      {providersQuery.isLoading ? (
        <div className="rounded-xl bg-card p-8 text-center text-sm text-muted-foreground">
          加载中…
        </div>
      ) : (providersQuery.data?.items.length ?? 0) === 0 ? (
        <div className="rounded-xl bg-card p-8 text-center">
          <p className="text-sm">还没有供应商</p>
          <p className="mt-1 text-xs text-muted-foreground">
            点右上角「新建供应商」，填好类型 / 地址 / 密钥后先测连通性，再保存并同步模型
          </p>
        </div>
      ) : (
        <Accordion
          className="flex flex-col gap-3"
          value={selectedProvider ? [selectedProvider.id] : []}
          onValueChange={(value) => {
            const next = (value as string[])[0]
            if (!next) {
              setSelectedProvider(undefined)
              setSyncResult(undefined)
              return
            }
            const provider = providersQuery.data?.items.find((item) => item.id === next)
            if (provider) handleSelectProvider(provider)
          }}
        >
          {(providersQuery.data?.items ?? []).map((provider) => {
            const isOpen = selectedProvider?.id === provider.id
            return (
              <AccordionItem
                key={provider.id}
                value={provider.id}
                className="rounded-xl bg-card ring-1 ring-border/70 transition-colors data-[expanded]:ring-brand/50"
              >
                <div className="flex items-start gap-4 px-4 pt-4 pb-3">
                  {/* 外层要自己 flex-1：Accordion 把 Trigger 包在 `div.flex` 里，那层不吃 flex-1，
                      否则右侧操作簇会紧贴内容（2026-12-03 反馈「这里要加间距」）*/}
                  <div className="min-w-0 flex-1">
                    <AccordionTrigger className="items-start gap-3 py-0 text-left hover:no-underline">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="grid size-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted-foreground"
                          aria-hidden
                        >
                          <BoxesIcon className="size-4" />
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-[15px] font-medium">
                              {provider.name}
                            </span>
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {provider.slug}
                            </span>
                            <DictTag dict={AiProviderKind} value={provider.kind} />
                            {provider.hasApiKey ? (
                              <Tag>{provider.apiKeyHint ?? '已配置密钥'}</Tag>
                            ) : (
                              <Tag color="warning">未配置密钥</Tag>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                            <span className="max-w-[420px] truncate font-mono">
                              {provider.baseUrl ?? '官方默认地址'}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              最后同步
                              <DisplayValue
                                type="date"
                                value={provider.lastSyncedAt}
                                emptyText={<span>从未同步</span>}
                              />
                            </span>
                            {provider.lastSyncError ? (
                              <EllipsisText
                                className="max-w-[260px] text-[11px] text-destructive"
                                tooltip
                              >
                                {provider.lastSyncError}
                              </EllipsisText>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </AccordionTrigger>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 border-l border-border/60 pt-0.5 pl-3">
                    <Switch
                      checked={provider.enabled}
                      disabled={updateProviderMutation.isPending}
                      aria-label="供应商启用状态"
                      onCheckedChange={(checked) => {
                        updateProviderMutation.mutate(
                          { providerId: provider.id, enabled: checked },
                          {
                            onSuccess: () => {
                              toastSuccess(checked ? '供应商已启用' : '供应商已停用')
                              void refetchProviders()
                            },
                          },
                        )
                      }}
                    />
                    <IconText
                      icon={<CloudDownloadIcon />}
                      size="small"
                      type="primary"
                      loading={syncMutation.isPending}
                      disabled={syncMutation.isPending}
                      onClick={() =>
                        syncMutation.mutate(
                          { providerId: provider.id },
                          {
                            onSuccess: (result) => {
                              if (selectedProvider?.id === result.providerId) setSyncResult(result)
                              toastSuccess(
                                `「${provider.name}」模型同步完成`,
                                `新增 ${result.created} / 更新 ${result.updated} / 未变 ${result.unchanged} / 本次未返回 ${result.missing}`,
                              )
                              void refetchProviders()
                              if (selectedProvider) void refetchModels()
                            },
                          },
                        )
                      }
                    >
                      同步
                    </IconText>
                    <IconText
                      icon={<PencilIcon />}
                      size="small"
                      type="primary"
                      onClick={() => openEditProvider(provider)}
                    >
                      编辑
                    </IconText>
                    <ConfirmAction
                      title={`确认删除供应商「${provider.name}」？`}
                      description="它下面的模型会一并软删；配置类数据保留历史，便于排查当时用的是哪个模型。"
                      danger
                      onConfirm={() =>
                        removeProviderMutation.mutate(
                          { providerId: provider.id },
                          {
                            onSuccess: () => {
                              if (selectedProvider?.id === provider.id) {
                                setSelectedProvider(undefined)
                                setSyncResult(undefined)
                              }
                              toastSuccess('供应商已删除')
                              void refetchProviders()
                            },
                          },
                        )
                      }
                    >
                      删除
                    </ConfirmAction>
                  </div>
                </div>

                <AccordionContent className="border-t border-border/60 px-4 pt-3 pb-4">
                  {isOpen ? renderModels() : null}
                </AccordionContent>
              </AccordionItem>
            )
          })}
        </Accordion>
      )}

      {/* 供应商分页（条目很少，但保留翻页避免一屏拉太长） */}
      {/* 同步结果放在展开区里（跟着供应商走），toast 消失后还能回看 */}

      {(providersQuery.data?.total ?? 0) > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono tabular-nums text-foreground/80">
            共 {providersQuery.data?.total ?? 0} 个供应商
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="上一页"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeftIcon />
            </Button>
            <span className="px-1 font-mono tabular-nums text-foreground/70">
              {page}
              <span className="mx-1 text-muted-foreground/50">/</span>
              {Math.max(Math.ceil((providersQuery.data?.total ?? 0) / pageSize), 1)}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="下一页"
              disabled={page >= Math.ceil((providersQuery.data?.total ?? 0) / pageSize)}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRightIcon />
            </Button>
          </div>
        </div>
      ) : null}

      {/* 新建 / 编辑供应商（同一个表单：编辑走 form.reset 预填） */}
      <ModalForm<ProviderForm>
        title={editProviderDialog.isOpen ? '编辑供应商' : '新建供应商'}
        open={createProviderDialog.isOpen || editProviderDialog.isOpen}
        form={providerForm}
        // 编辑才回填；新建保持初值（避免上一次编辑的值出现在新建表单里）
        values={editProviderDialog.isOpen ? providerValues : undefined}
        dialogClassName="sm:max-w-xl"
        items={providerFormItems}
        description="供应商 = 一家模型服务接入（哪家 / 地址 / 密钥）。保存后回到列表点「同步模型」拉明细。"
        onCancel={() => {
          createProviderDialog.close()
          editProviderDialog.close()
          setTestResult(undefined)
        }}
      />

      {/* 手工新增 / 编辑模型（同一个表单；modelKey 创建后不可改） */}
      <ModalForm<ModelForm>
        title={editModelDialog.isOpen ? '编辑模型' : '手工新增模型'}
        open={createModelDialog.isOpen || editModelDialog.isOpen}
        form={modelForm}
        values={editModelDialog.isOpen ? modelValues : undefined}
        dialogClassName="sm:max-w-xl"
        items={modelFormItems(editModelDialog.isOpen)}
        description={
          editModelDialog.isOpen
            ? '可改展示名 / 上下文窗口 / 最大输出 / 启停 / 价格；模型标识由供应商侧决定，不可改。'
            : '自建网关的 /models 拉不全时用；手工模型不会被同步覆盖（同步只补它没见过的）。'
        }
        onCancel={() => {
          createModelDialog.close()
          editModelDialog.close()
        }}
      />
    </div>
  )
}
