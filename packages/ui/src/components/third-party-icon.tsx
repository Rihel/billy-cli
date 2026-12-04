import { siGithub, siGoogle } from 'simple-icons'

/**
 * 第三方登录平台图标。
 *
 * - GitHub / Google 用 simple-icons 的品牌图形（单色，跟随 `currentColor`）；
 * - 飞书用官方 logo 图片（`/third-party/lark.png`，两个前端 app 的 public 各放一份）。
 *
 * 尺寸由调用方通过 `className` 控制（如 `size-4`），不内置固定宽高。
 */
type ThirdPartyPlatformIconKey = 'github' | 'google' | 'lark'

const ICONS: Record<ThirdPartyPlatformIconKey, { path?: string; src?: string; fill?: string }> = {
  github: { path: siGithub.path },
  google: { path: siGoogle.path },
  lark: { src: '/third-party/lark.webp' },
}

export interface ThirdPartyIconProps {
  /** 平台 key（`github` / `google` / `lark`）；未知值回落到飞书图标 */
  platform: ThirdPartyPlatformIconKey | string
  className?: string
  /** 无障碍标题；不传则按装饰图标处理 */
  title?: string
}

export function ThirdPartyIcon({ platform, className, title }: ThirdPartyIconProps) {
  const icon = ICONS[platform as ThirdPartyPlatformIconKey] ?? ICONS.lark
  if (icon.src) {
    return (
      <img
        src={icon.src}
        alt={title ?? ''}
        className={className}
        aria-hidden={title ? undefined : true}
      />
    )
  }
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      role="img"
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <path d={icon.path} fill={icon.fill ?? 'currentColor'} />
    </svg>
  )
}
