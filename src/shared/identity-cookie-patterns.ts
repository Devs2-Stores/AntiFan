/**
 * Identity-plane cookie names that must never travel over the companion sync
 * channel.
 *
 * An auth cookie is single-owner. IdentityServer4 keeps its browser session in
 * `idsrv` and pairs it with the `idsrv.session` marker, and the ASP.NET Core
 * admin session hangs off that same server-side record. Writing a *second*
 * browser's copy of that pair into a partition that is already signed in does
 * not hand the session over, it splits the pair: the server then sees an
 * `idsrv` it never issued sitting next to the marker it did issue, invalidates
 * the session, and the next navigation lands back on the login page. The
 * companion only re-pushes when its service worker wakes, so the loss shows up
 * minutes later as "logged out again", never as an instant failure.
 *
 * Storefront context is a different kind of data and keeps syncing: cart
 * contents, theme preview and anonymous visit state carry no server-side
 * identity, so a second writer cannot invalidate anything by adding them.
 *
 * Rotating tokens are listed for the same reason, and are why this is not "a
 * Haravan list": a value one client is expected to refresh cannot be copied to
 * a second live client without the two evicting each other.
 *
 * Names are identity markers wherever they appear: it is the platform that
 * defines them, not the host they landed on. Some platforms keep their whole
 * account plane on hosts that carry no storefront context at all, and use
 * cookie names nobody can enumerate in advance. Shopify is one: accounts,
 * admin, partners and the dev dashboard all live under `shopify.com`, while
 * storefronts and their preview/password cookies live on `myshopify.com` or a
 * custom domain. Every cookie on such a host is identity, so the host itself
 * is the rule.
 */
export const IDENTITY_COOKIE_PATTERNS: readonly RegExp[] = [
  // IdentityServer4: idsrv, idsrv.session, idsrv.device, idsrv.external, and the
  // `idsv.device` spelling Haravan actually writes.
  /^ids(v|rv)(\.|$)/i,
  // ASP.NET Core auth and anti-forgery: .AspNetCore.Cookies, .AspNetCore.Antiforgery.*
  /^\.?AspNetCore(\.|$)/i,
  /^__RequestVerificationToken$/i,
  // Platform admin sessions.
  /^_secure_admin_session_id$/i,
  /^sapo_admin_session$/i,
  // Rotating identity tokens.
  /^__Secure-[0-9]?PSIDTS$/i,
  /^__Secure-[0-9]?PSIDRTS$/i,
  /^__Secure-[0-9]?PSIDCC$/i,
  // Google sign-in family: the prefix makes the name Google-only on any host.
  /^__Secure-[0-9]?(P?APISID|P?SID|OSID)$/i,
  /^__Host-(OSID|GAPS|[13]PLSID|MAIL_SSID)$/i,
];

/**
 * Google session, device and integrity cookies. The bare names (`SID`, `NID`,
 * `DV`...) are common elsewhere, so they only count on a Google host.
 *
 * One signed-in Google session is single-owner: Chrome's copy of any of these
 * pushed into a jar that is already signed in forks the session from the
 * device-bound cookies Google issued next to it (`SIDCC`/`SIDTS` rotation,
 * `AEC`/`NID`/`OTZ`/`SOCS`/`DV` integrity), and the account is signed out.
 */
export const GOOGLE_AUTH_COOKIE_PATTERNS: readonly RegExp[] = [
  /^(SAPISID|APISID|SSID|HSID|SID|LSID|LOGIN_INFO|ACCOUNT_CHOOSER|OSID|SIDTS|SIDCC|SIDRTS|GMAIL_AT|COMPASS|MAIL_SSID|AEC|NID|OTZ|SOCS|DV|CONSENT)$/i,
  /^__Secure-[0-9]?(P?APISID|P?SID|OSID|PSIDTS|PSIDRTS|PSIDCC)$/i,
  /^__Host-(OSID|GAPS|[13]PLSID|MAIL_SSID)$/i,
];

export function isGoogleAuthCookieName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return GOOGLE_AUTH_COOKIE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** Hosts whose cookies are the Google account itself, whatever their name. */
const GOOGLE_ACCOUNT_HOST_SUFFIXES: readonly string[] = [
  'accounts.google.com',
  'mail.google.com',
];

const GOOGLE_FAMILY_HOST_SUFFIXES: readonly string[] = [
  'google.com',
  'google.com.vn',
  'youtube.com',
];

function hostMatches(host: string | null | undefined, suffixes: readonly string[]): boolean {
  if (typeof host !== 'string') return false;
  const clean = host.trim().toLowerCase().replace(/^\./, '');
  if (!clean) return false;
  return suffixes.some((suffix) => clean === suffix || clean.endsWith(`.${suffix}`));
}

/** google.com, google.com.vn, youtube.com and their subdomains. */
export function isGoogleFamilyHost(host: string | null | undefined): boolean {
  return hostMatches(host, GOOGLE_FAMILY_HOST_SUFFIXES);
}

function isIdentityCookieName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  for (const pattern of IDENTITY_COOKIE_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

const IDENTITY_HOST_SUFFIXES: readonly string[] = [
  'shopify.com',
  ...GOOGLE_ACCOUNT_HOST_SUFFIXES,
];

function isIdentityHost(host: string | null | undefined): boolean {
  if (typeof host !== 'string') return false;
  const clean = host.trim().toLowerCase().replace(/^\./, '');
  if (!clean) return false;
  return IDENTITY_HOST_SUFFIXES.some((suffix) => clean === suffix || clean.endsWith(`.${suffix}`));
}

export interface IdentityCookieOptions {
  /**
   * An explicit, deliberate manual import of the Google session. Lifts only the
   * Google rules; every other identity rule keeps applying.
   */
  allowGoogleAuth?: boolean;
}

function isGoogleSessionCookie(cookie: { name?: string | null; domain?: string | null; host?: string | null }): boolean {
  const host = cookie.domain || cookie.host;
  if (hostMatches(host, GOOGLE_ACCOUNT_HOST_SUFFIXES)) return true;
  return isGoogleFamilyHost(host) && isGoogleAuthCookieName(cookie.name);
}

export function isIdentityCookie(
  cookie: { name?: string | null; domain?: string | null; host?: string | null },
  options?: IdentityCookieOptions
): boolean {
  // Only a cookie on a Google host is lifted; platform identity rules never are.
  if (options?.allowGoogleAuth === true && isGoogleSessionCookie(cookie)) return false;
  return isIdentityCookieName(cookie.name)
    || isGoogleSessionCookie(cookie)
    || isIdentityHost(cookie.domain)
    || isIdentityHost(cookie.host);
}
