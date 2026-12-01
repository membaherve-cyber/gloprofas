/**
 * Set or reset the GLOPROFAS backoffice administrator password.
 *
 * The /api/admin/login route seeds the default administrator
 * (admin@gloprofas.org) with ADMIN_INITIAL_PASSWORD on FIRST run only —
 * once the row exists, changing the env var no longer changes the stored
 * scrypt hash. This script is the supported way to (re)set credentials on
 * an existing database.
 *
 * Usage:
 *   bun scripts/reset-admin-password.ts                     # use ADMIN_INITIAL_PASSWORD or default
 *   bun scripts/reset-admin-password.ts "MyNew#Pass2026"    # explicit password
 *   bun scripts/reset-admin-password.ts "MyNew#Pass2026" ops@gloprofas.org
 *   bun run admin:reset-password                            # via package.json
 *
 * Notes:
 *  - Reuses the exact scrypt scheme of src/lib/server/admin-auth.ts
 *    (scrypt$<salt>$<hash>, N=16384 default, 64-byte key).
 *  - Invalidates all active sessions for the account (forces re-login).
 *  - Creates the administrator if it does not exist yet.
 *  - Password is never logged; only its length is echoed.
 */
import { scryptSync, randomBytes } from "crypto";
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

const DEFAULT_ADMIN_EMAIL = "admin@gloprofas.org";
const DEFAULT_ADMIN_PASSWORD = "Gloprofas#2026";

/** Mirrors hashPassword() in src/lib/server/admin-auth.ts — keep in sync. */
function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

async function main() {
  const argPassword = process.argv[2];
  const argEmail = process.argv[3]?.trim().toLowerCase();
  const email = argEmail || DEFAULT_ADMIN_EMAIL;
  const password =
    argPassword && argPassword.length >= 8
      ? argPassword
      : process.env.ADMIN_INITIAL_PASSWORD || DEFAULT_ADMIN_PASSWORD;

  if (password.length < 8) {
    console.error("Password must be at least 8 characters. Aborting — nothing was changed.");
    process.exit(1);
  }

  const existing = await db.adminUser.findUnique({ where: { email } });
  if (existing) {
    await db.adminUser.update({
      where: { email },
      data: { passwordHash: hashPassword(password), isActive: true },
    });
    // Force re-login everywhere after a credential change.
    await db.adminSession.deleteMany({ where: { userId: existing.id } });
    await db.activityLog.create({
      data: {
        actor: email,
        action: "admin.password-reset",
        entity: "AdminUser",
        entityId: existing.id,
      },
    });
    console.log(`Password updated for ${email} (${password.length} chars). All sessions were revoked.`);
  } else {
    const created = await db.adminUser.create({
      data: {
        email,
        name: "Administrator",
        passwordHash: hashPassword(password),
        role: "super-administrator",
      },
    });
    await db.activityLog.create({
      data: {
        actor: email,
        action: "admin.created",
        entity: "AdminUser",
        entityId: created.id,
      },
    });
    console.log(`Administrator ${email} created with the supplied password (${password.length} chars).`);
  }
}

main()
  .catch((e) => {
    console.error("Failed:", e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
