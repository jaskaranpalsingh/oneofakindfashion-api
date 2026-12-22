import { Schema, model, type HydratedDocument, type InferSchemaType } from "mongoose";

export const EmailOutboxKind = {
  ORDER_OWNER_NOTIFICATION: "order_owner_notification",
  ORDER_CUSTOMER_CONFIRMATION: "order_customer_confirmation",
} as const;
export type EmailOutboxKind =
  (typeof EmailOutboxKind)[keyof typeof EmailOutboxKind];

export const EmailOutboxStatus = {
  PENDING: "pending",
  SENDING: "sending",
  SENT: "sent",
  FAILED: "failed",
  /** Gave up after max attempts — admin can resend manually. */
  DEAD: "dead",
} as const;
export type EmailOutboxStatus =
  (typeof EmailOutboxStatus)[keyof typeof EmailOutboxStatus];

/**
 * Persistent outbox: emails are rendered from MongoDB at send time, retried
 * with backoff, and deduplicated via a unique dedupeKey per order + kind.
 */
const emailOutboxSchema = new Schema(
  {
    kind: {
      type: String,
      enum: Object.values(EmailOutboxKind),
      required: true,
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    dedupeKey: { type: String, required: true, unique: true },
    to: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(EmailOutboxStatus),
      default: EmailOutboxStatus.PENDING,
      index: true,
    },
    trigger: {
      type: String,
      enum: ["automatic", "manual_resend"],
      default: "automatic",
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 6 },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    lockedAt: Date,
    lastError: String,
    messageId: String,
    sentAt: Date,
    requestedByUserId: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

emailOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
emailOutboxSchema.index({ orderId: 1, createdAt: -1 });

export type EmailOutboxDocument = HydratedDocument<
  InferSchemaType<typeof emailOutboxSchema>
>;
export const EmailOutboxModel = model("EmailOutbox", emailOutboxSchema);
