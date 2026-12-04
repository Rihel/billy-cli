import { Module } from '@nestjs/common'
import { AdminSeedService } from './admin-seed.service.js'
import { AdminAuthGuard } from './admin-auth.guard.js'
import { AdminAuthController, AdminController } from './admin.controller.js'
import { AdminRepository } from './admin.repository.js'
import { AdminService } from './admin.service.js'
import { GodAdminGuard } from './god-admin.guard.js'
import { WorkspaceCoreModule } from '../ai-admin/workspace/workspace.core.module.js'

/**
 * 后台管理员模块：管理员鉴权体系（AdminService / AdminAuthGuard / 管理员 CRUD）。
 * AdminAuthGuard 需被其它业务模块复用（user / storage / monitor），故对外导出。
 *
 * `AdminSeedService` 在启动期用 `GOD_ADMIN_EMAIL` / `GOD_ADMIN_PASSWORD` 幂等补首个超管。
 */
@Module({
  imports: [WorkspaceCoreModule],
  controllers: [AdminAuthController, AdminController],
  providers: [AdminRepository, AdminService, AdminAuthGuard, GodAdminGuard, AdminSeedService],
  exports: [AdminService, AdminAuthGuard, AdminRepository],
})
export class AdminModule {}
