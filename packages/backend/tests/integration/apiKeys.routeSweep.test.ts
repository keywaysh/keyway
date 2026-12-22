import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { FastifyInstance, RouteOptions } from "fastify";
import { createTestApp } from "../helpers/testApp";

/**
 * Every authenticated /v1 route, called with an API key through the real router
 * and the real auth middleware. A new route that forgets its API-key guard
 * (requireApiKeyScope or rejectApiKeyAuth) fails here: add the guard, or list
 * the route below if any key may really use it.
 */

const m = vi.hoisted(() => ({ scopes: [] as string[] }));

const user = {
  id: "11111111-1111-4111-8111-111111111111",
  forgeType: "github",
  forgeUserId: "42",
  username: "alice",
  email: "alice@example.com",
  avatarUrl: null,
  plan: "free",
  createdAt: new Date(),
};

vi.mock("../../src/db", async () => ({
  ...(await vi.importActual<typeof import("../../src/db/schema")>("../../src/db/schema")),
  db: {
    query: {
      users: { findFirst: async () => user },
      apiKeys: {
        findFirst: async () => ({
          id: "22222222-2222-4222-8222-222222222222",
          name: "ci",
          environment: "live",
          scopes: m.scopes,
          expiresAt: null,
          allowedIps: null,
          usageCount: 0,
          user,
        }),
      },
    },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
}));
vi.mock("../../src/utils/tokenEncryption", () => ({
  decryptAccessToken: async () => "gho_token",
}));

import { apiV1Routes } from "../../src/api/v1";
import { API_KEY_SCOPES } from "../../src/utils/apiKeys";

/** Any valid key may call these, whatever its scopes. */
const OPEN_TO_ANY_KEY = [
  "GET /v1/github/repo-ids", // CLI: App install deep link
  "GET /v1/users/me",
  "GET /v1/users/me/usage",
  "POST /v1/auth/token/validate", // whoami for the key's owner
  "POST /v1/github/check-installation", // CLI: read-only despite the POST
];

/** No recognized auth preHandler. A route showing up here is public, or hides its auth from this test. */
const PUBLIC_ROUTES = [
  "GET /v1/auth/callback",
  "GET /v1/auth/device/verify",
  "GET /v1/auth/github/start",
  "GET /v1/billing/prices",
  "GET /v1/health",
  "GET /v1/integrations",
  "GET /v1/integrations/:provider/callback",
  "POST /v1/auth/device/poll",
  "POST /v1/auth/device/start",
  "POST /v1/auth/device/verify",
  "POST /v1/auth/logout",
  "POST /v1/billing/webhook",
  "POST /v1/github/webhook",
];

/** Signed-in users only: refused even to a key holding every scope. */
const CLOSED_TO_ALL_KEYS = [
  "GET /v1/activity",
  "GET /v1/billing/subscription",
  "GET /v1/github/available-orgs",
  "GET /v1/github/installations",
  "GET /v1/users/me/exposure",
  "GET /v1/users/me/exposure/:username",
  "GET /v1/users/me/security/access-log",
  "GET /v1/users/me/security/alerts",
  "GET /v1/users/me/security/overview",
  "GET /v1/vaults/:owner/:repo/security/alerts",
  "POST /v1/api-keys",
  "POST /v1/billing/create-checkout-session",
  "POST /v1/billing/manage",
];

describe("API key access to every authenticated route", () => {
  let app: FastifyInstance;
  const routes: { method: string; url: string }[] = [];
  const withoutAuth: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    app.addHook("onRoute", (route: RouteOptions) => {
      // By name, so wrappers of authenticateGitHub (authenticateAuthorizeRequest) count too
      const handlers = [route.preHandler].flat() as (((...args: never[]) => unknown) | undefined)[];
      const authenticated = handlers.some((handler) => handler?.name.startsWith("authenticate"));
      for (const method of [route.method].flat()) {
        if (method === "HEAD") continue;
        if (authenticated) routes.push({ method, url: route.url });
        else withoutAuth.push(`${method} ${route.url}`);
      }
    });
    await app.register(apiV1Routes, { prefix: "/v1" });
    await app.ready();
  });
  afterAll(() => app.close());

  /** Routes whose guard let the key through (anything but the guard's own 403). */
  async function reachableWith(scopes: string[], candidates: typeof routes) {
    m.scopes = scopes;
    const reached: string[] = [];
    for (const { method, url } of candidates) {
      const res = await app.inject({
        method: method as "GET",
        url: url.replace(/:[A-Za-z]+/g, "acme"),
        headers: { authorization: `Bearer kw_live_${"a".repeat(40)}` },
        ...(method === "GET" ? {} : { payload: {} }),
      });
      const refused = res.statusCode === 403 && /^API keys? /.test(res.json().detail);
      if (!refused) reached.push(`${method} ${url}`);
    }
    return reached.sort();
  }

  it("finds the routes", () => {
    expect(routes.length).toBeGreaterThan(50);
    expect(routes).toContainEqual({ method: "GET", url: "/v1/integrations/:provider/authorize" });
  });

  it("knows every route that has no recognized authentication", () => {
    expect(withoutAuth.sort()).toEqual(PUBLIC_ROUTES);
  });

  it("refuses a key without the route's scope", async () => {
    expect(await reachableWith([], routes)).toEqual(OPEN_TO_ANY_KEY);
  });

  it("refuses session-only routes even to a key with every scope", async () => {
    const closed = routes.filter((r) => CLOSED_TO_ALL_KEYS.includes(`${r.method} ${r.url}`));
    expect(closed).toHaveLength(CLOSED_TO_ALL_KEYS.length);
    expect(await reachableWith([...API_KEY_SCOPES], closed)).toEqual([]);
  });

  it("never lets a read:secrets key through a mutating route", async () => {
    const mutating = routes.filter((r) => r.method !== "GET");
    expect(await reachableWith(["read:secrets"], mutating)).toEqual(
      OPEN_TO_ANY_KEY.filter((r) => !r.startsWith("GET "))
    );
  });
});
