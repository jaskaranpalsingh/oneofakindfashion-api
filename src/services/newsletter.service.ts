import { z } from "zod";
import { NewsletterSubscriberModel } from "../models/content.model";

export const newsletterSubscribeSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  source: z.string().trim().max(40).optional().default("checkout"),
});

export type NewsletterSubscribeInput = z.infer<typeof newsletterSubscribeSchema>;

export async function subscribeToNewsletter(input: NewsletterSubscribeInput) {
  const email = input.email.toLowerCase();
  const existing = await NewsletterSubscriberModel.findOne({ email });
  if (existing) {
    if (!existing.isActive) {
      existing.isActive = true;
      existing.source = input.source ?? existing.source ?? "checkout";
      await existing.save();
    }
    return { subscribed: true, created: false };
  }

  await NewsletterSubscriberModel.create({
    email,
    source: input.source ?? "checkout",
    isActive: true,
  });
  return { subscribed: true, created: true };
}
