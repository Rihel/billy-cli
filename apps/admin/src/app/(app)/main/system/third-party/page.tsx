'use client'

import { useForm } from '@tanstack/react-form'
import { useQuery } from '@tanstack/react-query'
import { CopyIcon, PencilIcon } from 'lucide-react'
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ModalForm,
  PageToolbar,
  Spinner,
  Tag,
  ThirdPartyIcon,
  cn,
  toastError,
  toastSuccess,
  useDisclosure,
} from '@repo/ui'
import { useServerClient } from '@/lib/server-client'
import type { ThirdPartyPlatformModel } from '@repo/shared'

type EditForm = {
  clientId: string | null
  clientSecret: string
  supportsUser: boolean
  supportsAdmin: boolean
  status: string
  sort: number
}

/** Client ID 只露前 6 位，后台列表不展示完整标识 */
const maskClientId = (value: string | null): string =>
  value ? `${value.slice(0, 6)}***` : '未配置'

/**
 * 三方登录平台配置（系统设置 → 三方登录，仅超管）。
 *
 * 平台集合固定为内置三家（迁移预置），这里只改凭据、支持范围、启停与排序；
 * Client Secret 只写不读回，列表只显示「是否已配置」。
 *
 * 信息主次：平台是否可用 + 给谁用（头部）→ 凭据是否就绪（中部）→ 回调地址（底部辅助）。
 */
export default function ThirdPartyPlatformPage() {
  const client = useServerClient()
  const editDialog = useDisclosure<ThirdPartyPlatformModel>()

  const { data, isPending, refetch } = useQuery({
    queryKey: ['third-party', 'platforms'],
    queryFn: () => client.thirdPartyPlatform.list(),
  })

  const form = useForm({
    defaultValues: {
      clientId: '',
      clientSecret: '',
      supportsUser: false,
      supportsAdmin: false,
      status: 'disabled' as string,
      sort: 0,
    } as EditForm,
    onSubmit: async ({ value }) => {
      const platform = editDialog.data
      if (!platform) return
      const clientId = (value.clientId ?? '').trim()
      await client.thirdPartyPlatform.update({
        id: platform.id,
        clientId: clientId === '' ? null : clientId,
        // 空串 = 不修改；要清空需要显式传空串，这里不提供清空入口（避免误操作）
        ...(value.clientSecret.trim() !== '' ? { clientSecret: value.clientSecret } : {}),
        supportsUser: value.supportsUser,
        supportsAdmin: value.supportsAdmin,
        status: value.status,
        sort: value.sort,
      })
      toastSuccess('已保存')
      await refetch()
      editDialog.close()
    },
  })

  return (
    <div className="flex flex-col gap-5 p-4 sm:py-6">
      <PageToolbar title="三方登录" description="配置第三方授权登录平台、凭据与前台/后台可用范围" />

      {isPending ? (
        <div className="flex justify-center py-16">
          <Spinner />
        </div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {(data ?? []).map((platform) => {
            const enabled = platform.status === 'enabled'
            return (
              <Card
                key={platform.id}
                className={cn(
                  'border-border/60 transition-colors',
                  enabled ? 'bg-card' : 'bg-card/60 opacity-75',
                )}
              >
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 px-2">
                        <ThirdPartyIcon platform={platform.key} className="h-4 w-auto" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          {/* 飞书图标本身带「飞书」字样，这里不再重复名称 */}
                          {platform.key !== 'lark' && (
                            <CardTitle className="truncate text-sm">{platform.name}</CardTitle>
                          )}
                          <Tag color={enabled ? 'success' : 'default'}>
                            {enabled ? '已启用' : '已停用'}
                          </Tag>
                        </div>
                        <CardDescription className="mt-1 font-mono text-[11px]">
                          {platform.key}
                        </CardDescription>
                      </div>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => editDialog.open(platform)}>
                      <PencilIcon />
                      编辑
                    </Button>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground">Client ID</dt>
                      <dd
                        className={cn(
                          'mt-1 truncate font-mono text-xs',
                          platform.clientId ? 'text-foreground' : 'text-muted-foreground',
                        )}
                      >
                        {maskClientId(platform.clientId)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Client Secret</dt>
                      <dd className="mt-1 text-xs">
                        {platform.hasSecret ? (
                          <span className="inline-flex items-center gap-1.5 text-success">
                            <span className="size-1.5 rounded-full bg-success" />
                            已配置
                          </span>
                        ) : (
                          <span className="text-muted-foreground">未配置</span>
                        )}
                      </dd>
                    </div>
                    <div className="col-span-2">
                      <dt className="text-xs text-muted-foreground">支持范围</dt>
                      <dd className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {platform.supportsUser && <Tag color="processing">前台用户</Tag>}
                        {platform.supportsAdmin && <Tag color="processing">后台管理员</Tag>}
                        {!platform.supportsUser && !platform.supportsAdmin && (
                          <span className="text-xs text-muted-foreground">未开放</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  <div>
                    <p className="text-xs text-muted-foreground">回调地址</p>
                    <div className="mt-1.5 flex items-center gap-1.5 rounded-md border border-border/60 bg-surface-1 py-1 pr-1 pl-2.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                        {platform.callbackUrl}
                      </code>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="复制回调地址"
                        onClick={() => {
                          void navigator.clipboard.writeText(platform.callbackUrl)
                          toastSuccess('已复制回调地址')
                        }}
                      >
                        <CopyIcon />
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )
          })}
        </div>
      )}

      <ModalForm<EditForm>
        title={`编辑 ${editDialog.data?.name ?? '三方平台'}`}
        open={editDialog.isOpen}
        form={form}
        values={editDialog.data ?? undefined}
        items={[
          {
            name: 'clientId',
            label: 'Client ID',
            hint: '第三方平台分配的应用标识',
          },
          {
            name: 'clientSecret',
            label: 'Client Secret',
            widget: 'password',
            hint: '留空表示不修改；已配置时不会回显',
          },
          { name: 'supportsUser', label: '支持前台用户', widget: 'switch' },
          { name: 'supportsAdmin', label: '支持后台管理员', widget: 'switch' },
          {
            name: 'status',
            label: '状态',
            widget: 'select',
            props: {
              options: [
                { label: '启用', value: 'enabled' },
                { label: '停用', value: 'disabled' },
              ],
            },
          },
          { name: 'sort', label: '排序', widget: 'number', hint: '小的在前' },
        ]}
        onCancel={() => editDialog.close()}
        onError={(error) => toastError(error instanceof Error ? error.message : '保存失败')}
        submitText="保存"
      />
    </div>
  )
}
