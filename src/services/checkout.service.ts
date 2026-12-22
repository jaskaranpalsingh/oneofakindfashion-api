import {
  FulfillmentStatus,
  PaymentStatus,
  ShippingMethod,
  addressSchema,
  cartItemSchema,
} from "@ookf/shared";
import { z } from "zod";
import Stripe from "stripe";
import { Types } from "mongoose";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { enqueueOrderPaidNotifications } from "./email-outbox.service";
import { CartModel } from "../models/cart.model";
import { OrderDocument, OrderModel } from "../models/order.model";
import { PaymentModel } from "../models/payment.model";
import { ProductModel } from "../models/product.model";
import { StoreSettingsModel } from "../models/content.model";
import { UserModel } from "../models/user.model";
import { AppError } from "../utils/app-error";
import { getCart } from "./cart.service";
import {
  incrementCouponUsageAtomic,
  validateCouponForCart,
} from "./coupon-validation.service";
import {
  commitInventoryForOrder,
  releaseInventoryForOrder,
  reserveInventoryForOrder,
} from "./inventory-reservation.service";
import { quoteShipping } from "./shipping.service";

async function resolveStripeCustomerId(
  stripe: Stripe,
  userId: string | undefined,
  email: string,
  name: string
) {
  if (!userId) return undefined;

  const user = await UserModel.findById(userId)
    .select("stripeCustomerId email firstName lastName")
    .lean();
  if (!user) return undefined;

  if (user.stripeCustomerId) {
    return user.stripeCustomerId;
  }

  const customer = await stripe.customers.create({
    email: email.toLowerCase(),
    name,
    metadata: { userId },
  });

  await UserModel.updateOne(
    { _id: userId, $or: [{ stripeCustomerId: { $exists: false } }, { stripeCustomerId: null }] },
    { $set: { stripeCustomerId: customer.id } }
  );

  return customer.id;
}

const checkoutSchema = z.object({
  email: z.string().email(),
  phone: z.string().trim().max(30).optional(),
  shippingMethod: z.nativeEnum(ShippingMethod),
  shippingAddress: addressSchema,
  billingAddress: addressSchema.optional(),
  couponCode: z.string().trim().optional(),
  customerNotes: z.string().trim().max(500).optional(),
  deliveryInstructions: z.string().trim().max(500).optional(),
  mode: z.enum(["cart", "buy_now"]).default("cart"),
});

const quoteSchema = z.object({
  shippingMethod: z.nativeEnum(ShippingMethod),
  province: z.string().trim().min(2).max(2),
  postalCode: z.string().trim().max(10).optional(),
  mode: z.enum(["cart", "buy_now"]).default("cart"),
});

type CheckoutLine = {
  productId: string;
  variantId: string;
  name: string;
  slug: string;
  sku: string;
  options: {
    size?: string;
    colour?: string;
    material?: string;
    other?: string;
  };
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  imageUrl: string | null;
  maxQuantity?: number;
};

function orderNumber() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, "0");
  return `OOKF-${stamp}-${rand}`;
}

function availableStock(variant: {
  stockQuantity: number;
  reservedQuantity?: number;
}) {
  return Math.max(0, variant.stockQuantity - (variant.reservedQuantity ?? 0));
}

async function resolveBuyNowLine(input: {
  productId: string;
  variantId: string;
  quantity: number;
}): Promise<CheckoutLine> {
  const data = cartItemSchema.parse(input);
  const product = await ProductModel.findOne({
    _id: data.productId,
    deletedAt: null,
    status: "published",
  });
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }
  const variant = product.variants.id(data.variantId);
  if (!variant || !(variant.isAvailable ?? true)) {
    throw new AppError(400, "VARIANT_UNAVAILABLE", "Variant unavailable");
  }
  const stock = availableStock(variant);
  if (data.quantity > stock && !product.allowBackorder) {
    throw new AppError(
      409,
      "INSUFFICIENT_STOCK",
      "Not enough stock for this variant"
    );
  }
  const unitPriceCents = variant.priceCents ?? product.priceCents;
  const rawOptions = variant.options ?? {};
  return {
    productId: String(product._id),
    variantId: String(variant._id),
    name: product.name,
    slug: product.slug,
    sku: variant.sku,
    options: {
      size: rawOptions.size ?? undefined,
      colour: rawOptions.colour ?? undefined,
      material: rawOptions.material ?? undefined,
      other: rawOptions.other ?? undefined,
    },
    quantity: data.quantity,
    unitPriceCents,
    lineTotalCents: unitPriceCents * data.quantity,
    imageUrl: variant.imageUrl ?? product.images?.[0]?.url ?? null,
    maxQuantity: product.allowBackorder ? 99 : Math.max(1, stock),
  };
}

async function loadShippingTax(input: {
  shippingMethod: ShippingMethod;
  province: string;
  postalCode?: string | null;
  subtotalCents: number;
  weightGrams?: number;
  handlingCents?: number;
}) {
  const settings =
    (await StoreSettingsModel.findOne({ key: "default" }).lean()) ??
    ({
      shipping: {
        standardCents: 1499,
        expressCents: 2499,
        freeShippingMinimumCents: 20000,
        localPickupEnabled: true,
        standardEta: "3–7 business days",
        expressEta: "1–3 business days",
        pickupInstructions:
          "We will confirm pickup readiness by phone or email after your order is paid.",
      },
      taxRules: [] as Array<{ province: string; name: string; rateBps: number }>,
    });

  const shippingQuote = await quoteShipping({
    methodCode: input.shippingMethod,
    province: input.province,
    postalCode: input.postalCode,
    eligibleSubtotalCents: input.subtotalCents,
    weightGrams: input.weightGrams ?? 0,
    handlingCents: input.handlingCents ?? 0,
  });

  const shippingCents = shippingQuote.shippingCents;
  const taxRules = (settings.taxRules ?? []).filter(
    (rule) => rule.province === input.province.toUpperCase()
  );
  const taxable = input.subtotalCents + shippingCents;
  const taxBreakdown = taxRules.map((rule) => ({
    name: rule.name,
    rateBps: rule.rateBps,
    amountCents: Math.round((taxable * rule.rateBps) / 10000),
  }));
  const taxCents = taxBreakdown.reduce((sum, row) => sum + row.amountCents, 0);

  return {
    shippingCents,
    taxCents,
    taxBreakdown,
    settings,
    shippingQuote,
  };
}

/** Distribute discount across Stripe unit amounts so session total matches order. */
function stripeUnitAmountsAfterDiscount(
  items: CheckoutLine[],
  discountCents: number
) {
  if (discountCents <= 0) {
    return items.map((item) => ({
      ...item,
      stripeUnitAmount: item.unitPriceCents,
    }));
  }
  const subtotal = items.reduce((sum, item) => sum + item.lineTotalCents, 0);
  if (subtotal <= 0) {
    return items.map((item) => ({
      ...item,
      stripeUnitAmount: item.unitPriceCents,
    }));
  }
  let remaining = Math.min(discountCents, subtotal);
  return items.map((item, index) => {
    const share =
      index === items.length - 1
        ? remaining
        : Math.round((item.lineTotalCents / subtotal) * discountCents);
    remaining = Math.max(0, remaining - share);
    const discountedLine = Math.max(0, item.lineTotalCents - share);
    const stripeUnitAmount = Math.max(
      0,
      Math.round(discountedLine / Math.max(1, item.quantity))
    );
    return { ...item, stripeUnitAmount };
  });
}

async function incrementCouponUsage(code?: string | null) {
  await incrementCouponUsageAtomic(code);
}

export async function quoteCheckout(
  identity: { userId?: string; guestId?: string },
  input: unknown,
  buyNow?: { productId: string; variantId: string; quantity: number } | null
) {
  const data = quoteSchema.parse(input);
  let subtotalCents = 0;
  let discountCents = 0;
  let couponCode: string | null = null;
  let itemCount = 0;

  let items: Array<{
    id: string;
    productId: string;
    variantId: string;
    name: string;
    sku: string;
    options: CheckoutLine["options"];
    quantity: number;
    unitPriceCents: number;
    lineTotalCents: number;
    imageUrl: string | null;
    maxQuantity?: number;
  }> = [];

  if (data.mode === "buy_now") {
    if (!buyNow) {
      throw new AppError(
        400,
        "BUY_NOW_EXPIRED",
        "Buy Now selection expired. Please select the product again."
      );
    }
    const line = await resolveBuyNowLine(buyNow);
    subtotalCents = line.lineTotalCents;
    itemCount = line.quantity;
    items = [
      {
        id: `buy-now-${line.variantId}`,
        productId: line.productId,
        variantId: line.variantId,
        name: line.name,
        sku: line.sku,
        options: line.options,
        quantity: line.quantity,
        unitPriceCents: line.unitPriceCents,
        lineTotalCents: line.lineTotalCents,
        imageUrl: line.imageUrl,
        maxQuantity: line.maxQuantity ?? 99,
      },
    ];
  } else {
    const cart = await getCart(identity);
    if (cart.items.length === 0) {
      throw new AppError(400, "CART_EMPTY", "Cart is empty");
    }
    subtotalCents = cart.subtotalCents;
    discountCents = cart.discountCents ?? 0;
    couponCode = cart.couponCode ?? null;
    itemCount = cart.itemCount;
    items = cart.items.map((item) => {
      const rawOptions = (item.options ?? {}) as Record<string, string | undefined>;
      return {
        id: item.id,
        productId: item.productId,
        variantId: item.variantId,
        name: item.name,
        sku: item.sku,
        options: {
          size: rawOptions.size,
          colour: rawOptions.colour,
          material: rawOptions.material,
          other: rawOptions.other,
        },
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        lineTotalCents: item.lineTotalCents,
        imageUrl: item.imageUrl ?? null,
      };
    });
  }

  const taxableBase = Math.max(0, subtotalCents - discountCents);
  const { shippingCents, taxCents, taxBreakdown, settings, shippingQuote } =
    await loadShippingTax({
      shippingMethod: data.shippingMethod,
      province: data.province,
      postalCode: data.postalCode,
      subtotalCents: taxableBase,
    });
  const totalCents = taxableBase + shippingCents + taxCents;

  const standardMethod = shippingQuote.availableMethods.find(
    (method) => method.code === ShippingMethod.STANDARD
  );
  const expressMethod = shippingQuote.availableMethods.find(
    (method) => method.code === ShippingMethod.EXPRESS
  );

  return {
    itemCount,
    items,
    subtotalCents,
    discountCents,
    couponCode,
    shippingCents,
    taxCents,
    taxBreakdown,
    totalCents,
    currency: "CAD" as const,
    amountUntilFreeCents: shippingQuote.amountUntilFreeCents,
    qualifiesForFreeShipping: shippingQuote.qualifiesForFreeShipping,
    zoneName: shippingQuote.zoneName,
    availableMethods: shippingQuote.availableMethods.map((method) => ({
      code: method.code,
      name: method.name,
      description: method.description,
      rateCents: method.rateCents,
      etaLabel: method.etaLabel,
      isPickup: method.isPickup,
      available: method.available,
      qualifiesForFreeShipping: method.qualifiesForFreeShipping,
      freeShippingApplied: method.freeShippingApplied,
    })),
    shipping: {
      standardCents:
        standardMethod?.rateCents ?? settings.shipping?.standardCents ?? 1499,
      expressCents:
        expressMethod?.rateCents ?? settings.shipping?.expressCents ?? 2499,
      freeShippingMinimumCents: shippingQuote.freeShippingMinimumCents,
      localPickupEnabled: settings.shipping?.localPickupEnabled ?? true,
      standardEta: standardMethod?.etaLabel ?? settings.shipping?.standardEta,
      expressEta: expressMethod?.etaLabel ?? settings.shipping?.expressEta,
      pickupInstructions: settings.shipping?.pickupInstructions,
    },
  };
}

export async function setBuyNowIntent(
  identity: { userId?: string; guestId?: string },
  input: unknown
) {
  // Validate stock/price now; session storage happens in the controller.
  const line = await resolveBuyNowLine(
    cartItemSchema.parse(input) as {
      productId: string;
      variantId: string;
      quantity: number;
    }
  );
  return {
    productId: line.productId,
    variantId: line.variantId,
    quantity: line.quantity,
    name: line.name,
    unitPriceCents: line.unitPriceCents,
    lineTotalCents: line.lineTotalCents,
  };
}

export async function createCheckoutSession(
  identity: { userId?: string; guestId?: string },
  input: unknown,
  buyNow?: { productId: string; variantId: string; quantity: number } | null
) {
  const data = checkoutSchema.parse(input);
  let items: CheckoutLine[] = [];

  if (data.mode === "buy_now") {
    if (!buyNow) {
      throw new AppError(
        400,
        "BUY_NOW_EXPIRED",
        "Buy Now selection expired. Please select the product again."
      );
    }
    items = [await resolveBuyNowLine(buyNow)];
  } else {
    const cart = await getCart(identity);
    if (cart.items.length === 0) {
      throw new AppError(400, "CART_EMPTY", "Cart is empty");
    }
    items = cart.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      name: item.name,
      slug: item.slug,
      sku: item.sku,
      options: {
        size: item.options?.size ?? undefined,
        colour: item.options?.colour ?? undefined,
        material: item.options?.material ?? undefined,
        other: item.options?.other ?? undefined,
      },
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      lineTotalCents: item.lineTotalCents,
      imageUrl: item.imageUrl,
    }));
  }

  const subtotalCents = items.reduce((sum, item) => sum + item.lineTotalCents, 0);

  // Re-validate coupon server-side before Stripe session (never trust client totals).
  let discountCents = 0;
  let appliedCoupon: string | undefined;
  if (data.mode !== "buy_now") {
    const cart = await getCart(identity);
    const code = cart.couponCode ?? data.couponCode;
    if (code) {
      const couponLines = await Promise.all(
        items.map(async (item) => {
          const product = await ProductModel.findById(item.productId)
            .select("categoryId")
            .lean();
          return {
            productId: item.productId,
            categoryId: product?.categoryId ? String(product.categoryId) : null,
            lineTotalCents: item.lineTotalCents,
          };
        })
      );
      const validated = await validateCouponForCart({
        code,
        lines: couponLines,
        userId: identity.userId,
        email: data.email,
      });
      discountCents = validated.discountCents;
      appliedCoupon = validated.couponCode ?? undefined;
    }
  }

  if (data.shippingAddress.country !== "Canada") {
    throw new AppError(
      400,
      "INTERNATIONAL_NOT_SUPPORTED",
      "We currently ship within Canada only"
    );
  }

  const taxableBase = Math.max(0, subtotalCents - discountCents);
  const { shippingCents, taxCents, taxBreakdown, shippingQuote } =
    await loadShippingTax({
      shippingMethod: data.shippingMethod,
      province: data.shippingAddress.province,
      postalCode: data.shippingAddress.postalCode,
      subtotalCents: taxableBase,
    });
  const totalCents = taxableBase + shippingCents + taxCents;
  const billing = data.billingAddress ?? data.shippingAddress;

  const order = await OrderModel.create({
    orderNumber: orderNumber(),
    userId: identity.userId,
    guestId: identity.guestId,
    guestEmail: identity.userId ? undefined : data.email,
    customerName: `${data.shippingAddress.firstName} ${data.shippingAddress.lastName}`,
    customerEmail: data.email.toLowerCase(),
    customerPhone: data.phone,
    items: items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      productName: item.name,
      productSlug: item.slug,
      sku: item.sku,
      options: item.options,
      unitPriceCents: item.unitPriceCents,
      quantity: item.quantity,
      lineTotalCents: item.lineTotalCents,
      imageUrl: item.imageUrl,
    })),
    totals: {
      subtotalCents,
      discountCents,
      shippingCents,
      taxCents,
      totalCents,
      currency: "CAD",
    },
    billingAddress: billing,
    shippingAddress: data.shippingAddress,
    shippingMethod: data.shippingMethod,
    shippingSnapshot: shippingQuote.snapshot,
    deliveryInstructions: data.deliveryInstructions || undefined,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.PENDING_PAYMENT,
    couponCode: appliedCoupon,
    discountCents,
    taxBreakdown,
    customerNotes: data.customerNotes || undefined,
    inventoryReserved: false,
    events: [
      {
        type: "checkout_started",
        message:
          data.mode === "buy_now"
            ? "Buy Now checkout session created"
            : "Checkout session created",
      },
    ],
  });

  try {
    await reserveInventoryForOrder(
      String(order._id),
      items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        sku: item.sku,
        quantity: item.quantity,
      }))
    );
    order.inventoryReserved = true;
    await order.save();
  } catch (error) {
    order.paymentStatus = PaymentStatus.CANCELLED;
    order.fulfillmentStatus = FulfillmentStatus.CANCELLED;
    order.cancelledAt = new Date();
    order.events.push({
      type: "checkout_failed",
      message: "Inventory reservation failed",
    });
    await order.save();
    throw error;
  }

  // Local/dev checkout without Stripe so the storefront can be tested end-to-end.
  if (!env.integrations.stripeConfigured || !env.STRIPE_SECRET_KEY) {
    if (!env.isDev && !env.isTest) {
      throw new AppError(
        503,
        "STRIPE_NOT_CONFIGURED",
        "Stripe is not configured. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in .env before accepting payments."
      );
    }

    await finalizeDevPaidOrder({
      order,
      totalCents,
      reason: "Development checkout (Stripe keys not set)",
    });

    const confirmationUrl = new URL(
      `/order-confirmation/${order.orderNumber}`,
      env.WEB_ORIGIN
    );
    confirmationUrl.searchParams.set("email", data.email);

    return {
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      checkoutUrl: confirmationUrl.toString(),
      totalCents,
      paymentMode: "dev" as const,
    };
  }

  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  const pricedItems = stripeUnitAmountsAfterDiscount(items, discountCents);
  const stripeCustomerId = await resolveStripeCustomerId(
    stripe,
    identity.userId,
    data.email,
    `${data.shippingAddress.firstName} ${data.shippingAddress.lastName}`.trim()
  );
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: "payment",
      ...(stripeCustomerId
        ? { customer: stripeCustomerId }
        : { customer_email: data.email }),
      success_url: `${env.WEB_ORIGIN}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.WEB_ORIGIN}/checkout/cancelled?order=${order.orderNumber}`,
      line_items: [
        ...pricedItems.map((item) => ({
          quantity: item.quantity,
          price_data: {
            currency: "cad",
            unit_amount: item.stripeUnitAmount,
            product_data: {
              name: item.name,
              metadata: {
                sku: item.sku,
                productId: item.productId,
                variantId: item.variantId,
              },
            },
          },
        })),
        ...(shippingCents > 0
          ? [
              {
                quantity: 1,
                price_data: {
                  currency: "cad",
                  unit_amount: shippingCents,
                  product_data: { name: "Shipping" },
                },
              },
            ]
          : []),
        ...(taxCents > 0
          ? [
              {
                quantity: 1,
                price_data: {
                  currency: "cad",
                  unit_amount: taxCents,
                  product_data: { name: "Tax" },
                },
              },
            ]
          : []),
      ],
      metadata: {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
      },
      payment_intent_data: {
        metadata: {
          orderId: String(order._id),
          orderNumber: order.orderNumber,
        },
      },
    });
  } catch (error) {
    if (order.inventoryReserved) {
      await releaseInventoryForOrder(
        String(order._id),
        items.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          sku: item.sku,
          quantity: item.quantity,
        }))
      );
      order.inventoryReserved = false;
    }
    order.paymentStatus = PaymentStatus.FAILED;
    order.events.push({
      type: "stripe_session_failed",
      message: "Unable to create Stripe checkout session",
    });
    await order.save();
    throw error;
  }

  order.stripeCheckoutSessionId = session.id;
  await order.save();

  await PaymentModel.create({
    orderId: order._id,
    provider: "stripe",
    status: PaymentStatus.PENDING,
    amountCents: totalCents,
    currency: "CAD",
    stripeCheckoutSessionId: session.id,
  });

  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    checkoutUrl: session.url,
    totalCents,
    paymentMode: "stripe" as const,
  };
}

const NON_CLAIMABLE_PAYMENT_STATUSES = [
  PaymentStatus.PAID,
  PaymentStatus.REFUNDED,
  PaymentStatus.PARTIALLY_REFUNDED,
];

/**
 * Atomically flip an order to PAID. Only one caller can win, so concurrent or
 * duplicate webhook deliveries never double-commit inventory or emails.
 */
async function claimOrderAsPaid(
  orderId: string,
  set: {
    paymentMethodLabel: string;
    paymentReference?: string;
    stripePaymentIntentId?: string;
  }
) {
  return OrderModel.findOneAndUpdate(
    {
      _id: orderId,
      paymentStatus: { $nin: NON_CLAIMABLE_PAYMENT_STATUSES },
    },
    {
      $set: {
        paymentStatus: PaymentStatus.PAID,
        fulfillmentStatus: FulfillmentStatus.AWAITING_FULFILLMENT,
        paidAt: new Date(),
        paymentMethodLabel: set.paymentMethodLabel,
        ...(set.paymentReference ? { paymentReference: set.paymentReference } : {}),
        ...(set.stripePaymentIntentId
          ? { stripePaymentIntentId: set.stripePaymentIntentId }
          : {}),
      },
    },
    { new: true }
  );
}

/**
 * Post-payment side effects. Failures here are recorded on the order but never
 * undo a successful payment.
 */
async function completePaidOrder(order: OrderDocument, paidMessage: string) {
  const wasReserved = Boolean(order.inventoryReserved);
  const lines = order.items.map((item) => ({
    productId: String(item.productId),
    variantId: String(item.variantId),
    sku: item.sku,
    quantity: item.quantity,
  }));

  order.events.push({ type: "payment_paid", message: paidMessage });

  try {
    await commitInventoryForOrder(String(order._id), lines, {
      fromReservation: wasReserved,
    });
    order.inventoryReserved = false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Inventory commit failed for paid order", {
      orderNumber: order.orderNumber,
      error: message,
    });
    order.events.push({
      type: "inventory_commit_failed",
      message: `Inventory could not be updated automatically: ${message}. Review stock manually.`,
    });
  }
  await order.save();

  try {
    await incrementCouponUsage(order.couponCode);
  } catch (error) {
    logger.error("Coupon usage increment failed", {
      orderNumber: order.orderNumber,
      error,
    });
  }

  try {
    if (order.userId) {
      await CartModel.findOneAndUpdate(
        { userId: order.userId },
        { $set: { items: [] } }
      );
    }
    if (order.guestId) {
      await CartModel.findOneAndUpdate(
        { guestId: order.guestId },
        { $set: { items: [] } }
      );
    }
  } catch (error) {
    logger.error("Cart clear failed after payment", {
      orderNumber: order.orderNumber,
      error,
    });
  }

  try {
    await enqueueOrderPaidNotifications(String(order._id));
  } catch (error) {
    logger.error("Failed to queue order notifications", {
      orderNumber: order.orderNumber,
      error,
    });
  }
}

async function finalizeDevPaidOrder(params: {
  order: OrderDocument;
  totalCents: number;
  reason: string;
}) {
  const { order, totalCents, reason } = params;

  const payment = await PaymentModel.create({
    orderId: order._id,
    provider: "dev",
    status: PaymentStatus.PAID,
    amountCents: totalCents,
    currency: "CAD",
  });

  const claimed = await claimOrderAsPaid(String(order._id), {
    paymentMethodLabel: "Development checkout (test — no card charged)",
    paymentReference: `dev_${String(payment._id)}`,
  });
  if (!claimed) return;

  await completePaidOrder(claimed, reason);
}

export type StripePaymentFacts = {
  amountTotalCents: number | null | undefined;
  currency: string | null | undefined;
  paymentMethodLabel?: string;
};

/**
 * Idempotent paid-order finalisation used by Stripe webhooks.
 */
export async function markOrderPaidFromStripe(params: {
  orderId: string;
  stripeEventId: string;
  stripePaymentIntentId?: string;
  stripeCheckoutSessionId?: string;
  facts: StripePaymentFacts;
}) {
  const existingPayment = await PaymentModel.findOne({
    stripeEventId: params.stripeEventId,
  });
  if (existingPayment) {
    return { duplicate: true, orderId: params.orderId };
  }

  const order = await OrderModel.findById(params.orderId);
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  if (NON_CLAIMABLE_PAYMENT_STATUSES.includes(order.paymentStatus as never)) {
    await PaymentModel.findOneAndUpdate(
      {
        orderId: order._id,
        stripeCheckoutSessionId: params.stripeCheckoutSessionId,
      },
      {
        $set: {
          stripeEventId: params.stripeEventId,
          stripePaymentIntentId: params.stripePaymentIntentId,
        },
      }
    );
    return { duplicate: false, alreadyPaid: true, orderId: params.orderId };
  }

  // Never trust Stripe metadata alone: the charged amount and currency must
  // match the server-side order snapshot before we fulfil anything.
  const expectedCurrency = (order.totals.currency ?? "CAD").toLowerCase();
  const amountMatches =
    typeof params.facts.amountTotalCents === "number" &&
    params.facts.amountTotalCents === order.totals.totalCents;
  const currencyMatches =
    (params.facts.currency ?? "").toLowerCase() === expectedCurrency;

  if (!amountMatches || !currencyMatches) {
    const detail = `Stripe charged ${params.facts.amountTotalCents ?? "unknown"} ${(
      params.facts.currency ?? "?"
    ).toUpperCase()} but order expects ${order.totals.totalCents} ${expectedCurrency.toUpperCase()}`;
    logger.error("Stripe amount/currency mismatch — order not fulfilled", {
      orderNumber: order.orderNumber,
      detail,
    });
    order.paymentStatus = PaymentStatus.REQUIRES_ACTION;
    order.events.push({
      type: "payment_amount_mismatch",
      message: `${detail}. Order held for manual review; no notifications sent.`,
    });
    await order.save();
    await PaymentModel.findOneAndUpdate(
      {
        orderId: order._id,
        stripeCheckoutSessionId: params.stripeCheckoutSessionId,
      },
      {
        $set: {
          status: PaymentStatus.REQUIRES_ACTION,
          stripeEventId: params.stripeEventId,
          stripePaymentIntentId: params.stripePaymentIntentId,
          failureMessage: detail,
        },
        $setOnInsert: {
          provider: "stripe",
          amountCents: params.facts.amountTotalCents ?? 0,
          currency: (params.facts.currency ?? "cad").toUpperCase(),
        },
      },
      { upsert: true }
    );
    return { duplicate: false, amountMismatch: true, orderId: params.orderId };
  }

  const claimed = await claimOrderAsPaid(params.orderId, {
    paymentMethodLabel: params.facts.paymentMethodLabel || "Stripe Checkout",
    paymentReference: params.stripePaymentIntentId,
    stripePaymentIntentId: params.stripePaymentIntentId,
  });

  await PaymentModel.findOneAndUpdate(
    {
      orderId: order._id,
      stripeCheckoutSessionId: params.stripeCheckoutSessionId,
    },
    {
      $set: {
        status: PaymentStatus.PAID,
        stripeEventId: params.stripeEventId,
        stripePaymentIntentId: params.stripePaymentIntentId,
        amountCents: params.facts.amountTotalCents ?? order.totals.totalCents,
        currency: (params.facts.currency ?? "cad").toUpperCase(),
      },
      $setOnInsert: { provider: "stripe" },
    },
    { upsert: true }
  );

  if (!claimed) {
    // Another delivery won the race and is finalising the order.
    return { duplicate: false, alreadyPaid: true, orderId: params.orderId };
  }

  await completePaidOrder(claimed, "Payment verified via Stripe webhook");

  return {
    duplicate: false,
    orderId: params.orderId,
    orderNumber: claimed.orderNumber,
  };
}

/** Async payment failure (e.g. bank debit) — release stock, no notifications. */
export async function markOrderPaymentFailed(params: {
  orderId: string;
  stripeEventId: string;
  stripeCheckoutSessionId?: string;
  reason: string;
}) {
  const existingPayment = await PaymentModel.findOne({
    stripeEventId: params.stripeEventId,
  });
  if (existingPayment) return { duplicate: true };

  const order = await OrderModel.findOneAndUpdate(
    {
      _id: params.orderId,
      paymentStatus: {
        $in: [PaymentStatus.PENDING, PaymentStatus.REQUIRES_ACTION],
      },
    },
    {
      $set: {
        paymentStatus: PaymentStatus.FAILED,
        fulfillmentStatus: FulfillmentStatus.CANCELLED,
        cancelledAt: new Date(),
      },
    },
    { new: true }
  );

  await PaymentModel.findOneAndUpdate(
    {
      orderId: params.orderId,
      stripeCheckoutSessionId: params.stripeCheckoutSessionId,
    },
    {
      $set: {
        status: PaymentStatus.FAILED,
        stripeEventId: params.stripeEventId,
        failureMessage: params.reason,
      },
      $setOnInsert: { provider: "stripe", amountCents: 0, currency: "CAD" },
    },
    { upsert: true }
  );

  if (!order) return { duplicate: false, changed: false };

  if (order.inventoryReserved) {
    await releaseInventoryForOrder(
      String(order._id),
      order.items.map((item) => ({
        productId: String(item.productId),
        variantId: String(item.variantId),
        sku: item.sku,
        quantity: item.quantity,
      }))
    );
    order.inventoryReserved = false;
  }
  order.events.push({ type: "payment_failed", message: params.reason });
  await order.save();
  return { duplicate: false, changed: true };
}

/** Record a declined attempt without cancelling — Stripe Checkout lets the customer retry. */
export async function recordPaymentAttemptFailed(params: {
  orderId: string;
  message: string;
}) {
  if (!Types.ObjectId.isValid(params.orderId)) return;
  await OrderModel.updateOne(
    { _id: params.orderId, paymentStatus: PaymentStatus.PENDING },
    {
      $push: {
        events: {
          type: "payment_attempt_failed",
          message: params.message.slice(0, 300),
          createdAt: new Date(),
        },
      },
    }
  );
}

export async function cancelPendingCheckoutOrder(orderNumber: string) {
  const order = await OrderModel.findOne({ orderNumber });
  if (!order) return null;
  if (order.paymentStatus !== PaymentStatus.PENDING) return order;

  if (order.inventoryReserved) {
    await releaseInventoryForOrder(
      String(order._id),
      order.items.map((item) => ({
        productId: String(item.productId),
        variantId: String(item.variantId),
        sku: item.sku,
        quantity: item.quantity,
      }))
    );
    order.inventoryReserved = false;
  }

  order.paymentStatus = PaymentStatus.CANCELLED;
  order.fulfillmentStatus = FulfillmentStatus.CANCELLED;
  order.cancelledAt = new Date();
  order.events.push({
    type: "checkout_cancelled",
    message: "Customer cancelled Stripe checkout",
  });
  await order.save();
  return order;
}

export async function getOrderByStripeSession(sessionId: string) {
  return OrderModel.findOne({ stripeCheckoutSessionId: sessionId }).lean();
}

export async function getOrderByNumberForCustomer(params: {
  orderNumber: string;
  userId?: string;
  email?: string;
}) {
  const order = await OrderModel.findOne({
    orderNumber: params.orderNumber,
  }).lean();
  if (!order) return null;

  if (params.userId && order.userId && String(order.userId) === params.userId) {
    return order;
  }
  if (
    params.email &&
    order.customerEmail?.toLowerCase() === params.email.toLowerCase()
  ) {
    return order;
  }
  if (params.userId && !order.userId) {
    // Guest order claimed after account login only via email match.
    return null;
  }
  return null;
}
