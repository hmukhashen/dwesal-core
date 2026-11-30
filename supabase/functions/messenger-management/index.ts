import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Hono } from "@hono/hono";
import { cors } from "jsr:@hono/hono/cors";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import * as log from "../_shared/logger.ts";
import type { OrganizationAddressIssue } from "../_shared/types/extra_types.ts";
import { Json } from "../_shared/db_types.ts";
import {
  createApiClient,
  createClient,
  createUnsecureClient,
} from "../_shared/supabase.ts";
import {
  buildAuthorizeUrl,
  disconnect,
  type MessengerLoginPayload,
  pagesConnectedBy,
  parseSignedRequest,
  performMessengerLogin,
} from "./login.ts";
import {
  type ManagementEnv,
  ownsAddress,
  requireRoles,
  requireScope,
} from "../_shared/management_auth.ts";

// Routes without the user/API-key middleware, each with its own auth:
// `authorize-url` only composes the public OAuth URL, and Meta's callbacks
// carry a signed_request.
const PUBLIC_SUFFIXES = [
  "/authorize-url",
  "/deauthorize",
  "/data-deletion",
  "/data-deletion/status",
];

const app = new Hono<ManagementEnv>();

app.use("*", cors());

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    log.error(
      `${c.req.method} ${c.req.path} → ${err.status}: ${err.message}`,
      err.cause,
    );
    return c.json(
      { message: err.message, cause: err.cause as Json },
      err.status,
    );
  }

  log.error(`Unhandled error on ${c.req.method} ${c.req.path}`, err);
  return c.json({ message: "Internal Server Error" }, 500);
});

// Validate user or API key (skipped for the public routes above).
app.use("*", async (c, next) => {
  if (PUBLIC_SUFFIXES.some((suffix) => c.req.path.endsWith(suffix))) {
    await next();
    return;
  }

  const token = c.req.header("Authorization")?.replace("Bearer ", "");

  if (!token) {
    throw new HTTPException(401, { message: "Missing authorization token" });
  }

  c.set("token", token);

  if (token.startsWith("eyJ")) {
    const client = createClient(c.req.raw);

    const { data: { user }, error: userError } = await client.auth.getUser();

    if (userError || !user) {
      throw new HTTPException(401, {
        message: "Invalid JWT",
        cause: userError,
      });
    }

    c.set("user", user);
    c.set("supabase", client);

    await next();
    return;
  }

  const client = createApiClient(c.req.raw);

  const { data: apiKey, error: apiKeyError } = await client
    .from("api_keys")
    .select()
    .eq("key", token)
    .maybeSingle();

  if (apiKeyError || !apiKey) {
    throw new HTTPException(401, {
      message: "Invalid API key",
      cause: apiKeyError,
    });
  }

  c.set("apiKey", apiKey);
  c.set("supabase", client);

  await next();
});

app.get("/messenger-management/authorize-url", (c) => {
  const redirect_uri = c.req.query("redirect_uri");

  if (!redirect_uri) {
    throw new HTTPException(400, {
      message: "Missing 'redirect_uri' query param",
    });
  }

  return c.json({
    url: buildAuthorizeUrl(
      redirect_uri,
      c.req.query("state"),
      c.req.query("application_id"),
    ),
  });
});

// Connect the Pages the person grants. agent_id makes them a member's
// personal channels; absent connects the org's, admin+.
app.post(
  "/messenger-management/signup",
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const payload = await c.req.json<MessengerLoginPayload>();
    log.info("Messenger login payload", {
      organization_id: payload.organization_id,
      agent_id: payload.agent_id,
    });

    await requireScope(
      c,
      payload.organization_id,
      payload.agent_id,
      requireRoles(["admin", "owner"]),
    );

    const client = createUnsecureClient();

    try {
      const addresses = await performMessengerLogin(client, payload);
      return c.json({ addresses });
    } catch (error) {
      if (error instanceof HTTPException) {
        await client
          .from("logs")
          .insert({
            organization_id: payload.organization_id,
            category: "login",
            service: "messenger",
            level: "error",
            message: error.message,
            metadata: error.cause as Json,
          })
          .throwOnError();
      } else {
        log.error("Messenger login failed", error);
      }

      throw error;
    }
  },
);

// Disconnect a Page. A member disconnects their own; admin+ any.
app.delete(
  "/messenger-management/signup",
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const payload = await c.req.json<
      { organization_id: string; page_id: string }
    >();
    log.info("Messenger disconnect payload", payload);

    if (!payload.page_id) {
      throw new HTTPException(400, { message: "Missing 'page_id' body param" });
    }

    if (
      !await ownsAddress(
        c,
        payload.organization_id,
        "messenger",
        payload.page_id,
      )
    ) {
      await requireRoles(["admin", "owner"])(c, () => Promise.resolve());
    }

    return c.json(await disconnect(createUnsecureClient(), payload));
  },
);

// Meta compliance callbacks (authenticated by the signed_request HMAC). They
// name the Facebook user who removed the app, not a Page.

app.post("/messenger-management/deauthorize", async (c) => {
  const body = await c.req.parseBody();
  const signedRequest = body["signed_request"];

  if (typeof signedRequest !== "string") {
    throw new HTTPException(400, { message: "Missing 'signed_request'" });
  }

  const payload = await parseSignedRequest(signedRequest);

  if (!payload?.user_id) {
    throw new HTTPException(400, { message: "Invalid signed_request" });
  }

  log.info("Messenger deauthorize", { user_id: payload.user_id });

  const client = createUnsecureClient();
  const issue: OrganizationAddressIssue = { reason: "removed" };

  await client
    .from("organizations_addresses")
    .update({ status: "disconnected", issue, extra: { access_token: null } })
    .eq("service", "messenger")
    .eq("extra->>connected_by_user_id", payload.user_id)
    .eq("status", "connected");

  return c.json({ success: true });
});

app.post("/messenger-management/data-deletion", async (c) => {
  const body = await c.req.parseBody();
  const signedRequest = body["signed_request"];

  if (typeof signedRequest !== "string") {
    throw new HTTPException(400, { message: "Missing 'signed_request'" });
  }

  const payload = await parseSignedRequest(signedRequest);

  if (!payload?.user_id) {
    throw new HTTPException(400, { message: "Invalid signed_request" });
  }

  log.info("Messenger data deletion request", { user_id: payload.user_id });

  const client = createUnsecureClient();
  const pages = await pagesConnectedBy(client, payload.user_id);

  for (const page of pages) {
    await client
      .from("organizations_addresses")
      .delete()
      .eq("organization_id", page.organization_id)
      .eq("address", page.address)
      .eq("service", "messenger")
      .throwOnError();
  }

  const confirmation_code = crypto.randomUUID();
  const origin = new URL(c.req.url).origin;
  const url =
    `${origin}/messenger-management/data-deletion/status?code=${confirmation_code}`;

  return c.json({ url, confirmation_code });
});

app.get("/messenger-management/data-deletion/status", (c) => {
  return c.json({
    status: "Facebook Messenger data deletion request processed.",
    confirmation_code: c.req.query("code"),
  });
});

Deno.serve(app.fetch);
