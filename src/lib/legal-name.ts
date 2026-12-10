/**
 * The legal name printed on certificates. Collected as a REQUIRED first and
 * last name (a single free-text box let people enter only a first name, and
 * the certificate printed exactly that), stored combined in
 * `users.legal_name`, which is what certificates snapshot at issuance.
 *
 * Deliberately no new columns: `users` is read with bare select() in the
 * session path, so a column added before its migration would break sign-in.
 *
 * Changing the name never touches an issued certificate (they're snapshots,
 * compliance req 4). A corrected certificate is an admin Reissue, which
 * re-reads the current name. When a student with certificates changes their
 * own name, admins are emailed so they can decide whether to reissue.
 */
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { schema } from "@/db/client";
import { logEvent } from "@/lib/events";
import { nowIso } from "@/lib/time";
import { notifyAdmins } from "@/lib/email/admin-notify";
import { escapeHtml } from "@/lib/html";

const part = (label: string) =>
  z
    .string()
    .transform((s) => s.replace(/\s+/g, " ").trim())
    .pipe(
      z
        .string()
        .min(1, `Please enter your legal ${label}.`)
        .max(80, `Your legal ${label} is too long.`),
    );

/** Form fields `legalFirstName` + `legalLastName`, both required. */
export const legalNameFields = {
  legalFirstName: part("first name"),
  legalLastName: part("last name"),
};

export function composeLegalName(first: string, last: string): string {
  return `${first} ${last}`.replace(/\s+/g, " ").trim();
}

/**
 * Best-effort split of a stored full name, ONLY to prefill the two boxes when
 * someone edits. Last word = last name; multi-word surnames ("Van Der Berg")
 * come out wrong, and the person corrects them in the form.
 */
export function splitLegalName(full: string): { first: string; last: string } {
  const words = (full ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length <= 1) return { first: words[0] ?? "", last: "" };
  return { first: words.slice(0, -1).join(" "), last: words[words.length - 1] };
}

/** A stored legal name that's a single word, which is almost always a missing last name. */
export function looksIncomplete(full: string | null | undefined): boolean {
  const words = (full ?? "").trim().split(/\s+/).filter(Boolean);
  return words.length === 1;
}

export interface NameChange {
  by: "self" | "admin";
  adminUserId?: string | null;
  adminEmail?: string | null;
  reason?: string | null;
}

/**
 * Set a user's legal name and record it (append-only `legal_name_changed`
 * event with the old and new value). Returns whether it changed and how many
 * issued certificates still carry a name snapshot.
 */
export async function updateLegalName(
  env: CloudflareEnv,
  db: Db,
  userId: string,
  first: string,
  last: string,
  change: NameChange,
): Promise<{ changed: boolean; oldName: string; newName: string; issuedCerts: number }> {
  const newName = composeLegalName(first, last);
  const user = await db
    .select({ email: schema.users.email, legalName: schema.users.legalName })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();
  if (!user) throw new Error("User not found");
  const oldName = user.legalName ?? "";
  const certs = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.certificates)
    .where(and(eq(schema.certificates.userId, userId), eq(schema.certificates.status, "issued")))
    .get();
  const issuedCerts = certs?.n ?? 0;
  if (oldName === newName) return { changed: false, oldName, newName, issuedCerts };

  await db
    .update(schema.users)
    .set({ legalName: newName, updatedAt: nowIso() })
    .where(eq(schema.users.id, userId));
  await logEvent(db, {
    userId,
    type: "legal_name_changed",
    payload: {
      oldName,
      newName,
      by: change.by,
      adminUserId: change.adminUserId ?? null,
      adminEmail: change.adminEmail ?? null,
      reason: change.reason ?? null,
      issuedCertificatesAtChange: issuedCerts,
    },
  });

  // A student renaming themselves AFTER certification: their issued
  // certificates still show the old name. Tell the admins; reissuing is a
  // deliberate decision, never automatic.
  if (change.by === "self" && issuedCerts > 0) {
    await notifyAdmins(env, {
      subject: `Name change after certification: ${newName}`,
      lines: [
        `<strong>${escapeHtml(user.email)}</strong> changed their legal name from ` +
          `<strong>${escapeHtml(oldName || "(blank)")}</strong> to <strong>${escapeHtml(newName)}</strong>.`,
        `They have ${issuedCerts} issued certificate${issuedCerts === 1 ? "" : "s"} showing the old name. ` +
          `If the change is legitimate, open their page and press Reissue on each one.`,
      ],
      ctaPath: `/admin/students/${userId}`,
    });
  }
  return { changed: true, oldName, newName, issuedCerts };
}
