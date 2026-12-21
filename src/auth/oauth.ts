import type { Env } from "../types.js";
import {
  computePkceS256,
  randomTokenId,
  signPayload,
  timingSafeEqualStrings,
  verifyPayload,
} from "./crypto.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const KV_TOKEN_REVOKED_BEFORE_KEY = "oauth_revoked_before_sec_v1";

const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 3600;
const AUTH_CODE_TTL_SEC = 300;
const CSRF_TTL_SEC = 600;

export const SUPPORTED_SCOPES = ["mcp", "mcp:read", "mcp:write"] as const;
const FULL_ACCESS_SCOPES = new Set(["mcp", "mcp:read", "mcp:write"]);

interface RegisteredClientPayload extends Record<string, unknown> {
  typ: "client";
  redirect_uris: string[];
  client_name: string;
  iat: number;
}

interface AuthCodePayload extends Record<string, unknown> {
  typ: "code";
  jti: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource?: string;
  exp: number;
}

interface TokenPayload extends Record<string, unknown> {
  typ: "access" | "refresh";
  iss: string;
  sub: string;
  aud: string;
  client_id: string;
  scope: string;
  iat: number;
  exp: number;
}

interface CsrfPayload extends Record<string, unknown> {
  typ: "csrf";
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string;
  scope: string;
  resource: string;
  exp: number;
}

const usedAuthCodes = new Map<string, number>();
const rateLimitBuckets = new Map<string, { windowStartSec: number; count: number }>();

function pruneUsedCodes(nowSec: number): void {
  for (const [jti, exp] of usedAuthCodes) {
    if (nowSec >= exp) usedAuthCodes.delete(jti);
  }
  while (usedAuthCodes.size > 500) {
    const oldest = usedAuthCodes.keys().next().value;
    if (!oldest) break;
    usedAuthCodes.delete(oldest);
  }
}

export function checkRateLimit(
  request: Request,
  bucketName: string,
  maxRequests: number,
  windowSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): { allowed: boolean; retryAfterSec: number } {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "local";
  const key = `${bucketName}:${ip}`;
  const entry = rateLimitBuckets.get(key);

  if (!entry || nowSec - entry.windowStartSec >= windowSec) {
    if (rateLimitBuckets.size > 1000) {
      const oldest = rateLimitBuckets.keys().next().value;
      if (oldest) rateLimitBuckets.delete(oldest);
    }
    rateLimitBuckets.set(key, { windowStartSec: nowSec, count: 1 });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (entry.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, windowSec - (nowSec - entry.windowStartSec)),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function parseScopeSet(scopeStr: string | undefined): Set<string> {
  const tokens = (scopeStr ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const set = new Set(tokens);
  // Legacy "mcp" scope grants read + write for backward compatibility with existing sessions
  if (set.has("mcp")) {
    set.add("mcp:read");
    set.add("mcp:write");
  }
  if (set.size === 0) {
    set.add("mcp:read");
  }
  return set;
}

export function isOAuthConfigured(env: Env): boolean {
  return Boolean(
    env.OWNER_PASSCODE &&
      env.OWNER_PASSCODE.trim().length >= 6 &&
      env.TOKEN_SECRET &&
      env.TOKEN_SECRET.trim().length >= 16,
  );
}

export function isAnyAuthConfigured(env: Env): boolean {
  return isOAuthConfigured(env) || Boolean(env.PERSONAL_API_KEY && env.PERSONAL_API_KEY.trim());
}

export function isAllowedRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  if (parsed.hash) return false;
  if (parsed.username || parsed.password) return false;

  if (parsed.protocol === "https:") {
    return Boolean(parsed.hostname && parsed.hostname.includes("."));
  }

  if (parsed.protocol === "http:") {
    return LOOPBACK_HOSTS.has(parsed.hostname);
  }

  return false;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const TRUSTED_CORS_ORIGINS = [
  "https://agent.meta.ai",
  "https://meta.ai",
  "https://www.meta.ai",
  "https://muse.ai",
  "https://claude.ai",
  "https://chatgpt.com",
  "https://chat.openai.com",
  "https://cursor.sh",
  "https://inspector.modelcontextprotocol.io",
];

export function resolveSafeCorsOrigin(origin: string | null): string | null {
  if (!origin) return null;
  if (TRUSTED_CORS_ORIGINS.includes(origin)) return origin;
  try {
    const u = new URL(origin);
    if (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname)) return origin;
    if (u.protocol === "https:" && (u.hostname.endsWith(".meta.ai") || u.hostname.endsWith(".muse.ai"))) {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function corsHeaders(request: Request): HeadersInit {
  const safeOrigin = resolveSafeCorsOrigin(request.headers.get("Origin"));
  return {
    ...(safeOrigin ? { "Access-Control-Allow-Origin": safeOrigin } : {}),
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    Vary: "Origin",
  };
}

function jsonResponse(
  request: Request,
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request),
      ...extraHeaders,
    },
  });
}

function normalizeResourceUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function extractBasicClientId(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Basic ")) return "";
  try {
    const decoded = atob(header.slice("Basic ".length).trim());
    const idx = decoded.indexOf(":");
    const rawId = idx === -1 ? decoded : decoded.slice(0, idx);
    return decodeURIComponent(rawId);
  } catch {
    return "";
  }
}

async function parseTokenBody(request: Request): Promise<Record<string, string>> {
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  const raw = await request.text();
  if (!raw.trim()) return {};

  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined && v !== null) out[k] = String(v);
      }
      return out;
    } catch {
      return {};
    }
  }

  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  params.forEach((v, k) => {
    out[k] = v;
  });
  if (Object.keys(out).length === 0 && raw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined && v !== null) out[k] = String(v);
      }
    } catch {
      // ignore
    }
  }
  return out;
}

export function buildUnauthorizedResponse(
  request: Request,
  origin: string,
  message = "Unauthorized",
): Response {
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`;
  return jsonResponse(
    request,
    { error: "unauthorized", error_description: message },
    401,
    {
      "WWW-Authenticate": `Bearer realm="macau-commute-mcp", resource_metadata="${resourceMetadataUrl}"`,
    },
  );
}

async function getRevokedBeforeSec(env: Env): Promise<number> {
  if (!env.COMMUTE_KV) return 0;
  try {
    const raw = await env.COMMUTE_KV.get(KV_TOKEN_REVOKED_BEFORE_KEY);
    if (!raw) return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

export async function authenticateMcpRequest(
  request: Request,
  env: Env,
  origin: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<
  | { authorized: true; subject: string; scopes: ReadonlySet<string> }
  | { authorized: false; response: Response }
> {
  const rl = checkRateLimit(request, "mcp", 90, 60, nowSec);
  if (!rl.allowed) {
    return {
      authorized: false,
      response: jsonResponse(
        request,
        { error: "rate_limited", error_description: "Too many requests, please slow down." },
        429,
        { "Retry-After": String(rl.retryAfterSec) },
      ),
    };
  }

  if (!isAnyAuthConfigured(env)) {
    if (env.ALLOW_UNAUTHENTICATED_DEV === "true") {
      return { authorized: true, subject: "local-dev", scopes: FULL_ACCESS_SCOPES };
    }
    return {
      authorized: false,
      response: jsonResponse(
        request,
        {
          error: "server_misconfigured",
          error_description:
            "Configure OWNER_PASSCODE + TOKEN_SECRET (OAuth) or PERSONAL_API_KEY via wrangler secret put.",
        },
        503,
      ),
    };
  }

  const authHeader = request.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return {
      authorized: false,
      response: buildUnauthorizedResponse(request, origin, "Missing Bearer access token"),
    };
  }

  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    return {
      authorized: false,
      response: buildUnauthorizedResponse(request, origin, "Empty Bearer access token"),
    };
  }

  if (env.PERSONAL_API_KEY && env.PERSONAL_API_KEY.trim()) {
    const matches = await timingSafeEqualStrings(token, env.PERSONAL_API_KEY.trim());
    if (matches) {
      return { authorized: true, subject: "owner-api-key", scopes: FULL_ACCESS_SCOPES };
    }
  }

  if (env.TOKEN_SECRET && env.TOKEN_SECRET.trim()) {
    const payload = await verifyPayload<TokenPayload>(token, env.TOKEN_SECRET.trim(), "at");
    const normAud = payload?.aud ? normalizeResourceUrl(String(payload.aud)) : "";
    const normOrigin = normalizeResourceUrl(origin);
    if (
      payload &&
      payload.typ === "access" &&
      payload.iss === origin &&
      (normAud === `${normOrigin}/mcp` || normAud === normOrigin) &&
      typeof payload.exp === "number" &&
      nowSec < payload.exp
    ) {
      const revokedBefore = await getRevokedBeforeSec(env);
      if (typeof payload.iat === "number" && payload.iat < revokedBefore) {
        return {
          authorized: false,
          response: buildUnauthorizedResponse(request, origin, "Token has been revoked"),
        };
      }
      return {
        authorized: true,
        subject: payload.sub || "owner",
        scopes: parseScopeSet(payload.scope),
      };
    }
  }

  return {
    authorized: false,
    response: buildUnauthorizedResponse(request, origin, "Invalid or expired Bearer token"),
  };
}

export async function handleOAuthRoute(
  request: Request,
  env: Env,
  origin: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (
    request.method === "OPTIONS" &&
    (path.startsWith("/.well-known/") || path.startsWith("/oauth/"))
  ) {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (
    request.method === "GET" &&
    (path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp")
  ) {
    return jsonResponse(request, {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: [...SUPPORTED_SCOPES],
      resource_name: "Macau Commute MCP",
    });
  }

  if (
    request.method === "GET" &&
    (path === "/.well-known/oauth-authorization-server" ||
      path === "/.well-known/openid-configuration")
  ) {
    return jsonResponse(request, {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...SUPPORTED_SCOPES],
    });
  }

  if (!path.startsWith("/oauth/")) {
    return null;
  }

  if (!isOAuthConfigured(env)) {
    return jsonResponse(
      request,
      {
        error: "server_error",
        error_description:
          "OAuth is not configured. Set OWNER_PASSCODE (>=6 chars) and TOKEN_SECRET (>=16 chars).",
      },
      503,
    );
  }
  const tokenSecret = env.TOKEN_SECRET!.trim();
  const ownerPasscode = env.OWNER_PASSCODE!.trim();

  if (path === "/oauth/register" && request.method === "POST") {
    const rl = checkRateLimit(request, "oauth_register", 20, 60, nowSec);
    if (!rl.allowed) {
      return jsonResponse(
        request,
        { error: "rate_limited", error_description: "Too many client registrations" },
        429,
        { "Retry-After": String(rl.retryAfterSec) },
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return jsonResponse(
        request,
        { error: "invalid_client_metadata", error_description: "Invalid JSON body" },
        400,
      );
    }

    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
      return jsonResponse(
        request,
        { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array" },
        400,
      );
    }

    const redirectUris: string[] = [];
    for (const item of rawUris) {
      if (typeof item !== "string" || !isAllowedRedirectUri(item)) {
        return jsonResponse(
          request,
          { error: "invalid_redirect_uri", error_description: `Redirect URI not allowed: ${String(item)}` },
          400,
        );
      }
      redirectUris.push(item);
    }

    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 80)
        : "MCP Client";

    const clientPayload: RegisteredClientPayload = {
      typ: "client",
      redirect_uris: redirectUris,
      client_name: clientName,
      iat: nowSec,
    };
    const clientId = await signPayload(clientPayload, tokenSecret, "mc");

    return jsonResponse(
      request,
      {
        client_id: clientId,
        client_id_issued_at: nowSec,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  }

  if (path === "/oauth/authorize" && request.method === "GET") {
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const responseType = url.searchParams.get("response_type") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const scope = url.searchParams.get("scope") ?? "mcp:read mcp:write";
    const resource = url.searchParams.get("resource") ?? `${origin}/mcp`;

    const client = await verifyPayload<RegisteredClientPayload>(clientId, tokenSecret, "mc");
    if (!client || client.typ !== "client" || !client.redirect_uris.includes(redirectUri)) {
      return jsonResponse(
        request,
        { error: "invalid_client", error_description: "Unknown client_id or mismatched redirect_uri" },
        400,
      );
    }
    if (responseType !== "code") {
      return jsonResponse(request, { error: "unsupported_response_type" }, 400);
    }
    if (codeChallengeMethod !== "S256" || codeChallenge.length < 43) {
      return jsonResponse(
        request,
        { error: "invalid_request", error_description: "PKCE S256 code_challenge is required" },
        400,
      );
    }

    const csrfToken = await signPayload(
      {
        typ: "csrf",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        state,
        scope,
        resource,
        exp: nowSec + CSRF_TTL_SEC,
      } satisfies CsrfPayload,
      tokenSecret,
      "cs",
    );

    return renderConsentPage(client.client_name, redirectUri, csrfToken);
  }

  if (path === "/oauth/authorize" && request.method === "POST") {
    const rl = checkRateLimit(request, "oauth_consent", 10, 60, nowSec);
    if (!rl.allowed) {
      return jsonResponse(
        request,
        { error: "rate_limited", error_description: "Too many authorization attempts, try again in 1 minute." },
        429,
        { "Retry-After": String(rl.retryAfterSec) },
      );
    }

    const form = await parseTokenBody(request);
    const csrfToken = form.csrf_token ?? "";
    const passcode = form.passcode ?? "";
    const action = form.action ?? "approve";
    // Default to read+write unless explicitly unchecked via read_only_mode="1"
    const grantWrite = form.access_mode !== "read_only";

    const csrf = await verifyPayload<CsrfPayload>(csrfToken, tokenSecret, "cs");
    if (!csrf || csrf.typ !== "csrf" || nowSec >= csrf.exp) {
      return jsonResponse(
        request,
        {
          error: "invalid_request",
          error_description: "Authorization session expired, please retry from your AI app.",
        },
        400,
      );
    }

    const redirectUrl = new URL(csrf.redirect_uri);
    if (action === "deny") {
      redirectUrl.searchParams.set("error", "access_denied");
      if (csrf.state) redirectUrl.searchParams.set("state", csrf.state);
      return Response.redirect(redirectUrl.toString(), 302);
    }

    const passcodeValid = await timingSafeEqualStrings(passcode, ownerPasscode);
    if (!passcodeValid) {
      const client = await verifyPayload<RegisteredClientPayload>(csrf.client_id, tokenSecret, "mc");
      return renderConsentPage(
        client?.client_name ?? "MCP Client",
        csrf.redirect_uri,
        csrfToken,
        "通行密碼不正確，請重新輸入。",
        401,
      );
    }

    const grantedScope = grantWrite ? "mcp:read mcp:write" : "mcp:read";
    const code = await signPayload(
      {
        typ: "code",
        jti: randomTokenId(16),
        client_id: csrf.client_id,
        redirect_uri: csrf.redirect_uri,
        code_challenge: csrf.code_challenge,
        scope: grantedScope,
        resource: csrf.resource || `${origin}/mcp`,
        exp: nowSec + AUTH_CODE_TTL_SEC,
      } satisfies AuthCodePayload,
      tokenSecret,
      "ac",
    );

    redirectUrl.searchParams.set("code", code);
    if (csrf.state) redirectUrl.searchParams.set("state", csrf.state);
    return Response.redirect(redirectUrl.toString(), 302);
  }

  if (path === "/oauth/token" && request.method === "POST") {
    const rl = checkRateLimit(request, "oauth_token", 30, 60, nowSec);
    if (!rl.allowed) {
      return jsonResponse(
        request,
        { error: "rate_limited", error_description: "Too many token requests, please slow down." },
        429,
        { "Retry-After": String(rl.retryAfterSec) },
      );
    }

    const body = await parseTokenBody(request);
    const grantType = body.grant_type ?? "";

    if (grantType === "authorization_code") {
      const code = body.code ?? "";
      const clientId = body.client_id || extractBasicClientId(request);
      const redirectUri = body.redirect_uri ?? "";
      const codeVerifier = body.code_verifier ?? "";

      const codePayload = await verifyPayload<AuthCodePayload>(code, tokenSecret, "ac");
      if (!codePayload || codePayload.typ !== "code" || nowSec >= codePayload.exp) {
        return jsonResponse(
          request,
          { error: "invalid_grant", error_description: "Invalid or expired authorization code" },
          400,
        );
      }

      pruneUsedCodes(nowSec);
      const usedKey = `oauth_used_code:${codePayload.jti}`;
      const usedInKv = env.COMMUTE_KV ? await env.COMMUTE_KV.get(usedKey).catch(() => null) : null;
      if (usedAuthCodes.has(codePayload.jti) || usedInKv !== null) {
        return jsonResponse(
          request,
          { error: "invalid_grant", error_description: "Authorization code already used" },
          400,
        );
      }

      if (
        codePayload.client_id !== clientId ||
        (redirectUri && codePayload.redirect_uri !== redirectUri)
      ) {
        return jsonResponse(
          request,
          { error: "invalid_grant", error_description: "client_id or redirect_uri mismatch" },
          400,
        );
      }

      if (!codeVerifier || codeVerifier.length < 43) {
        return jsonResponse(
          request,
          { error: "invalid_grant", error_description: "Missing or invalid PKCE code_verifier" },
          400,
        );
      }

      const computedChallenge = await computePkceS256(codeVerifier);
      const pkceMatches = await timingSafeEqualStrings(
        computedChallenge,
        codePayload.code_challenge,
      );
      if (!pkceMatches) {
        return jsonResponse(
          request,
          { error: "invalid_grant", error_description: "PKCE verification failed" },
          400,
        );
      }

      usedAuthCodes.set(codePayload.jti, codePayload.exp);
      if (env.COMMUTE_KV) {
        await env.COMMUTE_KV.put(usedKey, "1", { expirationTtl: 360 }).catch(() => {});
      }

      const audience = codePayload.resource || `${origin}/mcp`;
      const finalScope = codePayload.scope || "mcp:read mcp:write";
      const accessToken = await signPayload(
        {
          typ: "access",
          iss: origin,
          sub: "owner",
          aud: audience,
          client_id: clientId,
          scope: finalScope,
          iat: nowSec,
          exp: nowSec + ACCESS_TOKEN_TTL_SEC,
        } satisfies TokenPayload,
        tokenSecret,
        "at",
      );
      const refreshToken = await signPayload(
        {
          typ: "refresh",
          iss: origin,
          sub: "owner",
          aud: audience,
          client_id: clientId,
          scope: finalScope,
          iat: nowSec,
          exp: nowSec + REFRESH_TOKEN_TTL_SEC,
        } satisfies TokenPayload,
        tokenSecret,
        "rt",
      );

      return jsonResponse(request, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refreshToken,
        scope: finalScope,
      });
    }

    if (grantType === "refresh_token") {
      const refreshToken = body.refresh_token ?? "";
      const clientId = body.client_id || extractBasicClientId(request);
      const rtPayload = await verifyPayload<TokenPayload>(refreshToken, tokenSecret, "rt");
      const revokedBefore = await getRevokedBeforeSec(env);
      if (
        !rtPayload ||
        rtPayload.typ !== "refresh" ||
        rtPayload.iss !== origin ||
        nowSec >= rtPayload.exp ||
        (typeof rtPayload.iat === "number" && rtPayload.iat < revokedBefore) ||
        (clientId && rtPayload.client_id !== clientId)
      ) {
        return jsonResponse(
          request,
          { error: "invalid_grant", error_description: "Invalid, expired, or revoked refresh token" },
          400,
        );
      }

      const accessToken = await signPayload(
        {
          typ: "access",
          iss: origin,
          sub: rtPayload.sub,
          aud: rtPayload.aud,
          client_id: rtPayload.client_id,
          scope: rtPayload.scope,
          iat: nowSec,
          exp: nowSec + ACCESS_TOKEN_TTL_SEC,
        } satisfies TokenPayload,
        tokenSecret,
        "at",
      );
      const nextRefreshToken = await signPayload(
        {
          typ: "refresh",
          iss: origin,
          sub: rtPayload.sub,
          aud: rtPayload.aud,
          client_id: rtPayload.client_id,
          scope: rtPayload.scope,
          iat: nowSec,
          exp: nowSec + REFRESH_TOKEN_TTL_SEC,
        } satisfies TokenPayload,
        tokenSecret,
        "rt",
      );

      return jsonResponse(request, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: nextRefreshToken,
        scope: rtPayload.scope,
      });
    }

    return jsonResponse(request, { error: "unsupported_grant_type" }, 400);
  }

  return jsonResponse(request, { error: "not_found" }, 404);
}

function renderConsentPage(
  clientName: string,
  redirectUri: string,
  csrfToken: string,
  errorMessage?: string,
  status = 200,
): Response {
  const safeClient = escapeHtml(clientName);
  let callbackHost = redirectUri;
  try {
    callbackHost = new URL(redirectUri).host;
  } catch {
    // ignore
  }
  const safeHost = escapeHtml(callbackHost);
  const safeCsrf = escapeHtml(csrfToken);
  const errorBanner = errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : "";

  const html = `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授權連線 — 澳門個人通勤 MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang TC", sans-serif; background: #f5f5f7; color: #1d1d1f; margin: 0; padding: 24px; display: flex; min-height: 100vh; align-items: center; justify-content: center; box-sizing: border-box; }
    .card { background: #fff; border-radius: 16px; padding: 28px 24px; max-width: 390px; width: 100%; box-shadow: 0 8px 30px rgba(0,0,0,0.08); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #515154; line-height: 1.5; margin: 0 0 18px; }
    .client { font-weight: 600; color: #0071e3; }
    .host { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: #f2f2f7; padding: 2px 6px; border-radius: 6px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="password"], select { width: 100%; box-sizing: border-box; padding: 12px 14px; font-size: 15px; border: 1px solid #d2d2d7; border-radius: 10px; margin-bottom: 14px; background: #fff; }
    .err { background: #fff2f2; color: #c62828; border: 1px solid #ffcdd2; border-radius: 10px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; }
    .actions { display: flex; gap: 10px; margin-top: 4px; }
    button { flex: 1; padding: 12px; font-size: 15px; font-weight: 600; border-radius: 10px; border: 0; cursor: pointer; }
    .primary { background: #0071e3; color: #fff; }
    .secondary { background: #e8e8ed; color: #1d1d1f; }
  </style>
</head>
<body>
  <div class="card">
    <h1>授權連接澳門通勤助理</h1>
    <p><span class="client">${safeClient}</span> 請求存取你的澳門巴士、天氣與個人通勤工具（授權後將返回 <span class="host">${safeHost}</span>）。</p>
    ${errorBanner}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${safeCsrf}" />
      <label for="access_mode">授權範圍（OAuth Scope）</label>
      <select id="access_mode" name="access_mode">
        <option value="read_write" selected>查詢 ＋ 更新個人路線／健身包／打卡紀錄 (mcp:read mcp:write)</option>
        <option value="read_only">僅允許唯讀查詢 (mcp:read)</option>
      </select>
      <label for="passcode">個人通行密碼</label>
      <input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus placeholder="輸入你設定的 OWNER_PASSCODE" />
      <div class="actions">
        <button class="secondary" type="submit" name="action" value="deny" formnovalidate>取消</button>
        <button class="primary" type="submit" name="action" value="approve">確認授權</button>
      </div>
    </form>
  </div>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
    },
  });
}
