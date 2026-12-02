import { MigrationInterface, QueryRunner } from "typeorm";

export class AddRayvvinVendorTables1764700000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public.otp_verification (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT 'general',
        code_hash TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        is_used BOOLEAN NOT NULL DEFAULT FALSE,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_otp_verification_lookup
      ON public.otp_verification (user_id, purpose, is_used, expires_at);
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public.vendor_bank_account (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        store_id TEXT NOT NULL,
        bank_name TEXT NOT NULL,
        bank_code TEXT DEFAULT '',
        sort_code TEXT NOT NULL,
        account_number TEXT NOT NULL,
        account_name TEXT NOT NULL,
        iban TEXT DEFAULT '',
        bic TEXT DEFAULT '',
        currency TEXT NOT NULL DEFAULT 'gbp',
        country_code TEXT NOT NULL DEFAULT 'GB',
        is_verified BOOLEAN NOT NULL DEFAULT TRUE,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_vendor_bank_account_user_store
      ON public.vendor_bank_account (user_id, store_id);
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public.vendor_payout (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        store_id TEXT NOT NULL,
        wallet_account_id TEXT,
        amount NUMERIC(14,2) NOT NULL,
        currency TEXT NOT NULL DEFAULT 'gbp',
        status TEXT NOT NULL DEFAULT 'pending',
        reference TEXT NOT NULL,
        note TEXT DEFAULT '',
        bank_account_snapshot JSONB DEFAULT '{}'::jsonb,
        processed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_vendor_payout_user_store
      ON public.vendor_payout (user_id, store_id, created_at DESC);
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS public.vendor_inquiries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        shop_name TEXT DEFAULT '',
        city TEXT DEFAULT '',
        email TEXT NOT NULL,
        phone TEXT DEFAULT '',
        message TEXT DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Harden Postgres Row-Level Security & grants on vendor tables
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
           AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON public.otp_verification FROM PUBLIC, anon, authenticated;
          ALTER TABLE public.otp_verification ENABLE ROW LEVEL SECURITY;

          REVOKE ALL ON public.vendor_bank_account FROM PUBLIC, anon, authenticated;
          GRANT SELECT ON public.vendor_bank_account TO authenticated;
          ALTER TABLE public.vendor_bank_account ENABLE ROW LEVEL SECURITY;
          DROP POLICY IF EXISTS vendor_bank_account_select_own ON public.vendor_bank_account;
          CREATE POLICY vendor_bank_account_select_own
            ON public.vendor_bank_account FOR SELECT TO authenticated
            USING (
              EXISTS (
                SELECT 1 FROM public."user" u
                WHERE LOWER(u.email) = LOWER(auth.jwt() ->> 'email')
                  AND u.deleted_at IS NULL
                  AND (u.id = vendor_bank_account.user_id OR u.store_id = vendor_bank_account.store_id)
              )
            );

          REVOKE ALL ON public.vendor_payout FROM PUBLIC, anon, authenticated;
          GRANT SELECT ON public.vendor_payout TO authenticated;
          ALTER TABLE public.vendor_payout ENABLE ROW LEVEL SECURITY;
          DROP POLICY IF EXISTS vendor_payout_select_own ON public.vendor_payout;
          CREATE POLICY vendor_payout_select_own
            ON public.vendor_payout FOR SELECT TO authenticated
            USING (
              EXISTS (
                SELECT 1 FROM public."user" u
                WHERE LOWER(u.email) = LOWER(auth.jwt() ->> 'email')
                  AND u.deleted_at IS NULL
                  AND (u.id = vendor_payout.user_id OR u.store_id = vendor_payout.store_id)
              )
            );

          REVOKE ALL ON public.vendor_inquiries FROM PUBLIC, anon, authenticated;
          GRANT INSERT ON public.vendor_inquiries TO anon, authenticated;
          ALTER TABLE public.vendor_inquiries ENABLE ROW LEVEL SECURITY;
          DROP POLICY IF EXISTS vendor_inquiries_insert_public ON public.vendor_inquiries;
          CREATE POLICY vendor_inquiries_insert_public
            ON public.vendor_inquiries FOR INSERT TO anon, authenticated
            WITH CHECK (
              length(trim(email)) > 3
              AND position('@' in email) > 1
              AND length(trim(name)) > 0
            );
        END IF;
      END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS public.vendor_inquiries;`);
    await queryRunner.query(`DROP TABLE IF EXISTS public.vendor_payout;`);
    await queryRunner.query(`DROP TABLE IF EXISTS public.vendor_bank_account;`);
    await queryRunner.query(`DROP TABLE IF EXISTS public.otp_verification;`);
  }
}
