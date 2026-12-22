import { DEFAULT_STORE, PaymentStatus } from "@ookf/shared";
import { Types } from "mongoose";
import { env } from "../config/env";
import {
  EmailOutboxKind,
  EmailOutboxModel,
  EmailOutboxStatus,
  type EmailOutboxDocument,
} from "../models/email-outbox.model";
import { OrderModel } from "../models/order.model";
import { PaymentModel } from "../models/payment.model";
import { AppError } from "../utils/app-error";
import { logger } from "../utils/logger";
import { getStoreSettings } from "./admin-settings.service";
import { renderOrderConfirmationEmail } from "./email.service";
import { sendMail, type SendMailResult } from "./mail.transport";
import {
  renderOwnerOrderNotification,
  type OrderEmailSource,
} from "./order-notification-email";

/** Delay before retry N (1-based attempt that just failed). */
const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
];
const STALE_LOCK_MS = 5 * 60_000;

const KIND_LABEL: Record<EmailOutboxKind, string> = {
  [EmailOutboxKind.ORDER_OWNER_NOTIFICATION]: "Owner order notification",
  [EmailOutboxKind.ORDER_CUSTOMER_CONFIRMATION]: "Customer order confirmation",
};

export async function resolveOwnerNotificationRecipients(): Promise<string> {
  const settings = await getStoreSettings();
  return (
    settings.orderNotificationEmail?.trim() ||
    env.ORDER_NOTIFICATION_EMAIL?.trim() ||
    settings.email?.trim() ||
    DEFAULT_STORE.email
  );
}

async function enqueue(params: {
  kind: EmailOutboxKind;
  orderId: string;
  to: string;
  dedupeKey: string;
  trigger: "automatic" | "manual_resend";
  requestedByUserId?: string;
}) {
  try {
    const job = await EmailOutboxModel.create({
      kind: params.kind,
      orderId: new Types.ObjectId(params.orderId),
      to: params.to,
      dedupeKey: params.dedupeKey,
      trigger: params.trigger,
      status: EmailOutboxStatus.PENDING,
      nextAttemptAt: new Date(),
      requestedByUserId: params.requestedByUserId
        ? new Types.ObjectId(params.requestedByUserId)
        : undefined,
    });
    return { created: true as const, job };
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      return { created: false as const, job: null };
    }
    throw error;
  }
}

/**
 * Queue owner + customer emails for a paid order. Safe to call repeatedly:
 * the unique dedupeKey guarantees one automatic email of each kind per order.
 */
export async function enqueueOrderPaidNotifications(orderId: string) {
  const order = await OrderModel.findById(orderId)
    .select("customerEmail paymentStatus")
    .lean();
  if (!order || order.paymentStatus !== PaymentStatus.PAID) {
    return { owner: false, customer: false };
  }

  const ownerTo = await resolveOwnerNotificationRecipients();
  const owner = await enqueue({
    kind: EmailOutboxKind.ORDER_OWNER_NOTIFICATION,
    orderId,
    to: ownerTo,
    dedupeKey: `${EmailOutboxKind.ORDER_OWNER_NOTIFICATION}:${orderId}`,
    trigger: "automatic",
  });
  const customer = await enqueue({
    kind: EmailOutboxKind.ORDER_CUSTOMER_CONFIRMATION,
    orderId,
    to: order.customerEmail,
    dedupeKey: `${EmailOutboxKind.ORDER_CUSTOMER_CONFIRMATION}:${orderId}`,
    trigger: "automatic",
  });

  if (owner.created || customer.created) kickOutbox();
  return { owner: owner.created, customer: customer.created };
}

export async function enqueueManualResend(
  orderId: string,
  target: "owner" | "customer",
  actorUserId?: string
) {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new AppError(400, "INVALID_ID", "Invalid orderId");
  }
  const order = await OrderModel.findById(orderId)
    .select("customerEmail paymentStatus orderNumber")
    .lean();
  if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  if (
    order.paymentStatus !== PaymentStatus.PAID &&
    order.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED
  ) {
    throw new AppError(
      400,
      "ORDER_NOT_PAID",
      "Order notifications can only be sent for paid orders"
    );
  }

  const kind =
    target === "owner"
      ? EmailOutboxKind.ORDER_OWNER_NOTIFICATION
      : EmailOutboxKind.ORDER_CUSTOMER_CONFIRMATION;
  const to =
    target === "owner"
      ? await resolveOwnerNotificationRecipients()
      : order.customerEmail;

  const { job } = await enqueue({
    kind,
    orderId,
    to,
    dedupeKey: `${kind}:${orderId}:resend:${Date.now()}:${new Types.ObjectId().toHexString()}`,
    trigger: "manual_resend",
    requestedByUserId: actorUserId,
  });

  await OrderModel.updateOne(
    { _id: orderId },
    {
      $push: {
        events: {
          type: "notification_resend_requested",
          message: `${KIND_LABEL[kind]} resend queued to ${to}`,
          actorUserId: actorUserId ? new Types.ObjectId(actorUserId) : undefined,
          createdAt: new Date(),
        },
      },
    }
  );

  kickOutbox();
  return job ? mapJob(job) : null;
}

async function claimNextDueJob() {
  const now = new Date();
  return EmailOutboxModel.findOneAndUpdate(
    {
      $or: [
        {
          status: { $in: [EmailOutboxStatus.PENDING, EmailOutboxStatus.FAILED] },
          nextAttemptAt: { $lte: now },
        },
        {
          status: EmailOutboxStatus.SENDING,
          lockedAt: { $lte: new Date(now.getTime() - STALE_LOCK_MS) },
        },
      ],
    },
    {
      $set: { status: EmailOutboxStatus.SENDING, lockedAt: now },
      $inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1 }, new: true }
  );
}

function formatStoreAddress(settings: {
  addressLine1: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
}) {
  return `${settings.addressLine1}, ${settings.city}, ${settings.province} ${settings.postalCode}, ${settings.country}`;
}

async function renderJob(job: EmailOutboxDocument) {
  const order = await OrderModel.findById(job.orderId).lean();
  if (!order) throw new Error("Order no longer exists");

  if (job.kind === EmailOutboxKind.ORDER_OWNER_NOTIFICATION) {
    const settings = await getStoreSettings();
    const rendered = renderOwnerOrderNotification(
      order as unknown as OrderEmailSource,
      {
        storeName: settings.storeName || "ONE OF A KIND FASHION",
        storeAddress: formatStoreAddress(settings),
      }
    );
    return { ...rendered, replyTo: order.customerEmail };
  }

  const rendered = renderOrderConfirmationEmail({
    to: order.customerEmail,
    orderNumber: order.orderNumber,
    customerName: order.customerName,
    totalCents: order.totals.totalCents,
    currency: order.totals.currency,
    items: (order.items ?? []).map((item) => ({
      productName: item.productName,
      quantity: item.quantity,
      sku: item.sku,
      options: (item.options ?? {}) as Record<string, string | undefined>,
    })),
    shippingMethod: order.shippingMethod,
    shippingAddress: {
      line1: order.shippingAddress?.line1 ?? undefined,
      city: order.shippingAddress?.city ?? undefined,
      province: order.shippingAddress?.province ?? undefined,
      postalCode: order.shippingAddress?.postalCode ?? undefined,
      country: order.shippingAddress?.country ?? undefined,
    },
  });
  return { ...rendered, text: undefined, replyTo: undefined };
}

async function processJob(job: EmailOutboxDocument) {
  const kind = job.kind as EmailOutboxKind;
  let result: SendMailResult;
  try {
    const rendered = await renderJob(job);
    result = await sendMail({
      to: job.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      replyTo: rendered.replyTo,
      logKey: KIND_LABEL[kind],
    });
  } catch (error) {
    result = {
      sent: false,
      reason: "RENDER_ERROR",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const now = new Date();
  if (result.sent) {
    await EmailOutboxModel.updateOne(
      { _id: job._id },
      {
        $set: {
          status: EmailOutboxStatus.SENT,
          sentAt: now,
          messageId: result.messageId,
        },
        $unset: { lockedAt: 1, lastError: 1 },
      }
    );
    await OrderModel.updateOne(
      { _id: job.orderId },
      {
        $push: {
          events: {
            type:
              kind === EmailOutboxKind.ORDER_OWNER_NOTIFICATION
                ? "owner_notification_sent"
                : "confirmation_email_sent",
            message: `${KIND_LABEL[kind]} sent to ${job.to}`,
            createdAt: now,
          },
        },
      }
    );
    return true;
  }

  const attempts = job.attempts ?? 1;
  const exhausted = attempts >= (job.maxAttempts ?? 6);
  const delay =
    RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
  const nextAttemptAt = new Date(now.getTime() + delay);
  const errorText = (result.error || result.reason || "Unknown error").slice(0, 500);

  await EmailOutboxModel.updateOne(
    { _id: job._id },
    {
      $set: {
        status: exhausted ? EmailOutboxStatus.DEAD : EmailOutboxStatus.FAILED,
        nextAttemptAt,
        lastError: errorText,
      },
      $unset: { lockedAt: 1 },
    }
  );
  await OrderModel.updateOne(
    { _id: job.orderId },
    {
      $push: {
        events: {
          type:
            kind === EmailOutboxKind.ORDER_OWNER_NOTIFICATION
              ? "owner_notification_failed"
              : "confirmation_email_failed",
          message: exhausted
            ? `${KIND_LABEL[kind]} failed after ${attempts} attempts: ${errorText}`
            : `${KIND_LABEL[kind]} attempt ${attempts} failed (${errorText}); retry scheduled`,
          createdAt: now,
        },
      },
    }
  );
  logger.warn("Email outbox delivery failed", {
    jobId: String(job._id),
    kind,
    attempts,
    exhausted,
    error: errorText,
  });
  return false;
}

let running = false;
let rerunRequested = false;
let pollTimer: NodeJS.Timeout | null = null;
let workerStarted = false;

/** Process due outbox jobs. Exported for tests and manual triggers. */
export async function processDueEmails(limit = 25): Promise<number> {
  if (running) {
    rerunRequested = true;
    return 0;
  }
  running = true;
  let processed = 0;
  try {
    do {
      rerunRequested = false;
      while (processed < limit) {
        const job = await claimNextDueJob();
        if (!job) break;
        await processJob(job);
        processed += 1;
      }
    } while (rerunRequested && processed < limit);
  } finally {
    running = false;
  }
  return processed;
}

function kickOutbox() {
  if (!workerStarted) return;
  setImmediate(() => {
    processDueEmails().catch((error) =>
      logger.error("Email outbox run failed", { error })
    );
  });
}

/**
 * autoIndex is off outside development, so build the unique indexes that
 * dedupe notifications and Stripe events explicitly. Idempotent.
 */
export async function ensureNotificationIndexes() {
  await Promise.all([
    EmailOutboxModel.createIndexes(),
    PaymentModel.createIndexes(),
  ]);
}

export function startEmailOutboxWorker() {
  if (workerStarted) return;
  workerStarted = true;
  const tick = () => {
    processDueEmails().catch((error) =>
      logger.error("Email outbox run failed", { error })
    );
  };
  pollTimer = setInterval(tick, env.EMAIL_OUTBOX_POLL_MS);
  pollTimer.unref?.();
  tick();
  logger.info("Email outbox worker started", {
    pollMs: env.EMAIL_OUTBOX_POLL_MS,
  });
}

export function stopEmailOutboxWorker() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  workerStarted = false;
}

function mapJob(job: {
  _id: unknown;
  kind: string;
  to: string;
  status: string;
  trigger?: string | null;
  attempts?: number | null;
  maxAttempts?: number | null;
  nextAttemptAt?: Date | null;
  lastError?: string | null;
  sentAt?: Date | null;
  createdAt?: Date | null;
}) {
  return {
    id: String(job._id),
    kind: job.kind,
    to: job.to,
    status: job.status,
    trigger: job.trigger ?? "automatic",
    attempts: job.attempts ?? 0,
    maxAttempts: job.maxAttempts ?? 6,
    nextAttemptAt: job.nextAttemptAt ?? null,
    lastError: job.lastError ?? null,
    sentAt: job.sentAt ?? null,
    createdAt: job.createdAt ?? null,
  };
}

export async function listOrderNotifications(orderId: string) {
  const jobs = await EmailOutboxModel.find({ orderId })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  return jobs.map((job) => mapJob(job));
}
