import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import { env } from "../config/env";
import { logger } from "../utils/logger";

let smtpTransporter: Transporter | null = null;

function getSmtpTransporter(): Transporter {
  if (smtpTransporter) return smtpTransporter;

  smtpTransporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT ?? 587,
    secure: env.SMTP_SECURE ?? false,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
  });

  return smtpTransporter;
}

export type SendMailResult = {
  sent: boolean;
  reason?: string;
  messageId?: string;
  error?: string;
};

export async function sendMail(input: {
  to: string;
  subject: string;
  html: string;
  logKey: string;
  replyTo?: string;
  text?: string;
}): Promise<SendMailResult> {
  if (!env.integrations.emailConfigured || !env.EMAIL_FROM) {
    logger.warn(`${input.logKey} skipped — email provider not configured`, {
      to: input.to,
    });
    return { sent: false, reason: "EMAIL_NOT_CONFIGURED" };
  }

  try {
    if (env.integrations.smtpConfigured) {
      const info = await getSmtpTransporter().sendMail({
        from: env.EMAIL_FROM,
        to: input.to,
        replyTo: input.replyTo,
        subject: input.subject,
        html: input.html,
        text: input.text,
      });
      logger.info(`${input.logKey} sent via SMTP`, {
        to: input.to,
        messageId: info.messageId,
      });
      return { sent: true, messageId: info.messageId };
    }

    // Fallback: Resend HTTP API when EMAIL_PROVIDER_KEY is set
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.EMAIL_PROVIDER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: input.to.split(",").map((value) => value.trim()).filter(Boolean),
        reply_to: input.replyTo,
        subject: input.subject,
        html: input.html,
        text: input.text,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      logger.error(`${input.logKey} failed`, {
        status: response.status,
        body,
        to: input.to,
      });
      return {
        sent: false,
        reason: "EMAIL_PROVIDER_ERROR",
        error: `HTTP ${response.status}`,
      };
    }

    const json = (await response.json().catch(() => null)) as {
      id?: string;
    } | null;
    logger.info(`${input.logKey} sent via Resend`, { to: input.to });
    return { sent: true, messageId: json?.id };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`${input.logKey} failed`, { to: input.to, error: message });
    return { sent: false, reason: "EMAIL_PROVIDER_ERROR", error: message };
  }
}
