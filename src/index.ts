import {
  authenticateMcpRequest,
  handleOAuthRoute,
  isAnyAuthConfigured,
  isOAuthConfigured,
  resolveSafeCorsOrigin,
} from "./auth/oauth.js";
import { handleMcpHttpRequest } from "./mcp/server.js";
import { DsatProvider } from "./providers/dsat.js";
import { SmgWeatherProvider } from "./providers/smg.js";
import type { Env, FetchLike } from "./types.js";
import { nowMacauIso } from "./utils/time.js";

export interface WorkerRuntimeOptions {
  fetchFn?: FetchLike;
  nowFn?: () => Date;
  sleepFn?: (ms: number) => Promise<void>;
}

function withCors(request: Request, response: Response, allowWildcard = false): Response {
  const headers = new Headers(response.headers);
  const safeOrigin = resolveSafeCorsOrigin(request.headers.get("Origin"));
  if (!headers.has("Access-Control-Allow-Origin")) {
    if (safeOrigin) {
      headers.set("Access-Control-Allow-Origin", safeOrigin);
    } else if (allowWildcard) {
      headers.set("Access-Control-Allow-Origin", "*");
    }
  }
  if (!headers.has("Access-Control-Allow-Methods")) {
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  }
  if (!headers.has("Access-Control-Allow-Headers")) {
    headers.set(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    );
  }
  if (!headers.has("Access-Control-Expose-Headers")) {
    headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  }
  headers.set("Vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function createWorkerHandler(options: WorkerRuntimeOptions = {}) {
  const dsat = new DsatProvider({
    fetchFn: options.fetchFn,
    nowFn: options.nowFn,
    sleepFn: options.sleepFn,
  });
  const smg = new SmgWeatherProvider({
    fetchFn: options.fetchFn,
    nowFn: options.nowFn,
  });

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const origin = url.origin;
      const nowDate = options.nowFn ? options.nowFn() : new Date();
      const nowSec = Math.floor(nowDate.getTime() / 1000);

      // Passive health check: never probes DSAT directly (prevents amplification abuse)
      // and never exposes personal profile locations or secrets.
      if (url.pathname === "/healthz" && request.method === "GET") {
        return withCors(
          request,
          new Response(
            JSON.stringify({
              ok: true,
              service: "macau-commute-mcp",
              version: "2.6.1",
              checked_at: nowMacauIso(nowDate),
              auth_configured: isAnyAuthConfigured(env),
              oauth_enabled: isOAuthConfigured(env),
              kv_configured: Boolean(env.COMMUTE_KV),
              upstream: {
                dsat: {
                  last_success_at: dsat.lastSuccessAt,
                  healthy: dsat.lastError === null,
                },
                smg: {
                  last_success_at: smg.lastSuccessAt,
                  healthy: smg.lastError === null,
                },
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json; charset=utf-8" },
            },
          ),
          true,
        );
      }

      const oauthResponse = await handleOAuthRoute(request, env, origin, nowSec);
      if (oauthResponse) {
        return oauthResponse;
      }

      if (url.pathname === "/mcp") {
        if (request.method === "OPTIONS") {
          return withCors(request, new Response(null, { status: 204 }));
        }

        const auth = await authenticateMcpRequest(request, env, origin, nowSec);
        if (!auth.authorized) {
          return auth.response;
        }

        const mcpResponse = await handleMcpHttpRequest(request, {
          dsat,
          smg,
          env,
          grantedScopes: auth.scopes,
          nowFn: options.nowFn,
        });
        return withCors(request, mcpResponse);
      }

      return withCors(
        request,
        new Response(
          JSON.stringify({
            service: "macau-commute-mcp",
            version: "2.6.1",
            mcp_endpoint: `${origin}/mcp`,
            health: `${origin}/healthz`,
            oauth_metadata: `${origin}/.well-known/oauth-protected-resource`,
          }),
          {
            status: url.pathname === "/" ? 200 : 404,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          },
        ),
      );
    },
  };
}

const defaultHandler = createWorkerHandler();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return defaultHandler.fetch(request, env);
  },
};
