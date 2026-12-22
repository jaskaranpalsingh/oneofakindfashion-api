import type { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { ZodError } from "zod";
import {
  contactMessageSchema,
  sendContactMessage,
} from "../services/contact.service";
import { sendSuccess } from "../utils/api-response";
import { AppError } from "../utils/app-error";

export const contactRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "RATE_LIMITED",
      message: "Too many messages. Please try again in a few minutes.",
    },
  },
});

export async function submitContactHandler(req: Request, res: Response) {
  try {
    const body = contactMessageSchema.parse(req.body ?? {});
    const result = await sendContactMessage(body);
    return sendSuccess(res, result, 200);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        error.issues[0]?.message ?? "Invalid contact form"
      );
    }
    throw error;
  }
}
