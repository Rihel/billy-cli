'use client'

import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { LogOutIcon } from 'lucide-react'
import {
  Button,
  DisplayValue,
  EditableInput,
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  ImageUpload,
  Input,
  Skeleton,
  Spinner,
  ThirdPartyIcon,
  toastSuccess,
} from '@repo/ui'
import type { AuthUserModel, ThirdPartyPlatformKeyValue } from '@repo/shared'
import { logoutAction } from '@/actions/auth.actions'
import { Pages } from '@/lib/constants'
import { removeToken, useServerClient } from '@/lib/server-client'

/** 当前用户资料的服务端状态 key（改资料后就地更新，避免多打一次接口） */
const ME_QUERY_KEY = ['auth', 'me'] as const

const EMPTY_PASSWORDS = {
  oldPassword: '',
  newPassword: '',
  confirmPassword: '',
}

/**
 * 个人中心：前台唯一的受保护业务页，也是前台**启用 TanStack Query** 的第一个真实用例
 * （此前 web 只挂了 `QueryProvider` 却零 `useQuery`）。
 *
 * 认证凭证说明：浏览器的 `ServerClient` 用登录时写入 localStorage 的 token（`saveToken`），
 * SSR 守卫用 httpOnly cookie —— 两条链路在登录 / 登出时同时写入 / 清理。
 */
export default function AccountPage() {
  const client = useServerClient()
  const router = useRouter()
  const queryClient = useQueryClient()

  const [passwords, setPasswords] = useState(EMPTY_PASSWORDS)
  const [passwordError, setPasswordError] = useState<string>()

  const meQuery = useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: () => client.auth.getMe(),
  })

  const updateInfo = useMutation({
    mutationFn: (input: { realName?: string | null; avatar?: string | null }) =>
      client.auth.updateInfo(input),
    onSuccess: (user: AuthUserModel) => {
      queryClient.setQueryData(ME_QUERY_KEY, user)
      toastSuccess('资料已保存')
    },
  })

  const changePassword = useMutation({
    mutationFn: (input: { oldPassword?: string; newPassword: string }) =>
      client.auth.changePassword(input),
    onSuccess: async () => {
      // 后端会撤销会话，前端同步清理两条凭证（localStorage + httpOnly cookie）再回登录页
      toastSuccess('密码已修改，请用新密码重新登录')
      await removeToken()
      await logoutAction()
      router.replace(Pages.login)
    },
    onError: (error: unknown) =>
      setPasswordError(error instanceof Error ? error.message : '修改失败，请稍后重试'),
  })

  /** 退出登录：清浏览器凭证 + 撤销服务端会话 + 回首页 */
  const handleLogout = async () => {
    await removeToken()
    await logoutAction()
    router.replace(Pages.home)
  }

  const submitPassword = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setPasswordError(undefined)
    const hasPassword = meQuery.data?.hasPassword ?? true

    if (hasPassword && passwords.oldPassword.length === 0) {
      setPasswordError('请输入当前密码')
      return
    }
    if (passwords.newPassword.length < 6) {
      setPasswordError('新密码至少 6 位')
      return
    }
    if (passwords.newPassword !== passwords.confirmPassword) {
      setPasswordError('两次输入的新密码不一致')
      return
    }
    changePassword.mutate({
      // 无密码账号（第三方建号）首次设置密码，不需要旧密码
      oldPassword: hasPassword ? passwords.oldPassword : undefined,
      newPassword: passwords.newPassword,
    })
  }

  const bindingsQuery = useQuery({
    queryKey: ['auth', 'thirdParty', 'bindings'],
    queryFn: () => client.auth.thirdParty.bindList(),
  })
  const platformsQuery = useQuery({
    queryKey: ['auth', 'thirdParty', 'platforms'],
    queryFn: () => client.auth.thirdParty.platforms(),
  })
  const bindMutation = useMutation({
    mutationFn: (input: { key: ThirdPartyPlatformKeyValue }) =>
      client.auth.thirdParty.bindAuthorize(input),
    onSuccess: (data) => {
      // 跳到平台授权页；回调后回到本页（?bind=ok）
      window.location.href = data.url
    },
  })
  const unbindMutation = useMutation({
    mutationFn: (input: { key: ThirdPartyPlatformKeyValue }) =>
      client.auth.thirdParty.bindRemove(input),
    onSuccess: () => {
      void bindingsQuery.refetch()
      toastSuccess('已解绑')
    },
  })

  const user = meQuery.data
  const hasPassword = user?.hasPassword ?? true

  return (
    <div className="space-y-10">
      <section className="space-y-6 border-b border-border pb-10">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="font-heading text-xl font-semibold tracking-tight">账号资料</h1>
            <p className="mt-1 text-sm text-muted-foreground">头像与昵称会展示在你的账号信息中</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void handleLogout()}>
            <LogOutIcon />
            退出登录
          </Button>
        </div>

        {meQuery.isPending ? (
          <div className="space-y-3">
            <Skeleton className="h-40 w-40 rounded-xl" />
            <Skeleton className="h-5 w-56" />
          </div>
        ) : (
          <div className="flex flex-col gap-8 sm:flex-row sm:gap-10">
            <ImageUpload
              value={user?.avatar}
              sizeLimit={5}
              disabled={updateInfo.isPending}
              onChange={async (avatar) => {
                await updateInfo.mutateAsync({ avatar })
              }}
            />

            <dl className="flex min-w-0 flex-1 flex-col gap-4 text-sm">
              <div className="flex items-center gap-4">
                <dt className="w-20 shrink-0 text-muted-foreground">邮箱</dt>
                <dd className="min-w-0 truncate font-medium">{user?.email}</dd>
              </div>
              <div className="flex items-center gap-4">
                <dt className="w-20 shrink-0 text-muted-foreground">昵称</dt>
                <dd className="min-w-0">
                  <EditableInput
                    value={user?.realName ?? null}
                    placeholder="点此设置昵称"
                    onChange={async (realName) => {
                      await updateInfo.mutateAsync({ realName })
                    }}
                  />
                </dd>
              </div>
              <div className="flex items-center gap-4">
                <dt className="w-20 shrink-0 text-muted-foreground">注册时间</dt>
                <dd className="font-medium">
                  <DisplayValue type="date" value={user?.createdAt} />
                </dd>
              </div>
            </dl>
          </div>
        )}
      </section>

      <section className="space-y-6 border-b border-border pb-10">
        <div>
          <h2 className="font-heading text-lg font-semibold tracking-tight">第三方账号</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            绑定后可用第三方账号登录；解绑前需保留至少一种登录方式
          </p>
        </div>

        <div className="max-w-sm space-y-3">
          {(platformsQuery.data?.items ?? []).map((platform) => {
            const bound = bindingsQuery.data?.items.some((item) => item.key === platform.key)
            return (
              <div
                key={platform.key}
                className="flex items-center justify-between rounded-md border border-border px-3 py-2.5 text-sm"
              >
                <span className="flex items-center gap-2 font-medium">
                  <ThirdPartyIcon platform={platform.key} className="h-4 w-auto" />
                  {platform.name}
                </span>
                {bound ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={unbindMutation.isPending}
                    onClick={() =>
                      unbindMutation.mutate({
                        key: platform.key as ThirdPartyPlatformKeyValue,
                      })
                    }
                  >
                    解绑
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bindMutation.isPending}
                    onClick={() =>
                      bindMutation.mutate({
                        key: platform.key as ThirdPartyPlatformKeyValue,
                      })
                    }
                  >
                    绑定
                  </Button>
                )}
              </div>
            )
          })}
          {platformsQuery.data?.items.length === 0 && (
            <p className="text-sm text-muted-foreground">当前没有可绑定的第三方平台</p>
          )}
        </div>
      </section>

      <section className="space-y-6">
        <div>
          <h2 className="font-heading text-lg font-semibold tracking-tight">
            {hasPassword ? '修改密码' : '设置密码'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {hasPassword
              ? '修改成功后当前会话会失效，需要用新密码重新登录'
              : '当前账号还没有密码，设置后可用邮箱密码登录，也才能解绑唯一的第三方账号'}
          </p>
        </div>

        <form onSubmit={submitPassword} className="max-w-sm space-y-5">
          <FieldGroup>
            {hasPassword && (
              <Field>
                <FieldLabel htmlFor="oldPassword">当前密码</FieldLabel>
                <Input
                  id="oldPassword"
                  type="password"
                  autoComplete="current-password"
                  value={passwords.oldPassword}
                  onChange={(event) =>
                    setPasswords((prev) => ({
                      ...prev,
                      oldPassword: event.target.value,
                    }))
                  }
                  required
                />
              </Field>
            )}

            <Field data-invalid={passwordError ? true : undefined}>
              <FieldLabel htmlFor="newPassword">新密码</FieldLabel>
              <Input
                id="newPassword"
                type="password"
                autoComplete="new-password"
                value={passwords.newPassword}
                onChange={(event) =>
                  setPasswords((prev) => ({
                    ...prev,
                    newPassword: event.target.value,
                  }))
                }
                required
              />
            </Field>

            <Field data-invalid={passwordError ? true : undefined}>
              <FieldLabel htmlFor="confirmPassword">确认新密码</FieldLabel>
              <Input
                id="confirmPassword"
                type="password"
                autoComplete="new-password"
                value={passwords.confirmPassword}
                onChange={(event) =>
                  setPasswords((prev) => ({
                    ...prev,
                    confirmPassword: event.target.value,
                  }))
                }
                required
              />
            </Field>

            {passwordError ? <FieldError errors={[{ message: passwordError }]} /> : null}

            <Button
              type="submit"
              className="h-10 w-full text-sm font-medium"
              disabled={changePassword.isPending}
            >
              {changePassword.isPending && <Spinner data-icon="inline-start" />}
              {hasPassword ? '确认修改' : '设置密码'}
            </Button>
          </FieldGroup>
        </form>
      </section>
    </div>
  )
}
