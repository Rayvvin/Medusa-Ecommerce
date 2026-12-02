import { Router } from "express";
import onboardingRoutes from "./onboarding";
import customRouteHandler from "./custom-route-handler";
import retriggerOrderEmail from "./retrigger-order-email";
import vendorOnboardingRoutes from "./vendor-onboarding";
import vendorWalletRoutes from "./vendor-wallet";
import vendorFulfillmentRoutes from "./vendor-fulfillment";
import superadminOpsRoutes from "./superadmin-ops";
import { wrapHandler } from "@medusajs/utils";

const router = Router();

export function attachAdminRoutes(adminRouter: Router) {
  adminRouter.use("/custom", router);
  router.get("/", wrapHandler(customRouteHandler));
  router.post("/retrigger-order-email", wrapHandler(retriggerOrderEmail));

  onboardingRoutes(adminRouter);
  vendorOnboardingRoutes(adminRouter);
  vendorWalletRoutes(adminRouter);
  vendorFulfillmentRoutes(adminRouter);
  superadminOpsRoutes(adminRouter);
}
