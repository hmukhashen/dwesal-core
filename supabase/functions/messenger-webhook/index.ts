import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { timingSafeEqual } from "../_shared/crypto.ts";
import { flagExpiredToken } from "../_shared/instagram.ts";
import {
  type CommentPart,
  type ContactAddressInsert,
  createUnsecureClient,
  type Database,
  type IncomingMessage,
  type MessageInsert,
  type MessengerAttachment,
  type MessengerContactAddressExtra,
  type MessengerEntry,
  type MessengerEvent,
  type MessengerFeedValue,
  type MessengerMessage,
  type MessengerWebhookPayload,
  type OrganizationAddressRow,
  type OutgoingMessage,
  type Part,
} from "../_shared/supabase.ts";
import {
  fetchMedia,
  logUnstored,
  MAX_STORAGE_UPLOAD_SIZE,
  storePostThumbnail,
  uploadToStorage,
  withoutMedia,
} from "../_shared/media.ts";

const API_VERSION = "v25.0";
const GRAPH = `https://graph.facebook.com/${API_VERSION}`;
const VERIFY_TOKEN = Deno.env.get("MESSENGER_VERIFY_TOKEN") ??
  Deno.env.get("WHATSAPP_VERIFY_TOKEN");
const APP_SECRET = Deno.env.get("META_APP_SECRET");

// A contact's profile is read again once older than this.
const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
// A read receipt marks at most this many earlier messages read.
const READ_ROWS = 50;

type Comment = MessengerFeedValue & {
  comment_id: string;
  from: { id: string; name?: string };
};

async function buildOrgAddressMap(
  client: SupabaseClient<Database>,
  addresses: string[],
): Promise<Map<string, OrganizationAddressRow>> {
  if (addresses.length === 0) return new Map();

  const { data } = await client
    .from("organizations_addresses")
    .select()
    .in("address", addresses)
    .eq("status", "connected")
    .eq("service", "messenger")
    .order("created_at", { ascending: false })
    .throwOnError();

  const map = new Map<string, OrganizationAddressRow>();
  for (const row of data) {
    if (!map.has(row.address)) map.set(row.address, row);
  }
  return map;
}

/** An entry's new comments on the Page's posts that say who wrote them. */
function extractComments(entry: MessengerEntry): Comment[] {
  return (entry.changes ?? []).flatMap((change) => {
    const v = change.value;
    return change.field === "feed" && v?.item === "comment" &&
        v.verb === "add" && v.comment_id && v.from?.id
      ? [v as Comment]
      : [];
  });
}

function collectOrgAddresses(payload: MessengerWebhookPayload): string[] {
  const ids = new Set<string>();
  for (const entry of payload.entry) {
    ids.add(entry.id);
    for (const event of entry.messaging ?? []) {
      ids.add(event.recipient.id);
      ids.add(event.sender.id);
    }
  }
  return Array.from(ids);
}

Deno.serve(async (request) => {
  switch (request.method) {
    case "GET":
      return verifyToken(request);
    case "POST":
      return await processMessage(request);
  }

  return new Response("Method not implemented", { status: 501 });
});

function verifyToken(request: Request): Response {
  if (!VERIFY_TOKEN) {
    log.warn("MESSENGER_VERIFY_TOKEN environment variable not set");
  }

  const params = new URL(request.url).searchParams;

  if (
    VERIFY_TOKEN &&
    params.get("hub.mode") === "subscribe" &&
    params.get("hub.verify_token") === VERIFY_TOKEN
  ) {
    return new Response(params.get("hub.challenge"));
  }

  return new Response("Verification failed, tokens do not match", {
    status: 403,
  });
}

/**
 * Meta signs the body with the Facebook app's secret. Every configured
 * secret is tried (META_APP_SECRET may list several, pipe-separated).
 */
async function validateWebhookSignature(
  request: Request,
  body: string,
): Promise<boolean> {
  if (!APP_SECRET) {
    log.warn("META_APP_SECRET environment variable not set");
    return false;
  }

  const signature = request.headers.get("X-Hub-Signature-256");
  if (!signature) {
    log.warn("Missing X-Hub-Signature-256 header");
    return false;
  }

  const received = signature.replace("sha256=", "");
  const encoder = new TextEncoder();
  const data = encoder.encode(body);

  try {
    for (const secret of APP_SECRET.split("|")) {
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const hmac = await crypto.subtle.sign("HMAC", key, data);
      const expected = Array.from(new Uint8Array(hmac))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      if (timingSafeEqual(received, expected)) return true;
    }
  } catch (error) {
    log.error(
      "Error validating webhook signature",
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }

  // Never log the expected signature: it would let a reader replay the body.
  log.warn("Invalid webhook signature", { received });
  return false;
}

/** Downloads an attachment's public CDN url into internal storage. */
async function downloadMediaItem({
  organization_id,
  message,
  client,
}: {
  organization_id: string;
  message: MessageInsert;
  client: SupabaseClient;
}): Promise<MessageInsert> {
  if (message.content.type !== "file") return message;

  const url = message.content.file.uri;
  const file = await fetchMedia(url);

  message.content.file.size = file.size;
  if (file.type) message.content.file.mime_type = file.type;

  if (file.size > MAX_STORAGE_UPLOAD_SIZE) {
    const sizeMB = (file.size / (1000 * 1000)).toFixed(1);
    const limitMB = (MAX_STORAGE_UPLOAD_SIZE / (1000 * 1000)).toFixed(0);
    return withoutMedia(
      message,
      `File too large: ${sizeMB} MB (limit: ${limitMB} MB)`,
    );
  }

  message.content.file.uri = await uploadToStorage(
    client,
    organization_id,
    file,
    message.content.file.name,
  );

  return message;
}

type Profile = {
  first_name?: string;
  last_name?: string;
  profile_pic?: string;
};

/**
 * The customer's name and picture (User Profile API, with the Page token).
 * `tokenDead` marks Graph error 190: a revoked Page token, the earliest place
 * it shows.
 */
async function fetchProfile(
  psid: string,
  accessToken: string | null | undefined,
): Promise<{ profile?: Profile; tokenDead?: boolean }> {
  if (!accessToken) return {};

  try {
    const url = new URL(`${GRAPH}/${psid}`);
    url.searchParams.set("fields", "first_name,last_name,profile_pic");
    url.searchParams.set("access_token", accessToken);

    const response = await fetch(url);

    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as {
        error?: { code?: number };
      };
      log.warn(`Failed to fetch the Messenger profile of ${psid}`, body);
      return { tokenDead: body.error?.code === 190 };
    }

    return { profile: await response.json() as Profile };
  } catch (error) {
    log.warn(`Error fetching the Messenger profile of ${psid}`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

const MIME: Record<string, string> = {
  audio: "audio/mpeg",
  file: "application/pdf",
  image: "image/jpeg",
  video: "video/mp4",
};

/** An attachment as a part: media is a file to download, a link a text. */
function attachmentToPart(attachment: MessengerAttachment): Part | undefined {
  const url = attachment.payload?.url ?? attachment.url;

  if (attachment.type in MIME && url) {
    return {
      type: "file",
      kind: attachment.type === "file" ? "file" : attachment.type,
      file: {
        mime_type: MIME[attachment.type],
        uri: url,
        ...(attachment.title && { name: attachment.title }),
        size: 0,
      },
    } as Part;
  }

  // A shared link or post: the person sent a page, not a file.
  if (url) {
    const title = attachment.title ?? attachment.payload?.title;
    return {
      type: "text",
      kind: "text",
      text: title ? `${title}\n${url}` : url,
    };
  }

  return undefined;
}

function messageToContent(msg: MessengerMessage): IncomingMessage | undefined {
  const base = {
    version: "1" as const,
    ...(msg.reply_to?.mid && { re_message_id: msg.reply_to.mid }),
    ...(msg.referral && { referral: msg.referral }),
  };

  if (msg.quick_reply) {
    return {
      ...base,
      type: "data",
      kind: "button",
      data: { text: msg.text ?? "", payload: msg.quick_reply.payload },
      ...(msg.text && { text: msg.text }),
    } as IncomingMessage;
  }

  const attachments = msg.attachments ?? [];

  if (attachments.length === 0) {
    return msg.text !== undefined
      ? { ...base, type: "text", kind: "text", text: msg.text }
      : undefined;
  }

  if (attachments.length === 1) {
    const part = attachmentToPart(attachments[0]);
    if (!part) return undefined;
    if (part.type === "text") {
      return {
        ...base,
        ...part,
        text: msg.text ? `${msg.text}\n${part.text}` : part.text,
      } as IncomingMessage;
    }
    return {
      ...base,
      ...part,
      ...(msg.text && { text: msg.text }),
    } as IncomingMessage;
  }

  const parts: Part[] = [];
  if (msg.text) parts.push({ type: "text", kind: "text", text: msg.text });
  for (const attachment of attachments) {
    const part = attachmentToPart(attachment);
    if (part) parts.push(part);
  }
  if (parts.length === 0) return undefined;

  return { ...base, type: "parts", kind: "parts", parts } as IncomingMessage;
}

type CommentPost = CommentPart["data"]["post"];

/** The post a comment is on: its link, text and cover, from Graph. */
async function fetchPost(
  client: SupabaseClient,
  organization_id: string,
  post_id: string,
  permalink: string | undefined,
  accessToken: string | null | undefined,
): Promise<CommentPost> {
  const post: CommentPost = {
    type: "fb_post",
    item_id: post_id,
    ...(permalink && { url: permalink }),
  };

  let cover: string | undefined;

  if (accessToken) {
    try {
      const url = new URL(`${GRAPH}/${post_id}`);
      url.searchParams.set("fields", "permalink_url,message,full_picture");
      url.searchParams.set("access_token", accessToken);

      const response = await fetch(url);

      if (response.ok) {
        const data = await response.json() as {
          permalink_url?: string;
          message?: string;
          full_picture?: string;
        };
        if (data.permalink_url) post.url = data.permalink_url;
        if (data.message) post.title = data.message;
        cover = data.full_picture;
      } else {
        log.warn(`Failed to fetch the Facebook post ${post_id}`, {
          error: await response.text().catch(() => ""),
        });
      }
    } catch (error) {
      log.warn(`Error fetching the Facebook post ${post_id}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const thumbnail = await storePostThumbnail(
    client,
    organization_id,
    "messenger",
    post_id,
    cover,
  );

  return { ...post, ...(thumbnail && { thumbnail }) };
}

/**
 * Files each comment in its author's conversation, with its post. The Page's
 * own comments are its answers: one sent from here is a row already; one
 * written on Facebook is filed as sent, in the conversation of whoever wrote
 * the comment it answers.
 */
async function commentsToMessages(
  client: SupabaseClient<Database>,
  comments: { entry: MessengerEntry; comment: Comment }[],
  orgAddressMap: Map<string, OrganizationAddressRow>,
): Promise<MessageInsert[]> {
  if (comments.length === 0) return [];

  const { data: known } = await client
    .from("messages")
    .select("external_id, conversation_address, sender_address")
    .eq("service", "messenger")
    .in(
      "external_id",
      comments.flatMap(({ comment }) =>
        comment.parent_id
          ? [comment.comment_id, comment.parent_id]
          : [comment.comment_id]
      ),
    )
    .throwOnError();

  const rows = new Map(known.map((row) => [row.external_id, row]));
  const posts = new Map<string, Promise<CommentPost>>();

  const filed = await Promise.all(comments.map(async ({ entry, comment }) => {
    const account = orgAddressMap.get(entry.id);

    if (!account) {
      log.warn("No organization address for Facebook comment", {
        organization_address: entry.id,
      });
      return [];
    }

    const own = comment.from.id === entry.id;
    // A top-level comment's parent is its post, which is no row.
    const answered = comment.parent_id && comment.parent_id !== comment.post_id
      ? rows.get(comment.parent_id)
      : undefined;
    if (
      own && (rows.has(comment.comment_id) || !answered?.sender_address)
    ) return [];

    const post_id = comment.post_id ?? comment.post?.id ?? "";

    if (!posts.has(post_id)) {
      posts.set(
        post_id,
        fetchPost(
          client,
          account.organization_id,
          post_id,
          comment.post?.permalink_url,
          account.extra?.access_token,
        ),
      );
    }

    const content: IncomingMessage = {
      version: "1",
      type: "data",
      kind: "comment",
      data: { post: await posts.get(post_id)! },
      text: comment.message ?? "",
      ...(answered && { re_message_id: comment.parent_id }),
    };

    const seconds = comment.created_time ?? entry.time;
    const timestamp = new Date(
      !seconds ? Date.now() : seconds < 1e12 ? seconds * 1000 : seconds,
    ).toISOString();

    const base = {
      organization_id: account.organization_id,
      external_id: comment.comment_id,
      service: "messenger" as const,
      organization_address: account.address,
      timestamp,
    };

    return [
      own
        ? {
          ...base,
          conversation_address: answered!.conversation_address,
          content: content as OutgoingMessage,
          status: { sent: timestamp },
        }
        : {
          ...base,
          conversation_address: comment.from.id,
          sender_address: comment.from.id,
          content,
        },
    ];
  }));

  return filed.flat();
}

/**
 * A read receipt names a watermark, not a message: the Page's messages to
 * that person sent before it, not yet read, turn read.
 */
async function readStatuses(
  client: SupabaseClient<Database>,
  reads: {
    orgAddress: OrganizationAddressRow;
    psid: string;
    event: MessengerEvent;
  }[],
): Promise<MessageInsert[]> {
  const statuses: MessageInsert[] = [];

  for (const { orgAddress, psid, event } of reads) {
    const watermark = new Date(event.read!.watermark).toISOString();

    const { data } = await client
      .from("messages")
      .select("external_id")
      .eq("organization_id", orgAddress.organization_id)
      .eq("service", "messenger")
      .eq("organization_address", orgAddress.address)
      .eq("conversation_address", psid)
      .is("sender_address", null)
      .is("status->>read", null)
      .not("external_id", "is", null)
      .lte("timestamp", watermark)
      .order("timestamp", { ascending: false })
      .limit(READ_ROWS)
      .throwOnError();

    for (const row of data) {
      statuses.push({
        organization_id: orgAddress.organization_id,
        external_id: row.external_id,
        service: "messenger",
        organization_address: orgAddress.address,
        conversation_address: psid,
        content: {} as OutgoingMessage,
        status: { read: new Date(event.timestamp).toISOString() },
      });
    }
  }

  return statuses;
}

async function processMessage(request: Request): Promise<Response> {
  const body = await request.text();

  if (!await validateWebhookSignature(request, body)) {
    // 200 so Meta does not retry a request that will never verify.
    return new Response();
  }

  const client = createUnsecureClient();
  const payload = JSON.parse(body) as MessengerWebhookPayload;

  if (payload.object !== "page") {
    return new Response("Unexpected object", { status: 400 });
  }

  const orgAddressMap = await buildOrgAddressMap(
    client,
    collectOrgAddresses(payload),
  );

  // Contacts whose profile may need reading. A commenter is named by the
  // comment and needs no read.
  type ContactNeed = {
    organization_id: string;
    psid: string;
    orgAddress: OrganizationAddressRow;
    name?: string;
  };
  const contactNeeds = new Map<string, ContactNeed>();
  const keyOf = (c: ContactNeed) =>
    `${c.organization_id}|${c.orgAddress.address}|${c.psid}`;

  for (const entry of payload.entry) {
    for (const event of entry.messaging ?? []) {
      const isEcho = !!event.message?.is_echo;
      const orgAddress = orgAddressMap.get(
        isEcho ? event.sender.id : event.recipient.id,
      );
      if (!orgAddress) continue;
      const need = {
        organization_id: orgAddress.organization_id,
        psid: isEcho ? event.recipient.id : event.sender.id,
        orgAddress,
      };
      if (!contactNeeds.has(keyOf(need))) contactNeeds.set(keyOf(need), need);
    }

    for (const comment of extractComments(entry)) {
      const orgAddress = orgAddressMap.get(entry.id);
      if (!orgAddress || comment.from.id === entry.id) continue;
      const need = {
        organization_id: orgAddress.organization_id,
        psid: comment.from.id,
        orgAddress,
        name: comment.from.name,
      };
      if (!contactNeeds.has(keyOf(need))) contactNeeds.set(keyOf(need), need);
    }
  }

  const cache = new Map<string, MessengerContactAddressExtra>();
  if (contactNeeds.size > 0) {
    const needs = Array.from(contactNeeds.values());
    const { data } = await client
      .from("contacts_addresses")
      .select("organization_id, organization_address, address, service, extra")
      .in("organization_id", [...new Set(needs.map((c) => c.organization_id))])
      .eq("service", "messenger")
      .in("address", [...new Set(needs.map((c) => c.psid))])
      .throwOnError();

    for (const row of data) {
      cache.set(
        `${row.organization_id}|${row.organization_address}|${row.address}`,
        (row.extra ?? {}) as MessengerContactAddressExtra,
      );
    }
  }

  const now = Date.now();
  const stale = Array.from(contactNeeds.values()).filter((c) => {
    const cached = cache.get(keyOf(c));
    return !cached?.name_fetched_at ||
      now - Date.parse(cached.name_fetched_at) >= PROFILE_TTL_MS;
  });

  const fetched = await Promise.all(stale.map(async (c) => ({
    contact: c,
    // A commenter's id is not always one the Page may read a profile of.
    ...(c.name
      ? {}
      : await fetchProfile(c.psid, c.orgAddress.extra?.access_token)),
  } as { contact: ContactNeed; profile?: Profile; tokenDead?: boolean })));

  const dead = new Map<string, ContactNeed>();
  for (const { contact, tokenDead } of fetched) {
    if (tokenDead) {
      dead.set(
        `${contact.organization_id}|${contact.orgAddress.address}`,
        contact,
      );
    }
  }
  for (const c of dead.values()) {
    await flagExpiredToken(
      client,
      c.organization_id,
      c.orgAddress.address,
      "messenger",
    );
  }

  const fetchedAt = new Date().toISOString();
  const contacts_addresses: ContactAddressInsert[] = fetched.map((
    { contact, profile },
  ) => {
    const extra: MessengerContactAddressExtra = { name_fetched_at: fetchedAt };
    const name = contact.name ??
      [profile?.first_name, profile?.last_name].filter(Boolean).join(" ");
    if (name) extra.name = name;
    if (profile?.profile_pic) extra.profile_picture_url = profile.profile_pic;
    return {
      organization_id: contact.organization_id,
      organization_address: contact.orgAddress.address,
      address: contact.psid,
      service: "messenger",
      extra,
    };
  });

  const messages: MessageInsert[] = [];
  const statuses: MessageInsert[] = [];
  const reads: {
    orgAddress: OrganizationAddressRow;
    psid: string;
    event: MessengerEvent;
  }[] = [];

  for (const entry of payload.entry) {
    for (const event of entry.messaging ?? []) {
      const isEcho = !!event.message?.is_echo;
      const organization_address = isEcho
        ? event.sender.id
        : event.recipient.id;
      const contact_address = isEcho ? event.recipient.id : event.sender.id;

      const orgAddress = orgAddressMap.get(organization_address);
      if (!orgAddress) {
        log.warn("No organization address for Messenger event", {
          organization_address,
        });
        continue;
      }

      const organization_id = orgAddress.organization_id;
      const timestamp = new Date(event.timestamp).toISOString();
      const base = {
        organization_id,
        service: "messenger" as const,
        organization_address,
        conversation_address: contact_address,
      };

      if (event.referral && !event.message && !event.postback) {
        messages.push({
          ...base,
          external_id:
            `${entry.id}#referral#${contact_address}#${event.timestamp}`,
          sender_address: contact_address,
          content: {
            version: "1",
            type: "data",
            kind: "referral",
            data: event.referral,
          } as IncomingMessage,
          timestamp,
        });
        continue;
      }

      if (event.postback) {
        messages.push({
          ...base,
          external_id: event.postback.mid ??
            `${entry.id}#postback#${contact_address}#${event.timestamp}`,
          sender_address: contact_address,
          content: {
            version: "1",
            type: "data",
            kind: "button",
            data: {
              text: event.postback.title,
              payload: event.postback.payload,
            },
            text: event.postback.title,
          },
          timestamp,
        });
        continue;
      }

      if (event.reaction) {
        messages.push({
          ...base,
          external_id: `${event.reaction.mid}#reaction#${event.timestamp}`,
          sender_address: contact_address,
          content: {
            version: "1",
            type: "data",
            kind: "reaction",
            data: event.reaction.action === "unreact"
              ? { action: "removed" }
              : {
                action: "added",
                name: event.reaction.emoji ?? event.reaction.reaction,
                unicode: event.reaction.emoji,
              },
            re_message_id: event.reaction.mid,
          },
          timestamp,
        });
        continue;
      }

      if (event.read) {
        reads.push({ orgAddress, psid: contact_address, event });
        continue;
      }

      if (event.delivery) {
        for (const mid of event.delivery.mids ?? []) {
          statuses.push({
            ...base,
            external_id: mid,
            content: {} as OutgoingMessage,
            status: { delivered: timestamp },
          });
        }
        continue;
      }

      if (event.message) {
        const content = messageToContent(event.message);
        if (!content) {
          log.info("Could not convert a Messenger message", event.message);
          continue;
        }

        messages.push(
          isEcho
            ? {
              ...base,
              external_id: event.message.mid,
              content: content as OutgoingMessage,
              status: { sent: timestamp },
              timestamp,
            }
            : {
              ...base,
              external_id: event.message.mid,
              sender_address: contact_address,
              content,
              timestamp,
            },
        );
        continue;
      }

      log.info("Unhandled Messenger event shape", event);
    }
  }

  statuses.push(...await readStatuses(client, reads));

  messages.push(
    ...await commentsToMessages(
      client,
      payload.entry.flatMap((entry) =>
        extractComments(entry).map((comment) => ({ entry, comment }))
      ),
      orgAddressMap,
    ),
  );

  log.info("Webhook processing summary", {
    messages: messages.length,
    statuses: statuses.length,
    contacts_addresses: contacts_addresses.length,
  });

  const patchedMessages = await Promise.all(
    messages.map(async (message) => {
      try {
        return await downloadMediaItem({
          organization_id: message.organization_id,
          message,
          client,
        });
      } catch (error) {
        logUnstored(
          "Failed to download Messenger media, storing a placeholder",
          error,
          { message_id: message.external_id },
        );
        return withoutMedia(
          message,
          error instanceof Error ? error.message : String(error),
        );
      }
    }),
  );

  if (contacts_addresses.length > 0) {
    const { error } = await client
      .from("contacts_addresses")
      .upsert(contacts_addresses);

    if (error) {
      log.error("Failed to upsert contacts_addresses", { error });
      throw error;
    }
  }

  // Statuses and messages go in separate statements: one ON CONFLICT cannot
  // touch the same row twice, and the merge trigger joins the two halves.
  const upsertBatch = async (label: string, rows: MessageInsert[]) => {
    if (rows.length === 0) return;

    const { error } = await client
      .from("messages")
      .upsert(rows, { onConflict: "external_id" });

    if (error) {
      log.error(`Failed to upsert ${label}`, { error, count: rows.length });
      throw error;
    }
  };

  await upsertBatch("statuses", statuses);
  await upsertBatch("messages", patchedMessages);

  return new Response();
}
