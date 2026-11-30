import * as log from "../_shared/logger.ts";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import { ContentfulStatusCode } from "jsr:@hono/hono/utils/http-status";
import { decodeBase64Url } from "@std/encoding/base64url";
import {
  canConnect,
  isQuotaError,
  recordRefusedConnection,
} from "../_shared/connections.ts";
import type {
  createClient,
  MessengerOrganizationAddressExtra,
  OrganizationAddressRow,
} from "../_shared/supabase.ts";

const API_VERSION = "v25.0";
const GRAPH = `https://graph.facebook.com/${API_VERSION}`;
// Messenger runs on the Facebook app the WhatsApp Embedded Signup uses.
const APP_ID = Deno.env.get("META_APP_ID");
const APP_SECRET = Deno.env.get("META_APP_SECRET");

// Asked of the person connecting: the Pages they pick, their messages, and
// the comments on their posts (read, and answered in public or in private).
export const SCOPES = [
  "pages_show_list",
  "pages_messaging",
  "pages_manage_metadata",
  "pages_read_engagement",
  "pages_manage_engagement",
  "pages_read_user_content",
  "business_management",
];

const MESSAGING_FIELDS = [
  "messages",
  "messaging_postbacks",
  "message_reads",
  "message_deliveries",
  "message_echoes",
  "message_reactions",
  "messaging_referrals",
];

// A Page the person may message for: one of its tasks says so. Pages owned
// through a business may list no tasks at all, and are kept.
const MESSAGING_TASKS = new Set(["MESSAGING", "MANAGE"]);

type Client = ReturnType<typeof createClient>;

/**
 * The Facebook app's credentials, mirroring whatsapp-management: one app is
 * the common case, but META_APP_ID/META_APP_SECRET may hold several
 * pipe-separated values.
 */
function resolveAppCredentials(
  application_id?: string,
): { app_id: string; app_secret: string } {
  if (!APP_ID || !APP_SECRET) {
    throw new HTTPException(401, {
      message: "META_APP_ID or META_APP_SECRET environment variable not set",
    });
  }

  const ids = APP_ID.split("|");
  const secrets = APP_SECRET.split("|");

  if (ids.length !== secrets.length) {
    throw new HTTPException(500, {
      message:
        "META_APP_ID and META_APP_SECRET environment variables must have the same number of elements, separated by '|'",
    });
  }

  let idIndex = 0;

  if (application_id) {
    idIndex = ids.indexOf(application_id);

    if (idIndex === -1) {
      throw new HTTPException(500, {
        message:
          `Could not find application id '${application_id}' in META_APP_ID environment variable`,
      });
    }
  }

  return { app_id: ids[idIndex], app_secret: secrets[idIndex] };
}

async function graphGet<T>(
  url: URL,
  failure: string,
): Promise<T> {
  const response = await fetch(url);

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: failure,
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json() as T;
}

type UserToken = { access_token: string; expires_in?: number };

// Step 1: the code for a short-lived user token.
function exchangeCode(
  app_id: string,
  app_secret: string,
  code: string,
  redirect_uri: string,
): Promise<UserToken> {
  const url = new URL(`${GRAPH}/oauth/access_token`);
  url.searchParams.set("client_id", app_id);
  url.searchParams.set("client_secret", app_secret);
  url.searchParams.set("redirect_uri", redirect_uri);
  url.searchParams.set("code", code);

  return graphGet(url, "Could not exchange the code for a user token");
}

// Step 2: a long-lived user token, so the Page tokens taken from it never
// expire.
function exchangeForLongLived(
  app_id: string,
  app_secret: string,
  token: string,
): Promise<UserToken> {
  const url = new URL(`${GRAPH}/oauth/access_token`);
  url.searchParams.set("grant_type", "fb_exchange_token");
  url.searchParams.set("client_id", app_id);
  url.searchParams.set("client_secret", app_secret);
  url.searchParams.set("fb_exchange_token", token);

  return graphGet(url, "Could not exchange for a long-lived user token");
}

async function grantedScopes(token: string): Promise<string[]> {
  const url = new URL(`${GRAPH}/me/permissions`);
  url.searchParams.set("access_token", token);

  try {
    const { data } = await graphGet<
      { data?: { permission: string; status: string }[] }
    >(url, "Could not read the granted permissions");

    return (data ?? []).filter((p) => p.status === "granted").map((p) =>
      p.permission
    );
  } catch (error) {
    log.warn("Could not read the granted permissions", error);
    return [];
  }
}

type Page = {
  id: string;
  name?: string;
  access_token?: string;
  tasks?: string[];
  picture?: { data?: { url?: string } };
};

// Step 3: the Pages the person granted, each with its own token.
async function listPages(token: string): Promise<Page[]> {
  const pages: Page[] = [];
  let next: string | undefined = (() => {
    const url = new URL(`${GRAPH}/me/accounts`);
    url.searchParams.set("fields", "id,name,access_token,tasks,picture{url}");
    url.searchParams.set("limit", "100");
    url.searchParams.set("access_token", token);
    return url.toString();
  })();

  // A person rarely manages more than a few Pages; ten pages of a hundred is
  // plenty, and bounds a runaway cursor.
  for (let i = 0; next && i < 10; i++) {
    const body: { data?: Page[]; paging?: { next?: string } } = await graphGet(
      new URL(next),
      "Could not list the Facebook Pages",
    );
    pages.push(...(body.data ?? []));
    next = body.paging?.next;
  }

  return pages;
}

/**
 * Step 4: the Page's events reach our webhook. Comments ride the `feed`
 * field, which needs more than messaging does: a Page that refuses it still
 * connects, for its messages.
 */
async function subscribePage(page_id: string, token: string) {
  const subscribe = async (fields: string[]) => {
    const url = new URL(`${GRAPH}/${page_id}/subscribed_apps`);
    url.searchParams.set("subscribed_fields", fields.join(","));
    url.searchParams.set("access_token", token);

    const response = await fetch(url, { method: "POST" });

    if (!response.ok) {
      throw new HTTPException(response.status as ContentfulStatusCode, {
        message: "Could not subscribe the Page to webhooks",
        cause: await response.json().catch(() => ({})),
      });
    }
  };

  try {
    await subscribe([...MESSAGING_FIELDS, "feed"]);
  } catch (error) {
    log.warn("The Page refused the feed field; subscribing messages only", {
      page_id,
      error: error instanceof HTTPException ? error.cause : String(error),
    });
    await subscribe(MESSAGING_FIELDS);
  }
}

async function unsubscribePage(page_id: string, token: string) {
  const url = new URL(`${GRAPH}/${page_id}/subscribed_apps`);
  url.searchParams.set("access_token", token);

  const response = await fetch(url, { method: "DELETE" });

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not unsubscribe the Page from webhooks",
      cause: await response.json().catch(() => ({})),
    });
  }
}

/**
 * Facebook Login's dialog. The frontend redirects the person here; Facebook
 * redirects back to `redirect_uri` with a `code`.
 */
export function buildAuthorizeUrl(
  redirect_uri: string,
  state?: string,
  application_id?: string,
): string {
  const { app_id } = resolveAppCredentials(application_id);

  const url = new URL(`https://www.facebook.com/${API_VERSION}/dialog/oauth`);
  url.searchParams.set("client_id", app_id);
  url.searchParams.set("redirect_uri", redirect_uri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPES.join(","));
  if (state) url.searchParams.set("state", state);

  return url.toString();
}

export type MessengerLoginPayload = {
  code: string;
  redirect_uri: string;
  organization_id: string;
  application_id?: string;
  /** Connects the Pages as this member's personal channels. */
  agent_id?: string;
  /** The onboarding link this signup came through; absent in the app. */
  onboarding_token_id?: string;
};

/**
 * Runs Facebook Login end to end and connects every Page the person granted
 * that they can message for, one organizations_addresses row each.
 */
export async function performMessengerLogin(
  client: Client,
  payload: MessengerLoginPayload,
): Promise<OrganizationAddressRow[]> {
  if (!payload.code) {
    throw new HTTPException(400, { message: "Missing 'code' body param!" });
  }

  if (!payload.redirect_uri) {
    throw new HTTPException(400, {
      message: "Missing 'redirect_uri' body param!",
    });
  }

  if (!payload.organization_id) {
    throw new HTTPException(400, {
      message: "Missing 'organization_id' body param!",
    });
  }

  const { app_id, app_secret } = resolveAppCredentials(payload.application_id);
  const ctx = { organization_id: payload.organization_id };

  log.info("Step 1: Exchange the code for a user token", ctx);
  const short = await exchangeCode(
    app_id,
    app_secret,
    payload.code,
    payload.redirect_uri,
  );

  log.info("Step 2: Exchange it for a long-lived user token", ctx);
  const user = await exchangeForLongLived(
    app_id,
    app_secret,
    short.access_token,
  );

  const me = await graphGet<{ id: string }>(
    (() => {
      const url = new URL(`${GRAPH}/me`);
      url.searchParams.set("fields", "id");
      url.searchParams.set("access_token", user.access_token);
      return url;
    })(),
    "Could not read the Facebook user",
  );
  const scopes = await grantedScopes(user.access_token);

  log.info("Step 3: List the granted Pages", ctx);
  const pages = (await listPages(user.access_token)).filter((page) =>
    page.access_token &&
    (!page.tasks || page.tasks.some((task) => MESSAGING_TASKS.has(task)))
  );

  if (pages.length === 0) {
    throw new HTTPException(400, {
      message: "No Facebook Page with messaging permission was granted",
    });
  }

  const connected: OrganizationAddressRow[] = [];
  let refused = 0;
  let firstError: unknown;

  for (const page of pages) {
    // Before anything changes at Meta, as Instagram does.
    if (
      !(await canConnect(client, payload.organization_id, "messenger", {
        address: page.id,
      }))
    ) {
      await recordRefusedConnection(
        client,
        payload.organization_id,
        "messenger",
        page.id,
      );
      refused++;
      continue;
    }

    try {
      log.info("Step 4: Subscribe the Page to webhooks", {
        ...ctx,
        page_id: page.id,
      });
      await subscribePage(page.id, page.access_token!);

      const picture = page.picture?.data?.url;
      const extra: MessengerOrganizationAddressExtra = {
        page_id: page.id,
        name: page.name,
        picture: picture?.startsWith("https://") ? picture : null,
        username: null,
        access_token: page.access_token,
        connected_by_user_id: me.id,
        scopes,
        onboarding_token_id: payload.onboarding_token_id ?? null,
      };

      const { data, error } = await client
        .from("organizations_addresses")
        .upsert({
          service: "messenger",
          address: page.id,
          organization_id: payload.organization_id,
          agent_id: payload.agent_id ?? null,
          status: "connected",
          issue: null,
          extra,
        })
        .select()
        .single();

      if (error) {
        if (isQuotaError(error)) {
          await recordRefusedConnection(
            client,
            payload.organization_id,
            "messenger",
            page.id,
          );
          refused++;
          continue;
        }

        throw new HTTPException(500, {
          message: "Could not persist the Facebook Page",
          cause: error,
        });
      }

      connected.push(data);

      await client.from("logs").insert({
        organization_id: payload.organization_id,
        organization_address: page.id,
        category: "login",
        service: "messenger",
        level: "info",
        message: "Facebook Page connected",
      });
    } catch (error) {
      log.error("Could not connect a Facebook Page", {
        ...ctx,
        page_id: page.id,
        error: error instanceof HTTPException ? error.cause : String(error),
      });
      firstError ??= error;
    }
  }

  if (connected.length === 0) {
    if (firstError) throw firstError;
    if (refused) {
      throw new HTTPException(402, {
        message: "Usage limit reached for organizations_addresses",
      });
    }
  }

  log.info("Pages connected", { ...ctx, connected: connected.length, refused });

  return connected;
}

/**
 * Disconnects a Page: best-effort webhook unsubscribe, then the row turns
 * disconnected and forgets its token.
 */
export async function disconnect(
  client: Client,
  payload: { organization_id: string; page_id: string },
) {
  const { organization_id, page_id } = payload;

  const { data: row } = await client
    .from("organizations_addresses")
    .select("extra")
    .eq("organization_id", organization_id)
    .eq("address", page_id)
    .eq("service", "messenger")
    .single()
    .throwOnError();

  const token = (row.extra as MessengerOrganizationAddressExtra | null)
    ?.access_token;

  if (token) {
    try {
      await unsubscribePage(page_id, token);
    } catch (error) {
      log.warn("Could not unsubscribe the Page during disconnect", {
        organization_id,
        page_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const { data } = await client
    .from("organizations_addresses")
    .update({ status: "disconnected", extra: { access_token: null } })
    .eq("organization_id", organization_id)
    .eq("address", page_id)
    .eq("service", "messenger")
    .select()
    .single()
    .throwOnError();

  return data;
}

/** The Pages a Facebook user connected (Meta's callbacks name the user). */
export async function pagesConnectedBy(client: Client, user_id: string) {
  const { data } = await client
    .from("organizations_addresses")
    .select("organization_id, address")
    .eq("service", "messenger")
    .eq("extra->>connected_by_user_id", user_id)
    .throwOnError();

  return data;
}

type SignedRequest = {
  user_id?: string;
  algorithm?: string;
  issued_at?: number;
};

/**
 * Parses and verifies a Meta `signed_request` (deauthorize and data deletion
 * callbacks): `<base64url(hmac)>.<base64url(payload)>`, HMAC-SHA256 of the
 * payload segment with the app secret. Tries every configured secret.
 */
export async function parseSignedRequest(
  signedRequest: string,
): Promise<SignedRequest | null> {
  if (!APP_SECRET) {
    log.warn("META_APP_SECRET environment variable not set");
    return null;
  }

  const [encodedSig, encodedPayload] = signedRequest.split(".");
  if (!encodedSig || !encodedPayload) return null;

  const encoder = new TextEncoder();
  const provided = decodeBase64Url(encodedSig);

  for (const secret of APP_SECRET.split("|")) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const expected = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, encoder.encode(encodedPayload)),
    );

    if (expected.length !== provided.length) continue;

    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ provided[i];
    if (diff !== 0) continue;

    return JSON.parse(
      new TextDecoder().decode(decodeBase64Url(encodedPayload)),
    );
  }

  log.warn("signed_request signature did not verify against any app secret");
  return null;
}
