import { handleAdmin } from "./admin";
import {
  handleChangePassword,
  handleLogin,
  handleLogout,
  handleMe,
  validateSession,
} from "./auth";
import {
  handleBaruchDeleteHistory,
  handleBaruchHistory,
  handleBaruchInitiate,
  handleBaruchStream,
} from "./baruch";
import {
  handleDeleteHistory,
  handleDeleteMemory,
  handleHistory,
  handleStream,
} from "./chat";
import { handleConfig } from "./config";
import type { Env } from "./helpers";
import {
  authErrorResponse,
  engineKeyMissingResponse,
  errorResponse,
  requireSameOrigin,
} from "./helpers";
import { withNoIndex } from "./noindex";
import { handleShareConfig } from "./share-config";

/** Every `/api/*` route. Wrapped by the default export below. */
const router = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Auth endpoints (some require session — see individual handlers)
    if (url.pathname.startsWith("/api/auth/")) {
      const blocked = requireSameOrigin(request);
      if (blocked) return blocked;

      if (url.pathname === "/api/auth/login") {
        return handleLogin(request, env);
      }
      if (url.pathname === "/api/auth/logout") {
        return handleLogout(request, env);
      }
      if (url.pathname === "/api/auth/me") {
        return handleMe(request, env);
      }
      if (url.pathname === "/api/auth/change-password") {
        return handleChangePassword(request, env);
      }
      return errorResponse("Not found", 404);
    }

    // Admin endpoints — dual-auth (X-Admin-Secret OR session-cookie + isAdmin).
    // handleAdmin enforces same-origin internally only on the cookie path.
    if (url.pathname.startsWith("/api/admin/")) {
      return handleAdmin(request, env, url.pathname);
    }

    // Chat endpoints — session required
    if (
      url.pathname === "/api/chat/stream" ||
      url.pathname === "/api/chat/history" ||
      url.pathname === "/api/chat/memory"
    ) {
      const blocked = requireSameOrigin(request);
      if (blocked) return blocked;

      const session = await validateSession(request, env);
      if (!session) {
        return errorResponse("Unauthorized", 401);
      }
      const keyMissing = engineKeyMissingResponse(env, url.pathname);
      if (keyMissing) return keyMissing;

      if (url.pathname === "/api/chat/stream") {
        return handleStream(request, env, session);
      }
      if (url.pathname === "/api/chat/history") {
        if (request.method === "DELETE") {
          return handleDeleteHistory(request, env, session);
        }
        return handleHistory(request, env, session);
      }
      // /api/chat/memory
      if (request.method === "DELETE") {
        return handleDeleteMemory(request, env, session);
      }
      return errorResponse("Method not allowed", 405);
    }

    // Config endpoints — session required
    if (url.pathname.startsWith("/api/config/")) {
      // The BFF's own 401 / 403 carry a machine-readable `code` (#345;
      // `requireSameOrigin` builds its 403 the same way). Engine responses
      // passed through are left as they are.
      const blocked = requireSameOrigin(request);
      if (blocked) return blocked;

      const session = await validateSession(request, env);
      if (!session) return authErrorResponse("Unauthorized", 401);
      // Route label only: config paths can carry user ids.
      const keyMissing = engineKeyMissingResponse(env, "/api/config/*");
      if (keyMissing) return keyMissing;

      return handleConfig(request, env, session, url.pathname);
    }

    // Baruch chat endpoints — session required
    if (
      url.pathname === "/api/baruch/stream" ||
      url.pathname === "/api/baruch/history" ||
      url.pathname === "/api/baruch/initiate"
    ) {
      const blocked = requireSameOrigin(request);
      if (blocked) return blocked;

      const session = await validateSession(request, env);
      if (!session) {
        return errorResponse("Unauthorized", 401);
      }

      if (url.pathname === "/api/baruch/stream") {
        return handleBaruchStream(request, env, session);
      }
      if (url.pathname === "/api/baruch/initiate") {
        return handleBaruchInitiate(request, env, session);
      }
      // /api/baruch/history
      if (request.method === "DELETE") {
        return handleBaruchDeleteHistory(request, env, session);
      }
      return handleBaruchHistory(request, env, session);
    }

    // #311 — share config (WhatsApp number + gateway org). Read-only,
    // session-gated like every other API route; nothing goes upstream.
    if (url.pathname === "/api/share-config") {
      const blocked = requireSameOrigin(request);
      if (blocked) return blocked;
      const session = await validateSession(request, env);
      if (!session) {
        // The BFF's own 401, coded like every other route's.
        return authErrorResponse("Unauthorized", 401);
      }
      if (request.method !== "GET") {
        return errorResponse("Method not allowed", 405);
      }
      return handleShareConfig(env);
    }

    if (url.pathname.startsWith("/api/")) {
      return errorResponse("Not found", 404);
    }

    // Non-API routes are handled by the static asset serving (SPA mode)
    return new Response("Not found", { status: 404 });
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withNoIndex(await router.fetch(request, env));
  },
};
