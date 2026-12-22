import type { Request, Response } from "express";
import Stripe from "stripe";
import { env } from "../config/env";
import {
  markOrderPaidFromStripe,
  markOrderPaymentFailed,
  cancelPendingCheckoutOrder,
  recordPaymentAttemptFailed,
} from "../services/checkout.service";
import { OrderModel } from "../models/order.model";
import { logger } from "../utils/logger";
import { AppError } from "../utils/app-error";

function capitalise(value: string) {
  return value
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Human label for the payment method, e.g. "Card (Visa)". Only the brand and
 * method type are read — never card numbers, expiry or CVC.
 */
async function describePaymentMethod(
  stripe: Stripe,
  paymentIntentId: string | undefined
) {
  if (!paymentIntentId) return "Stripe Checkout";
  try {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ["latest_charge"],
    });
    const charge =
      intent.latest_charge && typeof intent.latest_charge === "object"
        ? intent.latest_charge
        : null;
    const details = charge?.payment_method_details;
    if (details?.type === "card" && details.card) {
      const brand = details.card.brand ? capitalise(details.card.brand) : "Card";
      const wallet = details.card.wallet?.type
        ? ` via ${capitalise(details.card.wallet.type)}`
        : "";
      return `Card (${brand}${wallet})`;
    }
    if (details?.type) return capitalise(details.type);
  } catch (error) {
    logger.warn("Could not load Stripe payment method details", {
      paymentIntentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return "Stripe Checkout";
}

async function resolveOrderId(session: Stripe.Checkout.Session) {
  return (
    session.metadata?.orderId ??
    (
      await OrderModel.findOne({ stripeCheckoutSessionId: session.id }).select(
        "_id"
      )
    )?._id?.toString()
  );
}

function paymentIntentIdOf(session: Stripe.Checkout.Session) {
  return typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent?.id;
}

async function handleSessionPaid(
  stripe: Stripe,
  event: Stripe.Event,
  session: Stripe.Checkout.Session
) {
  const orderId = await resolveOrderId(session);
  if (!orderId) {
    logger.warn("Stripe session paid without order mapping", {
      sessionId: session.id,
    });
    return;
  }
  const paymentIntentId = paymentIntentIdOf(session);
  await markOrderPaidFromStripe({
    orderId,
    stripeEventId: event.id,
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId: paymentIntentId,
    facts: {
      amountTotalCents: session.amount_total,
      currency: session.currency,
      paymentMethodLabel: await describePaymentMethod(stripe, paymentIntentId),
    },
  });
}

export async function stripeWebhookHandler(req: Request, res: Response) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
    throw new AppError(
      503,
      "STRIPE_NOT_CONFIGURED",
      "Stripe webhook secret is not configured"
    );
  }

  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    maxNetworkRetries: 1,
    timeout: 10_000,
  });
  const signature = req.headers["stripe-signature"];
  if (!signature || typeof signature !== "string") {
    throw new AppError(400, "MISSING_SIGNATURE", "Missing Stripe signature");
  }

  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody)) {
    throw new AppError(
      400,
      "INVALID_BODY",
      "Stripe webhook requires raw body"
    );
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    logger.error("Stripe signature verification failed", { error });
    throw new AppError(400, "INVALID_SIGNATURE", "Invalid Stripe signature");
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.payment_status === "paid") {
        await handleSessionPaid(stripe, event, session);
      } else {
        // Delayed methods: wait for async_payment_succeeded / _failed.
        const orderId = await resolveOrderId(session);
        if (orderId) {
          await recordPaymentAttemptFailed({
            orderId,
            message: `Checkout completed with payment status "${session.payment_status}" — awaiting confirmation`,
          });
        }
      }
      break;
    }
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object as Stripe.Checkout.Session;
      await handleSessionPaid(stripe, event, session);
      break;
    }
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const orderId = await resolveOrderId(session);
      if (orderId) {
        await markOrderPaymentFailed({
          orderId,
          stripeEventId: event.id,
          stripeCheckoutSessionId: session.id,
          reason: "Stripe reported the payment failed",
        });
      }
      break;
    }
    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      const orderNumber = session.metadata?.orderNumber;
      if (orderNumber) {
        await cancelPendingCheckoutOrder(orderNumber);
      }
      break;
    }
    case "payment_intent.payment_failed": {
      const intent = event.data.object as Stripe.PaymentIntent;
      const orderId = intent.metadata?.orderId;
      if (orderId) {
        await recordPaymentAttemptFailed({
          orderId,
          message: `Payment attempt declined: ${
            intent.last_payment_error?.message ?? "unknown reason"
          }`,
        });
      }
      break;
    }
    default:
      break;
  }

  res.json({ received: true });
}
