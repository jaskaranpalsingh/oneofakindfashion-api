import { Router } from "express";
import {
  contactRateLimiter,
  submitContactHandler,
} from "../controllers/contact.controller";
import { asyncHandler } from "../utils/async-handler";

export const contactRouter = Router();

contactRouter.post(
  "/",
  contactRateLimiter,
  asyncHandler(submitContactHandler)
);
