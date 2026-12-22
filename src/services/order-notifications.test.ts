import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sendMailMock = vi.hoisted(() => vi.fn());

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI =
    "mongodb://127.0.0.1:27017/ookf-test-order-notifications";
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_webhook_tests";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_order_notifications";
  process.env.EMAIL_FROM = "ONE OF A KIND FASHION <shop@test.local>";
  process.env.SMTP_HOST = "smtp.test.local";
  process.env.SMTP_USER = "shop@test.local";
  process.env.SMTP_PASS = "not-a-real-password";
  process.env.ORDER_NOTIFICATION_EMAIL = "owner@test.local";
  process.env.ADMIN_PANEL_URL = "http://localhost:3002";
  process.env.API_BASE_URL = "http://localhost:4000";
  process.env.WEB_ORIGIN = "http://localhost:3000";
});

vi.mock("./mail.transport", () => ({ sendMail: sendMailMock }));

// Real signature verification; only the card-brand lookup is stubbed (no network).
vi.mock("stripe", async (importOriginal) => {
  const actual = (await importOriginal()) as { default: new (...args: unknown[]) => unknown };
  const RealStripe = actual.default;
  function MockStripe(this: unknown, ...args: unknown[]) {
    const instance = new RealStripe(...args) as {
      paymentIntents: { retrieve: (...a: unknown[]) => Promise<unknown> };
    };
    instance.paymentIntents.retrieve = async () => ({
      latest_charge: {
        payment_method_details: {
          type: "card",
          card: { brand: "visa", wallet: null },
        },
      },
    });
    return instance;
  }
  return { ...actual, default: MockStripe };
});

import mongoose from "mongoose";
import request from "supertest";
import Stripe from "stripe";
import { FulfillmentStatus, PaymentStatus, ProductStatus, ProductType } from "@ookf/shared";
import { createApp } from "../app";
import { CategoryModel } from "../models/category.model";
import { StoreSettingsModel } from "../models/content.model";
import {
  EmailOutboxKind,
  EmailOutboxModel,
  EmailOutboxStatus,
} from "../models/email-outbox.model";
import { OrderModel } from "../models/order.model";
import { PaymentModel } from "../models/payment.model";
import { ProductModel } from "../models/product.model";
import {
  enqueueManualResend,
  ensureNotificationIndexes,
  processDueEmails,
} from "./email-outbox.service";
import { reserveInventoryForOrder } from "./inventory-reservation.service";

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET!;
const stripeForSigning = new Stripe("sk_test_signing_only");
const app = createApp();

type Seed = {
  lehengaId: string;
  lehengaRed: string;
  lehengaGold: string;
  kurtaId: string;
  kurtaIvory: string;
};
let seed: Seed;
let counter = 0;

async function seedCatalogue(): Promise<Seed> {
  const category = await CategoryModel.create({ name: "Lehengas", slug: "lehengas" });
  const lehenga = await ProductModel.create({
    name: "Bridal Lehenga",
    slug: "bridal-lehenga",
    sku: "LEH-001",
    productType: ProductType.CLOTHING,
    categoryId: category._id,
    priceCents: 45000,
    status: ProductStatus.PUBLISHED,
    images: [{ url: "/uploads/products/lehenga.jpg" }],
    variants: [
      { sku: "LEH-001-S-RED", options: { size: "S", colour: "Red" }, stockQuantity: 5, reservedQuantity: 0, imageUrl: "/uploads/products/lehenga-red.jpg" },
      { sku: "LEH-001-M-GOLD", options: { size: "M", colour: "Gold" }, stockQuantity: 5, reservedQuantity: 0 },
    ],
  });
  const kurta = await ProductModel.create({
    name: "Silk Kurta Set",
    slug: "silk-kurta-set",
    sku: "KUR-001",
    productType: ProductType.CLOTHING,
    categoryId: category._id,
    priceCents: 12000,
    status: ProductStatus.PUBLISHED,
    images: [{ url: "https://res.cloudinary.com/demo/kurta.jpg" }],
    variants: [
      { sku: "KUR-001-L-IVORY", options: { size: "L", colour: "Ivory" }, stockQuantity: 100, reservedQuantity: 0 },
    ],
  });
  return {
    lehengaId: String(lehenga._id),
    lehengaRed: String(lehenga.variants[0]._id),
    lehengaGold: String(lehenga.variants[1]._id),
    kurtaId: String(kurta._id),
    kurtaIvory: String(kurta.variants[0]._id),
  };
}

type Line = {
  productId: string;
  variantId: string;
  name: string;
  sku: string;
  size: string;
  colour: string;
  unitPriceCents: number;
  quantity: number;
  imageUrl: string | null;
};

const shipping = {
  firstName: "Aman",
  lastName: "Kaur",
  line1: "123 Jasper Ave",
  line2: "Unit 4",
  city: "Edmonton",
  province: "AB",
  postalCode: "T5J 0N3",
  country: "Canada",
  phone: "780-555-0101",
};

/** Mirrors createCheckoutSession: snapshot totals, reserve stock, pending payment. */
async function createPendingStripeOrder(options: {
  lines: Line[];
  customerName?: string;
  couponCode?: string;
  discountCents?: number;
  shippingCents?: number;
  taxRateBps?: number;
  billing?: typeof shipping;
  deliveryInstructions?: string;
}) {
  counter += 1;
  const subtotalCents = options.lines.reduce(
    (sum, line) => sum + line.unitPriceCents * line.quantity,
    0
  );
  const discountCents = options.discountCents ?? 0;
  const shippingCents = options.shippingCents ?? 0;
  const taxable = subtotalCents - discountCents + shippingCents;
  const taxBreakdown = options.taxRateBps
    ? [{ name: "GST", rateBps: options.taxRateBps, amountCents: Math.round((taxable * options.taxRateBps) / 10000) }]
    : [];
  const taxCents = taxBreakdown.reduce((sum, row) => sum + row.amountCents, 0);
  const totalCents = subtotalCents - discountCents + shippingCents + taxCents;
  const sessionId = `cs_test_${counter}_${Date.now()}`;

  const order = await OrderModel.create({
    orderNumber: `OOKF-TEST-${counter}-${Date.now().toString(36).toUpperCase()}`,
    customerName: options.customerName ?? "Aman Kaur",
    customerEmail: "aman@example.com",
    customerPhone: "780-555-0101",
    items: options.lines.map((line) => ({
      productId: line.productId,
      variantId: line.variantId,
      productName: line.name,
      sku: line.sku,
      options: { size: line.size, colour: line.colour },
      unitPriceCents: line.unitPriceCents,
      quantity: line.quantity,
      lineTotalCents: line.unitPriceCents * line.quantity,
      imageUrl: line.imageUrl,
    })),
    totals: { subtotalCents, discountCents, shippingCents, taxCents, totalCents, currency: "CAD" },
    shippingAddress: shipping,
    billingAddress: options.billing ?? shipping,
    shippingMethod: "standard",
    shippingSnapshot: { methodName: "Standard shipping", etaLabel: "3–7 business days" },
    deliveryInstructions: options.deliveryInstructions,
    couponCode: options.couponCode,
    discountCents,
    taxBreakdown,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.PENDING_PAYMENT,
    stripeCheckoutSessionId: sessionId,
    events: [{ type: "checkout_started", message: "Checkout session created" }],
  });

  await reserveInventoryForOrder(
    String(order._id),
    options.lines.map((line) => ({
      productId: line.productId,
      variantId: line.variantId,
      sku: line.sku,
      quantity: line.quantity,
    }))
  );
  order.inventoryReserved = true;
  await order.save();

  await PaymentModel.create({
    orderId: order._id,
    provider: "stripe",
    status: PaymentStatus.PENDING,
    amountCents: totalCents,
    currency: "CAD",
    stripeCheckoutSessionId: sessionId,
  });

  return { order, sessionId, totalCents };
}

function sessionEvent(params: {
  eventId: string;
  type: string;
  orderId: string;
  orderNumber: string;
  sessionId: string;
  amountTotal: number;
  currency?: string;
  paymentStatus?: string;
}) {
  return {
    id: params.eventId,
    object: "event",
    type: params.type,
    data: {
      object: {
        id: params.sessionId,
        object: "checkout.session",
        payment_status: params.paymentStatus ?? "paid",
        amount_total: params.amountTotal,
        currency: params.currency ?? "cad",
        payment_intent: `pi_test_${params.sessionId}`,
        metadata: { orderId: params.orderId, orderNumber: params.orderNumber },
      },
    },
  };
}

async function postWebhook(event: unknown, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const header = stripeForSigning.webhooks.generateTestHeaderString({ payload, secret });
  return request(app)
    .post("/api/v1/webhooks/stripe")
    .set("stripe-signature", header)
    .set("Content-Type", "application/json")
    .send(payload);
}

async function payViaWebhook(created: Awaited<ReturnType<typeof createPendingStripeOrder>>, eventId?: string) {
  return postWebhook(
    sessionEvent({
      eventId: eventId ?? `evt_${created.sessionId}`,
      type: "checkout.session.completed",
      orderId: String(created.order._id),
      orderNumber: created.order.orderNumber,
      sessionId: created.sessionId,
      amountTotal: created.totalCents,
    })
  );
}

async function variantStock(productId: string, variantId: string) {
  const product = await ProductModel.findById(productId).lean();
  const variant = product?.variants.find((v) => String(v._id) === variantId);
  return {
    stock: variant?.stockQuantity ?? -1,
    reserved: variant?.reservedQuantity ?? -1,
    salesCount: product?.salesCount ?? 0,
  };
}

function lehengaRed(quantity = 1): Line {
  return {
    productId: seed.lehengaId,
    variantId: seed.lehengaRed,
    name: "Bridal Lehenga",
    sku: "LEH-001-S-RED",
    size: "S",
    colour: "Red",
    unitPriceCents: 45000,
    quantity,
    imageUrl: "/uploads/products/lehenga-red.jpg",
  };
}
function lehengaGold(quantity = 1): Line {
  return { ...lehengaRed(quantity), variantId: seed.lehengaGold, sku: "LEH-001-M-GOLD", size: "M", colour: "Gold", imageUrl: "/uploads/products/lehenga.jpg" };
}
function kurtaIvory(quantity = 1): Line {
  return {
    productId: seed.kurtaId,
    variantId: seed.kurtaIvory,
    name: "Silk Kurta Set",
    sku: "KUR-001-L-IVORY",
    size: "L",
    colour: "Ivory",
    unitPriceCents: 12000,
    quantity,
    imageUrl: "https://res.cloudinary.com/demo/kurta.jpg",
  };
}

function sentTo(recipient: string) {
  return sendMailMock.mock.calls
    .map((call) => call[0] as { to: string; subject: string; html: string; text?: string })
    .filter((mail) => mail.to === recipient);
}

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URI!);
  await mongoose.connection.dropDatabase();
  await ensureNotificationIndexes();
  await OrderModel.createIndexes();
  await ProductModel.createIndexes();
  seed = await seedCatalogue();
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  sendMailMock.mockReset();
  sendMailMock.mockResolvedValue({ sent: true, messageId: "<test@local>" });
  await EmailOutboxModel.deleteMany({});
  await StoreSettingsModel.deleteMany({});
});

describe("order notifications via Stripe webhook", () => {
  it("single product: marks paid, commits inventory, sends owner + customer emails", async () => {
    const before = await variantStock(seed.lehengaId, seed.lehengaRed);
    const created = await createPendingStripeOrder({ lines: [lehengaRed(1)], shippingCents: 1499, taxRateBps: 500 });

    const res = await payViaWebhook(created);
    expect(res.status).toBe(200);

    const order = await OrderModel.findById(created.order._id).lean();
    expect(order?.paymentStatus).toBe(PaymentStatus.PAID);
    expect(order?.fulfillmentStatus).toBe(FulfillmentStatus.AWAITING_FULFILLMENT);
    expect(order?.paymentMethodLabel).toBe("Card (Visa)");
    expect(order?.paymentReference).toBe(`pi_test_${created.sessionId}`);
    expect(order?.inventoryReserved).toBe(false);

    const after = await variantStock(seed.lehengaId, seed.lehengaRed);
    expect(after.stock).toBe(before.stock - 1);
    expect(after.reserved).toBe(before.reserved);
    expect(after.salesCount).toBe(before.salesCount + 1);

    expect(await EmailOutboxModel.countDocuments({ orderId: created.order._id })).toBe(2);
    expect(sendMailMock).not.toHaveBeenCalled(); // async: nothing sent inside the webhook

    await processDueEmails();
    const owner = sentTo("owner@test.local");
    const customer = sentTo("aman@example.com");
    expect(owner).toHaveLength(1);
    expect(customer).toHaveLength(1);

    const mail = owner[0];
    expect(mail.subject).toBe(`New Order Received – #${created.order.orderNumber} | ONE OF A KIND FASHION`);
    expect(mail.html).toContain("New Order Received");
    expect(mail.html).toContain("Bridal Lehenga");
    expect(mail.html).toContain("LEH-001-S-RED");
    expect(mail.html).toContain("Size: S");
    expect(mail.html).toContain("Colour: Red");
    expect(mail.html).toContain("http://localhost:4000/uploads/products/lehenga-red.jpg");
    expect(mail.html).toContain(`http://localhost:3002/admin/orders/${String(created.order._id)}`);
    expect(mail.html).toContain("View Order in Admin Panel");
    expect(mail.html).toContain("Card (Visa)");
    expect(mail.html).toContain(`pi_test_${created.sessionId}`);
    expect(mail.html).toMatch(/M[SD]T/); // Edmonton timezone
    expect(mail.html).toContain("Billing address is the same as shipping.");
    expect(mail.html).toContain("aman@example.com");
    expect(mail.html).toContain("780-555-0101");
    expect(mail.html).not.toMatch(/4242|cvc|card number/i);

    const jobs = await EmailOutboxModel.find({ orderId: created.order._id }).lean();
    expect(jobs.every((job) => job.status === EmailOutboxStatus.SENT)).toBe(true);
    const events = (await OrderModel.findById(created.order._id).lean())!.events.map((e) => e.type);
    expect(events).toContain("owner_notification_sent");
    expect(events).toContain("confirmation_email_sent");
  });

  it("multiple products, sizes/colours, quantities, coupon, shipping, tax, different billing", async () => {
    const billing = { ...shipping, firstName: "Harpreet", line1: "9 Whyte Ave", line2: "", postalCode: "T6E 1Z9" };
    const created = await createPendingStripeOrder({
      lines: [lehengaRed(1), lehengaGold(2), kurtaIvory(3)],
      couponCode: "WELCOME10",
      discountCents: 17100,
      shippingCents: 0,
      taxRateBps: 500,
      billing,
      deliveryInstructions: "Leave with concierge",
    });

    expect((await payViaWebhook(created)).status).toBe(200);
    await processDueEmails();

    const [mail] = sentTo("owner@test.local");
    for (const sku of ["LEH-001-S-RED", "LEH-001-M-GOLD", "KUR-001-L-IVORY"]) {
      expect(mail.html).toContain(sku);
    }
    expect(mail.html).toContain("Size: M");
    expect(mail.html).toContain("Colour: Ivory");
    expect(mail.html).toContain("$900.00"); // 2 × $450 line total
    expect(mail.html).toContain("$360.00"); // 3 × $120 line total
    expect(mail.html).toContain("WELCOME10");
    expect(mail.html).toContain("−$171.00");
    expect(mail.html).toContain("GST (5%)");
    expect(mail.html).toContain("Free");
    expect(mail.html).toContain("Bill to (different from shipping)");
    expect(mail.html).toContain("9 Whyte Ave");
    expect(mail.html).toContain("Leave with concierge");
    expect(mail.html).toContain("https://res.cloudinary.com/demo/kurta.jpg");
    expect(mail.text).toContain("Total (CAD)");
  });

  it("duplicate and concurrent webhook deliveries never double-commit or double-send", async () => {
    const before = await variantStock(seed.kurtaId, seed.kurtaIvory);
    const created = await createPendingStripeOrder({ lines: [kurtaIvory(2)] });

    const [a, b] = await Promise.all([
      payViaWebhook(created, "evt_dup_a"),
      payViaWebhook(created, "evt_dup_b"),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect((await payViaWebhook(created, "evt_dup_a")).status).toBe(200); // exact replay

    const after = await variantStock(seed.kurtaId, seed.kurtaIvory);
    expect(after.stock).toBe(before.stock - 2);
    expect(await EmailOutboxModel.countDocuments({ orderId: created.order._id })).toBe(2);

    await processDueEmails();
    await processDueEmails();
    expect(sentTo("owner@test.local")).toHaveLength(1);
    expect(sentTo("aman@example.com")).toHaveLength(1);
  });

  it("rejects amount/currency mismatch: no fulfilment, no notifications", async () => {
    const created = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    const res = await postWebhook(
      sessionEvent({
        eventId: `evt_mismatch_${created.sessionId}`,
        type: "checkout.session.completed",
        orderId: String(created.order._id),
        orderNumber: created.order.orderNumber,
        sessionId: created.sessionId,
        amountTotal: created.totalCents - 100,
      })
    );
    expect(res.status).toBe(200);
    const order = await OrderModel.findById(created.order._id).lean();
    expect(order?.paymentStatus).toBe(PaymentStatus.REQUIRES_ACTION);
    expect(order?.inventoryReserved).toBe(true);
    expect(order?.events.map((e) => e.type)).toContain("payment_amount_mismatch");
    expect(await EmailOutboxModel.countDocuments({ orderId: created.order._id })).toBe(0);

    const wrongCurrency = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await postWebhook(
      sessionEvent({
        eventId: `evt_usd_${wrongCurrency.sessionId}`,
        type: "checkout.session.completed",
        orderId: String(wrongCurrency.order._id),
        orderNumber: wrongCurrency.order.orderNumber,
        sessionId: wrongCurrency.sessionId,
        amountTotal: wrongCurrency.totalCents,
        currency: "usd",
      })
    );
    expect((await OrderModel.findById(wrongCurrency.order._id).lean())?.paymentStatus).toBe(PaymentStatus.REQUIRES_ACTION);
  });

  it("failed async payment releases stock and sends nothing", async () => {
    const before = await variantStock(seed.lehengaId, seed.lehengaGold);
    const created = await createPendingStripeOrder({ lines: [lehengaGold(1)] });
    expect((await variantStock(seed.lehengaId, seed.lehengaGold)).reserved).toBe(before.reserved + 1);

    await postWebhook(
      sessionEvent({
        eventId: `evt_fail_${created.sessionId}`,
        type: "checkout.session.async_payment_failed",
        orderId: String(created.order._id),
        orderNumber: created.order.orderNumber,
        sessionId: created.sessionId,
        amountTotal: created.totalCents,
        paymentStatus: "unpaid",
      })
    );
    const order = await OrderModel.findById(created.order._id).lean();
    expect(order?.paymentStatus).toBe(PaymentStatus.FAILED);
    expect(order?.fulfillmentStatus).toBe(FulfillmentStatus.CANCELLED);
    const after = await variantStock(seed.lehengaId, seed.lehengaGold);
    expect(after.reserved).toBe(before.reserved);
    expect(after.stock).toBe(before.stock);
    expect(await EmailOutboxModel.countDocuments({ orderId: created.order._id })).toBe(0);
  });

  it("unpaid completed session and expired session send nothing", async () => {
    const unpaid = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await postWebhook(
      sessionEvent({
        eventId: `evt_unpaid_${unpaid.sessionId}`,
        type: "checkout.session.completed",
        orderId: String(unpaid.order._id),
        orderNumber: unpaid.order.orderNumber,
        sessionId: unpaid.sessionId,
        amountTotal: unpaid.totalCents,
        paymentStatus: "unpaid",
      })
    );
    expect((await OrderModel.findById(unpaid.order._id).lean())?.paymentStatus).toBe(PaymentStatus.PENDING);

    const expired = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await postWebhook(
      sessionEvent({
        eventId: `evt_expired_${expired.sessionId}`,
        type: "checkout.session.expired",
        orderId: String(expired.order._id),
        orderNumber: expired.order.orderNumber,
        sessionId: expired.sessionId,
        amountTotal: expired.totalCents,
        paymentStatus: "unpaid",
      })
    );
    expect((await OrderModel.findById(expired.order._id).lean())?.paymentStatus).toBe(PaymentStatus.CANCELLED);
    expect(await EmailOutboxModel.countDocuments({})).toBe(0);
  });

  it("rejects webhooks with an invalid signature", async () => {
    const created = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    const res = await postWebhook(
      sessionEvent({
        eventId: `evt_forged_${created.sessionId}`,
        type: "checkout.session.completed",
        orderId: String(created.order._id),
        orderNumber: created.order.orderNumber,
        sessionId: created.sessionId,
        amountTotal: created.totalCents,
      }),
      "whsec_attacker"
    );
    expect(res.status).toBe(400);
    expect((await OrderModel.findById(created.order._id).lean())?.paymentStatus).toBe(PaymentStatus.PENDING);
  });
});

describe("email reliability", () => {
  it("delivery failure keeps the order paid, retries with backoff, then succeeds", async () => {
    sendMailMock.mockResolvedValue({ sent: false, reason: "EMAIL_PROVIDER_ERROR", error: "SMTP connection refused" });
    const created = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await payViaWebhook(created);
    await processDueEmails();

    expect((await OrderModel.findById(created.order._id).lean())?.paymentStatus).toBe(PaymentStatus.PAID);
    const failed = await EmailOutboxModel.findOne({ orderId: created.order._id, kind: EmailOutboxKind.ORDER_OWNER_NOTIFICATION }).lean();
    expect(failed?.status).toBe(EmailOutboxStatus.FAILED);
    expect(failed?.attempts).toBe(1);
    expect(failed?.lastError).toContain("SMTP connection refused");
    expect(failed!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    // Not due yet → no retry.
    sendMailMock.mockClear();
    await processDueEmails();
    expect(sendMailMock).not.toHaveBeenCalled();

    // Fast-forward the retry window; provider recovers.
    await EmailOutboxModel.updateMany({ orderId: created.order._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    sendMailMock.mockResolvedValue({ sent: true, messageId: "<retry@local>" });
    await processDueEmails();
    const retried = await EmailOutboxModel.find({ orderId: created.order._id }).lean();
    expect(retried.every((job) => job.status === EmailOutboxStatus.SENT && job.attempts === 2)).toBe(true);
  });

  it("gives up after max attempts and marks the job dead", async () => {
    sendMailMock.mockResolvedValue({ sent: false, reason: "EMAIL_PROVIDER_ERROR", error: "Auth failed" });
    const created = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await payViaWebhook(created);
    for (let i = 0; i < 6; i += 1) {
      await EmailOutboxModel.updateMany({ orderId: created.order._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
      await processDueEmails();
    }
    const jobs = await EmailOutboxModel.find({ orderId: created.order._id }).lean();
    expect(jobs.every((job) => job.status === EmailOutboxStatus.DEAD && job.attempts === 6)).toBe(true);
    expect((await OrderModel.findById(created.order._id).lean())?.paymentStatus).toBe(PaymentStatus.PAID);
  });

  it("escapes customer-provided content in the owner email", async () => {
    const created = await createPendingStripeOrder({
      lines: [kurtaIvory(1)],
      customerName: `<script>alert("x")</script>`,
      deliveryInstructions: `<img src=x onerror=alert(1)>`,
    });
    await payViaWebhook(created);
    await processDueEmails();
    const [mail] = sentTo("owner@test.local");
    expect(mail.html).not.toContain("<script>alert");
    expect(mail.html).not.toContain("<img src=x");
    expect(mail.html).toContain("&lt;script&gt;");
    const [customerMail] = sentTo("aman@example.com");
    expect(customerMail.html).not.toContain("<script>alert");
  });

  it("uses the admin-configured recipient and supports manual resend", async () => {
    await StoreSettingsModel.create({ key: "default", orderNotificationEmail: "boutique-owner@test.local" });
    const created = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await payViaWebhook(created);
    await processDueEmails();
    expect(sentTo("boutique-owner@test.local")).toHaveLength(1);

    await enqueueManualResend(String(created.order._id), "owner");
    await processDueEmails();
    expect(sentTo("boutique-owner@test.local")).toHaveLength(2);
    const resend = await EmailOutboxModel.findOne({ orderId: created.order._id, trigger: "manual_resend" }).lean();
    expect(resend?.status).toBe(EmailOutboxStatus.SENT);

    const unpaid = await createPendingStripeOrder({ lines: [kurtaIvory(1)] });
    await expect(enqueueManualResend(String(unpaid.order._id), "owner")).rejects.toMatchObject({ code: "ORDER_NOT_PAID" });
  });
});
