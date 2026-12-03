import { Router } from "express";
import { MedusaContainer, MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import OtpService, { escapeHtml } from "../../../services/otp-service";

function getOtpService(container: MedusaContainer): OtpService {
  try {
    if (container.hasRegistration("otpService")) {
      return container.resolve("otpService");
    }
  } catch (_) {}
  return new OtpService(container.cradle || container);
}

function sanitizeTrackingUrl(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const parsed = new URL(s);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch (_) {}
  return "";
}

export default function vendorFulfillmentRoutes(adminRouter: Router) {
  const router = Router();

  /**
   * POST /admin/vendor/orders/:orderId/dispatch
   * Creates a fulfillment + UK courier shipment + tracking link and emails the shopper.
   * Strictly enforces store ownership so a merchant can only dispatch their own shop's orders.
   */
  router.post("/orders/:orderId/dispatch", async (req: MedusaRequest, res: MedusaResponse) => {
    const { orderId } = req.params;
    const {
      carrier = "Royal Mail Tracked 24",
      tracking_number = "",
      tracking_url = "",
      dispatch_mode = "uk_courier",
      notes = "",
      items = [],
      notify_customer = true,
    } = req.body || {};

    let loggedInUser: any = null;
    try {
      loggedInUser = req.scope.resolve("loggedInUser");
    } catch (_) {}

    if (!loggedInUser?.id) {
      res.status(401).json({ success: false, message: "Unauthorized. Please sign in." });
      return;
    }

    const safeCarrier = String(carrier || "UK Courier").trim().slice(0, 120);
    const safeTrackingNumber = String(tracking_number || "").trim().slice(0, 120);
    const safeTrackingUrl = sanitizeTrackingUrl(tracking_url);
    const safeDispatchMode = String(dispatch_mode || "uk_courier").trim().slice(0, 40);
    const safeNotes = String(notes || "").trim().slice(0, 500);

    try {
      const orderService = req.scope.resolve("orderService");
      const order = await orderService.retrieve(orderId, {
        relations: ["items", "fulfillments", "shipping_address", "customer", "store"],
      });

      if (!order) {
        res.status(404).json({ success: false, message: "Order not found" });
        return;
      }

      // Enforce strict scope separation & multi-tenant store ownership
      const isPlatformAdmin =
        String(loggedInUser.role || "").toLowerCase() === "admin" ||
        loggedInUser.metadata?.is_super_admin === true ||
        loggedInUser.metadata?.account_scope === "superadmin";
      if (isPlatformAdmin) {
        res.status(403).json({
          success: false,
          message:
            "Forbidden: Superadmin HQ accounts cannot invoke merchant-scoped dispatch routes.",
        });
        return;
      }

      const orderStoreId = (order as any).store_id || (order as any).store?.id;
      const vendorStoreId = loggedInUser.store_id || loggedInUser.store?.id;

      if (!vendorStoreId || orderStoreId !== vendorStoreId) {
        res.status(403).json({
          success: false,
          message: "Forbidden: You can only dispatch orders belonging to your own shop.",
        });
        return;
      }

      const itemsToFulfill =
        Array.isArray(items) && items.length > 0
          ? items.map((it: any) => ({
              item_id: it.item_id || it.id,
              quantity: Number(it.quantity || 1),
            }))
          : (order.items || [])
              .filter((li: any) => Number(li.quantity || 0) > Number(li.fulfilled_quantity || 0))
              .map((li: any) => ({
                item_id: li.id,
                quantity: Number(li.quantity) - Number(li.fulfilled_quantity || 0),
              }));

      let updatedOrder = order;
      let createdFulfillmentId: string | null = null;

      if (itemsToFulfill.length > 0) {
        updatedOrder = await orderService.createFulfillment(order.id, itemsToFulfill, {
          metadata: {
            carrier: safeCarrier,
            tracking_number: safeTrackingNumber,
            tracking_url: safeTrackingUrl,
            dispatch_mode: safeDispatchMode,
            notes: safeNotes,
            dispatched_via: "rayvvin_merchant_studio",
          },
          no_notification: true,
        });
        const latestFul = (updatedOrder.fulfillments || []).slice(-1)[0];
        createdFulfillmentId = latestFul?.id || null;
      } else if (order.fulfillments && order.fulfillments.length > 0) {
        const unshipped = order.fulfillments.find((f: any) => !f.shipped_at);
        createdFulfillmentId = unshipped?.id || order.fulfillments[0].id;
      }

      if (createdFulfillmentId) {
        try {
          const trackingLinks = safeTrackingNumber
            ? [{ tracking_number: safeTrackingNumber }]
            : [];
          updatedOrder = await orderService.createShipment(
            order.id,
            createdFulfillmentId,
            trackingLinks as any,
            {
              metadata: {
                carrier: safeCarrier,
                tracking_number: safeTrackingNumber,
                tracking_url: safeTrackingUrl,
                dispatch_mode: safeDispatchMode,
                notes: safeNotes,
                shipped_at: new Date().toISOString(),
              },
              no_notification: true,
            }
          );
        } catch (_) {
          const manager = req.scope.resolve("manager");
          await manager.query(
            `UPDATE fulfillment SET shipped_at = COALESCE(shipped_at, NOW()), metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
            [
              JSON.stringify({
                carrier: safeCarrier,
                tracking_number: safeTrackingNumber,
                tracking_url: safeTrackingUrl,
                dispatch_mode: safeDispatchMode,
                notes: safeNotes,
              }),
              createdFulfillmentId,
            ]
          );
        }
      }

      // Best-effort customer dispatch email (HTML-escaped + validated URL)
      if (notify_customer && order.email) {
        const otpService = getOtpService(req.scope);
        const shopName = (order as any).store?.name || "Your Rayvvin UK Shop";
        const isCollect = safeDispatchMode === "click_collect";
        const subject = isCollect
          ? `Ready for Collection: Order #${order.display_id} at ${shopName}`
          : `Dispatched: Order #${order.display_id} via ${safeCarrier}`;
        const html = `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; background: #F8F9F7; padding: 28px 20px; color: #09322C;">
            <div style="background: #09322C; padding: 18px 24px; border-radius: 10px 10px 0 0; color: #fff; font-weight: 700;">
              Rayvvin — ${isCollect ? "Order Ready for Collection" : "Order On Its Way"}
            </div>
            <div style="background: #fff; border: 1px solid #E2E8E4; border-top: none; border-radius: 0 0 10px 10px; padding: 24px;">
              <h2 style="margin: 0 0 10px; font-size: 18px;">Order #${escapeHtml(order.display_id)}</h2>
              <p style="font-size: 14px; color: #4A5D57; line-height: 1.6; margin: 0 0 16px;">
                ${
                  isCollect
                    ? `Great news — ${escapeHtml(shopName)} has packed your order and it is ready for in-store collection.`
                    : `Great news — ${escapeHtml(shopName)} has packed and dispatched your order with ${escapeHtml(safeCarrier)}.`
                }
              </p>
              <div style="background: #E7F4EF; padding: 14px 16px; border-radius: 8px; font-size: 13px; line-height: 1.7;">
                <strong>Courier / Mode:</strong> ${escapeHtml(safeCarrier)}<br/>
                ${safeTrackingNumber ? `<strong>Tracking Reference:</strong> ${escapeHtml(safeTrackingNumber)}<br/>` : ""}
                ${safeTrackingUrl ? `<strong>Track Parcel:</strong> <a href="${escapeHtml(safeTrackingUrl)}" style="color: #2C7865;">${escapeHtml(safeTrackingUrl)}</a><br/>` : ""}
                ${safeNotes ? `<strong>Shop Note:</strong> ${escapeHtml(safeNotes)}` : ""}
              </div>
            </div>
          </div>
        `;
        otpService.sendEmail(order.email, subject, html).catch(() => {});
      }

      res.status(200).json({
        success: true,
        message:
          safeDispatchMode === "click_collect"
            ? "Order marked ready for in-store Click & Collect."
            : `Order dispatched via ${safeCarrier}.`,
        fulfillment_id: createdFulfillmentId,
        order_id: order.id,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error?.message || "Could not dispatch order",
      });
    }
  });

  adminRouter.use("/vendor", router);
}
