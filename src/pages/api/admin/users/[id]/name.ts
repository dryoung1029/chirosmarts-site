/**
 * Admin: correct a student's legal name (access enforced in middleware).
 * Same rules as the student's own form (first + last required), plus a
 * required reason, recorded with the admin's identity in the append-only
 * `legal_name_changed` event. Issued certificates are snapshots and are NOT
 * changed. Use Reissue on each one to print the corrected name.
 */
import type { APIRoute } from "astro";
import { z } from "zod";
import { getDb } from "@/db/client";
import { legalNameFields, updateLegalName } from "@/lib/legal-name";

const body = z.object(legalNameFields);

export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const id = params.id!;
  const back = (key: "done" | "error", msg: string) =>
    redirect(`/admin/students/${id}?${key}=${encodeURIComponent(msg)}`, 303);

  const form = await request.formData();
  const reason = String(form.get("reason") ?? "").trim().slice(0, 500);
  if (!reason) return back("error", "Add a reason. Name changes are recorded in the audit trail.");
  const parsed = body.safeParse({
    legalFirstName: form.get("legalFirstName") ?? "",
    legalLastName: form.get("legalLastName") ?? "",
  });
  if (!parsed.success) return back("error", parsed.error.issues[0]?.message ?? "Please check the name.");

  try {
    const env = locals.runtime.env;
    const r = await updateLegalName(env, getDb(env), id, parsed.data.legalFirstName, parsed.data.legalLastName, {
      by: "admin",
      reason,
      adminUserId: locals.realUser?.id ?? locals.user?.id ?? null,
      adminEmail: locals.realUser?.email ?? locals.user?.email ?? null,
    });
    if (!r.changed) return back("done", `The legal name is already “${r.newName}”.`);
    return back(
      "done",
      `Legal name changed to “${r.newName}”.` +
        (r.issuedCerts > 0
          ? ` ${r.issuedCerts} issued certificate${r.issuedCerts === 1 ? " still shows" : "s still show"} the old name. Press Reissue below to correct ${r.issuedCerts === 1 ? "it" : "them"}.`
          : ""),
    );
  } catch (e) {
    return back("error", e instanceof Error ? e.message : String(e));
  }
};
