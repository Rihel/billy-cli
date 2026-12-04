import type { MigrationInterface, QueryRunner } from 'typeorm'

/**
 * 第三方授权登录：平台配置 + 身份绑定两张表，预置 GitHub / Google / 飞书三行。
 *
 * 同时把 `users.password` / `admins.password` 改为可空 —— 第三方建号 / 绑定的账号没有密码。
 *
 * 设计见 `docs/design/third-party-auth.md`。平台行默认停用、无凭据，
 * 由运维在后台填入 Client ID / Secret 后启用。
 */
export class AddThirdPartyAuth1795500000000 implements MigrationInterface {
  name = 'AddThirdPartyAuth1795500000000'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "third_party_platforms" (
        "id" character varying(20) NOT NULL,
        "key" character varying(32) NOT NULL,
        "name" character varying(64) NOT NULL,
        "provider" character varying(32) NOT NULL,
        "client_id" text,
        "client_secret" text,
        "supports_user" boolean NOT NULL DEFAULT false,
        "supports_admin" boolean NOT NULL DEFAULT false,
        "status" character varying(20) NOT NULL DEFAULT 'disabled',
        "sort" integer NOT NULL DEFAULT 0,
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP(3) NOT NULL DEFAULT now(),
        "deleted_at" TIMESTAMP(3),
        CONSTRAINT "pk_third_party_platforms" PRIMARY KEY ("id")
      )
    `)
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uk_third_party_platform_key"
      ON "third_party_platforms" ("key")
      WHERE "deleted_at" IS NULL
    `)

    await queryRunner.query(`
      CREATE TABLE "third_party_identities" (
        "id" character varying(20) NOT NULL,
        "platform_id" character varying(20) NOT NULL,
        "identity_type" character varying(10) NOT NULL,
        "owner_id" character varying(20) NOT NULL,
        "subject" character varying(191) NOT NULL,
        "email" text,
        "nickname" text,
        "avatar" text,
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP(3) NOT NULL DEFAULT now(),
        "deleted_at" TIMESTAMP(3),
        CONSTRAINT "pk_third_party_identities" PRIMARY KEY ("id")
      )
    `)
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uk_third_party_identity"
      ON "third_party_identities" ("platform_id", "identity_type", "subject")
      WHERE "deleted_at" IS NULL
    `)
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uk_third_party_owner"
      ON "third_party_identities" ("platform_id", "identity_type", "owner_id")
      WHERE "deleted_at" IS NULL
    `)

    // 预置三个内置平台（停用、无凭据；后台填好后启用）
    await queryRunner.query(`
      INSERT INTO "third_party_platforms"
        ("id", "key", "name", "provider", "supports_user", "supports_admin", "status", "sort")
      VALUES
        ('tpp_github_000000001', 'github', 'GitHub', 'github', false, false, 'disabled', 10),
        ('tpp_google_000000001', 'google', 'Google', 'google', false, false, 'disabled', 20),
        ('tpp_lark_00000000001', 'lark', '飞书', 'lark', false, false, 'disabled', 30)
    `)

    // 第三方账号没有密码
    await queryRunner.query(`ALTER TABLE "users" ALTER COLUMN "password" DROP NOT NULL`)
    await queryRunner.query(`ALTER TABLE "admins" ALTER COLUMN "password" DROP NOT NULL`)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "admins" ALTER COLUMN "password" SET NOT NULL`)
    await queryRunner.query(`ALTER TABLE "users" ALTER COLUMN "password" SET NOT NULL`)
    await queryRunner.query(`DROP TABLE "third_party_identities"`)
    await queryRunner.query(`DROP TABLE "third_party_platforms"`)
  }
}
