import { createApp } from "./app";
import { connectDatabase } from "./config/db";
import { env } from "./config/env";
import {
  ensureNotificationIndexes,
  startEmailOutboxWorker,
  stopEmailOutboxWorker,
} from "./services/email-outbox.service";
import { logger } from "./utils/logger";

async function bootstrap() {
  await connectDatabase();
  try {
    await ensureNotificationIndexes();
  } catch (error) {
    logger.error("Failed to ensure notification indexes", { error });
  }

  const app = createApp();
  const server = app.listen(env.API_PORT, () => {
    logger.info("API server listening", {
      port: env.API_PORT,
      baseUrl: env.API_BASE_URL,
      webOrigin: env.WEB_ORIGIN,
    });

    if (!env.integrations.stripeConfigured) {
      logger.warn(
        "Stripe is not configured — development checkout will mark orders paid without card payment"
      );
    }
    if (!env.integrations.emailConfigured) {
      logger.warn("Email provider is not configured — emails will be logged only");
    }
    if (!env.integrations.cloudinaryConfigured) {
      logger.warn(
        "Cloudinary is not configured — using local /uploads storage for product images"
      );
    }

    startEmailOutboxWorker();
  });

  const shutdown = async (signal: string) => {
    logger.info("Shutting down API", { signal });
    stopEmailOutboxWorker();
    server.close(async () => {
      const { disconnectDatabase } = await import("./config/db.js");
      await disconnectDatabase();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

bootstrap().catch((error) => {
  logger.error("Failed to start API", { error });
  process.exit(1);
});
