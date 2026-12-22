import type { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { ZodError } from "zod";
import {
  newsletterSubscribeSchema,
  subscribeToNewsletter,
} from "../services/newsletter.service";
import { sendSuccess } from "../utils/api-response";
import { AppError } from "../utils/app-error";

export const newsletterRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "RATE_LIMITED",
      message: "Too many subscription attempts. Please try again later.",
    },
  },
});

export async function subscribeNewsletterHandler(req: Request, res: Response) {
  try {
    const body = newsletterSubscribeSchema.parse(req.body ?? {});
    const result = await subscribeToNewsletter(body);
    return sendSuccess(res, result, 200);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        error.issues[0]?.message ?? "Invalid newsletter request"
      );
    }
    throw error;
  }
}
