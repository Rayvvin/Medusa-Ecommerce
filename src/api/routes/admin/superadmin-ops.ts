import { Router } from "express";
import { MedusaContainer, MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import crypto from "crypto";
import OtpService, { escapeHtml } from "../../../services/otp-service";

function getOtpService(container: MedusaContainer): OtpService {
  try {
    if (container.hasRegistration("otpService")) {
      return container.resolve("otpService");
    }
  } catch (_) {}
  return new OtpService(container.cradle || container);
}

/**
 * Strictly enforces superadmin privileges from cryptographically verified loggedInUser.
 * Never trusts client-supplied headers or body fields for privilege checks.
 */
async function requireSuperAdmin(req: MedusaRequest, res: MedusaResponse): Promise<any | null> {
  let user: any = null;
  try {
    user = req.scope.resolve("loggedInUser");
  } catch (_) {}

  if (!user?.id) {
    res.status(401).json({ success: false, message: "Unauthorized. Superadmin sign-in required." });
    return null;
  }

  const role = String(user.role || "").toLowerCase();
  const meta = user.metadata && typeof user.metadata === "object" ? user.metadata : {};
  const isSuperAdmin =
    role === "admin" &&
    meta.account_scope !== "vendor" &&
    !user.store_id;

  if (!isSuperAdmin) {
    res.status(403).json({
      success: false,
      message:
        "Forbidden. Dedicated Rayvvin HQ Superadmin privileges are required (vendor store accounts cannot access HQ endpoints).",
    });
    return null;
  }

  return user;
}

export default function superadminOpsRoutes(adminRouter: Router) {
  const router = Router();

  /**
   * GET /admin/superadmin/overview
   * Returns protected cross-platform tables (payouts, bank accounts, inquiries, wallets)
   * that are restricted by Postgres RLS for regular merchants.
   */
  router.get("/overview", async (req: MedusaRequest, res: MedusaResponse) => {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;

    try {
      const manager = req.scope.resolve("manager");
      const [payouts, bankAccounts, inquiries, wallets, walletAccounts] = await Promise.all([
        manager.query(
          `SELECT p.*, s.name AS store_name, u.email AS merchant_email, u.first_name, u.last_name
           FROM public.vendor_payout p
           LEFT JOIN public.store s ON s.id = p.store_id
           LEFT JOIN public."user" u ON u.id = p.user_id
           ORDER BY p.created_at DESC
           LIMIT 250`
        ),
        manager.query(
          `SELECT b.id, b.user_id, b.store_id, b.bank_name, b.bank_code, b.sort_code,
                  RIGHT(b.account_number, 4) AS account_last4, b.account_name,
                  b.currency, b.country_code, b.is_verified, b.updated_at,
                  s.name AS store_name, u.email AS merchant_email
           FROM public.vendor_bank_account b
           LEFT JOIN public.store s ON s.id = b.store_id
           LEFT JOIN public."user" u ON u.id = b.user_id
           ORDER BY b.updated_at DESC
           LIMIT 250`
        ),
        manager.query(
          `SELECT * FROM public.vendor_inquiries ORDER BY created_at DESC LIMIT 200`
        ),
        manager.query(
          `SELECT id, user_id, total_balance, created_at FROM public.wallet LIMIT 300`
        ),
        manager.query(
          `SELECT wa.id, wa.wallet_id, wa.currency, wa.balance, w.user_id
           FROM public.wallet_account wa
           LEFT JOIN public.wallet w ON w.id = wa.wallet_id
           LIMIT 400`
        ),
      ]);

      res.status(200).json({
        success: true,
        payouts: payouts || [],
        bankAccounts: bankAccounts || [],
        inquiries: inquiries || [],
        wallets: wallets || [],
        walletAccounts: walletAccounts || [],
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error?.message || "Failed to load superadmin overview",
      });
    }
  });

  /**
   * PATCH /admin/superadmin/payouts/:payoutId
   * Marks a UK Faster Payments withdrawal as 'paid' (settled) or 'rejected' (atomically refunds GBP wallet).
   */
  router.patch("/payouts/:payoutId", async (req: MedusaRequest, res: MedusaResponse) => {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;

    const { payoutId } = req.params;
    const action = String(req.body?.status || "").trim().toLowerCase();
    const adminNote = String(req.body?.note || "").trim().slice(0, 400);

    if (!["paid", "completed", "rejected", "failed"].includes(action)) {
      res.status(400).json({
        success: false,
        message: "Status must be 'paid' or 'rejected'.",
      });
      return;
    }

    const normalizedStatus = action === "completed" ? "paid" : action === "failed" ? "rejected" : action;

    try {
      const manager = req.scope.resolve("manager");
      const rows = await manager.query(
        `SELECT p.*, u.email AS merchant_email, s.name AS store_name
         FROM public.vendor_payout p
         LEFT JOIN public."user" u ON u.id = p.user_id
         LEFT JOIN public.store s ON s.id = p.store_id
         WHERE p.id = $1
         LIMIT 1`,
        [payoutId]
      );
      const payout = rows?.[0];
      if (!payout) {
        res.status(404).json({ success: false, message: "Payout record not found." });
        return;
      }

      const currentStatus = String(payout.status || "").toLowerCase();
      if (currentStatus === "paid" || currentStatus === "rejected") {
        res.status(400).json({
          success: false,
          message: `Payout ${payout.reference} is already finalized as '${currentStatus}'.`,
        });
        return;
      }

      const amountNum = parseFloat(String(payout.amount || 0));

      await manager.transaction(async (tx: any) => {
        // Atomic state transition prevents double-refund race condition
        const updated = await tx.query(
          `UPDATE public.vendor_payout
           SET status = $1,
               note = CASE WHEN $2 <> '' THEN $2 ELSE note END,
               processed_at = NOW(),
               updated_at = NOW()
           WHERE id = $3 AND status NOT IN ('paid', 'rejected')
           RETURNING *`,
          [normalizedStatus, adminNote, payoutId]
        );
        if (!updated?.length) {
          throw new Error("Payout was already processed by another administrator.");
        }

        // If rejected, atomically credit GBP back to the merchant's wallet_account
        if (normalizedStatus === "rejected" && payout.wallet_account_id && amountNum > 0) {
          const credited = await tx.query(
            `UPDATE public.wallet_account
             SET balance = ROUND((balance + $1::numeric), 2)
             WHERE id = $2
             RETURNING wallet_id, currency, balance`,
            [amountNum.toFixed(2), payout.wallet_account_id]
          );
          const acc = credited?.[0];
          if (acc?.wallet_id) {
            await tx.query(
              `UPDATE public.wallet
               SET total_balance = jsonb_set(COALESCE(total_balance, '{}'::jsonb), ARRAY[$1], to_jsonb($2::numeric), true)
               WHERE id = $3`,
              [String(acc.currency || "gbp"), parseFloat(String(acc.balance || 0)), acc.wallet_id]
            );
          }
          await tx.query(
            `INSERT INTO public.wallet_account_transaction
             (id, wallet_account_id, transaction_id, amount, type, status, metadata, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'credit', 'completed', $5::jsonb, NOW(), NOW())`,
            [
              crypto.randomUUID(),
              payout.wallet_account_id,
              crypto.randomUUID(),
              amountNum.toFixed(2),
              JSON.stringify({
                currency: payout.currency || "gbp",
                payout_id: payoutId,
                reference: `REFUND-${payout.reference}`,
                reason: adminNote || "Payout rejected & refunded by Rayvvin HQ",
                processed_by: admin.email,
              }),
            ]
          );
        }
      });

      // Notify merchant via email (best-effort, HTML-escaped)
      if (payout.merchant_email) {
        const otpService = getOtpService(req.scope);
        const isPaid = normalizedStatus === "paid";
        const subject = isPaid
          ? `GBP Payout Sent: £${amountNum.toFixed(2)} (${payout.reference})`
          : `Payout Returned to Wallet: £${amountNum.toFixed(2)} (${payout.reference})`;
        const html = `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; background: #F8F9F7; padding: 28px 20px; color: #09322C;">
            <div style="background: #09322C; padding: 18px 24px; border-radius: 10px 10px 0 0; color: #fff; font-weight: 700;">
              Rayvvin HQ — ${isPaid ? "UK Faster Payments Settled" : "Payout Returned to GBP Wallet"}
            </div>
            <div style="background: #fff; border: 1px solid #E2E8E4; border-top: none; border-radius: 0 0 10px 10px; padding: 24px;">
              <p style="font-size: 14px; color: #4A5D57; line-height: 1.6; margin: 0 0 16px;">
                ${
                  isPaid
                    ? `Your GBP settlement of <strong>£${amountNum.toFixed(2)}</strong> has been dispatched via UK Faster Payments to your linked UK bank account.`
                    : `Your payout request of <strong>£${amountNum.toFixed(2)}</strong> could not be settled and has been refunded in full to your Rayvvin GBP wallet.`
                }
              </p>
              <div style="background: #E7F4EF; padding: 14px 16px; border-radius: 8px; font-size: 13px; line-height: 1.7;">
                <strong>Reference:</strong> ${escapeHtml(payout.reference)}<br/>
                <strong>Shop:</strong> ${escapeHtml(payout.store_name || "Rayvvin UK Shop")}<br/>
                ${adminNote ? `<strong>Rayvvin HQ Note:</strong> ${escapeHtml(adminNote)}` : ""}
              </div>
            </div>
          </div>
        `;
        otpService.sendEmail(payout.merchant_email, subject, html).catch(() => {});
      }

      res.status(200).json({
        success: true,
        message:
          normalizedStatus === "paid"
            ? `Marked £${amountNum.toFixed(2)} (${payout.reference}) as settled via UK Faster Payments.`
            : `Rejected ${payout.reference} and refunded £${amountNum.toFixed(2)} to merchant wallet.`,
        status: normalizedStatus,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error?.message || "Failed to update payout status",
      });
    }
  });

  /**
   * PATCH /admin/superadmin/stores/:storeId
   * Governs a UK shop's verified/featured badges, trading status, FSA rating, or metadata.
   */
  router.patch("/stores/:storeId", async (req: MedusaRequest, res: MedusaResponse) => {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;

    const { storeId } = req.params;
    const { name, trading_status, is_verified, is_featured, food_hygiene_rating, city, postcode } =
      req.body || {};

    try {
      const manager = req.scope.resolve("manager");
      const existing = await manager.query(
        `SELECT id, name, metadata FROM public.store WHERE id = $1 LIMIT 1`,
        [storeId]
      );
      if (!existing?.length) {
        res.status(404).json({ success: false, message: "Shop not found." });
        return;
      }

      const prevMeta =
        existing[0].metadata && typeof existing[0].metadata === "object"
          ? existing[0].metadata
          : {};
      const nextMeta: Record<string, any> = { ...prevMeta };
      if (typeof trading_status === "string" && ["open", "busy", "paused"].includes(trading_status)) {
        nextMeta.trading_status = trading_status;
      }
      if (typeof is_verified === "boolean") nextMeta.is_verified = is_verified;
      if (typeof is_featured === "boolean") nextMeta.is_featured = is_featured;
      if (typeof food_hygiene_rating === "string") {
        nextMeta.food_hygiene_rating = food_hygiene_rating.trim();
      }
      if (typeof city === "string" && city.trim()) nextMeta.city = city.trim();
      if (typeof postcode === "string" && postcode.trim()) {
        nextMeta.postcode = postcode.trim().toUpperCase();
      }
      nextMeta.reviewed_by = admin.email;
      nextMeta.reviewed_at = new Date().toISOString();

      const nextName =
        typeof name === "string" && name.trim().length > 1 ? name.trim() : existing[0].name;

      await manager.query(
        `UPDATE public.store SET name = $1, metadata = $2::jsonb, updated_at = NOW() WHERE id = $3`,
        [nextName, JSON.stringify(nextMeta), storeId]
      );

      res.status(200).json({
        success: true,
        message: `${nextName} updated cleanly.`,
        store: { id: storeId, name: nextName, metadata: nextMeta },
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error?.message || "Failed to update shop" });
    }
  });

  /**
   * PATCH /admin/superadmin/users/:userId/role
   * Updates a user's platform role (admin/member) with self-demotion guard.
   */
  router.patch("/users/:userId/role", async (req: MedusaRequest, res: MedusaResponse) => {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;

    const { userId } = req.params;
    const role = String(req.body?.role || "").trim().toLowerCase();
    if (!["admin", "member"].includes(role)) {
      res.status(400).json({ success: false, message: "Role must be 'admin' or 'member'." });
      return;
    }
    if (userId === admin.id && role !== "admin") {
      res.status(400).json({ success: false, message: "You cannot demote your own superadmin account." });
      return;
    }

    try {
      const manager = req.scope.resolve("manager");
      const [targetUser] = await manager.query(
        `SELECT id, email, store_id, metadata FROM public."user" WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
        [userId]
      );
      if (!targetUser) {
        res.status(404).json({ success: false, message: "User not found." });
        return;
      }

      const prevMeta =
        targetUser.metadata && typeof targetUser.metadata === "object"
          ? { ...targetUser.metadata }
          : {};

      if (role === "admin") {
        // Prevent mixing an active vendor store owner with platform Superadmin privileges
        if (targetUser.store_id) {
          const [counts] = await manager.query(
            `SELECT
               (SELECT COUNT(*)::int FROM public.product WHERE store_id = $1 AND deleted_at IS NULL) AS product_count,
               (SELECT COUNT(*)::int FROM public."order" WHERE store_id = $1) AS order_count`,
            [targetUser.store_id]
          );
          if ((counts?.product_count || 0) > 0 || (counts?.order_count || 0) > 0) {
            res.status(400).json({
              success: false,
              message:
                "Scope separation policy: Cannot promote an active UK shop owner to Superadmin. Create a dedicated store-free HQ account instead.",
            });
            return;
          }
        }
        prevMeta.is_super_admin = true;
        prevMeta.account_scope = "superadmin";
        await manager.query(
          `UPDATE public."user"
           SET role = 'admin', store_id = NULL, metadata = $1::jsonb, updated_at = NOW()
           WHERE id = $2 AND deleted_at IS NULL`,
          [JSON.stringify(prevMeta), userId]
        );
      } else {
        delete prevMeta.is_super_admin;
        prevMeta.account_scope = "vendor";
        await manager.query(
          `UPDATE public."user"
           SET role = 'member', metadata = $1::jsonb, updated_at = NOW()
           WHERE id = $2 AND deleted_at IS NULL`,
          [JSON.stringify(prevMeta), userId]
        );
      }

      res.status(200).json({ success: true, message: `User role updated to ${role}.` });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error?.message || "Role update failed" });
    }
  });

  /**
   * DELETE /admin/superadmin/inquiries/:inquiryId
   * Archives/removes a handled partner inquiry lead.
   */
  router.delete("/inquiries/:inquiryId", async (req: MedusaRequest, res: MedusaResponse) => {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;

    try {
      const manager = req.scope.resolve("manager");
      await manager.query(`DELETE FROM public.vendor_inquiries WHERE id = $1`, [
        req.params.inquiryId,
      ]);
      res.status(200).json({ success: true, message: "Partner inquiry cleared." });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error?.message || "Failed to clear inquiry" });
    }
  });

  /**
   * GET /admin/superadmin/health
   * Live backend diagnostics for Rayvvin HQ Control Plane.
   */
  router.get("/health", async (req: MedusaRequest, res: MedusaResponse) => {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;

    const t0 = Date.now();
    let dbOk = false;
    try {
      const manager = req.scope.resolve("manager");
      await manager.query("SELECT 1");
      dbOk = true;
    } catch (_) {}

    res.status(200).json({
      success: true,
      service: "rayvvin-medusa-hq",
      region: "United Kingdom (GBP)",
      dbOk,
      dbLatencyMs: Date.now() - t0,
      smtpConfigured: Boolean(process.env.SMTP_USER && process.env.SMTP_PASS),
      supabaseServiceConfigured: Boolean(
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.STORAGE_SERVICE_KEY
      ),
      nodeEnv: process.env.NODE_ENV || "development",
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  adminRouter.use("/superadmin", router);
}
