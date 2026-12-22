import { Router } from "express";
import {
  newsletterRateLimiter,
  subscribeNewsletterHandler,
} from "../controllers/newsletter.controller";
import { asyncHandler } from "../utils/async-handler";

export const newsletterRouter = Router();

newsletterRouter.post(
  "/",
  newsletterRateLimiter,
  asyncHandler(subscribeNewsletterHandler)
);
