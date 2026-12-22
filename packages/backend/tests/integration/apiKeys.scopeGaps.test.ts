import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestApp } from "../helpers/testApp";

/**
 * What a leaked API key must not reach, whatever its scopes. The real auth
 * middleware runs here: only the database and the services are stubbed.
 *
 *  - Personal billing: no scope covers it, yet a `read:secrets` CI key could
 *    open a Stripe portal or checkout session for its owner.
 *  - Creating API keys: an `admin:api-keys` key could mint a key with more
 *    scopes than itself, no expiry and no IP restriction, which also survived
 *    the parent's revocation.
 *  - The personal security dashboard (alerts, access log with IPs).
 */

const m = vi.hoisted(() => ({
  apiKeyFindFirst: vi.fn(),
  insert: vi.fn(),
  createPortalSession: vi.fn(),
  createCheckoutSession: vi.fn(),
  getUserSubscription: vi.fn(),
  getSecurityOverview: vi.fn(),
  getSecurityAlertsForUser: vi.fn(),
  getAccessLog: vi.fn(),
}));

const user = {
  id: "11111111-1111-4111-8111-111111111111",
  forgeType: "github",
  forgeUserId: "42",
  username: "alice",
  email: "alice@example.com",
  avatarUrl: null,
  plan: "free",
  billingStatus: "active",
  stripeCustomerId: "cus_alice",
  encryptedAccessToken: "x",
  accessTokenIv: "x",
  accessTokenAuthTag: "x",
  tokenEncryptionVersion: 1,
  createdAt: new Date(),
};

vi.mock("../../src/db", async () => ({
  ...(await vi.importActual<typeof import("../../src/db/schema")>("../../src/db/schema")),
  db: {
    query: {
      users: { findFirst: vi.fn(async () => user) },
      apiKeys: { findFirst: m.apiKeyFindFirst, findMany: vi.fn(async () => []) },
    },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: m.insert,
  },
}));
vi.mock("../../src/utils/tokenEncryption", () => ({
  decryptAccessToken: vi.fn(async () => "gho_token"),
}));
vi.mock("../../src/services", () => ({
  isStripeEnabled: () => true,
  getAvailablePrices: async () => ({
    team: { monthly: { id: "price_team" }, yearly: null },
    business: { monthly: null, yearly: null },
  }),
  createPortalSession: m.createPortalSession,
  createCheckoutSession: m.createCheckoutSession,
  getUserSubscription: m.getUserSubscription,
  getUserUsageResponse: vi.fn(),
  logActivity: vi.fn(),
  extractRequestInfo: () => ({}),
  detectPlatform: () => "api",
}));
vi.mock("../../src/services/security.service", () => ({
  getSecurityOverview: m.getSecurityOverview,
  getSecurityAlertsForUser: m.getSecurityAlertsForUser,
  getAccessLog: m.getAccessLog,
}));
vi.mock("../../src/services/exposure.service", () => ({}));
vi.mock("../../src/services/trial.service", () => ({}));

import { billingRoutes } from "../../src/api/v1/routes/billing.routes";
import { apiKeysRoutes } from "../../src/api/v1/routes/api-keys.routes";
import { usersRoutes } from "../../src/api/v1/routes/users.routes";
import { API_KEY_SCOPES } from "../../src/utils/apiKeys";
import { generateKeywayToken } from "../../src/utils/jwt";

const API_KEY = `kw_live_${"a".repeat(40)}`;
const APP = "https://app.keyway.sh/settings";

const refusedRoutes = [
  { method: "GET", url: "/v1/billing/subscription" },
  { method: "POST", url: "/v1/billing/manage", payload: { returnUrl: APP } },
  {
    method: "POST",
    url: "/v1/billing/create-checkout-session",
    payload: { priceId: "price_team", successUrl: APP, cancelUrl: APP },
  },
  {
    method: "POST",
    url: "/v1/api-keys",
    payload: { name: "child", environment: "live", scopes: [...API_KEY_SCOPES] },
  },
  { method: "GET", url: "/v1/users/me/security/overview" },
  { method: "GET", url: "/v1/users/me/security/alerts" },
  { method: "GET", url: "/v1/users/me/security/access-log" },
] as const;

describe("routes closed to API keys", () => {
  let app: FastifyInstance;

  const useKeyWithScopes = (scopes: string[]) =>
    m.apiKeyFindFirst.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      name: "ci",
      environment: "live",
      scopes,
      expiresAt: null,
      allowedIps: null,
      usageCount: 0,
      user,
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    m.insert.mockImplementation(() => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => [{ id: "new-key", createdAt: new Date(), ...v }],
      }),
    }));
    m.createPortalSession.mockResolvedValue("https://billing.stripe.com/x");
    m.createCheckoutSession.mockResolvedValue("https://checkout.stripe.com/x");
    m.getUserSubscription.mockResolvedValue(null);
    m.getSecurityOverview.mockResolvedValue({});
    m.getSecurityAlertsForUser.mockResolvedValue([]);
    m.getAccessLog.mockResolvedValue({ events: [], total: 0 });

    app = await createTestApp();
    await app.register(billingRoutes, { prefix: "/v1/billing" });
    await app.register(apiKeysRoutes, { prefix: "/v1/api-keys" });
    await app.register(usersRoutes, { prefix: "/v1/users" });
    await app.ready();
  });
  afterEach(() => app.close());

  describe.each(refusedRoutes)("$method $url", (route) => {
    it.each([
      ["read-only", ["read:secrets"]],
      ["all-scopes", [...API_KEY_SCOPES]],
    ])("refuses a %s API key without side effects", async (_label, scopes) => {
      useKeyWithScopes(scopes);
      const res = await app.inject({
        ...route,
        headers: { authorization: `Bearer ${API_KEY}` },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().detail).toMatch(/^API keys cannot /);
      expect(m.insert).not.toHaveBeenCalled();
      expect(m.createPortalSession).not.toHaveBeenCalled();
      expect(m.createCheckoutSession).not.toHaveBeenCalled();
    });

    it("still works for a signed-in user", async () => {
      const token = generateKeywayToken({
        userId: user.id,
        forgeType: "github",
        forgeUserId: user.forgeUserId,
        username: user.username,
      } as Parameters<typeof generateKeywayToken>[0]);
      const res = await app.inject({ ...route, headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(200);
    });
  });

  it("lets an admin:api-keys key keep listing keys", async () => {
    useKeyWithScopes(["admin:api-keys"]);
    const res = await app.inject({
      method: "GET",
      url: "/v1/api-keys",
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(res.statusCode).toBe(200);
  });
});
