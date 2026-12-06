import { z } from 'zod'
import { ThirdPartyPlatformKey } from '../dicts/third-party.dict'

/**
 * 账号已绑定的第三方平台摘要（用户 / 管理员列表与详情只读展示）。
 *
 * 单独成文件：`user.schema` / `admin.schema` 要引用它，而 `third-party.schema`
 * 又引用了用户 / 管理员模型，放一起会形成循环依赖。
 */
export const ThirdPartyBoundPlatformSchema = z.object({
  key: z.enum(ThirdPartyPlatformKey.values as unknown as [string, ...string[]]),
  name: z.string(),
  boundAt: z.union([z.string(), z.date()]).optional(),
})
export type ThirdPartyBoundPlatformModel = z.infer<typeof ThirdPartyBoundPlatformSchema>
