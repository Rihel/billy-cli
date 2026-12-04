'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Button, Input, Spinner } from '@repo/ui'
import { completeThirdPartyEmailAction, exchangeThirdPartyAction } from '@/actions/auth.actions'
import { saveToken } from '@/lib/server-client'
import { Pages } from '@/lib/constants'
import { resolveNextPath } from '@/lib/redirect'

/**
 * 同一 ticket 的兑换请求只发一次。
 *
 * React 开发模式 StrictMode 会把 effect 执行两次；票据现在是服务端原子消费，
 * 重复请求会让第二次拿到「票据无效」。模块级 Promise 去重保证只打一次接口，
 * 同时不恢复服务端的重放窗口。
 */
const exchangeRequests = new Map<string, ReturnType<typeof exchangeThirdPartyAction>>()

/**
 * 第三方登录收尾页。
 *
 * 回调在 main 完成，浏览器被 302 到这里，三种情况：
 * - `ticket`：换取登录态后回跳；
 * - `needEmail`：第三方账号没有邮箱，显示补邮箱表单，填完直接建号并登录；
 * - `bind=ok`：绑定完成，回账号页；
 * - `error`：授权 / 换 token 失败，显示原因并给回登录入口。
 */
function FinishInner() {
  const router = useRouter()
  const params = useSearchParams()
  const ticket = params.get('ticket')
  const needEmail = params.get('needEmail')
  const bind = params.get('bind')
  const errorParam = params.get('error')
  const next = resolveNextPath(params.get('next'))
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (needEmail) return
    if (errorParam) {
      setError(errorParam)
      return
    }
    if (bind === 'ok') {
      router.replace(next === '/' ? Pages.account : next)
      return
    }
    if (!ticket) {
      setError('缺少登录票据，请重新登录')
      return
    }

    let cancelled = false
    void (async () => {
      try {
        let request = exchangeRequests.get(ticket)
        if (!request) {
          request = exchangeThirdPartyAction({ ticket })
          exchangeRequests.set(ticket, request)
        }
        const result = await request
        exchangeRequests.delete(ticket)
        if (cancelled) return
        if (!result.ok) {
          setError(result.error)
          return
        }
        await saveToken(result.data.token)
        router.replace(next)
      } catch {
        exchangeRequests.delete(ticket)
        if (!cancelled) setError('登录失败，请稍后重试')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [ticket, needEmail, bind, errorParam, next, router])

  const submitEmail = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!needEmail) return
    setSubmitting(true)
    setError(null)
    try {
      const result = await completeThirdPartyEmailAction({ ticket: needEmail, email })
      if (!result.ok) {
        setError(result.error)
        return
      }
      await saveToken(result.data.token)
      router.replace(next)
    } catch {
      setError('登录失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  // 第三方账号没有邮箱：让用户自己填，填完建号登录
  if (needEmail) {
    return (
      <div className="mx-auto w-full max-w-sm space-y-5">
        <div className="space-y-2 text-center">
          <h1 className="font-heading text-xl font-semibold">补充邮箱</h1>
          <p className="text-sm text-muted-foreground">
            你的第三方账号没有返回邮箱，请填写一个常用邮箱完成注册
          </p>
        </div>
        <form
          onSubmit={(event) => {
            void submitEmail(event)
          }}
          className="space-y-4"
        >
          <div className="space-y-2">
            <label htmlFor="email" className="text-sm font-medium">
              邮箱
            </label>
            <Input
              id="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="name@example.com"
              autoComplete="email"
              required
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="h-10 w-full" disabled={submitting}>
            {submitting && <Spinner data-icon="inline-start" />}
            完成登录
          </Button>
        </form>
        <p className="text-center text-xs text-muted-foreground">
          该邮箱已注册？请先用邮箱登录，再到个人中心绑定第三方账号
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center gap-5 py-16 text-center">
      {error ? (
        <>
          <h1 className="font-heading text-xl font-semibold">登录未完成</h1>
          <p className="max-w-sm text-sm text-muted-foreground">{error}</p>
          <div className="flex gap-3">
            <Button variant="outline" onClick={() => router.replace(Pages.login)}>
              返回登录
            </Button>
          </div>
        </>
      ) : (
        <>
          <Spinner />
          <p className="text-sm text-muted-foreground">正在完成登录…</p>
        </>
      )}
    </div>
  )
}

export default function ThirdPartyFinishPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-24">
          <Spinner className="size-8" />
        </div>
      }
    >
      <FinishInner />
    </Suspense>
  )
}
