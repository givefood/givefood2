// Signed-in-as-admin for tests: a real RS256 key pair, generated once per test
// file, whose public half is handed to lib/adminAuth.ts's certs cache, and
// tokens signed with its private half in the shape Cloudflare Access issues.
// Everything from the signature check onwards is the production code path.
//
// Imported only by *.test.ts files, never by the Worker.
import { ACCESS_JWT_HEADER, ADMIN_EMAILS, primeAccessCertsForTests } from "./adminAuth";

export const TEST_ACCESS_TEAM = "givefood-test.cloudflareaccess.com";
export const TEST_ACCESS_AUD = "test-admin-application-aud";
export const TEST_ADMIN_EMAIL = ADMIN_EMAILS[0]!;
export { ACCESS_JWT_HEADER };

/** Spread into a test's env bindings. */
export const accessEnv = { ACCESS_TEAM_DOMAIN: TEST_ACCESS_TEAM, ACCESS_AUD: TEST_ACCESS_AUD } as const;

const KID = "test-access-kid";
const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" } as const;

const keyPair = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;

/** A second key pair Access never published, for forged-signature tests. */
export const strangerKeyPair = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;

/** Re-prime the certs cache, for a test that cleared it. */
export function primeTestAccessCerts(): void {
  primeAccessCertsForTests(TEST_ACCESS_TEAM, [{ kid: KID, kty: "RSA", n: publicJwk.n!, e: publicJwk.e! }]);
}
primeTestAccessCerts();

function base64Url(bytes: Uint8Array | ArrayBuffer | string): string {
  const arr = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const b of arr) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 2100-01-01: far enough out that tests running under a faked clock (several
// jump to 2027) still hold a live token.
const FAR_FUTURE = 4102444800;

export interface SignOptions {
  header?: Record<string, unknown>;
  privateKey?: CryptoKey;
}

/** A token as Access would issue it, with any claim overridden. */
export async function signAccessJwt(claims: Record<string, unknown> = {}, opts: SignOptions = {}): Promise<string> {
  const header = { alg: "RS256", kid: KID, typ: "JWT", ...opts.header };
  const payload = {
    aud: [TEST_ACCESS_AUD],
    email: TEST_ADMIN_EMAIL,
    exp: FAR_FUTURE,
    iat: 946684800,
    nbf: 946684800,
    iss: `https://${TEST_ACCESS_TEAM}`,
    type: "app",
    identity_nonce: "test",
    sub: "00000000-0000-0000-0000-000000000000",
    country: "GB",
    ...claims,
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.privateKey ?? keyPair.privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64Url(signature)}`;
}

/** The token Access attaches for the admin. */
export const ADMIN_ACCESS_JWT = await signAccessJwt();

/** The request header Access adds, signed in as the admin. */
export const adminAccessHeaders = (): Record<string, string> => ({ [ACCESS_JWT_HEADER]: ADMIN_ACCESS_JWT });

/** The public key as Access's certs endpoint serves it, for tests that stub that fetch. */
export function testAccessPublicJwk(): Record<string, string> {
  return { kid: KID, kty: "RSA", alg: "RS256", use: "sig", n: publicJwk.n!, e: publicJwk.e! };
}
