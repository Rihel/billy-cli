'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Button, Spinner } from '@repo/ui'
import { exchangeThirdPartyAction } from '@/actions/auth.actions'
import { saveToken } from '@/lib/server-client'
import { Pages } from '@/lib/constants'

/** 同一 ticket 的兑换请求只发一次（StrictMode 双执行 + 服务端原子消费） */
const exchangeRequests = new Map<string, ReturnType<typeof exchangeThirdPartyAction>>()

/**
 * 后台第三方登录收尾页。
 *
 * 回调在 main 完成，浏览器被 302 到这里：`ticket` 换管理员 token 后写 cookie + localStorage；
 * `bind=ok` 回个人中心；`error` 显示原因。
 */
function FinishInner() {
  const router = useRouter()
  const params = useSearchParams()
  const ticket = params.get('ticket')
  const bind = params.get('bind')
  const errorParam = params.get('error')
  const rawNext = params.get('next')
  const next =
    rawNext && rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : Pages.dashboard
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (errorParam) {
      setError(errorParam)
      return
    }
    if (bind === 'ok') {
      router.replace('/main/user-center')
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
        await saveToken(result.data)
        router.replace(next)
      } catch {
        exchangeRequests.delete(ticket)
        if (!cancelled) setError('登录失败，请稍后重试')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [ticket, bind, errorParam, next, router])

  return (
    <div className="flex flex-col items-center gap-5 py-16 text-center">
      {error ? (
        <>
          <h1 className="font-heading text-xl font-semibold">登录未完成</h1>
          <p className="max-w-sm text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" onClick={() => router.replace(Pages.login)}>
            返回登录
          </Button>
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
