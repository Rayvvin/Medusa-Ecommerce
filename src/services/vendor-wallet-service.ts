import { TransactionBaseService } from "@medusajs/medusa";
import { Logger } from "winston";
import crypto from "crypto";
import OtpService, { escapeHtml } from "./otp-service";
import WalletRepository from "../repositories/wallet";
import WalletAccountRepository from "../repositories/wallet-account";

export interface SaveUkBankAccountDto {
  bank_name: string;
  bank_code?: string;
  sort_code: string;
  account_number: string;
  account_name: string;
  iban?: string;
  bic?: string;
  currency?: string;
  otp_code: string;
}

class VendorWalletService extends TransactionBaseService {
  protected readonly logger_: Logger;
  protected readonly otpService_: OtpService;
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
    this.walletRepository_ = container.walletRepository || WalletRepository;
    this.walletAccountRepository_ =
      container.walletAccountRepository || WalletAccountRepository;
  }

  private normalizeSortCode(raw: string): string {
    const digits = String(raw || "").replace(/\D/g, "");
    if (digits.length !== 6) {
      throw new Error("UK Sort Code must be exactly 6 digits (e.g. 20-45-18).");
    }
    return `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`;
  }

  private normalizeUkAccountNumber(raw: string): string {
    const digits = String(raw || "").replace(/\D/g, "");
    if (digits.length !== 8) {
      throw new Error("UK Bank Account Number must be exactly 8 digits.");
    }
    return digits;
  }

  async ensureWalletAndGbpAccount(userId: string) {
    const walletRepo = this.activeManager_.withRepository(this.walletRepository_);
    const walletAccountRepo = this.activeManager_.withRepository(this.walletAccountRepository_);

    let wallet = await walletRepo.getWallet(userId);
    if (!wallet) {
      wallet = await walletRepo.createWallet(userId);
    }
    if (!wallet) {
      wallet = await walletRepo.getWallet(userId);
    }

    let accounts = wallet
      ? await walletAccountRepo.find({ where: { wallet_id: wallet.id } })
      : [];

    if (wallet && accounts.length === 0) {
      const ref = `RV${Date.now().toString().slice(-6)}${crypto.randomInt(1000, 9999)}`;
      const gbp = walletAccountRepo.create({
        wallet_id: wallet.id,
        currency: "gbp",
        balance: 0,
        account_numbers: [ref],
      });
      await walletAccountRepo.save(gbp);
      accounts = [gbp];
    }

    return { wallet, accounts };
  }

  async getVendorWalletOverview(userId: string, storeId: string) {
    const { wallet, accounts } = await this.ensureWalletAndGbpAccount(userId);
    const accountIds = accounts.map((a) => a.id);

    let transactions: any[] = [];
    if (accountIds.length > 0) {
      transactions = await this.activeManager_.query(
        `SELECT t.*, a.currency as account_currency
         FROM wallet_account_transaction t
         JOIN wallet_account a ON a.id = t.wallet_account_id
         WHERE t.wallet_account_id = ANY($1::uuid[])
         ORDER BY t.created_at DESC
         LIMIT 120`,
        [accountIds]
      );
    }

    const bankRows = await this.activeManager_.query(
      `SELECT * FROM public.vendor_bank_account
       WHERE user_id = $1 OR store_id = $2
       ORDER BY updated_at DESC LIMIT 1`,
      [userId, storeId]
    );

    const payoutRows = await this.activeManager_.query(
      `SELECT * FROM public.vendor_payout
       WHERE user_id = $1 OR store_id = $2
       ORDER BY created_at DESC LIMIT 80`,
      [userId, storeId]
    );

    return {
      wallet,
      accounts,
      transactions,
      bankAccount: bankRows?.[0] || null,
      payouts: payoutRows || [],
    };
  }

  async saveUkBankAccount(
    userId: string,
    storeId: string,
    dto: SaveUkBankAccountDto
  ) {
    const sortCode = this.normalizeSortCode(dto.sort_code);
    const accountNumber = this.normalizeUkAccountNumber(dto.account_number);
    const accountName = String(dto.account_name || "").trim();
    const bankName = String(dto.bank_name || "").trim();

    if (!bankName || !accountName) {
      throw new Error("Bank name and account holder name are required.");
    }

    const otpValid = await this.otpService_.verifyOtp(
      userId,
      "bank_account_update",
      dto.otp_code,
      { markAsUsed: true }
    );
    if (!otpValid) {
      throw new Error("Invalid or expired verification code. Request a fresh code and try again.");
    }

    const existing = await this.activeManager_.query(
      `SELECT id FROM public.vendor_bank_account WHERE user_id = $1 LIMIT 1`,
      [userId]
    );

    if (existing?.[0]?.id) {
      await this.activeManager_.query(
        `UPDATE public.vendor_bank_account
         SET store_id = $1, bank_name = $2, bank_code = $3, sort_code = $4,
             account_number = $5, account_name = $6, iban = $7, bic = $8,
             currency = $9, country_code = 'GB', is_verified = TRUE, updated_at = NOW()
         WHERE id = $10`,
        [
          storeId,
          bankName,
          dto.bank_code || "",
          sortCode,
          accountNumber,
          accountName,
          (dto.iban || "").trim().toUpperCase(),
          (dto.bic || "").trim().toUpperCase(),
          (dto.currency || "gbp").toLowerCase(),
          existing[0].id,
        ]
      );
      const updated = await this.activeManager_.query(
        `SELECT * FROM public.vendor_bank_account WHERE id = $1`,
        [existing[0].id]
      );
      return updated[0];
    }

    const id = `vba_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
    await this.activeManager_.query(
      `INSERT INTO public.vendor_bank_account
       (id, user_id, store_id, bank_name, bank_code, sort_code, account_number, account_name, iban, bic, currency, country_code, is_verified)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'GB',TRUE)`,
      [
        id,
        userId,
        storeId,
        bankName,
        dto.bank_code || "",
        sortCode,
        accountNumber,
        accountName,
        (dto.iban || "").trim().toUpperCase(),
        (dto.bic || "").trim().toUpperCase(),
        (dto.currency || "gbp").toLowerCase(),
      ]
    );
    const created = await this.activeManager_.query(
      `SELECT * FROM public.vendor_bank_account WHERE id = $1`,
      [id]
    );
    return created[0];
  }

  async requestPayout(
    userId: string,
    storeId: string,
    userEmail: string | undefined,
    amount: number,
    currency = "gbp",
    otpCode: string,
    note = ""
  ) {
    const cleanCurrency = (currency || "gbp").toLowerCase();
    const numAmount = Number(amount);
    if (!Number.isFinite(numAmount) || numAmount < 10) {
      throw new Error("Minimum UK payout withdrawal amount is £10.00.");
    }

    const otpValid = await this.otpService_.verifyOtp(
      userId,
      "payout_request",
      otpCode,
      { markAsUsed: true }
    );
    if (!otpValid) {
      throw new Error("Invalid or expired verification code. Please request a new code.");
    }

    const bankRows = await this.activeManager_.query(
      `SELECT * FROM public.vendor_bank_account WHERE user_id = $1 OR store_id = $2 ORDER BY updated_at DESC LIMIT 1`,
      [userId, storeId]
    );
    const bankAccount = bankRows?.[0];
    if (!bankAccount) {
      throw new Error("Please add and verify your UK business bank account before requesting a payout.");
    }

    const { wallet, accounts } = await this.ensureWalletAndGbpAccount(userId);
    const targetAccount = accounts.find(
      (a) => String(a.currency || "").toLowerCase() === cleanCurrency
    );
    if (!targetAccount) {
      throw new Error(`No ${cleanCurrency.toUpperCase()} wallet account found.`);
    }

    const payoutId = `po_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
    const reference = `RV-UK-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;
    const txId = crypto.randomUUID();
    const debitAmount = Number(numAmount.toFixed(2));

    // Atomic conditional balance debit prevents double-spend under concurrent payout requests
    const { created, newBalance } = await this.atomicPhase_(async (txManager) => {
      const debitedRows = await txManager.query(
        `UPDATE wallet_account
         SET balance = ROUND((balance - $1::numeric), 2)
         WHERE id = $2 AND balance >= $1::numeric
         RETURNING balance`,
        [debitAmount.toFixed(2), targetAccount.id]
      );

      if (!Array.isArray(debitedRows) || debitedRows.length === 0) {
        const curRows = await txManager.query(
          `SELECT balance FROM wallet_account WHERE id = $1 LIMIT 1`,
          [targetAccount.id]
        );
        const avail = parseFloat(String(curRows?.[0]?.balance || 0));
        throw new Error(
          `Insufficient balance. Available: £${avail.toFixed(2)}, Requested: £${debitAmount.toFixed(2)}.`
        );
      }

      const updatedBal = parseFloat(String(debitedRows[0].balance || 0));

      if (wallet) {
        const nextTotal = { ...(wallet.total_balance || {}), [targetAccount.currency]: updatedBal };
        await txManager.query(
          `UPDATE wallet SET total_balance = $1::jsonb WHERE id = $2`,
          [JSON.stringify(nextTotal), wallet.id]
        );
      }

      // Record wallet debit transaction
      await txManager.query(
        `INSERT INTO wallet_account_transaction (id, wallet_account_id, transaction_id, amount, type, status, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'debit', 'completed', $5::jsonb, NOW(), NOW())`,
        [
          crypto.randomUUID(),
          targetAccount.id,
          txId,
          debitAmount.toFixed(2),
          JSON.stringify({
            currency: cleanCurrency,
            payout_id: payoutId,
            reference,
            bank_name: bankAccount.bank_name,
            sort_code: bankAccount.sort_code,
            account_last4: String(bankAccount.account_number || "").slice(-4),
            note: note.trim() || "UK Faster Payments settlement payout",
          }),
        ]
      );

      // Record vendor_payout
      const snapshot = {
        bank_name: bankAccount.bank_name,
        sort_code: bankAccount.sort_code,
        account_number: bankAccount.account_number,
        account_name: bankAccount.account_name,
        iban: bankAccount.iban || "",
      };

      await txManager.query(
        `INSERT INTO public.vendor_payout
         (id, user_id, store_id, wallet_account_id, amount, currency, status, reference, note, bank_account_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,'processing',$7,$8,$9::jsonb)`,
        [
          payoutId,
          userId,
          storeId,
          targetAccount.id,
          debitAmount.toFixed(2),
          cleanCurrency,
          reference,
          note.trim(),
          JSON.stringify(snapshot),
        ]
      );

      const payoutRow = await txManager.query(
        `SELECT * FROM public.vendor_payout WHERE id = $1`,
        [payoutId]
      );

      return { created: payoutRow[0], newBalance: updatedBal };
    });

    // Send remittance confirmation email
    if (userEmail) {
      this.otpService_
        .sendEmail(
          userEmail,
          `Payout Requested: £${debitAmount.toFixed(2)} (${reference})`,
          `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; background: #F8F9F7; padding: 28px 20px; color: #09322C;">
            <div style="background: #09322C; padding: 18px 24px; border-radius: 10px 10px 0 0; color: #fff; font-weight: 700;">Rayvvin Merchant Studio — Payout Confirmation</div>
            <div style="background: #fff; border: 1px solid #E2E8E4; border-top: none; border-radius: 0 0 10px 10px; padding: 24px;">
              <p style="margin: 0 0 12px; font-size: 14px;">Your UK Faster Payments withdrawal request is now processing.</p>
              <p style="background: #E7F4EF; padding: 14px; border-radius: 8px; font-size: 13px; line-height: 1.7;">
                <strong>Amount:</strong> £${debitAmount.toFixed(2)} (${escapeHtml(cleanCurrency.toUpperCase())})<br/>
                <strong>Reference:</strong> ${escapeHtml(reference)}<br/>
                <strong>Destination:</strong> ${escapeHtml(bankAccount.bank_name)} · ${escapeHtml(bankAccount.sort_code)} · ****${escapeHtml(String(bankAccount.account_number).slice(-4))}<br/>
                <strong>Account Name:</strong> ${escapeHtml(bankAccount.account_name)}
              </p>
              <p style="font-size: 12px; color: #6B7D77; margin: 12px 0 0;">Remaining wallet balance: £${newBalance.toFixed(2)}</p>
            </div>
          </div>
          `
        )
        .catch(() => {});
    }

    return created;
  }

  async listPayouts(storeId: string, userId: string, limit = 50, offset = 0) {
    const rows = await this.activeManager_.query(
      `SELECT * FROM public.vendor_payout
       WHERE store_id = $1 OR user_id = $2
       ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
      [storeId, userId, limit, offset]
    );
    return rows || [];
  }
}

export default VendorWalletService;
