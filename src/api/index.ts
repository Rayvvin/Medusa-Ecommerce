import { Router } from "express";
import cors from "cors";
import bodyParser from "body-parser";
import { ConfigModule } from "@medusajs/medusa";
import { getConfigFile } from "medusa-core-utils";
import { authenticateAdminOrSupabase } from "./middlewares/logged-in-user";
import { attachStoreRoutes } from "./routes/store";
import { attachAdminRoutes } from "./routes/admin";
import ukCheckoutRoutes from "./routes/store/uk-checkout";
import OtpService from "../services/otp-service";

export default (rootDirectory: string): Router | Router[] => {
  // Ensure Medusa's store product endpoints expose store_id and store relation
  try {
    const storeProductsImports = require("@medusajs/medusa/dist/api/routes/store/products/index");
    if (
      Array.isArray(storeProductsImports.defaultStoreProductsFields) &&
      !storeProductsImports.defaultStoreProductsFields.includes("store_id")
    ) {
      storeProductsImports.defaultStoreProductsFields.push("store_id");
    }
    if (
      Array.isArray(storeProductsImports.allowedStoreProductsFields) &&
      !storeProductsImports.allowedStoreProductsFields.includes("store_id")
    ) {
      storeProductsImports.allowedStoreProductsFields.push("store_id");
    }
    if (
      Array.isArray(storeProductsImports.allowedStoreProductsRelations) &&
      !storeProductsImports.allowedStoreProductsRelations.includes("store")
    ) {
      storeProductsImports.allowedStoreProductsRelations.push("store");
    }
  } catch (_) {}

  const { configModule } = getConfigFile<ConfigModule>(
    rootDirectory,
    "medusa-config"
  );
  const { projectConfig } = configModule;

  const isAllowedOrigin = (origin: string | undefined, configuredList: string) => {
    if (!origin) return true;
    const configured = (configuredList || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (configured.includes(origin)) return true;
    if (
      /^https?:\/\/localhost(:\d+)?$/i.test(origin) ||
      /^https?:\/\/127\.0\.0\.1(:\d+)?$/i.test(origin) ||
      /^https:\/\/([a-z0-9-]+\.)*rayvvin\.com$/i.test(origin) ||
      /^https:\/\/rayvvin[a-z0-9-]*\.vercel\.app$/i.test(origin) ||
      /^https:\/\/rayvvin[a-z0-9-]*\.netlify\.app$/i.test(origin)
    ) {
      return true;
    }
    return false;
  };

  // Lightweight sliding-window IP rate limiter for sensitive auth/OTP endpoints
  const rateBuckets = new Map<string, number[]>();
  const rateLimit = (bucketKey: string, maxRequests: number, windowMs: number) => {
    return (req: any, res: any, next: any) => {
      const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      const ip = forwarded || req.ip || req.socket?.remoteAddress || "unknown";
      const key = `${bucketKey}:${ip}`;
      const now = Date.now();
      const hits = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
      if (hits.length >= maxRequests) {
        return res.status(429).json({
          success: false,
          message: "Too many requests. Please wait a few minutes before trying again.",
        });
      }
      hits.push(now);
      rateBuckets.set(key, hits);
      if (rateBuckets.size > 5000) rateBuckets.clear();
      return next();
    };
  };

  const storeCorsOptions = {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      callback(null, isAllowedOrigin(origin, projectConfig.store_cors));
    },
    credentials: true,
  };

  const adminCorsOptions = {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      callback(null, isAllowedOrigin(origin, projectConfig.admin_cors));
    },
    credentials: true,
  };

  const router = Router();

  // Baseline security headers on all custom API responses
  router.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  // Rate limit public onboarding, OTP & UK checkout endpoints
  router.use("/admin/vendor/onboarding", rateLimit("vendor_onboarding", 25, 15 * 60 * 1000));
  router.use("/admin/vendor/otp", rateLimit("vendor_otp", 15, 15 * 60 * 1000));
  router.use("/admin/users/password-reset-otp", rateLimit("password_reset_otp", 12, 15 * 60 * 1000));
  router.use("/store/uk-checkout", rateLimit("store_uk_checkout", 30, 15 * 60 * 1000));

  router.use(
    "/store",
    cors(storeCorsOptions),
    bodyParser.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  router.use("/admin", cors(adminCorsOptions), bodyParser.json());

  // Health probes
  router.get("/store/ping", cors(storeCorsOptions), (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "rayvvin-medusa",
      region: "uk",
      currency: "gbp",
      timestamp: new Date().toISOString(),
    });
  });

  router.get("/admin/ping", cors(adminCorsOptions), (_req, res) => {
    res.status(200).json({
      status: "ok",
      message: "pong",
      service: "rayvvin-merchant-api",
      timestamp: new Date().toISOString(),
    });
  });

  // Normalize /admin/invites payload
  router.use("/admin/invites", (req, _res, next) => {
    if (req.method === "POST" && req.body) {
      if (req.body.email && !req.body.user) {
        req.body.user = req.body.email;
        delete req.body.email;
      }
      if (!req.body.role) req.body.role = "member";
    }
    next();
  });

  // Normalize /admin/orders/:id/fulfillments items shape
  router.use(/\/admin\/orders\/[^\/]+\/fulfillments/, (req, _res, next) => {
    if (req.method === "POST" && req.body && Array.isArray(req.body.items)) {
      req.body.items = req.body.items.map((it: any) => ({
        item_id: it.item_id || it.line_item_id || it.id,
        quantity: it.quantity ?? 1,
      }));
    }
    next();
  });

  // Strip store_id query parameter so Medusa core validator doesn't reject it
  router.use(/\/admin\/orders/, (req, _res, next) => {
    if (req.query && req.query.store_id) {
      (req as any).store_id = req.query.store_id;
      delete req.query.store_id;
    }
    next();
  });

  // Merchant Password Reset via Email OTP (syncs both Medusa + Supabase Auth)
  router.options("/admin/users/password-reset-otp/*", cors(adminCorsOptions));

  router.post(
    "/admin/users/password-reset-otp/request",
    cors(adminCorsOptions),
    bodyParser.json(),
    async (req: any, res: any) => {
      try {
        const email = String(req.body?.email || req.body?.identifier || "")
          .trim()
          .toLowerCase();
        if (!email || !email.includes("@")) {
          return res.status(400).json({
            success: false,
            message: "Please enter your registered merchant email address.",
          });
        }

        const manager = req.scope.resolve("manager");
        const rows = await manager.query(
          `SELECT id, email FROM "user" WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
          [email]
        );
        const user = rows?.[0];
        if (!user) {
          // Avoid leaking whether an email is registered
          return res.status(200).json({
            success: true,
            message: "If an account exists for that email, a 6-digit reset code has been sent.",
            expires_in_seconds: 600,
          });
        }

        const otpService = new OtpService(req.scope.cradle);
        const result = await otpService.sendOtp(
          user.id,
          user.email,
          "admin_password_reset",
          user.email
        );
        return res.status(200).json({
          success: true,
          message: "If an account exists for that email, a 6-digit reset code has been sent.",
          expires_in_seconds: result.expiresInSeconds,
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err?.message || "Failed to send password reset code.",
        });
      }
    }
  );

  router.post(
    "/admin/users/password-reset-otp/confirm",
    cors(adminCorsOptions),
    bodyParser.json(),
    async (req: any, res: any) => {
      try {
        const email = String(req.body?.email || req.body?.identifier || "")
          .trim()
          .toLowerCase();
        const code = String(req.body?.code || req.body?.otp || "").trim();
        const password = String(req.body?.password || "");

        if (!email || !code || password.length < 6) {
          return res.status(400).json({
            success: false,
            message: "Email, 6-digit code, and new password (min 6 chars) are required.",
          });
        }

        const manager = req.scope.resolve("manager");
        const rows = await manager.query(
          `SELECT id, email FROM "user" WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
          [email]
        );
        const user = rows?.[0];
        if (!user) {
          return res.status(404).json({ success: false, message: "Merchant account not found." });
        }

        const otpService = new OtpService(req.scope.cradle);
        const valid = await otpService.verifyOtp(user.id, "admin_password_reset", code, {
          markAsUsed: true,
        });
        if (!valid) {
          return res.status(400).json({
            success: false,
            message: "Invalid or expired verification code.",
          });
        }

        const userService = req.scope.resolve("userService");
        await userService.update(user.id, { password });

        // Sync password to Supabase Auth
        try {
          const sbUrl = process.env.SUPABASE_URL;
          const sbServiceKey =
            process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.STORAGE_SERVICE_KEY;
          if (sbUrl && sbServiceKey) {
            const { createClient } = require("@supabase/supabase-js");
            const sbAdmin = createClient(sbUrl, sbServiceKey);
            const { data: listRes } = await sbAdmin.auth.admin.listUsers({ perPage: 1000 });
            const matchedSb = (listRes?.users || []).find(
              (u: any) => String(u.email || "").toLowerCase() === email
            );
            if (matchedSb?.id) {
              await sbAdmin.auth.admin.updateUserById(matchedSb.id, { password });
            }
          }
        } catch (_) {}

        return res.status(200).json({
          success: true,
          message: "Password updated successfully. You can now sign in.",
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err?.message || "Failed to update password.",
        });
      }
    }
  );

  // Unified auth middleware for admin routes (exempts public auth, ping, onboarding, invites, password reset)
  router.use(
    /\/admin\/((?!auth)(?!ping)(?!invites)(?!vendor\/onboarding)(?!users\/reset-password)(?!users\/password-token)(?!users\/password-reset-otp).*)/,
    authenticateAdminOrSupabase
  );

  const storeRouter = Router();
  const adminRouter = Router();

  router.use("/store", storeRouter);
  router.use("/admin", adminRouter);

  attachStoreRoutes(storeRouter);
  ukCheckoutRoutes(storeRouter);
  attachAdminRoutes(adminRouter);

  return router;
};
