'use client'

import { useMutation, useQuery } from '@tanstack/react-query'
import { Button, ThirdPartyIcon, toastSuccess } from '@repo/ui'
import { useServerClient } from '@/lib/server-client'
import type { ThirdPartyPlatformKeyValue } from '@repo/shared'

/**
 * 管理员个人中心的第三方账号绑定区。
 *
 * 管理员第三方登录的前置步骤：未绑定直接走第三方登录会被后端拒绝（1018）。
 * 绑定发起后跳转平台授权页，回调回本页（`?bind=ok`）。
 */
export function ThirdPartyPanel() {
  const client = useServerClient()

  const bindingsQuery = useQuery({
    queryKey: ['third-party', 'admin', 'bindings'],
    queryFn: () => client.admin.thirdParty.bindList(),
  })
  const platformsQuery = useQuery({
    queryKey: ['third-party', 'admin', 'platforms'],
    queryFn: () => client.admin.thirdParty.platforms(),
  })

  const bindMutation = useMutation({
    mutationFn: (input: { key: ThirdPartyPlatformKeyValue }) =>
      client.admin.thirdParty.bindAuthorize(input),
    onSuccess: (data) => {
      window.location.href = data.url
    },
  })
  const unbindMutation = useMutation({
    mutationFn: (input: { key: ThirdPartyPlatformKeyValue }) =>
      client.admin.thirdParty.bindRemove(input),
    onSuccess: () => {
      void bindingsQuery.refetch()
      toastSuccess('已解绑')
    },
  })

  const platforms = platformsQuery.data?.items ?? []
  const bindings = bindingsQuery.data?.items ?? []

  return (
    <div className="rounded-xl bg-surface-1 px-4 py-6">
      <div className="mb-4">
        <h2 className="font-heading text-base font-semibold">第三方账号</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          绑定后可用第三方账号登录后台；解绑前需保留密码或其他绑定
        </p>
      </div>

      {platforms.length === 0 ? (
        <p className="text-sm text-muted-foreground">当前没有可绑定的第三方平台</p>
      ) : (
        <div className="max-w-md space-y-3">
          {platforms.map((platform) => {
            const bound = bindings.some((item) => item.key === platform.key)
            return (
              <div
                key={platform.key}
                className="flex items-center justify-between rounded-md border border-border px-3 py-2.5 text-sm"
              >
                <span className="flex items-center gap-2 font-medium">
                  <ThirdPartyIcon platform={platform.key} className="h-4 w-auto" />
                  {platform.name}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={bindMutation.isPending || unbindMutation.isPending}
                  onClick={() =>
                    bound
                      ? unbindMutation.mutate({
                          key: platform.key as ThirdPartyPlatformKeyValue,
                        })
                      : bindMutation.mutate({
                          key: platform.key as ThirdPartyPlatformKeyValue,
                        })
                  }
                >
                  {bound ? '解绑' : '绑定'}
                </Button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
