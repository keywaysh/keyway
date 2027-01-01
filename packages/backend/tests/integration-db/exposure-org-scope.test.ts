import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import postgres from "postgres";
import { randomUUID } from "crypto";
import { createUser, createVault, cleanTables, TEST_DB_URL } from "./helpers";

vi.mock("../../src/utils/sharedLogger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { db } from "../../src/db";
import { organizations, secretAccesses, vaults } from "../../src/db/schema";
import { eq } from "drizzle-orm";
import { getExposureForOrg, getExposureForUser } from "../../src/services/exposure.service";

/**
 * Regression: the exposure report selected access records by the organization's
 * current login (`repo_full_name LIKE '<login>/%'`). Once a GitHub organization or
 * user was renamed, whoever registered the old login in Keyway read the first
 * account's records. Records must be scoped to the vaults of the Keyway
 * organization itself.
 */

const cleanupSql = postgres(TEST_DB_URL, { max: 1 });

beforeEach(async () => {
  await cleanTables(cleanupSql);
  await cleanupSql`TRUNCATE TABLE organizations CASCADE`;
});

afterAll(async () => {
  await cleanupSql.end();
});

async function createOrg(login: string, forgeOrgId: string) {
  const [org] = await db
    .insert(organizations)
    .values({ forgeType: "github", forgeOrgId, login })
    .returning();
  return org;
}

async function recordAccess(
  user: { id: string; username: string },
  vault: { id: string; repoFullName: string },
  secretKey: string,
  repoFullName = vault.repoFullName
) {
  await db.insert(secretAccesses).values({
    userId: user.id,
    username: user.username,
    secretKey,
    vaultId: vault.id,
    repoFullName,
    environment: "production",
    githubRole: "write",
    platform: "cli",
  });
}

/**
 * acme (GitHub org #5001) renamed itself to acme-labs on GitHub; its vault and the
 * access records still carry the old name. Someone else then created a new
 * GitHub org called acme (#6002) and connected it to Keyway.
 */
async function renamedOrgScenario() {
  const alice = await createUser(db, { username: `alice-${randomUUID().slice(0, 6)}` });
  const bob = await createUser(db, { username: `bob-${randomUUID().slice(0, 6)}` });
  const mallory = await createUser(db, { username: `mallory-${randomUUID().slice(0, 6)}` });

  const original = await createOrg("acme-labs", "5001");
  const squatter = await createOrg("acme", "6002");

  const victimVault = await createVault(db, alice.id, {
    repoFullName: "acme/payments",
    forgeRepoId: "9001",
    orgId: original.id,
  });
  const squatterVault = await createVault(db, mallory.id, {
    repoFullName: "acme/decoy",
    forgeRepoId: "9002",
    orgId: squatter.id,
  });

  await recordAccess(bob, victimVault, "STRIPE_SECRET_KEY");
  await recordAccess(mallory, squatterVault, "DECOY");

  return { alice, bob, mallory, original, squatter, victimVault, squatterVault };
}

describe("Exposure report is scoped to the organization, not its login (real DB)", () => {
  it("does not show another organization's records to whoever took over its old login", async () => {
    const { bob, mallory, squatter } = await renamedOrgScenario();

    const report = await getExposureForOrg(squatter.id);

    expect(report.users.map((u) => u.user.username)).toEqual([mallory.username]);
    expect(report.summary).toEqual({ users: 1, secrets: 0, accesses: 1 });
    expect(await getExposureForUser(bob.username, squatter.id)).toBeNull();
  });

  it("keeps showing the renamed organization its own records", async () => {
    const { bob, original, victimVault } = await renamedOrgScenario();

    const report = await getExposureForOrg(original.id);
    expect(report.users.map((u) => u.user.username)).toEqual([bob.username]);

    const userReport = await getExposureForUser(bob.username, original.id);
    expect(userReport?.vaults).toHaveLength(1);
    expect(userReport?.vaults[0].vaultId).toBe(victimVault.id);
    expect(userReport?.vaults[0].secrets.map((s) => s.key)).toEqual(["STRIPE_SECRET_KEY"]);
  });

  it("ignores a vaultId filter that points at another organization's vault", async () => {
    const { squatter, victimVault } = await renamedOrgScenario();

    const report = await getExposureForOrg(squatter.id, { vaultId: victimVault.id });

    expect(report.users).toEqual([]);
    expect(report.summary.users).toBe(0);
  });

  it("counts a renamed vault once, under its current name", async () => {
    // One record from before the org rename, one from after: same vault, two names.
    const { bob, original, victimVault } = await renamedOrgScenario();
    await db
      .update(vaults)
      .set({ repoFullName: "acme-labs/payments" })
      .where(eq(vaults.id, victimVault.id));
    await recordAccess(bob, victimVault, "DATABASE_URL", "acme-labs/payments");

    const userReport = await getExposureForUser(bob.username, original.id);

    expect(userReport?.summary.totalVaultsAccessed).toBe(1);
    expect(userReport?.vaults).toHaveLength(1);
    expect(userReport?.vaults[0].repoFullName).toBe("acme-labs/payments");
    expect(userReport?.vaults[0].secrets.map((s) => s.key).sort()).toEqual([
      "DATABASE_URL",
      "STRIPE_SECRET_KEY",
    ]);
  });

  it("does not show a renamed personal account's records to an org that took its old login", async () => {
    // carol renamed her GitHub account; someone created an org with her old login.
    const carol = await createUser(db, { username: `carol-${randomUUID().slice(0, 6)}` });
    const squatter = await createOrg("carol-old", "7003");
    const personalVault = await createVault(db, carol.id, {
      repoFullName: "carol-old/dotfiles",
      forgeRepoId: "9003",
      orgId: null,
    });
    await recordAccess(carol, personalVault, "GITHUB_TOKEN");

    const report = await getExposureForOrg(squatter.id);

    expect(report.users).toEqual([]);
    expect(await getExposureForUser(carol.username, squatter.id)).toBeNull();
  });
});
