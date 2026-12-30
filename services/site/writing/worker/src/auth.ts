// Who may write. Two modes, picked by AUTH_MODE:
//   "passkey": WebAuthn. The first passkey needs SETUP_TOKEN and registration closes once one
//              exists. Signing in sets a 12-hour session cookie (HttpOnly, Secure, SameSite=Strict,
//              __Host- prefix); only a hash of the session token is stored.
//   "access":  Cloudflare Access in front of /edit and /api. The Worker still verifies the
//              Cf-Access-Jwt-Assertion header itself (signature, aud, iss, exp, nbf, email), and
//              ignores the plain email header, which anything behind a misrouted path could set.
// Writes also need an Origin header equal to ORIGIN, which stops cross-site form posts even if a
// browser mishandles SameSite.
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { webcrypto } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { AccessEnv, Bucket, Database } from "../../../../deploy/bindings.ts";

/** What this Worker is given: the bindings of cloudflare.config.ts, and the settings of `.dev.vars`. */
export interface EditorEnv extends Pick<AccessEnv, "ACCESS_AUD" | "OWNER_EMAIL"> {
  DB: Database;
  FILES: Bucket;
  /** The editor's own origin, such as `https://example.org`. */
  ORIGIN: string;
  /** The domain passkeys are made for, and the name the browser shows with it. */
  RP_ID: string;
  RP_NAME?: string;
  /** "access" for Cloudflare Access. Anything else means passkeys. */
  AUTH_MODE?: string;
  /** Without them nobody can register the first passkey, or read the export. */
  SETUP_TOKEN?: string;
  BUILD_TOKEN?: string;
  ACCESS_ISSUER?: string;
  /** The team's keys as JSON, for local tests only. */
  ACCESS_JWKS?: string;
}
/** An answer before it is a Response: its status, its JSON and the headers it adds. */
export type Answer = [status: number, body: object, headers?: Record<string, string>];

type ChallengeKind = "register" | "login";
/** A token's two JSON parts, as anyone can write them: each field is checked before it is used. */
interface JwtHeader { alg?: unknown; kid?: unknown }
interface JwtClaims { iss?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown; email?: unknown }
/** One of an Access team's public keys. */
type AccessKey = webcrypto.JsonWebKey & { kid?: string };

const SESSION_COOKIE = "__Host-edit";
const CHALLENGE_COOKIE = "__Host-chal";
const SESSION_SECONDS = 12 * 60 * 60;
const CHALLENGE_SECONDS = 5 * 60;
// Signing in is open to anyone, so the live challenges it may leave in D1 are capped: past this many, a new
// sign-in waits for the oldest to expire (at most CHALLENGE_SECONDS).
export const MAX_PENDING_CHALLENGES = 32;

export const b64url = {
  encode(bytes: Uint8Array<ArrayBuffer>) {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  decode(text: string) {
    const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
};

const random = (n = 32) => b64url.encode(crypto.getRandomValues(new Uint8Array(n)));
async function sha256(text: string) {
  return b64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** Constant-time comparison of two strings, via their hashes. */
export async function same(a: string | undefined, b: string | undefined) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0 && x.length === y.length;
}

export function cookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
const setCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

/** State-changing requests must come from the editor's own origin. */
export function originOk(req: Request, env: Pick<EditorEnv, "ORIGIN">) {
  return req.headers.get("origin") === env.ORIGIN;
}

// ---- challenges: single use, five minutes ------------------------------------

async function newChallenge(env: EditorEnv, kind: ChallengeKind, challenge: string) {
  const id = random(16);
  // Expired challenges are swept on every new one, so unauthenticated calls cannot grow the table.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(Date.now()),
    env.DB.prepare("INSERT INTO challenges (id, challenge, kind, expires_at) VALUES (?, ?, ?, ?)").bind(id, challenge, kind, Date.now() + CHALLENGE_SECONDS * 1000),
  ]);
  return setCookie(CHALLENGE_COOKIE, id, CHALLENGE_SECONDS);
}

async function takeChallenge(req: Request, env: EditorEnv, kind: ChallengeKind) {
  const id = cookie(req, CHALLENGE_COOKIE);
  if (!id) return null;
  const row = await env.DB.prepare("DELETE FROM challenges WHERE id = ? AND kind = ? RETURNING challenge, expires_at").bind(id, kind).first<{ challenge: string; expires_at: number }>();
  if (!row || row.expires_at < Date.now()) return null;
  return row.challenge;
}

// ---- passkeys ------------------------------------------------------------------

/** A row of `credentials`. D1 gives a BLOB back as a list of bytes, and `transports` is a JSON list. */
interface CredentialRow { id: string; public_key: number[]; counter: number; transports: string }

async function credentialCount(env: EditorEnv) {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM credentials").first<{ n: number }>())!.n; // a count always gives its row
}

export async function registerOptions(req: Request, env: EditorEnv): Promise<Answer> {
  if (!(await same(req.headers.get("x-setup-token") ?? "", env.SETUP_TOKEN ?? ""))) return [403, { error: "setup token required" }];
  if ((await credentialCount(env)) > 0) return [409, { error: "a passkey already exists; registration is closed" }];
  const options = await generateRegistrationOptions({
    rpName: env.RP_NAME ?? "Site editor",
    rpID: env.RP_ID,
    userName: "owner",
    userID: new TextEncoder().encode("owner"),
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return [200, options, { "set-cookie": await newChallenge(env, "register", options.challenge) }];
}

export async function registerVerify(req: Request, env: EditorEnv, body: unknown): Promise<Answer> {
  if (!(await same(req.headers.get("x-setup-token") ?? "", env.SETUP_TOKEN ?? ""))) return [403, { error: "setup token required" }];
  const challenge = await takeChallenge(req, env, "register");
  if (!challenge) return [400, { error: "no live challenge; start again" }];
  let result;
  try {
    result = await verifyRegistrationResponse({ response: body as RegistrationResponseJSON /* the page's word: this checks it, and throws */, expectedChallenge: challenge, expectedOrigin: env.ORIGIN, expectedRPID: env.RP_ID, requireUserVerification: true });
  } catch (e) {
    return [400, { error: `passkey not accepted: ${(e as Error).message}` }];
  }
  if (!result.verified) return [400, { error: "passkey not accepted" }];
  const c = result.registrationInfo.credential;
  // Only the first passkey: the insert does nothing if one appeared meanwhile.
  const inserted = await env.DB.prepare(
    "INSERT INTO credentials (id, public_key, counter, transports, created_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM credentials) = 0",
  )
    .bind(c.id, c.publicKey, c.counter, JSON.stringify(c.transports ?? []), new Date().toISOString())
    .run();
  if (!inserted.meta.changes) return [409, { error: "a passkey already exists; registration is closed" }];
  return [200, { registered: true }];
}

export async function loginOptions(req: Request, env: EditorEnv): Promise<Answer> {
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM challenges WHERE expires_at >= ?").bind(Date.now()).first<{ n: number }>();
  if ((pending?.n ?? 0) >= MAX_PENDING_CHALLENGES) {
    return [429, { error: "too many sign-ins started; try again in a few minutes" }, { "retry-after": String(CHALLENGE_SECONDS) }];
  }
  const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: "required" });
  return [200, options, { "set-cookie": await newChallenge(env, "login", options.challenge) }];
}

/** `body` is taken for the browser's answer: its id is checked here, and the rest by the library. */
export async function loginVerify(req: Request, env: EditorEnv, body: AuthenticationResponseJSON | null): Promise<Answer> {
  const challenge = await takeChallenge(req, env, "login");
  if (!challenge) return [400, { error: "no live challenge; start again" }];
  const row = typeof body?.id === "string" ? await env.DB.prepare("SELECT id, public_key, counter, transports FROM credentials WHERE id = ?").bind(body.id).first<CredentialRow>() : null;
  if (!row) return [401, { error: "unknown passkey" }];
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: body!, // the row was found by its id
      expectedChallenge: challenge,
      expectedOrigin: env.ORIGIN,
      expectedRPID: env.RP_ID,
      requireUserVerification: true,
      credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) },
    });
  } catch (e) {
    return [401, { error: `sign-in not accepted: ${(e as Error).message}` }];
  }
  if (!result.verified) return [401, { error: "sign-in not accepted" }];
  await env.DB.prepare("UPDATE credentials SET counter = ? WHERE id = ?").bind(result.authenticationInfo.newCounter, row.id).run();
  const token = random(32);
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(Date.now()).run();
  await env.DB.prepare("INSERT INTO sessions (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), row.id, Date.now(), Date.now() + SESSION_SECONDS * 1000)
    .run();
  return [200, { signedIn: true }, { "set-cookie": setCookie(SESSION_COOKIE, token, SESSION_SECONDS) }];
}

export async function logout(req: Request, env: EditorEnv): Promise<Answer> {
  const token = cookie(req, SESSION_COOKIE);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  return [200, { signedOut: true }, { "set-cookie": setCookie(SESSION_COOKIE, "", 0) }];
}

// ---- Cloudflare Access ------------------------------------------------------------

let jwksCache: { keys: AccessKey[]; /** In milliseconds. */ until: number } | null = null;
async function accessKeys(env: Pick<EditorEnv, "ACCESS_ISSUER" | "ACCESS_JWKS">): Promise<AccessKey[]> {
  if (env.ACCESS_JWKS) return JSON.parse(env.ACCESS_JWKS).keys; // local tests only
  if (jwksCache && jwksCache.until > Date.now()) return jwksCache.keys;
  const res = await fetch(`${env.ACCESS_ISSUER}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  jwksCache = { keys: (await res.json() as { keys: AccessKey[] }).keys /* the team's own list */, until: Date.now() + 10 * 60 * 1000 };
  return jwksCache.keys;
}

/** Verifies an Access JWT. Returns the email, or null. */
export async function verifyAccessJwt(token: string | null, env: Pick<EditorEnv, "ACCESS_AUD" | "ACCESS_ISSUER" | "ACCESS_JWKS" | "OWNER_EMAIL">, now = Date.now() / 1000) {
  const parts = (token ?? "").split(".");
  if (parts.length !== 3) return null;
  let header: JwtHeader | null, claims: JwtClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url.decode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64url.decode(parts[1])));
  } catch {
    return null;
  }
  if (header?.alg !== "RS256") return null;
  // A key is picked by its id only: without one, a key with no kid would match a token with none.
  if (typeof header.kid !== "string" || header.kid.length === 0) return null;
  const jwk = (await accessKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url.decode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!env.ACCESS_AUD || !aud.includes(env.ACCESS_AUD)) return null;
  if (claims.iss !== env.ACCESS_ISSUER) return null;
  if (typeof claims.exp !== "number" || claims.exp < now - 30) return null;
  if (typeof claims.nbf === "number" && claims.nbf > now + 30) return null;
  if (!env.OWNER_EMAIL || claims.email !== env.OWNER_EMAIL) return null;
  return claims.email ?? null;
}

/** The writer for this request, or null. */
export async function who(req: Request, env: EditorEnv) {
  if (env.AUTH_MODE === "access") {
    const email = await verifyAccessJwt(req.headers.get("cf-access-jwt-assertion"), env);
    return email ? `access:${email}` : null;
  }
  const token = cookie(req, SESSION_COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare("SELECT credential_id, expires_at FROM sessions WHERE token_hash = ?").bind(await sha256(token)).first<{ credential_id: string; expires_at: number }>();
  if (!row || row.expires_at < Date.now()) return null;
  return `passkey:${row.credential_id.slice(0, 8)}`;
}
