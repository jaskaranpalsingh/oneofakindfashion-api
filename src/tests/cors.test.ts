import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { isAllowedWebOrigin } from "../config/env";

describe("CORS on /api/v1/auth/login", () => {
  const app = createApp();

  it.each(["https://oneofakindfashion.ca", "https://www.oneofakindfashion.ca"])(
    "allows the production storefront origin %s",
    async (origin) => {
      const response = await request(app)
        .options("/api/v1/auth/login")
        .set("Origin", origin)
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "content-type");

      expect(response.status).toBe(204);
      expect(response.headers["access-control-allow-origin"]).toBe(origin);
      expect(response.headers["access-control-allow-credentials"]).toBe("true");
    }
  );

  it("rejects unknown origins", async () => {
    const origin = "https://evil.example";
    const response = await request(app)
      .options("/api/v1/auth/login")
      .set("Origin", origin)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type");

    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    expect(isAllowedWebOrigin(origin)).toBe(false);
    expect(isAllowedWebOrigin("http://oneofakindfashion.ca")).toBe(false);
  });
});
