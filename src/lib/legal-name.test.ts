import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { makeTestDb } from "@/test/sqlite-db";
import { composeLegalName, legalNameFields, looksIncomplete, splitLegalName, updateLegalName } from "./legal-name";

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
// SITE_URL + an admin so notifyAdmins has somewhere to "send" (dev mailer logs instead).
const env = { SITE_URL: "https://site.test", ADMIN_EMAILS: "boss@x.test" } as unknown as CloudflareEnv;
const form = z.object(legalNameFields);

describe("name rules", () => {
  it("requires BOTH first and last", () => {
    expect(form.safeParse({ legalFirstName: "Maria", legalLastName: "" }).success).toBe(false);
    expect(form.safeParse({ legalFirstName: "   ", legalLastName: "Lopez" }).success).toBe(false);
    const ok = form.safeParse({ legalFirstName: "  Maria  Elena ", legalLastName: " Lopez " });
    expect(ok.success && composeLegalName(ok.data.legalFirstName, ok.data.legalLastName)).toBe("Maria Elena Lopez");
  });
  it("names the missing part in the error", () => {
    const r = form.safeParse({ legalFirstName: "Maria", legalLastName: "" });
    expect(!r.success && r.error.issues[0].message).toBe("Please enter your legal last name.");
  });
  it("splits for prefill and spots one-word names", () => {
    expect(splitLegalName("Maria Elena Lopez")).toEqual({ first: "Maria Elena", last: "Lopez" });
    expect(splitLegalName("Maria")).toEqual({ first: "Maria", last: "" });
    expect(looksIncomplete("Maria")).toBe(true);
    expect(looksIncomplete("Maria Lopez")).toBe(false);
    expect(looksIncomplete("")).toBe(false); // blank is "missing", a different flag
  });
});

describe("updateLegalName", () => {
  function seed(withCert: boolean) {
    const t = makeTestDb();
    t.raw.prepare("insert into users(id,email,legal_name) values ('u1','maria@x.test','Maria')").run();
    if (withCert) {
      t.raw.prepare("insert into courses(id,slug,title) values ('c1','c1','Course')").run();
      t.raw.prepare(
        `insert into certificates(id,user_id,course_id,verification_code,legal_name_snapshot,course_title_snapshot,
          credit_hours_snapshot,instructor_snapshot,issued_at,status) values ('ce1','u1','c1','v1','Maria','Course',6,'Jason Young, DC','2026-11-01T00:00:00.000Z','issued')`,
      ).run();
    }
    return t;
  }

  it("updates the name, logs old → new, and never touches an issued certificate", async () => {
    const { db, raw } = seed(true);
    const r = await updateLegalName(env, db, "u1", "Maria", "Lopez", { by: "admin", reason: "student emailed", adminEmail: "boss@x.test" });
    expect(r).toMatchObject({ changed: true, oldName: "Maria", newName: "Maria Lopez", issuedCerts: 1 });
    expect(raw.prepare("select legal_name n from users").get()?.n).toBe("Maria Lopez");
    expect(raw.prepare("select legal_name_snapshot n from certificates").get()?.n).toBe("Maria"); // snapshot kept
    const ev = JSON.parse(String(raw.prepare("select payload from events where type='legal_name_changed'").get()?.payload));
    expect(ev).toMatchObject({ oldName: "Maria", newName: "Maria Lopez", by: "admin", reason: "student emailed", issuedCertificatesAtChange: 1 });
  });

  it("emails admins only when a CERTIFIED student renames themselves", async () => {
    warn.mockClear();
    const sent = () => warn.mock.calls.map((c) => String(c[0])).filter((t) => t.includes("Name change after certification"));
    await updateLegalName(env, seed(true).db, "u1", "Maria", "Lopez", { by: "self" });
    expect(sent().length).toBe(1);
    warn.mockClear();
    await updateLegalName(env, seed(false).db, "u1", "Maria", "Lopez", { by: "self" });
    expect(sent().length).toBe(0);
  });

  it("is a no-op (no event) when nothing changed", async () => {
    const { db, raw } = seed(false);
    const r = await updateLegalName(env, db, "u1", "Maria", "", { by: "self" });
    expect(r.changed).toBe(false);
    expect(raw.prepare("select count(*) n from events").get()?.n).toBe(0);
  });
});
