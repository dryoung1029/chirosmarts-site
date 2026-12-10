/**
 * Signed-in student: change the legal name printed on future certificates.
 * First and last are both required, same as intake. Logged as
 * `legal_name_changed`; certificates already issued are snapshots and keep
 * the old name (admins are emailed to reissue if appropriate). See
 * @/lib/legal-name. Blocked while an admin is impersonating (middleware).
 */
import type { APIRoute } from "astro";
import { z } from "zod";
import { getDb } from "@/db/client";
import { legalNameFields, updateLegalName } from "@/lib/legal-name";

const body = z.object(legalNameFields);

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const user = locals.user;
  if (!user) return redirect("/login", 303);
  const form = await request.formData();

  // Optional return trip (e.g. back to the course page, which issues a
  // certificate that was waiting on the name). Internal paths only.
  const nextRaw = String(form.get("next") ?? "");
  const next = /^\/learn\/[A-Za-z0-9_-]+\/?$/.test(nextRaw) ? nextRaw : "";
  const back = (q: string) =>
    redirect(`/dashboard?${q}${next ? `&next=${encodeURIComponent(next)}` : ""}#legal-name`, 303);

  const parsed = body.safeParse({
    legalFirstName: form.get("legalFirstName") ?? "",
    legalLastName: form.get("legalLastName") ?? "",
  });
  if (!parsed.success) {
    return back(`name_error=${encodeURIComponent(parsed.error.issues[0]?.message ?? "Please check your name.")}`);
  }

  const env = locals.runtime.env;
  await updateLegalName(env, getDb(env), user.id, parsed.data.legalFirstName, parsed.data.legalLastName, {
    by: "self",
  });
  if (next) return redirect(next, 303);
  return back("name_saved=1");
};
