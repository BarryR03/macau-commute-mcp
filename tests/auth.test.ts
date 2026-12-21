import { describe, expect, it } from "vitest";
import { computePkceS256 } from "../src/auth/crypto.js";
import { createWorkerHandler } from "../src/index.js";
import type { Env } from "../src/types.js";

const ORIGIN = "https://macau-commute-mcp.example.workers.dev";
const MUSE_CALLBACK = "https://agent.meta.ai/api/hatch/oauth/callback";

const TEST_ENV: Env = {
  OWNER_PASSCODE: "macau-secret-2026",
  TOKEN_SECRET: "super-long-random-hmac-signing-secret-1234567890",
  PERSONAL_API_KEY: "my-personal-static-api-key-9999",
};

describe("OAuth 2.1 + PKCE + Bearer authentication", () => {
  it("fails closed with 503 when no auth secrets are configured", async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST" }), {});
    expect(res.status).toBe(503);
  });

  it("returns 401 with RFC 9728 WWW-Authenticate resource_metadata on unauthenticated /mcp probe", async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST" }), TEST_ENV);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
    );
  });

  it("completes full Meta Muse OAuth 2.1 DCR + PKCE S256 + refresh token lifecycle", async () => {
    const worker = createWorkerHandler({ nowFn: () => new Date("2026-12-12T14:00:00Z") });

    // 1. Discovery metadata
    const prm = await worker.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource`),
      TEST_ENV,
    );
    expect(prm.status).toBe(200);
    const prmBody = (await prm.json()) as { resource: string; authorization_servers: string[] };
    expect(prmBody.resource).toBe(`${ORIGIN}/mcp`);
    expect(prmBody.authorization_servers).toEqual([ORIGIN]);

    const asMeta = await worker.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
      TEST_ENV,
    );
    expect(asMeta.status).toBe(200);
    const asBody = (await asMeta.json()) as {
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asBody.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(asBody.code_challenge_methods_supported).toContain("S256");

    // 2. Reject insecure non-HTTPS / fragment redirect_uri during DCR
    const badReg = await worker.fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
      }),
      TEST_ENV,
    );
    expect(badReg.status).toBe(400);

    // 3. Register Meta Muse client via DCR
    const regRes = await worker.fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Meta Muse",
          redirect_uris: [MUSE_CALLBACK],
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: "none",
        }),
      }),
      TEST_ENV,
    );
    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as { client_id: string };
    expect(regBody.client_id.startsWith("mc.")).toBe(true);

    // 4. GET /oauth/authorize renders consent form with CSRF token
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-extra-entropy-12345";
    const challenge = await computePkceS256(verifier);
    const authUrl = new URL(`${ORIGIN}/oauth/authorize`);
    authUrl.searchParams.set("client_id", regBody.client_id);
    authUrl.searchParams.set("redirect_uri", MUSE_CALLBACK);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "xyz-state");
    authUrl.searchParams.set("scope", "mcp");
    authUrl.searchParams.set("resource", `${ORIGIN}/mcp`);

    const consentRes = await worker.fetch(new Request(authUrl.toString()), TEST_ENV);
    expect(consentRes.status).toBe(200);
    // Regression check: CSP form-action must allow HTTPS OAuth 302 callback redirects in Safari/Chrome
    expect(consentRes.headers.get("Content-Security-Policy")).toContain("form-action 'self' https:");
    const html = await consentRes.text();
    const csrfMatch = /name="csrf_token" value="([^"]+)"/.exec(html);
    expect(csrfMatch?.[1]).toBeTruthy();
    const csrfToken = csrfMatch![1]!;

    // 5. Wrong passcode is rejected with 401
    const wrongPassRes = await worker.fetch(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          passcode: "wrong-pass",
          action: "approve",
        }),
      }),
      TEST_ENV,
    );
    expect(wrongPassRes.status).toBe(401);

    // 6. Correct passcode redirects with authorization code
    const approveRes = await worker.fetch(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          passcode: TEST_ENV.OWNER_PASSCODE!,
          action: "approve",
        }),
      }),
      TEST_ENV,
    );
    expect(approveRes.status).toBe(302);
    const loc = new URL(approveRes.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe(MUSE_CALLBACK);
    expect(loc.searchParams.get("state")).toBe("xyz-state");
    const code = loc.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 7. Token exchange fails with wrong PKCE verifier
    const badPkce = await worker.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: regBody.client_id,
          redirect_uri: MUSE_CALLBACK,
          code_verifier: "wrong-verifier-with-enough-length-000000000000000000000",
        }),
      }),
      TEST_ENV,
    );
    expect(badPkce.status).toBe(400);

    // 8. Token exchange succeeds with valid PKCE verifier (testing JSON body fallback too)
    const tokenRes = await worker.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code,
          client_id: regBody.client_id,
          redirect_uri: MUSE_CALLBACK,
          code_verifier: verifier,
        }),
      }),
      TEST_ENV,
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toBeTruthy();

    // 9. Authorization code replay is rejected
    const replayRes = await worker.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: regBody.client_id,
          redirect_uri: MUSE_CALLBACK,
          code_verifier: verifier,
        }),
      }),
      TEST_ENV,
    );
    expect(replayRes.status).toBe(400);

    // 10. Refresh token grants new access token
    const refreshRes = await worker.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: regBody.client_id,
        }),
      }),
      TEST_ENV,
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string };
    expect(refreshed.access_token).toBeTruthy();

    // 11. Access token authorizes /mcp JSON-RPC initialize
    const mcpRes = await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refreshed.access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "Meta Muse", version: "1.0.0" },
          },
        }),
      }),
      TEST_ENV,
    );
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { result: { serverInfo: { name: string } } };
    expect(mcpJson.result.serverInfo.name).toBe("macau-commute-mcp");
  });
});
