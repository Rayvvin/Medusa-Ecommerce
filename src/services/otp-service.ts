import { TransactionBaseService } from "@medusajs/medusa";
import { Logger } from "winston";
import crypto from "crypto";
import nodemailer from "nodemailer";

export interface SendOtpResult {
  success: boolean;
  message: string;
  recipient: string;
  expiresInSeconds: number;
  emailSent: boolean;
}

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString("hex");
const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;

export function escapeHtml(input: unknown): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

class OtpService extends TransactionBaseService {
  protected readonly logger_: Logger;

  constructor(container: any) {
    super(container);
    this.logger_ = container.logger || console;
  }

  private getSigningSecret(): string {
    const secret =
      process.env.OTP_SECRET ||
      process.env.JWT_SECRET ||
      process.env.COOKIE_SECRET;
    if (secret && secret.trim().length >= 16) {
      return secret.trim();
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Server OTP_SECRET/JWT_SECRET is not securely configured.");
    }
    return EPHEMERAL_DEV_SECRET;
  }

  private hashCode(userId: string, purpose: string, code: string): string {
    const secret = this.getSigningSecret();
    return crypto
      .createHmac("sha256", secret)
      .update(`${userId.trim().toLowerCase()}:${purpose.trim().toLowerCase()}:${code.trim()}`)
      .digest("hex");
  }

  private safeEqualHex(a: string, b: string): boolean {
    if (!a || !b || a.length !== b.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
    } catch {
      return false;
    }
  }

  private createTransporter() {
    const host = process.env.SMTP_HOST || "smtp.gmail.com";
    const port = parseInt(process.env.SMTP_PORT || "587", 10);
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    if (!user || !pass) return null;

    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      connectionTimeout: 15000,
      socketTimeout: 15000,
    });
  }

  async sendEmail(to: string, subject: string, html: string, text?: string): Promise<boolean> {
    const transporter = this.createTransporter();
    if (!transporter) {
      this.logger_.warn(`[OtpService] SMTP not configured; skipped email to ${to}`);
      return false;
    }
    try {
      const from = process.env.SMTP_FROM || process.env.SMTP_USER || "rayvvin01@gmail.com";
      await transporter.sendMail({
        from: `"Rayvvin Merchant Studio" <${from}>`,
        to,
        subject,
        text: text || subject,
        html,
      });
      return true;
    } catch (err: any) {
      this.logger_.warn(`[OtpService] Email dispatch failed for ${to}: ${err?.message || err}`);
      return false;
    }
  }

  async sendOtp(
    userId: string,
    recipient: string,
    purpose: string = "general",
    extraEmail?: string
  ): Promise<SendOtpResult> {
    const cleanUserId = String(userId || "").trim();
    const cleanRecipient = String(recipient || "").trim();
    const cleanPurpose = String(purpose || "general").trim().toLowerCase();
    const expiryMinutes = 10;

    // Enforce resend cooldown per (user_id, purpose)
    const recentRows = await this.activeManager_.query(
      `SELECT created_at
       FROM public.otp_verification
       WHERE user_id = $1 AND purpose = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [cleanUserId, cleanPurpose]
    );
    if (Array.isArray(recentRows) && recentRows.length > 0) {
      const elapsed = Date.now() - new Date(recentRows[0].created_at).getTime();
      if (elapsed >= 0 && elapsed < RESEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000);
        throw new Error(`Please wait ${waitSec}s before requesting another security code.`);
      }
    }

    // Invalidate previous unused codes for this user + purpose
    await this.activeManager_.query(
      `UPDATE public.otp_verification
       SET is_used = TRUE, updated_at = NOW()
       WHERE user_id = $1 AND purpose = $2 AND is_used = FALSE`,
      [cleanUserId, cleanPurpose]
    );

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = this.hashCode(cleanUserId, cleanPurpose, code);
    const id = `otp_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);

    await this.activeManager_.query(
      `INSERT INTO public.otp_verification (id, user_id, recipient, purpose, code_hash, expires_at, is_used, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7::jsonb)`,
      [
        id,
        cleanUserId,
        cleanRecipient,
        cleanPurpose,
        codeHash,
        expiresAt.toISOString(),
        JSON.stringify({ created_via: "rayvvin_vendor_api", attempts: 0 }),
      ]
    );

    const targetEmail =
      (cleanRecipient.includes("@") ? cleanRecipient : extraEmail?.trim()) || "";

    const purposeLabels: Record<string, string> = {
      vendor_onboarding: "Shop Registration Verification",
      bank_account_update: "UK Payout Bank Verification",
      payout_request: "GBP Payout Authorization",
      admin_password_reset: "Merchant Password Reset",
      general: "Security Verification",
    };
    const label = purposeLabels[cleanPurpose] || "Security Verification";

    let emailSent = false;
    if (targetEmail && targetEmail.includes("@")) {
      const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; background: #F8F9F7; padding: 32px 24px; color: #09322C;">
          <div style="background: #09322C; padding: 20px 24px; border-radius: 10px 10px 0 0;">
            <span style="color: #FFFFFF; font-size: 20px; font-weight: 700; letter-spacing: -0.5px;">Rayvvin</span>
            <span style="color: #9EE0C9; font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; margin-left: 10px;">Merchant Studio UK</span>
          </div>
          <div style="background: #FFFFFF; border: 1px solid #E2E8E4; border-top: none; border-radius: 0 0 10px 10px; padding: 28px 24px;">
            <p style="font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 1.2px; color: #2C7865; margin: 0 0 8px;">${escapeHtml(label)}</p>
            <h1 style="font-size: 20px; font-weight: 700; color: #09322C; margin: 0 0 12px;">Your verification code</h1>
            <p style="font-size: 14px; line-height: 1.6; color: #4A5D57; margin: 0 0 22px;">
              Enter this 6-digit security code in the Rayvvin Merchant Studio to confirm your request. This code expires in ${expiryMinutes} minutes.
            </p>
            <div style="background: #E7F4EF; border: 1px solid #BEE2D4; border-radius: 8px; padding: 18px; text-align: center; margin-bottom: 22px;">
              <span style="font-family: 'Courier New', monospace; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #09322C;">${escapeHtml(code)}</span>
            </div>
            <p style="font-size: 12px; color: #6B7D77; line-height: 1.5; margin: 0;">
              If you did not request this code, you can safely ignore this email or contact <a href="mailto:admin@rayvvin.com" style="color: #2C7865;">admin@rayvvin.com</a>.
            </p>
          </div>
        </div>
      `;
      emailSent = await this.sendEmail(
        targetEmail,
        `${code} is your Rayvvin ${label} code`,
        html,
        `Your Rayvvin ${label} code is ${code}. Valid for ${expiryMinutes} minutes.`
      );
    }

    this.logger_.info(
      `[OtpService] Generated OTP for ${cleanUserId} (${cleanPurpose}), emailSent=${emailSent}`
    );

    return {
      success: true,
      message: targetEmail
        ? `6-digit verification code sent to ${targetEmail}`
        : `6-digit verification code generated`,
      recipient: targetEmail || cleanRecipient,
      expiresInSeconds: expiryMinutes * 60,
      emailSent,
    };
  }

  async verifyOtp(
    userId: string,
    purpose: string,
    code: string,
    options: { markAsUsed?: boolean; allowRecentlyUsed?: boolean } = {}
  ): Promise<boolean> {
    const cleanUserId = String(userId || "").trim();
    const cleanPurpose = String(purpose || "general").trim().toLowerCase();
    const trimmedCode = String(code || "").trim();
    if (!cleanUserId || !/^\d{6}$/.test(trimmedCode)) return false;

    const expectedHash = this.hashCode(cleanUserId, cleanPurpose, trimmedCode);

    // Fetch latest OTP record for this user & purpose so brute-force attempts are counted accurately
    const rows = await this.activeManager_.query(
      `SELECT id, code_hash, is_used, expires_at, metadata
       FROM public.otp_verification
       WHERE user_id = $1 AND purpose = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [cleanUserId, cleanPurpose]
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      return false;
    }

    const row = rows[0];
    const now = Date.now();
    const expMs = new Date(row.expires_at).getTime();
    const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
    const attempts = Number(meta.attempts || 0);

    if (expMs < now || attempts >= MAX_OTP_ATTEMPTS) {
      return false;
    }

    if (row.is_used) {
      if (!options.allowRecentlyUsed) return false;
      const verifiedAt = meta.verified_at ? new Date(meta.verified_at).getTime() : 0;
      if (!verifiedAt || now - verifiedAt > 15 * 60 * 1000) {
        return false;
      }
      // Still verify hash matches in constant time
      return this.safeEqualHex(String(row.code_hash || ""), expectedHash);
    }

    if (!this.safeEqualHex(String(row.code_hash || ""), expectedHash)) {
      const nextAttempts = attempts + 1;
      const lockedOut = nextAttempts >= MAX_OTP_ATTEMPTS;
      await this.activeManager_.query(
        `UPDATE public.otp_verification
         SET is_used = $1, metadata = $2::jsonb, updated_at = NOW()
         WHERE id = $3`,
        [
          lockedOut,
          JSON.stringify({ ...meta, attempts: nextAttempts, locked_out: lockedOut }),
          row.id,
        ]
      );
      return false;
    }

    const shouldMarkUsed = options.markAsUsed !== false;
    const nextMeta = {
      ...meta,
      verified: true,
      verified_at: new Date().toISOString(),
      ...(shouldMarkUsed ? { finalized: true } : {}),
    };

    await this.activeManager_.query(
      `UPDATE public.otp_verification
       SET is_used = $1, metadata = $2::jsonb, updated_at = NOW()
       WHERE id = $3`,
      [shouldMarkUsed, JSON.stringify(nextMeta), row.id]
    );

    return true;
  }
}

export default OtpService;
