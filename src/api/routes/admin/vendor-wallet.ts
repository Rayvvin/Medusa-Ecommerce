import { Router } from "express";
import { MedusaContainer, MedusaRequest, MedusaResponse, User } from "@medusajs/medusa";
import OtpService from "../../../services/otp-service";
import VendorWalletService from "../../../services/vendor-wallet-service";

function getOtpService(container: MedusaContainer): OtpService {
  try {
    if (container.hasRegistration("otpService")) {
      return container.resolve("otpService");
    }
  } catch (_) {}
  return new OtpService(container.cradle || container);
}

function getVendorWalletService(container: MedusaContainer): VendorWalletService {
  try {
    if (container.hasRegistration("vendorWalletService")) {
      return container.resolve("vendorWalletService");
    }
  } catch (_) {}
  return new VendorWalletService(container.cradle || container);
}

const ALLOWED_WALLET_OTP_PURPOSES: Record<string, string> = {
  bank_account_update: "bank_account_update",
  bank_setup: "bank_account_update",
  payout_request: "payout_request",
  withdrawal: "payout_request",
};

export default function vendorWalletRoutes(adminRouter: Router) {
  const router = Router();

  /**
   * Resolves the authenticated merchant strictly from cryptographically verified
   * Medusa JWT or Supabase session (never trusts client-supplied x-user-id / email).
   */
  const getAuthenticatedVendor = async (
    req: MedusaRequest,
    res: MedusaResponse
  ): Promise<{ user: User; storeId: string } | null> => {
    let user: any = null;
    try {
      user = req.scope.resolve("loggedInUser");
    } catch (_) {}

    const verifiedUserId =
      user?.id ||
      (req as any).user?.id ||
      (req as any).user?.userId ||
      (req as any).session?.user_id ||
      null;

    if (!verifiedUserId) {
      res.status(401).json({ message: "Unauthorized. Please sign in." });
      return null;
    }

    if (!user || !user.email || !user.store_id) {
      try {
        const userService = req.scope.resolve("userService");
        user = await userService.retrieve(verifiedUserId, {
          relations: ["store", "wallet"],
        });
      } catch (_) {
        res.status(401).json({ message: "Unauthorized. Merchant account not found." });
        return null;
      }
    }

    const role = String(user.role || "").toLowerCase();
    const meta = (user.metadata && typeof user.metadata === "object" ? user.metadata : {}) as Record<string, any>;
    if (role === "admin" || meta.is_super_admin === true || meta.account_scope === "superadmin") {
      res.status(403).json({
        success: false,
        message:
          "Forbidden: HQ Superadmin accounts are scope-isolated from merchant wallet routes. Use /admin/superadmin/* instead.",
      });
      return null;
    }

    const storeId = user.store_id || user.store?.id || null;
    if (!storeId) {
      res.status(403).json({
        success: false,
        message: "Forbidden: Active UK merchant store profile is required.",
      });
      return null;
    }
    return { user, storeId };
  };

  router.post("/otp/send", async (req: MedusaRequest, res: MedusaResponse) => {
    const auth = await getAuthenticatedVendor(req, res);
    if (!auth) return;

    const otpService = getOtpService(req.scope);
    const rawPurpose = String(req.body?.purpose || "").trim().toLowerCase();
    const purpose = ALLOWED_WALLET_OTP_PURPOSES[rawPurpose];
    if (!purpose) {
      res.status(400).json({
        success: false,
        message: "Unsupported OTP purpose. Expected bank_account_update or payout_request.",
      });
      return;
    }

    // Security: ALWAYS deliver OTP strictly to the authenticated merchant's registered email
    const targetEmail = String(auth.user.email || "").trim().toLowerCase();
    if (!targetEmail || !targetEmail.includes("@")) {
      res.status(400).json({
        success: false,
        message: "No verified email address found on your merchant account.",
      });
      return;
    }

    try {
      const result = await otpService.sendOtp(auth.user.id, targetEmail, purpose, targetEmail);
      res.status(200).json({ ...result, email: targetEmail });
    } catch (error: any) {
      const msg = error?.message || "Failed to send OTP";
      const isCooldown = msg.toLowerCase().includes("wait ");
      res.status(isCooldown ? 429 : 500).json({ success: false, message: msg });
    }
  });

  router.get("/wallet", async (req: MedusaRequest, res: MedusaResponse) => {
    const auth = await getAuthenticatedVendor(req, res);
    if (!auth) return;

    const walletService = getVendorWalletService(req.scope);
    try {
      const overview = await walletService.getVendorWalletOverview(auth.user.id, auth.storeId);
      res.status(200).json(overview);
    } catch (error: any) {
      res.status(500).json({ message: "Failed to load GBP treasury", error: error?.message });
    }
  });

  router.get("/bank-account", async (req: MedusaRequest, res: MedusaResponse) => {
    const auth = await getAuthenticatedVendor(req, res);
    if (!auth) return;

    const walletService = getVendorWalletService(req.scope);
    try {
      const overview = await walletService.getVendorWalletOverview(auth.user.id, auth.storeId);
      res.status(200).json({ bank_account: overview.bankAccount });
    } catch (error: any) {
      res.status(500).json({ message: "Failed to load UK bank details", error: error?.message });
    }
  });

  router.post("/bank-account/save", async (req: MedusaRequest, res: MedusaResponse) => {
    const auth = await getAuthenticatedVendor(req, res);
    if (!auth) return;

    const walletService = getVendorWalletService(req.scope);
    const {
      bank_name,
      bank_code,
      sort_code,
      account_number,
      account_name,
      iban,
      bic,
      currency,
      otp_code,
    } = req.body || {};

    if (!bank_name || !sort_code || !account_number || !account_name || !otp_code) {
      res.status(400).json({
        success: false,
        message:
          "Bank name, sort code, 8-digit account number, account holder name, and OTP code are required.",
      });
      return;
    }

    try {
      const saved = await walletService.saveUkBankAccount(auth.user.id, auth.storeId, {
        bank_name,
        bank_code,
        sort_code,
        account_number,
        account_name,
        iban,
        bic,
        currency,
        otp_code,
      });
      res.status(200).json({
        success: true,
        message: "UK business bank account verified and saved.",
        bank_account: saved,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error?.message || "Could not save UK bank account",
      });
    }
  });

  router.post("/payout/request", async (req: MedusaRequest, res: MedusaResponse) => {
    const auth = await getAuthenticatedVendor(req, res);
    if (!auth) return;

    const walletService = getVendorWalletService(req.scope);
    const { amount, currency = "gbp", otp_code, note = "" } = req.body || {};

    if (!amount || !otp_code) {
      res.status(400).json({ success: false, message: "Amount and 6-digit OTP code are required." });
      return;
    }

    try {
      const payout = await walletService.requestPayout(
        auth.user.id,
        auth.storeId,
        auth.user.email,
        Number(amount),
        currency,
        otp_code,
        note
      );
      res.status(200).json({
        success: true,
        message: "GBP payout request submitted for UK Faster Payments settlement.",
        payout,
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error?.message || "Payout request failed" });
    }
  });

  router.get("/payouts", async (req: MedusaRequest, res: MedusaResponse) => {
    const auth = await getAuthenticatedVendor(req, res);
    if (!auth) return;

    const walletService = getVendorWalletService(req.scope);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
    const offset = Math.max(0, parseInt(String(req.query.offset || "0"), 10) || 0);
    try {
      const payouts = await walletService.listPayouts(auth.storeId, auth.user.id, limit, offset);
      res.status(200).json({ payouts, count: payouts.length, limit, offset });
    } catch (error: any) {
      res.status(500).json({ message: "Failed to fetch payouts", error: error?.message });
    }
  });

  adminRouter.use("/vendor", router);
}
