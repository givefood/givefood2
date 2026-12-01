import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_EMAILS, clearAccessCertsCacheForTests, getAdminSession, isAdminEmail, normaliseTeamDomain, verifyAccessJwt } from "./adminAuth";
import {
  ACCESS_JWT_HEADER,
  ADMIN_ACCESS_JWT,
  TEST_ACCESS_AUD,
  TEST_ACCESS_TEAM,
  accessEnv,
  primeTestAccessCerts,
  signAccessJwt,
  strangerKeyPair,
  testAccessPublicJwk,
} from "./adminAccess.testkit";
import type { AppEnv } from "../types";

// lib/adminAuth.ts is the only thing between the internet and every admin
// write once a request has got past Cloudflare Access -- and the only thing at
// all for a request that went round Access (workers.dev, a preview URL). So
// every test here that expects a refusal checks for null, not just for "not
// the admin", and the tokens are real RS256 signatures from a key pair the
// testkit generates, so the signature check is the production one.

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

const app = new Hono<AppEnv>();
app.get("/admin/x/", async (c) => c.json(await getAdminSession(c)));

async function sessionFor(token: string | null, env: Record<string, unknown> = accessEnv, origin = "https://www.givefood.org.uk"): Promise<unknown> {
  const headers: Record<string, string> = token === null ? {} : { [ACCESS_JWT_HEADER]: token };
  const res = await app.fetch(new Request(`${origin}/admin/x/`, { headers }), env as unknown as AppEnv["Bindings"], execCtx);
  return res.json();
}

beforeEach(() => {
  clearAccessCertsCacheForTests();
  primeTestAccessCerts();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      throw new Error(`unmodelled fetch: ${String(input)}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ADMIN_EMAILS", () => {
  it("is exactly the one address the maintainer allowed", () => {
    // A second lock behind the Access policy. Changing this list is a reviewed
    // code change by design; this test makes that change visible in review.
    expect(ADMIN_EMAILS).toEqual(["jason@givefood.org.uk"]);
  });

  it("matches case-insensitively and ignores surrounding space, nothing looser", () => {
    expect(isAdminEmail("jason@givefood.org.uk")).toBe(true);
    expect(isAdminEmail(" JASON@GiveFood.org.uk ")).toBe(true);
    expect(isAdminEmail("someone@givefood.org.uk")).toBe(false);
    expect(isAdminEmail("jason@givefood.org.uk.evil.com")).toBe(false);
    expect(isAdminEmail("xjason@givefood.org.uk")).toBe(false);
    expect(isAdminEmail("")).toBe(false);
  });
});

describe("getAdminSession", () => {
  it("signs in the admin from the token Access attached", async () => {
    expect(await sessionFor(ADMIN_ACCESS_JWT)).toEqual({ email: "jason@givefood.org.uk", name: "jason@givefood.org.uk", givenName: "Jason", picture: "" });
  });

  it("accepts the admin's token on the hostnames Access fronts", async () => {
    expect(await sessionFor(ADMIN_ACCESS_JWT, accessEnv, "https://beta.givefood.org.uk")).toMatchObject({ email: "jason@givefood.org.uk" });
  });

  it("refuses even a valid admin token on a hostname Access does not front", async () => {
    // workers.dev and preview URLs: nothing there can revoke a token, so a
    // leaked one must not work there.
    for (const origin of ["https://givefood2.example.workers.dev", "https://abc123-givefood2.example.workers.dev", "https://givefood.org.uk", "http://localhost:8787"]) {
      expect(await sessionFor(ADMIN_ACCESS_JWT, accessEnv, origin)).toBeNull();
    }
  });

  it("refuses a request with no token at all", async () => {
    expect(await sessionFor(null)).toBeNull();
  });

  it("refuses a valid token for any other address, even a givefood.org.uk one", async () => {
    expect(await sessionFor(await signAccessJwt({ email: "someone@givefood.org.uk" }))).toBeNull();
    expect(await sessionFor(await signAccessJwt({ email: "jason@gmail.com" }))).toBeNull();
  });

  it("accepts the admin's address in any case, and reports it lower-cased", async () => {
    expect(await sessionFor(await signAccessJwt({ email: "Jason@GiveFood.org.uk" }))).toMatchObject({ email: "jason@givefood.org.uk" });
  });

  it("refuses everything when the Access settings are missing, rather than skipping the check", async () => {
    expect(await sessionFor(ADMIN_ACCESS_JWT, {})).toBeNull();
    expect(await sessionFor(ADMIN_ACCESS_JWT, { ACCESS_TEAM_DOMAIN: TEST_ACCESS_TEAM, ACCESS_AUD: "" })).toBeNull();
    expect(await sessionFor(ADMIN_ACCESS_JWT, { ACCESS_TEAM_DOMAIN: "  ", ACCESS_AUD: TEST_ACCESS_AUD })).toBeNull();
  });

  it("accepts the team domain written with a scheme, a trailing slash or capitals", async () => {
    expect(await sessionFor(ADMIN_ACCESS_JWT, { ACCESS_TEAM_DOMAIN: `https://${TEST_ACCESS_TEAM.toUpperCase()}/`, ACCESS_AUD: TEST_ACCESS_AUD })).toMatchObject({
      email: "jason@givefood.org.uk",
    });
  });

  it("treats a certs fetch that fails as signed out, not as an error page", async () => {
    clearAccessCertsCacheForTests();
    expect(await sessionFor(ADMIN_ACCESS_JWT)).toBeNull();
  });
});

describe("verifyAccessJwt", () => {
  const verify = (token: string) => verifyAccessJwt(token, TEST_ACCESS_TEAM, TEST_ACCESS_AUD);

  it("returns the claims of a token Access signed for this application", async () => {
    expect(await verify(ADMIN_ACCESS_JWT)).toMatchObject({ email: "jason@givefood.org.uk", iss: `https://${TEST_ACCESS_TEAM}` });
  });

  it("accepts aud as a bare string as well as a list", async () => {
    expect(await verify(await signAccessJwt({ aud: TEST_ACCESS_AUD }))).not.toBeNull();
  });

  it("refuses a token for another Access application", async () => {
    expect(await verify(await signAccessJwt({ aud: ["some-other-app"] }))).toBeNull();
  });

  it("refuses a token from another team", async () => {
    expect(await verify(await signAccessJwt({ iss: "https://someone-else.cloudflareaccess.com" }))).toBeNull();
  });

  it("refuses an expired token, allowing a minute of clock skew", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await verify(await signAccessJwt({ exp: now - 120 }))).toBeNull();
    expect(await verify(await signAccessJwt({ exp: now - 30 }))).not.toBeNull();
    expect(await verify(await signAccessJwt({ exp: undefined }))).toBeNull();
  });

  it("refuses a token that is not valid yet", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await verify(await signAccessJwt({ nbf: now + 600 }))).toBeNull();
  });

  it("refuses a token signed by a key Access never published", async () => {
    expect(await verify(await signAccessJwt({}, { privateKey: strangerKeyPair.privateKey }))).toBeNull();
  });

  it("refuses a token whose claims were edited after signing", async () => {
    const [header, , signature] = ADMIN_ACCESS_JWT.split(".");
    const forged = btoa(JSON.stringify({ email: "jason@givefood.org.uk", aud: [TEST_ACCESS_AUD], iss: `https://${TEST_ACCESS_TEAM}`, exp: 4102444800, extra: 1 }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(await verify(`${header}.${forged}.${signature}`)).toBeNull();
  });

  it("refuses any algorithm but RS256, whatever the header claims", async () => {
    expect(await verify(await signAccessJwt({}, { header: { alg: "none" } }))).toBeNull();
    expect(await verify(await signAccessJwt({}, { header: { alg: "HS256" } }))).toBeNull();
    const [header, payload] = ADMIN_ACCESS_JWT.split(".");
    const none = btoa(JSON.stringify({ alg: "none", kid: "test-access-kid" })).replace(/=+$/, "");
    expect(await verify(`${none}.${payload}.`)).toBeNull();
    expect(header).toBeTruthy();
  });

  it("refuses a token with no email, as a service token would be", async () => {
    expect(await verify(await signAccessJwt({ email: undefined, common_name: "svc.access" }))).toBeNull();
  });

  it("refuses malformed tokens without throwing", async () => {
    for (const token of ["", "abc", "a.b", "a.b.c", "....", `${ADMIN_ACCESS_JWT}.extra`, "eyJhbGciOiJSUzI1NiJ9.!!!.sig"]) {
      expect(await verify(token)).toBeNull();
    }
  });

  it("fetches the team's certs once and reuses them", async () => {
    clearAccessCertsCacheForTests();
    const publicJwk = await certsFromTestkit();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await verify(ADMIN_ACCESS_JWT)).not.toBeNull();
    expect(await verify(ADMIN_ACCESS_JWT)).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(`https://${TEST_ACCESS_TEAM}/cdn-cgi/access/certs`);
  });

  it("does not refetch on every request for a kid it does not know", async () => {
    clearAccessCertsCacheForTests();
    const publicJwk = await certsFromTestkit();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] })));
    vi.stubGlobal("fetch", fetchMock);

    const unknownKid = await signAccessJwt({}, { header: { kid: "not-a-real-kid" } });
    expect(await verify(unknownKid)).toBeNull();
    expect(await verify(unknownKid)).toBeNull();
    expect(await verify(unknownKid)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("normaliseTeamDomain", () => {
  it("strips a scheme and trailing slashes and lower-cases", () => {
    expect(normaliseTeamDomain("https://GiveFood.cloudflareaccess.com/")).toBe("givefood.cloudflareaccess.com");
    expect(normaliseTeamDomain("givefood.cloudflareaccess.com")).toBe("givefood.cloudflareaccess.com");
    expect(normaliseTeamDomain("")).toBeNull();
    expect(normaliseTeamDomain(undefined)).toBeNull();
  });
});

async function certsFromTestkit(): Promise<Record<string, string>> {
  return testAccessPublicJwk();
}
