import { Router } from "express";
import { MedusaContainer, MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import VendorOnboardingService from "../../../services/vendor-onboarding-service";

function getOnboardingService(container: MedusaContainer): VendorOnboardingService {
  try {
    if (container.hasRegistration("vendorOnboardingService")) {
      return container.resolve("vendorOnboardingService");
    }
  } catch (_) {}
  return new VendorOnboardingService(container.cradle || container);
}

export default function vendorOnboardingRoutes(adminRouter: Router) {
  const router = Router();

  router.post("/check", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getOnboardingService(req.scope);
    try {
      const result = await svc.checkAvailability(req.body?.email);
      res.status(200).json(result);
    } catch (error: any) {
      res.status(200).json({ available: true, message: error?.message || "Check completed" });
    }
  });

  router.post("/otp/send", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getOnboardingService(req.scope);
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      res.status(400).json({ success: false, message: "A valid email address is required." });
      return;
    }
    try {
      const result = await svc.sendOnboardingOtp(email);
      res.status(200).json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, message: error?.message || "Failed to send verification code" });
    }
  });

  router.post("/otp/verify", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getOnboardingService(req.scope);
    const email = String(req.body?.email || "").trim().toLowerCase();
    const code = String(req.body?.otp_code || req.body?.code || req.body?.otpCode || "").trim();
    if (!email || !code) {
      res.status(400).json({ valid: false, success: false, message: "Email and 6-digit code are required." });
      return;
    }
    try {
      const valid = await svc.verifyOnboardingOtp(email, code, false);
      res.status(200).json({
        valid,
        success: valid,
        message: valid ? "Email verified." : "Invalid or expired verification code.",
      });
    } catch (error: any) {
      res.status(200).json({ valid: false, success: false, message: error?.message || "Verification failed" });
    }
  });

  router.post("/provision-auth", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getOnboardingService(req.scope);
    const email = String(req.body?.email || "").trim();
    const password = String(req.body?.password || "");
    if (!email || !password) {
      res.status(400).json({ success: false, message: "Email and password are required." });
      return;
    }
    try {
      const result = await svc.provisionAuthUser(
        {
          email,
          password,
          firstName: req.body?.firstName || req.body?.first_name,
          lastName: req.body?.lastName || req.body?.last_name,
          phone: req.body?.phone,
          shopName: req.body?.shopName || req.body?.storeName || req.body?.store_name,
          specialty: req.body?.specialty || req.body?.niche,
        },
        { requirePasswordVerification: true }
      );
      res.status(200).json(result);
    } catch (error: any) {
      res.status(400).json({ success: false, message: error?.message || "Auth provisioning failed" });
    }
  });

  router.post("/register", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getOnboardingService(req.scope);
    const b = req.body || {};
    const email = String(b.email || "").trim();
    const password = String(b.password || "");
    const shopName = String(b.shopName || b.storeName || b.store_name || "").trim();

    if (!email || !password || !shopName) {
      res.status(400).json({
        success: false,
        message: "Email, password, and shop name are required.",
      });
      return;
    }

    try {
      const result = await svc.registerVendor({
        email,
        password,
        firstName: b.firstName || b.first_name,
        lastName: b.lastName || b.last_name,
        phone: b.phone,
        shopName,
        specialty: b.specialty || b.niche,
        address: b.address,
        city: b.city,
        county: b.county || b.province,
        postcode: b.postcode,
        foodHygieneRating: b.foodHygieneRating || b.food_hygiene_rating,
        deliveryModes: b.deliveryModes || b.delivery_modes,
        otpCode: b.otpCode || b.otp_code || b.code,
      });
      res.status(200).json(result);
    } catch (error: any) {
      res.status(400).json({ success: false, message: error?.message || "Registration failed" });
    }
  });

  adminRouter.use("/vendor/onboarding", router);
}
