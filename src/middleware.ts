/**
 * Request middleware: resolves the session, attaches `locals.user`, and guards
 * routes.
 *
 *  - Public routes are always allowed.
 *  - Protected routes require a session (else → /login).
 *  - A signed-in user who hasn't finished intake is funneled to /intake
 *    (except for the intake routes and logout themselves).
 */
import { defineMiddleware } from "astro:middleware";
import { getDb } from "@/db/client";
import { getSessionUser } from "@/lib/auth/session";
import {
  getImpersonationTargetId,
  getUserById,
  clearImpersonation,
} from "@/lib/auth/impersonation";
import { isAdmin } from "@/lib/admin";
import { legacyRedirect, canonicalRedirect } from "@/lib/legacy-redirects";

// Routes reachable without a session.
const PUBLIC_PATHS = new Set<string>([
  "/",
  "/health",
  "/login",
  "/api/auth/request-link",
  "/auth/callback",
  "/clinic/join", // clinic invite claim (token authenticates the CA)
  "/api/stripe/webhook", // server-to-server; trust comes from the signature
  "/terms",
  "/privacy",
]);

function isPublic(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true;
  // Public marketing layer (catalog, guides, clinics, renewal, about, sitemap).
  if (pathname === "/courses" || pathname.startsWith("/courses/")) return true;
  if (pathname.startsWith("/guides/")) return true;
  if (pathname === "/blog" || pathname.startsWith("/blog/")) return true;
  if (pathname === "/blog/rss.xml") return true;
  if (
    pathname === "/clinics" ||
    pathname === "/renewal" ||
    pathname === "/renewal/my-month" || // tokenized birth-month capture from emails
    pathname === "/about" ||
    pathname === "/sitemap.xml" ||
    pathname === "/robots.txt"
  )
    return true;
  // Cron tick for lifecycle email flows (authorized by a shared secret, not a session).
  if (pathname === "/api/cron/flows") return true;
  if (pathname === "/api/cron/support") return true;
  // Testimonial collection from the review email (tokenized, no login).
  if (pathname === "/review") return true;
  // Public reviews page (brand query: "chirosmarts reviews").
  if (pathname === "/reviews") return true;
  // Marketing unsubscribe (HMAC-tokenized link from every marketing email).
  if (pathname === "/unsubscribe") return true;
  // Course-materials landing page (printed QR target) + its CTA beacon.
  if (pathname === "/talking-to-pain") return true;
  if (pathname === "/api/metrics/event") return true;
  // Help Center (articles + contact form) is open to everyone, incl. prospects.
  if (pathname === "/help" || pathname.startsWith("/help/")) return true;
  if (pathname === "/api/help/contact") return true;
  // First-party pageview beacon (fire-and-forget, privacy-first).
  if (pathname === "/api/metrics/view") return true;
  // Funnel: lead capture, double-opt-in confirm, and gated asset download.
  if (pathname === "/api/leads/capture") return true;
  if (pathname === "/leads/confirm") return true;
  if (pathname === "/api/leads/asset") return true;
  // Public free-preview token (hard-gated on lessons.is_preview in the handler).
  if (pathname === "/api/stream/preview-token") return true;
  // public verification route (M4) — entry form AND code deep-links — + static assets
  if (pathname === "/verify" || pathname.startsWith("/verify/")) return true;
  if (pathname.startsWith("/_")) return true; // _astro, _image, _server-islands
  if (pathname.startsWith("/favicon")) return true;
  return false;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { locals, cookies, url, redirect } = context;

  // Astro's on-demand image endpoint. Unused here (illustrations are
  // pre-optimised static files), and the Cloudflare adapter we're pinned to
  // has an SSRF advisory against it (redirect following). Off until the
  // Astro 7 / Workers migration brings the fixed adapter.
  if (url.pathname === "/_image" || url.pathname.startsWith("/_image/")) {
    return new Response("Not found", { status: 404 });
  }

  // Legacy 301s from the old WordPress site — resolve before any session/DB work
  // so old inbound links and search results land on the right new page.
  const legacy = legacyRedirect(url.pathname);
  if (legacy) return redirect(legacy, 301);

  // Printed/QR campaign URLs: fold slash + case variants onto the canonical path.
  const canon = canonicalRedirect(url.pathname);
  if (canon) return redirect(canon + url.search, 301);

  locals.user = null;
  locals.sessionId = null;
  locals.realUser = null;
  locals.impersonating = false;

  const env = locals.runtime?.env;
  if (env?.DB) {
    const db = getDb(env);
    const resolved = await getSessionUser(db, cookies);
    if (resolved) {
      locals.user = resolved.user;
      locals.realUser = resolved.user;
      locals.sessionId = resolved.sessionId;

      // Admin "view as": honour the impersonation cookie only when the REAL
      // session user is an admin. `user` becomes the target; `realUser` stays
      // the admin. A non-admin's forged cookie is ignored (and cleared).
      const targetId = getImpersonationTargetId(cookies);
      if (targetId && targetId !== resolved.user.id) {
        if (isAdmin(env, resolved.user)) {
          const target = await getUserById(db, targetId);
          if (target) {
            locals.user = target;
            locals.impersonating = true;
          } else {
            clearImpersonation(cookies);
          }
        } else {
          clearImpersonation(cookies);
        }
      }
    }
  }

  const path = url.pathname;

  // Impersonation is READ-ONLY: block state-changing requests while active so no
  // action is taken as the impersonated user. Exit (stop) is the only exception.
  if (
    locals.impersonating &&
    context.request.method !== "GET" &&
    context.request.method !== "HEAD" &&
    path !== "/api/impersonate/stop"
  ) {
    return redirect("/dashboard?impersonation_readonly=1", 303);
  }

  // Not signed in + private route → login.
  if (!locals.user && !isPublic(path)) {
    return redirect(`/login?next=${encodeURIComponent(path)}`, 302);
  }

  // Signed in but intake incomplete → force intake (allow intake + logout).
  if (
    locals.user &&
    !locals.user.intakeCompletedAt &&
    path !== "/intake" &&
    path !== "/api/intake" &&
    path !== "/api/auth/logout" &&
    !isPublic(path)
  ) {
    return redirect("/intake", 302);
  }

  // Already signed in and fully onboarded? Skip the login page, and never
  // re-run intake (it's a one-time signup step; names are edited from the
  // dashboard via /api/account/name).
  if (locals.user && locals.user.intakeCompletedAt && (path === "/login" || path === "/intake")) {
    return redirect("/dashboard", 302);
  }

  // Admin area requires an ADMIN_EMAILS match (see isAdmin in @/lib/admin).
  if (
    (path === "/admin" || path.startsWith("/admin/") || path.startsWith("/api/admin/")) &&
    !isAdmin(env, locals.user)
  ) {
    return redirect("/dashboard", 302);
  }

  return withSecurityHeaders(await next());
});

/**
 * Baseline security headers for every rendered page and API response.
 * (Cloudflare Pages' `_headers` file covers static assets only. It is NOT
 * applied to Function responses, so SSR output gets them here.)
 *
 * Deliberately conservative: no script-src CSP yet, because the site relies on
 * inline scripts. These close clickjacking, MIME sniffing, downgrade, and
 * referrer leakage without risking breakage. Existing values are never
 * overwritten, so a route can still set its own.
 */
const SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy": "frame-ancestors 'self'; base-uri 'self'; object-src 'none'",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), usb=()",
};

function withSecurityHeaders(res: Response): Response {
  const apply = (h: Headers) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!h.has(k)) h.set(k, v);
  };
  try {
    apply(res.headers);
    return res;
  } catch {
    // Some responses (e.g. a passthrough fetch) have immutable headers.
    const copy = new Response(res.body, res);
    apply(copy.headers);
    return copy;
  }
}
