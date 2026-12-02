import { TransactionBaseService, UserRoles } from "@medusajs/medusa";
import { Logger } from "winston";
import { createClient } from "@supabase/supabase-js";
import Scrypt from "scrypt-kdf";
import crypto from "crypto";
import OtpService, { escapeHtml } from "./otp-service";
import UserRepository from "../repositories/user";
import StoreRepository from "../repositories/store";
import WalletRepository from "../repositories/wallet";
import WalletAccountRepository from "../repositories/wallet-account";

const RAYVVIN_DEFAULT_SALES_CHANNEL_ID = "sc_01JKTTMNQDSX3CY2T57GCZTCQM";

export interface UkVendorRegisterDto {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  shopName: string;
  specialty?: string;
  address?: string;
  city?: string;
  county?: string;
  postcode?: string;
  foodHygieneRating?: string;
  deliveryModes?: string[];
  otpCode?: string;
}

class VendorOnboardingService extends TransactionBaseService {
  protected readonly logger_: Logger;
  protected readonly otpService_: OtpService;
  protected readonly userRepository_: typeof UserRepository;
  protected readonly storeRepository_: typeof StoreRepository;
  protected readonly walletRepository_: typeof WalletRepository;
  protected readonly walletAccountRepository_: typeof WalletAccountRepository;

  constructor(container: any) {
    super(container);
    this.logger_ = container.logger || console;
    try {
      this.otpService_ = container.otpService || new OtpService(container);
    } catch (_) {
      this.otpService_ = new OtpService(container);
    }
    this.userRepository_ = container.userRepository || UserRepository;
    this.storeRepository_ = container.storeRepository || StoreRepository;
    this.walletRepository_ = container.walletRepository || WalletRepository;
    this.walletAccountRepository_ =
      container.walletAccountRepository || WalletAccountRepository;
  }

  protected getSupabaseServiceClient() {
    const url = process.env.SUPABASE_URL;
    const key =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.STORAGE_SERVICE_KEY ||
      process.env.SUPABASE_ANON_KEY;
    if (!url || !key) return null;
    return createClient(url, key);
  }

  async checkAvailability(email?: string): Promise<{
    available: boolean;
    isEmailUsed?: boolean;
    message?: string;
  }> {
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail) return { available: true };

    const rows = await this.activeManager_.query(
      `SELECT id FROM "user" WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
      [cleanEmail]
    );
    if (Array.isArray(rows) && rows.length > 0) {
      return {
        available: false,
        isEmailUsed: true,
        message: "An account with this email already exists. Please sign in instead.",
      };
    }
    return { available: true };
  }

  async sendOnboardingOtp(email: string) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    return await this.otpService_.sendOtp(
      `onboard_${cleanEmail}`,
      cleanEmail,
      "vendor_onboarding",
      cleanEmail
    );
  }

  async verifyOnboardingOtp(email: string, code: string, markAsUsed = false) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    return await this.otpService_.verifyOtp(
      `onboard_${cleanEmail}`,
      "vendor_onboarding",
      code,
      { markAsUsed, allowRecentlyUsed: markAsUsed }
    );
  }

  async provisionAuthUser(
    dto: {
      email: string;
      password: string;
      firstName?: string;
      lastName?: string;
      phone?: string;
      shopName?: string;
      specialty?: string;
    },
    options: { requirePasswordVerification?: boolean } = { requirePasswordVerification: true }
  ) {
    const cleanEmail = dto.email.trim().toLowerCase();
    const supabase = this.getSupabaseServiceClient();
    if (!supabase) {
      throw new Error("Supabase service credentials are not configured.");
    }

    // Security check: when called from the public login-rescue endpoint, verify the caller
    // actually knows the merchant's Medusa password before confirming their Supabase Auth user.
    if (options.requirePasswordVerification !== false) {
      const rows = await this.activeManager_.query(
        `SELECT id, password_hash FROM "user" WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
        [cleanEmail]
      );
      const medusaUser = rows?.[0];
      if (!medusaUser?.password_hash) {
        throw new Error("Invalid email or password.");
      }
      let validPassword = false;
      try {
        validPassword = await Scrypt.verify(
          Buffer.from(String(medusaUser.password_hash), "base64"),
          dto.password
        );
      } catch {
        validPassword = false;
      }
      if (!validPassword) {
        throw new Error("Invalid email or password.");
      }
    }

    const metadata = {
      first_name: dto.firstName?.trim() || "",
      last_name: dto.lastName?.trim() || "",
      full_name: `${dto.firstName?.trim() || ""} ${dto.lastName?.trim() || ""}`.trim(),
      phone: dto.phone?.trim() || "",
      store_name: dto.shopName?.trim() || "",
      specialty: dto.specialty?.trim() || "african_groceries",
      account_type: "vendor",
      country: "gb",
      email_verified: true,
    };

    const { data: listData } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    const existing = (listData?.users || []).find(
      (u: any) => String(u.email || "").toLowerCase() === cleanEmail
    );

    if (existing) {
      // Never overwrite an already-confirmed Supabase account from registration or rescue
      if (existing.email_confirmed_at && options.requirePasswordVerification === false) {
        throw new Error("This email address is already registered. Please sign in instead.");
      }
      const { error: updateErr } = await supabase.auth.admin.updateUserById(existing.id, {
        email_confirm: true,
        password: dto.password,
        user_metadata: { ...(existing.user_metadata || {}), ...metadata },
      });
      if (updateErr) throw updateErr;
      return {
        success: true,
        user: { id: existing.id, email: existing.email },
        message: "Supabase Auth account confirmed and synced.",
      };
    }

    const { data, error } = await supabase.auth.admin.createUser({
      email: cleanEmail,
      password: dto.password,
      email_confirm: true,
      user_metadata: metadata,
    });
    if (error) throw error;

    return {
      success: true,
      user: { id: data.user.id, email: data.user.email },
      message: "Supabase Auth account provisioned and pre-confirmed.",
    };
  }

  async registerVendor(dto: UkVendorRegisterDto) {
    const cleanEmail = dto.email.trim().toLowerCase();
    const cleanShopName = dto.shopName.trim();
    const cleanPhone = (dto.phone || "").trim();

    if (!cleanEmail || !cleanShopName || !dto.password || dto.password.length < 6) {
      throw new Error("Email, shop name, and a password of at least 6 characters are required.");
    }

    if (dto.otpCode && dto.otpCode.trim()) {
      const valid = await this.verifyOnboardingOtp(cleanEmail, dto.otpCode.trim(), true);
      if (!valid) {
        throw new Error("Invalid or expired verification code. Please request a fresh code.");
      }
    }

    const userRepo = this.activeManager_.withRepository(this.userRepository_);
    const storeRepo = this.activeManager_.withRepository(this.storeRepository_);
    const walletRepo = this.activeManager_.withRepository(this.walletRepository_);
    const walletAccountRepo = this.activeManager_.withRepository(this.walletAccountRepository_);

    // Check existing user
    const existingRows = await this.activeManager_.query(
      `SELECT id, email, store_id, wallet_id, created_at FROM "user" WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
      [cleanEmail]
    );
    if (Array.isArray(existingRows) && existingRows.length > 0) {
      throw new Error("This email address is already registered. Please sign in instead.");
    }

    // Resolve active sales channel
    let salesChannelId = RAYVVIN_DEFAULT_SALES_CHANNEL_ID;
    try {
      const scRows = await this.activeManager_.query(
        `SELECT id FROM sales_channel WHERE deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`
      );
      if (scRows?.[0]?.id) salesChannelId = scRows[0].id;
    } catch (_) {}

    const storeMetadata = {
      country_code: "gb",
      country: "United Kingdom",
      city: (dto.city || "").trim(),
      province: (dto.county || dto.city || "United Kingdom").trim(),
      address: (dto.address || "").trim(),
      postcode: (dto.postcode || "").trim().toUpperCase(),
      phone: cleanPhone,
      specialty: (dto.specialty || "african_groceries").trim(),
      food_hygiene_rating: dto.foodHygieneRating || "",
      delivery_modes: Array.isArray(dto.deliveryModes) && dto.deliveryModes.length > 0
        ? dto.deliveryModes
        : ["uk_courier", "click_collect"],
      trading_status: "open",
      onboarded_via: "rayvvin_merchant_studio",
      opening_hours: {
        mon: "09:00 - 19:00",
        tue: "09:00 - 19:00",
        wed: "09:00 - 19:00",
        thu: "09:00 - 19:00",
        fri: "09:00 - 20:00",
        sat: "09:00 - 20:00",
        sun: "11:00 - 17:00",
      },
    };

    // 1. Create Store (GBP primary)
    let store = storeRepo.create({
      name: cleanShopName,
      default_currency_code: "gbp",
      default_sales_channel_id: salesChannelId,
      metadata: storeMetadata,
    });
    store = await storeRepo.save(store);

    // Ensure store_currencies includes GBP
    try {
      await this.activeManager_.query(
        `INSERT INTO store_currencies (store_id, currency_code) VALUES ($1, 'gbp') ON CONFLICT DO NOTHING`,
        [store.id]
      );
    } catch (_) {}

    // 2. Hash password using Medusa-compatible scrypt-kdf
    const kdfBuf = await Scrypt.kdf(dto.password, { logN: 15, r: 8, p: 1 });
    const passwordHash = kdfBuf.toString("base64");

    // 3. Create Medusa User
    const newUser = userRepo.create({
      email: cleanEmail,
      first_name: (dto.firstName || cleanShopName.split(" ")[0] || "Merchant").trim(),
      last_name: (dto.lastName || "").trim(),
      role: UserRoles.MEMBER,
      store_id: store.id,
      password_hash: passwordHash,
      metadata: {
        phone: cleanPhone,
        businessName: cleanShopName,
        city: storeMetadata.city,
        province: storeMetadata.province,
        address: storeMetadata.address,
        postcode: storeMetadata.postcode,
        country: "gb",
        specialty: storeMetadata.specialty,
      },
    });
    const savedUser = await userRepo.save(newUser);

    // 4. Provision Wallet + GBP WalletAccount
    let wallet = await walletRepo.getWallet(savedUser.id);
    if (!wallet) {
      wallet = await walletRepo.createWallet(savedUser.id);
    }
    if (!wallet) {
      wallet = await walletRepo.getWallet(savedUser.id);
    }

    let gbpAccount: any = null;
    if (wallet) {
      const totalBalance = { ...(wallet.total_balance || {}), gbp: 0 };
      await walletRepo.update(wallet.id, { total_balance: totalBalance });

      gbpAccount = await walletAccountRepo.findOne({
        where: { wallet_id: wallet.id, currency: "gbp" },
      });
      if (!gbpAccount) {
        const acctRef = `RV${Date.now().toString().slice(-6)}${crypto.randomInt(1000, 9999)}`;
        gbpAccount = walletAccountRepo.create({
          wallet_id: wallet.id,
          currency: "gbp",
          balance: 0,
          account_numbers: [acctRef],
        });
        gbpAccount = await walletAccountRepo.save(gbpAccount);
      }

      await userRepo.update(savedUser.id, { wallet_id: wallet.id });
      savedUser.wallet_id = wallet.id;
    }

    // Link vendor_user_id on store metadata
    store.metadata = { ...(store.metadata || {}), vendor_user_id: savedUser.id };
    await storeRepo.save(store);

    // 5. Provision confirmed Supabase Auth user + public.users mirror row
    let sbAuthUserId: string | null = null;
    try {
      const sbRes = await this.provisionAuthUser(
        {
          email: cleanEmail,
          password: dto.password,
          firstName: savedUser.first_name || "",
          lastName: savedUser.last_name || "",
          phone: cleanPhone,
          shopName: cleanShopName,
          specialty: storeMetadata.specialty,
        },
        { requirePasswordVerification: false }
      );
      sbAuthUserId = sbRes?.user?.id || null;
    } catch (sbErr: any) {
      this.logger_.warn(`[VendorOnboardingService] Supabase Auth sync warning: ${sbErr?.message}`);
    }

    try {
      const uid = sbAuthUserId || crypto.randomUUID();
      await this.activeManager_.query(
        `INSERT INTO public.users (id, uid, email, first_name, last_name, phone, country, type, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'gb', 'vendor', NOW())
         ON CONFLICT (id) DO NOTHING`,
        [
          uid,
          uid,
          cleanEmail,
          savedUser.first_name || "",
          savedUser.last_name || "",
          cleanPhone || null,
        ]
      );
    } catch (_) {}

    // 6. Send Welcome Email (best-effort)
    this.otpService_
      .sendEmail(
        cleanEmail,
        `Welcome to Rayvvin Merchant Studio — ${cleanShopName} is live`,
        `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; background: #F8F9F7; padding: 32px 24px; color: #09322C;">
          <div style="background: #09322C; padding: 20px 24px; border-radius: 10px 10px 0 0;">
            <span style="color: #FFFFFF; font-size: 20px; font-weight: 700;">Rayvvin</span>
            <span style="color: #9EE0C9; font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; margin-left: 10px;">Merchant Studio UK</span>
          </div>
          <div style="background: #FFFFFF; border: 1px solid #E2E8E4; border-top: none; border-radius: 0 0 10px 10px; padding: 28px 24px;">
            <h1 style="font-size: 21px; margin: 0 0 12px; color: #09322C;">Welcome aboard, ${escapeHtml(cleanShopName)}!</h1>
            <p style="font-size: 14px; line-height: 1.6; color: #4A5D57; margin: 0 0 16px;">
              Your UK merchant storefront and GBP settlement wallet have been created on Rayvvin. You can now add authentic African & Nigerian produce, configure UK courier or Click & Collect options, and start reaching diaspora households nationwide.
            </p>
            <p style="font-size: 13px; color: #09322C; background: #E7F4EF; padding: 12px 16px; border-radius: 8px; margin: 0 0 16px;">
              <strong>Shop:</strong> ${escapeHtml(cleanShopName)}<br/>
              <strong>Currency:</strong> GBP (£)<br/>
              <strong>Location:</strong> ${escapeHtml([storeMetadata.city, storeMetadata.postcode].filter(Boolean).join(", ") || "United Kingdom")}
            </p>
            <p style="font-size: 12px; color: #6B7D77; margin: 0;">Need help getting your catalogue online? Reply to this email or reach us at admin@rayvvin.com.</p>
          </div>
        </div>
        `
      )
      .catch(() => {});

    return {
      success: true,
      message: `${cleanShopName} has been provisioned and is ready to trade.`,
      user: {
        id: savedUser.id,
        email: savedUser.email,
        store_id: store.id,
        store_name: store.name,
        wallet_id: wallet?.id || null,
      },
      provisioning: {
        store: { id: store.id, name: store.name, currency: "gbp" },
        wallet: { id: wallet?.id || null },
        wallet_account: gbpAccount
          ? { id: gbpAccount.id, currency: gbpAccount.currency, balance: Number(gbpAccount.balance || 0) }
          : null,
      },
    };
  }
}

export default VendorOnboardingService;
