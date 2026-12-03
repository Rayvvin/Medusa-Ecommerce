import { Router } from "express";
import { MedusaContainer, MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import OtpService, { escapeHtml } from "../../../services/otp-service";

const UK_REGION_ID = "reg_01JMWCE1MTA2V95CGR8DNH709C";
const DEFAULT_SALES_CHANNEL_ID = "sc_01JKTTMNQDSX3CY2T57GCZTCQM";

function generateId(prefix: string): string {
  const chars = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = `${prefix}_`;
  for (let i = 0; i < 26; i++) {
    out += chars[crypto.randomInt(0, chars.length)];
  }
  return out;
}

function getOtpService(container: MedusaContainer): OtpService {
  try {
    if (container.hasRegistration("otpService")) {
      return container.resolve("otpService");
    }
  } catch (_) {}
  return new OtpService(container.cradle || container);
}

function formatUkPostcode(raw: string): string {
  const clean = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.length > 3) {
    return `${clean.slice(0, clean.length - 3)} ${clean.slice(-3)}`;
  }
  return clean;
}

export default function ukCheckoutRoutes(storeRouter: Router) {
  const router = Router();

  /**
   * POST /store/uk-checkout/validate-promo
   * Validates a UK GBP/percentage store promo code.
   */
  router.post("/validate-promo", async (req: MedusaRequest, res: MedusaResponse) => {
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!code || code.length < 3) {
      res.status(400).json({ valid: false, message: "Enter a valid promo code." });
      return;
    }
    try {
      const manager = req.scope.resolve("manager");
      const rows = await manager.query(
        `SELECT d.id, d.code, d.is_disabled, d.starts_at, d.ends_at, d.usage_count, d.usage_limit, d.metadata,
                r.type AS rule_type, r.value AS rule_value, r.description
         FROM public.discount d
         JOIN public.discount_rule r ON r.id = d.rule_id
         WHERE UPPER(d.code) = $1 AND d.deleted_at IS NULL
         LIMIT 1`,
        [code]
      );
      const promo = rows?.[0];
      if (!promo || promo.is_disabled) {
        res.status(404).json({ valid: false, message: "Promo code not found or inactive." });
        return;
      }
      const now = Date.now();
      if (promo.ends_at && new Date(promo.ends_at).getTime() < now) {
        res.status(400).json({ valid: false, message: "This promo code has expired." });
        return;
      }
      if (promo.usage_limit && Number(promo.usage_count || 0) >= Number(promo.usage_limit)) {
        res.status(400).json({ valid: false, message: "This promo code has reached its usage limit." });
        return;
      }

      res.status(200).json({
        valid: true,
        promo: {
          id: promo.id,
          code: promo.code,
          type: String(promo.rule_type || "percentage").toLowerCase(),
          value: Number(promo.rule_value || 0),
          description: promo.description || "",
          store_id: promo.metadata?.store_id || null,
        },
      });
    } catch (error: any) {
      res.status(500).json({ valid: false, message: error?.message || "Promo check failed" });
    }
  });

  /**
   * POST /store/uk-checkout
   * Server-authoritative GBP multi-shop checkout:
   * - Resolves authoritative GBP variant prices and store_id directly from Postgres
   * - Splits basket into one Medusa order per UK shop
   * - Atomically deducts inventory and sends HTML-escaped order confirmation
   */
  router.post("/", async (req: MedusaRequest, res: MedusaResponse) => {
    const b = req.body || {};
    const email = String(b.email || "").trim().toLowerCase();
    const firstName = String(b.firstName || b.first_name || "").trim().slice(0, 80);
    const lastName = String(b.lastName || b.last_name || "").trim().slice(0, 80);
    const phone = String(b.phone || "").trim().slice(0, 40);
    const address1 = String(b.address1 || b.address_1 || "").trim().slice(0, 160);
    const address2 = String(b.address2 || b.address_2 || "").trim().slice(0, 160);
    const city = String(b.city || "").trim().slice(0, 80);
    const county = String(b.county || b.province || "").trim().slice(0, 80);
    const postcode = formatUkPostcode(b.postcode || b.postal_code || "");
    const deliveryMode = String(b.deliveryMode || "uk_courier").trim().slice(0, 40);
    const deliveryNote = String(b.deliveryNote || "").trim().slice(0, 300);
    const promoCode = String(b.promoCode || "").trim().toUpperCase();
    const rawItems = Array.isArray(b.items) ? b.items : [];

    if (!email || !email.includes("@")) {
      res.status(400).json({ success: false, message: "A valid UK shopper email address is required." });
      return;
    }
    if (!firstName || !address1 || !city || postcode.length < 4) {
      res.status(400).json({
        success: false,
        message: "Recipient name, UK street address, city, and valid UK postcode are required.",
      });
      return;
    }
    if (rawItems.length === 0 || rawItems.length > 60) {
      res.status(400).json({ success: false, message: "Your basket must contain between 1 and 60 items." });
      return;
    }

    const requestedMap = new Map<string, number>();
    for (const it of rawItems) {
      const vid = String(it?.variant_id || it?.variantId || "").trim();
      const qty = Math.min(50, Math.max(1, parseInt(String(it?.quantity || 1), 10) || 1));
      if (vid) requestedMap.set(vid, (requestedMap.get(vid) || 0) + qty);
    }
    const variantIds = Array.from(requestedMap.keys());
    if (variantIds.length === 0) {
      res.status(400).json({ success: false, message: "No valid product pack variants selected." });
      return;
    }

    try {
      const manager = req.scope.resolve("manager");

      // Fetch authoritative variant, product, store, and GBP price rows directly from DB
      const variantRows = await manager.query(
        `SELECT pv.id AS variant_id, pv.title AS variant_title, pv.inventory_quantity, pv.allow_backorder,
                p.id AS product_id, p.title AS product_title, p.thumbnail, p.store_id, p.status AS product_status,
                s.name AS store_name,
                COALESCE(
                  (SELECT ma.amount FROM public.product_variant_money_amount pvma
                   JOIN public.money_amount ma ON ma.id = pvma.money_amount_id
                   WHERE pvma.variant_id = pv.id AND pvma.deleted_at IS NULL AND ma.deleted_at IS NULL
                   ORDER BY (LOWER(ma.currency_code) = 'gbp') DESC, ma.created_at DESC
                   LIMIT 1),
                  0
                ) AS unit_price_pence
         FROM public.product_variant pv
         JOIN public.product p ON p.id = pv.product_id
         LEFT JOIN public.store s ON s.id = p.store_id
         WHERE pv.id = ANY($1::text[]) AND pv.deleted_at IS NULL AND p.deleted_at IS NULL`,
        [variantIds]
      );

      if (!Array.isArray(variantRows) || variantRows.length === 0) {
        res.status(404).json({ success: false, message: "Selected produce items are no longer available." });
        return;
      }

      // Group validated items by store_id
      const byStore = new Map<string, { storeName: string; lines: any[] }>();
      for (const row of variantRows) {
        const qty = requestedMap.get(row.variant_id) || 1;
        const unitPrice = Number(row.unit_price_pence || 0);
        if (unitPrice <= 0) {
          res.status(400).json({
            success: false,
            message: `"${row.product_title}" does not have an active GBP price.`,
          });
          return;
        }
        if (!row.allow_backorder && Number(row.inventory_quantity || 0) < qty) {
          res.status(400).json({
            success: false,
            message: `Only ${row.inventory_quantity} unit(s) of "${row.product_title}" remain in stock.`,
          });
          return;
        }
        const sid = row.store_id || "default";
        if (!byStore.has(sid)) {
          byStore.set(sid, { storeName: row.store_name || "Rayvvin UK Shop", lines: [] });
        }
        byStore.get(sid)!.lines.push({ ...row, quantity: qty, unit_price_pence: unitPrice });
      }

      // Optional promo lookup
      let validPromo: any = null;
      if (promoCode) {
        const pRows = await manager.query(
          `SELECT d.id, d.code, d.is_disabled, d.ends_at, d.usage_count, d.usage_limit, d.metadata,
                  r.type AS rule_type, r.value AS rule_value
           FROM public.discount d
           JOIN public.discount_rule r ON r.id = d.rule_id
           WHERE UPPER(d.code) = $1 AND d.deleted_at IS NULL
           LIMIT 1`,
          [promoCode]
        );
        const p = pRows?.[0];
        if (
          p &&
          !p.is_disabled &&
          (!p.ends_at || new Date(p.ends_at).getTime() >= Date.now()) &&
          (!p.usage_limit || Number(p.usage_count || 0) < Number(p.usage_limit))
        ) {
          validPromo = p;
        }
      }

      const createdOrders: any[] = [];

      await manager.transaction(async (tx: any) => {
        // Ensure customer record exists
        let customerId: string;
        const existingCust = await tx.query(
          `SELECT id FROM public.customer WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
          [email]
        );
        if (existingCust?.[0]?.id) {
          customerId = existingCust[0].id;
        } else {
          customerId = generateId("cus");
          await tx.query(
            `INSERT INTO public.customer (id, email, first_name, last_name, phone, has_account, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, FALSE, NOW(), NOW())`,
            [customerId, email, firstName, lastName, phone || null]
          );
        }

        for (const [storeId, group] of Array.from(byStore.entries())) {
          // Atomically decrement inventory
          for (const li of group.lines) {
            if (!li.allow_backorder) {
              const dec = await tx.query(
                `UPDATE public.product_variant
                 SET inventory_quantity = inventory_quantity - $1, updated_at = NOW()
                 WHERE id = $2 AND inventory_quantity >= $1
                 RETURNING inventory_quantity`,
                [li.quantity, li.variant_id]
              );
              if (!dec?.length) {
                throw new Error(`"${li.product_title}" just went out of stock.`);
              }
            }
          }

          const addrId = generateId("addr");
          await tx.query(
            `INSERT INTO public.address
             (id, customer_id, first_name, last_name, address_1, address_2, city, country_code, province, postal_code, phone, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'gb', $8, $9, $10, NOW(), NOW())`,
            [
              addrId,
              customerId,
              firstName,
              lastName,
              address1,
              address2 || null,
              city,
              county || city,
              postcode,
              phone || null,
            ]
          );

          const orderId = generateId("order");
          const rawSubtotal = group.lines.reduce(
            (sum: number, li: any) => sum + li.unit_price_pence * li.quantity,
            0
          );

          let discountPence = 0;
          if (
            validPromo &&
            (!validPromo.metadata?.store_id || validPromo.metadata.store_id === storeId)
          ) {
            if (String(validPromo.rule_type).toLowerCase() === "percentage") {
              discountPence = Math.round((rawSubtotal * Number(validPromo.rule_value || 0)) / 100);
            } else {
              discountPence = Math.min(rawSubtotal, Number(validPromo.rule_value || 0));
            }
          }

          const shippingPence = deliveryMode === "click_collect" || rawSubtotal >= 6000 ? 0 : 495;
          const netTotalPence = Math.max(0, rawSubtotal - discountPence + shippingPence);

          const insertedOrder = await tx.query(
            `INSERT INTO public."order"
             (id, status, fulfillment_status, payment_status, customer_id, email, region_id, currency_code,
              shipping_address_id, billing_address_id, sales_channel_id, store_id, metadata, created_at, updated_at)
             VALUES ($1, 'pending', 'not_fulfilled', 'captured', $2, $3, $4, 'gbp',
                     $5, $5, $6, $7, $8::jsonb, NOW(), NOW())
             RETURNING id, display_id, created_at`,
            [
              orderId,
              customerId,
              email,
              UK_REGION_ID,
              addrId,
              DEFAULT_SALES_CHANNEL_ID,
              storeId === "default" ? null : storeId,
              JSON.stringify({
                delivery_mode: deliveryMode,
                delivery_note: deliveryNote,
                promo_code: discountPence > 0 ? validPromo.code : null,
                discount_pence: discountPence,
                shipping_pence: shippingPence,
                total_pence: netTotalPence,
                source: "rayvvin_uk_storefront",
              }),
            ]
          );

          for (const li of group.lines) {
            const itemId = generateId("item");
            const effectiveUnitPrice =
              discountPence > 0 && rawSubtotal > 0
                ? Math.max(
                    1,
                    Math.round(li.unit_price_pence * (1 - discountPence / rawSubtotal))
                  )
                : li.unit_price_pence;

            await tx.query(
              `INSERT INTO public.line_item
               (id, order_id, title, description, thumbnail, is_return, is_giftcard, should_merge, allow_discounts,
                has_shipping, unit_price, variant_id, quantity, fulfilled_quantity, metadata, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, FALSE, FALSE, TRUE, TRUE, TRUE, $6, $7, $8, 0, $9::jsonb, NOW(), NOW())`,
              [
                itemId,
                orderId,
                li.product_title,
                li.variant_title || "Standard Pack",
                li.thumbnail || null,
                effectiveUnitPrice,
                li.variant_id,
                li.quantity,
                JSON.stringify({ store_id: storeId, store_name: group.storeName }),
              ]
            );
          }

          if (discountPence > 0 && validPromo?.id) {
            await tx.query(
              `UPDATE public.discount SET usage_count = COALESCE(usage_count, 0) + 1, updated_at = NOW() WHERE id = $1`,
              [validPromo.id]
            );
          }

          createdOrders.push({
            id: orderId,
            display_id: insertedOrder?.[0]?.display_id,
            store_id: storeId,
            store_name: group.storeName,
            subtotal_pence: rawSubtotal,
            discount_pence: discountPence,
            shipping_pence: shippingPence,
            total_pence: netTotalPence,
            currency_code: "gbp",
            delivery_mode: deliveryMode,
            items_count: group.lines.reduce((s: number, li: any) => s + li.quantity, 0),
          });
        }
      });

      // Best-effort UK GBP confirmation email
      const otpService = getOtpService(req.scope);
      const grandTotalPence = createdOrders.reduce((s, o) => s + o.total_pence, 0);
      const orderRefs = createdOrders.map((o) => `#${o.display_id} (${o.store_name})`).join(", ");
      const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; background: #FAF9F6; padding: 28px 20px; color: #09322C;">
          <div style="background: #09322C; padding: 20px 24px; border-radius: 12px 12px 0 0; color: #fff;">
            <strong style="font-size: 20px;">Rayvvin</strong>
            <span style="color: #9EE0C9; font-size: 11px; letter-spacing: 1.4px; margin-left: 10px; text-transform: uppercase;">UK Produce Marketplace</span>
          </div>
          <div style="background: #fff; border: 1px solid #E2E8E4; border-top: none; border-radius: 0 0 12px 12px; padding: 24px;">
            <h2 style="margin: 0 0 10px; font-size: 19px;">Thank you, ${escapeHtml(firstName)}!</h2>
            <p style="font-size: 14px; color: #4A5D57; line-height: 1.6; margin: 0 0 16px;">
              Your UK order has been received and sent straight to the shop packing desk.
            </p>
            <div style="background: #E7F4EF; padding: 14px 16px; border-radius: 8px; font-size: 13px; line-height: 1.75;">
              <strong>Order(s):</strong> ${escapeHtml(orderRefs)}<br/>
              <strong>Total Paid:</strong> £${(grandTotalPence / 100).toFixed(2)} GBP<br/>
              <strong>Delivery Address:</strong> ${escapeHtml(address1)}, ${escapeHtml(city)}, ${escapeHtml(postcode)}, UK<br/>
              <strong>Fulfilment:</strong> ${escapeHtml(deliveryMode.replace(/_/g, " "))}
            </div>
          </div>
        </div>
      `;
      otpService
        .sendEmail(email, `Order Confirmed on Rayvvin UK — £${(grandTotalPence / 100).toFixed(2)}`, html)
        .catch(() => {});

      res.status(200).json({
        success: true,
        message: "Your Rayvvin UK order is confirmed!",
        orders: createdOrders,
        primary_order_id: createdOrders[0]?.id,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error?.message || "Could not complete UK checkout.",
      });
    }
  });

  /**
   * GET /store/uk-checkout/my-orders
   * Strictly authenticated via shopper Supabase access token; returns ONLY that shopper's orders + tracking.
   */
  router.get("/my-orders", async (req: MedusaRequest, res: MedusaResponse) => {
    const sbToken = String(req.headers["sb-access-token"] || "").trim();
    if (!sbToken) {
      res.status(401).json({ success: false, message: "Sign in to view your UK orders." });
      return;
    }

    try {
      const sb = createClient(
        process.env.SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY ||
          process.env.STORAGE_SERVICE_KEY ||
          process.env.SUPABASE_ANON_KEY!
      );
      const { data, error } = await sb.auth.getUser(sbToken);
      const shopperEmail = data?.user?.email?.trim().toLowerCase();
      if (error || !shopperEmail) {
        res.status(401).json({ success: false, message: "Invalid shopper session." });
        return;
      }

      const manager = req.scope.resolve("manager");
      const orders = await manager.query(
        `SELECT o.id, o.display_id, o.status, o.fulfillment_status, o.payment_status,
                o.currency_code, o.store_id, o.metadata, o.created_at,
                s.name AS store_name,
                a.address_1, a.city, a.postal_code
         FROM public."order" o
         LEFT JOIN public.store s ON s.id = o.store_id
         LEFT JOIN public.address a ON a.id = o.shipping_address_id
         WHERE LOWER(o.email) = LOWER($1)
         ORDER BY o.created_at DESC
         LIMIT 50`,
        [shopperEmail]
      );

      if (!orders?.length) {
        res.status(200).json({ success: true, orders: [] });
        return;
      }

      const orderIds = orders.map((o: any) => o.id);
      const cartIds = Array.from(
        new Set(
          orders
            .map((o: any) => o.cart_id || o.metadata?.cart_id)
            .filter(Boolean) as string[]
        )
      );
      const [items, cartItems, payments, fuls] = await Promise.all([
        manager.query(
          `SELECT id, order_id, cart_id, title, description, thumbnail, unit_price, quantity
           FROM public.line_item WHERE order_id = ANY($1::text[])`,
          [orderIds]
        ),
        cartIds.length > 0
          ? manager.query(
              `SELECT id, order_id, cart_id, title, description, thumbnail, unit_price, quantity
               FROM public.line_item WHERE cart_id = ANY($1::text[])`,
              [cartIds]
            )
          : Promise.resolve([]),
        manager.query(
          `SELECT id, order_id, cart_id, provider_id, amount, currency_code, data
           FROM public.payment WHERE order_id = ANY($1::text[])`,
          [orderIds]
        ),
        manager.query(
          `SELECT f.id, f.order_id, f.shipped_at, f.metadata, tl.tracking_number, tl.url
           FROM public.fulfillment f
           LEFT JOIN public.tracking_link tl ON tl.fulfillment_id = f.id
           WHERE f.order_id = ANY($1::text[])
           ORDER BY f.created_at DESC`,
          [orderIds]
        ),
      ]);

      const enriched = orders.map((o: any) => {
        const meta = o.metadata && typeof o.metadata === "object" ? o.metadata : {};
        const cid = o.cart_id || meta.cart_id || null;
        const directItems = (items || []).filter((li: any) => li.order_id === o.id);
        const fallbackItems = cid ? (cartItems || []).filter((li: any) => li.cart_id === cid) : [];
        const lineItems = directItems.length > 0 ? directItems : fallbackItems;
        const pay = (payments || []).find((p: any) => p.order_id === o.id);
        const shipments = (fuls || []).filter((f: any) => f.order_id === o.id);
        const computedTotal = lineItems.reduce(
          (s: number, li: any) => s + Number(li.unit_price || 0) * Number(li.quantity || 1),
          0
        );
        const metaGbpPence =
          meta.total_pence != null
            ? Number(meta.total_pence)
            : meta.amount_gbp != null
            ? Math.round(Number(meta.amount_gbp) * 100)
            : meta.amount_usd != null
            ? Math.round((Number(meta.amount_usd) / 1.3) * 100)
            : 0;
        const resolvedTotal =
          pay && Number(pay.amount || 0) > 0
            ? Math.round(Number(pay.amount))
            : computedTotal > 0
            ? computedTotal
            : metaGbpPence;

        return {
          ...o,
          items: lineItems,
          shipments,
          payment_provider: pay?.provider_id || (meta.simulation_source === "payhelp" ? "payhelp" : meta.tx_hash ? "coinpayments" : "uk_checkout"),
          tx_hash: meta.tx_hash || pay?.data?.tx_hash || pay?.data?.cp_invoice_id || null,
          total_pence: resolvedTotal,
        };
      });

      res.status(200).json({ success: true, orders: enriched });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error?.message || "Failed to fetch orders" });
    }
  });

  /**
   * POST /store/uk-checkout/crypto-session
   * Creates a real Medusa cart + CoinPayments payment session and returns the
   * deposit address, exact crypto amount, and scannable QR code for USDT/USDC/BTC/ETH.
   */
  router.post("/crypto-session", async (req: MedusaRequest, res: MedusaResponse) => {
    const b = req.body || {};
    const email = String(b.email || "").trim().toLowerCase();
    const firstName = String(b.firstName || b.first_name || "").trim().slice(0, 80);
    const lastName = String(b.lastName || b.last_name || "").trim().slice(0, 80);
    const phone = String(b.phone || "").trim().slice(0, 40);
    const address1 = String(b.address1 || b.address_1 || "").trim().slice(0, 160);
    const address2 = String(b.address2 || b.address_2 || "").trim().slice(0, 160);
    const city = String(b.city || "").trim().slice(0, 80);
    const county = String(b.county || b.province || "").trim().slice(0, 80);
    const postcode = formatUkPostcode(b.postcode || b.postal_code || "");
    const coin = String(b.currency || b.coin || "USDT.BEP20").trim();
    const rawItems = Array.isArray(b.items) ? b.items : [];

    if (!email || !email.includes("@")) {
      res.status(400).json({ success: false, message: "A valid UK shopper email is required." });
      return;
    }
    if (!firstName || !address1 || !city || postcode.length < 4) {
      res.status(400).json({
        success: false,
        message: "Complete your recipient name, UK street address, city, and postcode first.",
      });
      return;
    }
    if (!rawItems.length) {
      res.status(400).json({ success: false, message: "Your basket is empty." });
      return;
    }

    try {
      const cartService = req.scope.resolve("cartService");
      const lineItemService = req.scope.resolve("lineItemService");
      const regionService = req.scope.resolve("regionService");

      // Resolve UK GBP region
      let regionId = UK_REGION_ID;
      try {
        const regions = await regionService.list({});
        const ukReg =
          regions.find((r: any) => String(r.currency_code || "").toLowerCase() === "gbp") ||
          regions[0];
        if (ukReg?.id) regionId = ukReg.id;
      } catch (_) {}

      const cart = await cartService.create({
        region_id: regionId,
        email,
        sales_channel_id: DEFAULT_SALES_CHANNEL_ID,
      });

      for (const it of rawItems.slice(0, 40)) {
        const vid = String(it?.variant_id || "").trim();
        const qty = Math.min(99, Math.max(1, Math.floor(Number(it?.quantity || 1))));
        if (!vid) continue;
        const lineItem = await lineItemService.generate(vid, regionId, qty);
        await cartService.addLineItem(cart.id, lineItem);
      }

      const ukAddress = {
        first_name: firstName,
        last_name: lastName || "Shopper",
        address_1: address1,
        address_2: address2 || undefined,
        city,
        province: county || undefined,
        postal_code: postcode,
        country_code: "gb",
        phone: phone || undefined,
      };

      await cartService.update(cart.id, {
        email,
        shipping_address: ukAddress,
        billing_address: ukAddress,
      });

      // Attach payment sessions & activate CoinPayments
      await cartService.setPaymentSessions(cart.id);
      await cartService.setPaymentSession(cart.id, "coinpayments");

      // Fetch live deposit address + amount via internal CoinPayments route logic
      const refreshedCart = await cartService.retrieve(cart.id, {
        relations: ["payment_sessions", "items"],
      });
      const cpSession = refreshedCart.payment_sessions?.find(
        (ps: any) => ps.provider_id === "coinpayments"
      );
      const invoiceId = cpSession?.data?.id;
      if (!cpSession || !invoiceId) {
        res.status(503).json({
          success: false,
          message:
            "CoinPayments crypto gateway is currently unavailable on this region. Please use UK Card / Bank Checkout.",
        });
        return;
      }

      const https = require("https");
      const paymentDetails: any = await new Promise((resolve, reject) => {
        if (String(invoiceId).startsWith("mock_cp_inv_")) {
          const mockAddr = "0xMockDepositAddressForTestingOnly123456789";
          const totalGbp =
            (refreshedCart.items || []).reduce(
              (s: number, li: any) => s + Number(li.unit_price || 0) * Number(li.quantity || 1),
              0
            ) / 100;
          const approxUsd = Math.max(1, Number((totalGbp * 1.3).toFixed(2)));
          resolve({
            payAddress: mockAddr,
            payAmount: approxUsd.toFixed(2),
            qrCode: `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(mockAddr)}`,
          });
          return;
        }
        const url = `https://a-api.coinpayments.net/api/v1/invoices/${invoiceId}/payment-currencies/${encodeURIComponent(coin)}`;
        https
          .get(url, (apiRes: any) => {
            let raw = "";
            apiRes.on("data", (c: any) => (raw += c));
            apiRes.on("end", () => {
              try {
                const parsed = JSON.parse(raw);
                if (apiRes.statusCode >= 200 && apiRes.statusCode < 300) {
                  const addr = parsed.addresses?.address || parsed.payAddress || parsed.address;
                  const amt = parsed.amount?.displayValue || parsed.payAmount || parsed.amount;
                  resolve({
                    ...parsed,
                    payAddress: addr,
                    payAmount: amt,
                    qrCode: `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(addr || "")}`,
                  });
                } else {
                  reject(new Error(`CoinPayments HTTP ${apiRes.statusCode}`));
                }
              } catch (err) {
                reject(err);
              }
            });
          })
          .on("error", reject);
      });

      const updatedData = {
        ...cpSession.data,
        selected_coin: coin,
        payment_details: paymentDetails,
      };
      await cartService.updatePaymentSession(cart.id, updatedData);

      res.status(200).json({
        success: true,
        cart_id: cart.id,
        invoice_id: invoiceId,
        invoice_url: cpSession.data?.invoice_url || null,
        currency: coin,
        pay_address: paymentDetails.payAddress,
        pay_amount: paymentDetails.payAmount,
        qr_code: paymentDetails.qrCode,
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error?.message || "Failed to initialize CoinPayments crypto session.",
      });
    }
  });

  /**
   * GET /store/uk-checkout/crypto-status/:cartId
   * Polls whether a CoinPayments / PayHelp webhook has finalized the Medusa order.
   */
  router.get("/crypto-status/:cartId", async (req: MedusaRequest, res: MedusaResponse) => {
    const cartId = String(req.params.cartId || "").trim();
    if (!cartId) {
      res.status(400).json({ confirmed: false });
      return;
    }
    try {
      const manager = req.scope.resolve("manager");
      const rows = await manager.query(
        `SELECT id, display_id, status, payment_status
         FROM public."order"
         WHERE cart_id = $1 OR metadata->>'cart_id' = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [cartId]
      );
      if (rows?.length > 0) {
        res.status(200).json({
          confirmed: true,
          order_id: rows[0].id,
          display_id: rows[0].display_id,
          payment_status: rows[0].payment_status,
        });
        return;
      }
      res.status(200).json({ confirmed: false });
    } catch (error: any) {
      res.status(500).json({ confirmed: false, message: error?.message || "Status check failed" });
    }
  });

  storeRouter.use("/uk-checkout", router);
}
