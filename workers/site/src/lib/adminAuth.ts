import type { Context } from "hono";
import type { AppEnv } from "../types";

// THE ADMIN IS BEHIND CLOUDFLARE ACCESS (December 2026, maintainer's call).
//
// This used to be a hand-rolled Google Authorization Code + PKCE sign-in with
// sessions in KV (WP 6.1/6.2). It is now Cloudflare Access: an Access
// application covers /admin on www and beta, its login method is Access's
// one-time PIN emailed to the address typed in, and its only policy allows
// exactly one address. Access does the login, the session, the sign-out and
// (with Managed OAuth turned on) the OAuth flow MCP clients need, so this
// Worker writes none of that any more.
//
// What it still does is VERIFY. Access puts a signed JWT on every request it
// lets through, in the `Cf-Access-Jwt-Assertion` header. A request that did
// not come through Access -- the workers.dev hostname, a preview URL, any
// hostname someone forgets to put in the Access application -- has no valid
// one, and is refused. So the admin fails closed: forgetting to configure
// Access locks the admin, it never opens it.
//
// Checked here, on every request, with nothing cached between requests except
// Access's public signing keys:
//   - the RS256 signature, against the team's published certs;
//   - `iss` is the team domain, `aud` contains this application's AUD tag,
//     `exp` has not passed and `nbf` has;
//   - the email is on ADMIN_EMAILS below.
//
// ADMIN_EMAILS IS A SECOND LOCK, deliberately in code rather than in an env
// var or the Access dashboard alone. The maintainer's rule is that no other
// address may reach the admin, ever. The Access policy enforces that at the
// edge; this list enforces it again here, so a policy loosened by mistake in
// the dashboard (or an "Allow everyone" left over from testing) still does
// not let anyone else in. Adding a person is a reviewed code change.
export const ADMIN_EMAILS: readonly string[] = ["jason@givefood.org.uk"];

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";

// Access's own sign-out path, served by Access on every protected hostname.
// It clears the CF_Authorization cookie for the application.
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

export interface AdminSessionData {
  email: string;
  name: string;
  givenName: string;
  picture: string;
}

export interface AccessJwtClaims {
  email: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  sub?: string;
}

// ===================== config =====================

// ACCESS_TEAM_DOMAIN is accepted as "givefood.cloudflareaccess.com" or with a
// scheme and trailing slash, since the dashboard shows it both ways.
export function normaliseTeamDomain(value: string | undefined): string | null {
  const v = (value ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return v ? v.toLowerCase() : null;
}

// ===================== base64url =====================

function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ===================== Access certs, cached by kid =====================
//
// Module-level and per isolate, keyed by team domain. Access rotates its
// signing keys every few weeks and publishes the next key ahead of use, so an
// hour's cache is safe; a kid this isolate has not seen forces one re-fetch,
// at most once a minute so a stream of forged kids cannot turn every request
// into a subrequest.
//
// Only PUBLIC keys live here, never anything about a request or a person, so
// sharing them across requests cannot leak one visitor's identity to another.

interface AccessJwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
}

interface CertsEntry {
  keys: Map<string, AccessJwk>;
  fetchedAt: number;
  // Set only by primeAccessCertsForTests: never refetched, so a test running
  // under a faked clock does not age its keys out into a real fetch.
  pinned?: boolean;
}

const certsCache = new Map<string, CertsEntry>();
const CERTS_CACHE_MS = 60 * 60 * 1000;
const CERTS_REFETCH_FLOOR_MS = 60 * 1000;

async function fetchCerts(teamDomain: string): Promise<CertsEntry> {
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const data = (await res.json()) as { keys?: AccessJwk[] };
  const entry: CertsEntry = { keys: new Map((data.keys ?? []).map((k) => [k.kid, k])), fetchedAt: Date.now() };
  certsCache.set(teamDomain, entry);
  return entry;
}

async function getAccessJwk(teamDomain: string, kid: string): Promise<AccessJwk | null> {
  let entry = certsCache.get(teamDomain);
  const age = entry ? Date.now() - entry.fetchedAt : Infinity;
  if (!entry || (!entry.pinned && (age > CERTS_CACHE_MS || (!entry.keys.has(kid) && age > CERTS_REFETCH_FLOOR_MS)))) {
    entry = await fetchCerts(teamDomain);
  }
  return entry.keys.get(kid) ?? null;
}

// Tests sign their own tokens, and most of them stub `fetch` to fail loudly on
// any outbound call. This hands the cache a key set directly, exactly as a
// successful certs fetch would have, so the verification path under test is
// the production one from the signature check onwards.
export function primeAccessCertsForTests(teamDomain: string, keys: AccessJwk[]): void {
  certsCache.set(teamDomain, { keys: new Map(keys.map((k) => [k.kid, k])), fetchedAt: Date.now(), pinned: true });
}

export function clearAccessCertsCacheForTests(): void {
  certsCache.clear();
}

// ===================== JWT verification =====================

const CLOCK_SKEW_SECONDS = 60;

// Returns the verified claims, or null for anything that is not a valid token
// for this team and application. Throws only if the certs cannot be fetched,
// which the caller treats as "not signed in".
export async function verifyAccessJwt(token: string, teamDomain: string, aud: string): Promise<AccessJwtClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  let header: { alg?: string; kid?: string };
  let payload: AccessJwtClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64)));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;

  // Access signs with RS256 only. The token's own header is never trusted to
  // choose the algorithm (the "alg: none" / algorithm-confusion family).
  if (header.alg !== "RS256" || !header.kid) return null;

  const jwk = await getAccessJwk(teamDomain, header.kid);
  if (!jwk || jwk.kty !== "RSA") return null;

  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  let signature: Uint8Array;
  try {
    signature = base64UrlDecode(signatureB64);
  } catch {
    return null;
  }
  const signed = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed))) return null;

  const now = Date.now() / 1000;
  if (payload.iss !== `https://${teamDomain}`) return null;
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(aud)) return null;
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < now) return null;
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > now) return null;
  // A service token's JWT carries a common_name and no email. The admin has no
  // service tokens, and a token without an email cannot pass the list below.
  if (typeof payload.email !== "string" || !payload.email) return null;

  return payload;
}

// The hostnames the Access application fronts. A request for any other host
// (the workers.dev address, a preview URL) never passed through Access, so a
// token on it was put there by whoever sent the request -- and Access's own
// sign-out and session revocation cannot reach it. Refused outright, even
// with a correctly signed token, so a leaked token is only ever good where
// Access can still turn it away.
export const ADMIN_HOSTNAMES: readonly string[] = ["www.givefood.org.uk", "beta.givefood.org.uk"];

export function isAdminEmail(email: string): boolean {
  return ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

// Access's JWT carries the email and nothing else about the person, so the
// display fields the admin templates read are derived from it.
function sessionFromEmail(email: string): AdminSessionData {
  const local = email.split("@")[0] ?? email;
  return { email, name: email, givenName: local.charAt(0).toUpperCase() + local.slice(1), picture: "" };
}

// The one entry point every admin route goes through. Read fresh on every
// request and never stored anywhere but the request's own context.
export async function getAdminSession(c: Context<AppEnv>): Promise<AdminSessionData | null> {
  const teamDomain = normaliseTeamDomain(c.env.ACCESS_TEAM_DOMAIN);
  const aud = (c.env.ACCESS_AUD ?? "").trim();
  if (!teamDomain || !aud) {
    console.log("admin: ACCESS_TEAM_DOMAIN or ACCESS_AUD not set -- refusing every admin request");
    return null;
  }

  const token = c.req.header(ACCESS_JWT_HEADER);
  if (!token) return null;

  if (!ADMIN_HOSTNAMES.includes(new URL(c.req.url).hostname.toLowerCase())) {
    console.log("admin: refused an Access token on a hostname Access does not front");
    return null;
  }

  let claims: AccessJwtClaims | null;
  try {
    claims = await verifyAccessJwt(token, teamDomain, aud);
  } catch (err) {
    console.error("admin: could not verify the Access token", err);
    return null;
  }
  if (!claims) return null;

  const email = claims.email.trim().toLowerCase();
  if (!isAdminEmail(email)) {
    console.log("admin: refused a valid Access token for an address not on ADMIN_EMAILS");
    return null;
  }
  return sessionFromEmail(email);
}
