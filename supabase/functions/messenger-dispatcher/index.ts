import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  createUnsecureClient,
  type IgErrorResponse,
  type IncomingStatus,
  type MessageRow,
  type OutgoingMessage,
  type WebhookPayload,
} from "../_shared/supabase.ts";
import { createSignedUrl } from "../_shared/media.ts";
import { commitDispatchedMessage } from "../_shared/dispatch.ts";
import { flagExpiredToken } from "../_shared/instagram.ts";
import { Json } from "../_shared/db_types.ts";

const API_VERSION = "v25.0";
const GRAPH = `https://graph.facebook.com/${API_VERSION}`;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Graph's error envelope is the same on Messenger as on Instagram.
type GraphError = IgErrorResponse;

class MessengerError extends Error {
  constructor(message: string, options?: { cause?: GraphError }) {
    super(message, options);
    this.name = "MessengerError";
  }
}

/**
 * Transient Graph codes (also honoured: `is_transient`): 1 unknown, 2
 * service, 4 app rate limit, 613 call rate limit, 80006 Messenger rate limit.
 * Everything else is permanent, among them 10/2018278 outside the 24-hour
 * window, 100 invalid parameter, 190 dead token, 551 person unavailable.
 */
const RETRYABLE_META_CODES = new Set([1, 2, 4, 613, 80006]);

// A comment opens a window for one private reply to its author, 7 days long.
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type Recipient = { id: string } | { comment_id: string };
type SendPayload = Record<string, unknown> & { recipient: Recipient };

type CommentRow = {
  external_id: string;
  timestamp: string;
  re_message_id: string | null;
};

async function findComment(
  client: SupabaseClient,
  organization_id: string,
  external_id: string,
): Promise<CommentRow | undefined> {
  const { data } = await client
    .from("messages")
    .select("external_id, timestamp, re_message_id:content->>re_message_id")
    .eq("organization_id", organization_id)
    .eq("service", "messenger")
    .eq("external_id", external_id)
    .eq("content->>kind", "comment")
    .maybeSingle()
    .throwOnError();

  return data ?? undefined;
}

/**
 * A text whose re_message_id names a comment goes out as that comment's
 * private reply: Messenger addresses it by the comment.
 */
async function privateReplyTarget(
  client: SupabaseClient,
  message: MessageRow,
  content: OutgoingMessage,
): Promise<string | undefined> {
  if (content.kind !== "text" || !content.re_message_id) return undefined;

  const comment = await findComment(
    client,
    message.organization_id,
    content.re_message_id,
  );

  if (!comment) return undefined;

  if (Date.now() - Date.parse(comment.timestamp) > PRIVATE_REPLY_WINDOW_MS) {
    throw new MessengerError(
      "A comment opens Messenger's window for a private reply only within 7 days of it",
    );
  }

  return comment.external_id;
}

/**
 * Answers a comment in public. Facebook threads go one level deep, so an
 * answer to a reply goes under the comment the reply is in.
 */
async function replyInPublic(
  client: SupabaseClient,
  message: MessageRow,
  content: OutgoingMessage,
  access_token: string,
): Promise<string> {
  if (!content.re_message_id || !content.text) {
    throw new MessengerError(
      "A comment answers another: it needs a text and the comment in re_message_id",
    );
  }

  const comment = await findComment(
    client,
    message.organization_id,
    content.re_message_id,
  );

  const url = new URL(
    `${GRAPH}/${comment?.re_message_id ?? content.re_message_id}/comments`,
  );
  url.searchParams.set("message", content.text);

  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}` },
  });

  if (!response.ok) {
    throw new MessengerError("Could not reply to the Facebook comment", {
      cause: await response.json().catch(() => ({})),
    });
  }

  return ((await response.json()) as { id: string }).id;
}

function attachmentType(kind: string): "image" | "audio" | "video" | "file" {
  switch (kind) {
    case "image":
    case "audio":
    case "video":
      return kind;
    case "document":
    case "file":
    case "media":
      return "file";
    default:
      throw new MessengerError(
        `Cannot send media of kind ${kind} to Messenger`,
      );
  }
}

async function toPayloads(
  client: SupabaseClient,
  content: OutgoingMessage,
  to: string,
  comment_id: string | undefined,
): Promise<SendPayload[]> {
  const recipient = { id: to };

  switch (content.kind) {
    case "text":
      return [
        comment_id
          ? { recipient: { comment_id }, message: { text: content.text } }
          : {
            recipient,
            messaging_type: "RESPONSE",
            message: { text: content.text },
          },
      ];
    case "reaction": {
      if (!content.re_message_id) {
        throw new MessengerError(
          "Cannot send a Messenger reaction without re_message_id",
        );
      }
      const data = (content as {
        data?: { action?: "added" | "removed"; unicode?: string };
      }).data;
      const emoji = data?.action === "removed" ? "" : data?.unicode ?? "";
      return [
        emoji
          ? {
            recipient,
            sender_action: "react",
            payload: { message_id: content.re_message_id, reaction: emoji },
          }
          : {
            recipient,
            sender_action: "unreact",
            payload: { message_id: content.re_message_id },
          },
      ];
    }
    case "audio":
    case "image":
    case "video":
    case "document":
    case "file":
    case "media": {
      const uri = content.file.uri;
      const url = uri.startsWith("https://") || uri.startsWith("http://")
        ? uri
        : await createSignedUrl(client, uri);

      const payloads: SendPayload[] = [{
        recipient,
        messaging_type: "RESPONSE",
        message: {
          attachment: {
            type: attachmentType(content.kind),
            payload: { url, is_reusable: false },
          },
        },
      }];

      // Messenger attachments have no caption: it follows as a text.
      if (content.text) {
        payloads.push({
          recipient,
          messaging_type: "RESPONSE",
          message: { text: content.text },
        });
      }

      return payloads;
    }
    default:
      throw new MessengerError(
        `Cannot convert outgoing message of type ${content.type} and kind ${content.kind} for Messenger`,
      );
  }
}

async function post(
  page_id: string,
  access_token: string,
  payload: SendPayload,
): Promise<{ recipient_id?: string; message_id?: string }> {
  const response = await fetch(`${GRAPH}/${page_id}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new MessengerError("Could not post payload to Messenger", {
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

function graphCode(error: unknown): number | undefined {
  return error instanceof MessengerError
    ? (error.cause as GraphError | undefined)?.error?.code
    : undefined;
}

Deno.serve(async (req) => {
  const token = req.headers.get("Authorization")?.replace("Bearer ", "");

  if (token !== SERVICE_ROLE_KEY) {
    return new Response("Unauthorized", { status: 401 });
  }

  const client = createUnsecureClient();
  const message = ((await req.json()) as WebhookPayload<MessageRow>).record!;

  log.info(`Dispatching message ${message.id}`, message);

  if (!message.conversation_address) {
    throw new Error(
      `Cannot dispatch message with id ${message.id} because conversation_address is missing`,
    );
  }

  const { data: account } = await client
    .from("organizations_addresses")
    .select("extra->>access_token")
    .eq("organization_id", message.organization_id)
    .eq("address", message.organization_address)
    .eq("service", "messenger")
    .single()
    .throwOnError();

  const access_token = account.access_token;

  if (!access_token) {
    throw new Error(
      `Cannot dispatch message with id ${message.id} because the Page access token is missing`,
    );
  }

  const flagIfDead = async (error: unknown) => {
    if (graphCode(error) === 190) {
      await flagExpiredToken(
        client,
        message.organization_id,
        message.organization_address,
        "messenger",
      );
    }
  };

  // A row the Page wrote (no sender) is a send; a contact's row only comes
  // here for read receipts and typing indicators.
  if (message.sender_address === null) {
    try {
      const content = message.content as OutgoingMessage;

      if (content.kind === "comment") {
        await commitDispatchedMessage({
          client,
          messageId: message.id,
          externalId: await replyInPublic(
            client,
            message,
            content,
            access_token,
          ),
          status: { accepted: new Date().toISOString() },
        });

        return new Response();
      }

      const comment_id = await privateReplyTarget(client, message, content);
      const payloads = await toPayloads(
        client,
        content,
        message.conversation_address,
        comment_id,
      );

      const responses = [];
      for (const payload of payloads) {
        responses.push(
          await post(message.organization_address, access_token, payload),
        );
      }

      await commitDispatchedMessage({
        client,
        messageId: message.id,
        externalId: content.kind === "reaction"
          ? undefined
          : responses[0]?.message_id,
        status: { accepted: new Date().toISOString() },
      });
    } catch (error) {
      const graph = error instanceof MessengerError
        ? (error.cause as GraphError | undefined)?.error
        : undefined;
      const code = graph?.code;
      const retryable = graph?.is_transient === true ||
        (code != null && RETRYABLE_META_CODES.has(code));
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      const detail: Json = error instanceof MessengerError
        ? (error.cause as Json)
        : errorMessage;

      if (retryable) {
        log.warn("Dispatch failed (transient, will retry)", {
          message_id: message.id,
          code,
          error: errorMessage,
        });

        await client
          .from("messages")
          .update({ status: { errors: [detail] } })
          .eq("id", message.id)
          .throwOnError();

        throw error;
      }

      log.error("Dispatch failed (permanent)", {
        message_id: message.id,
        code,
        error: errorMessage,
      });

      await flagIfDead(error);

      await client
        .from("messages")
        .update({
          status: {
            pending: null,
            failed: new Date().toISOString(),
            errors: [detail],
          },
        })
        .eq("id", message.id)
        .throwOnError();
    }
  } else {
    const status = message.status as IncomingStatus;
    const recent = (at: unknown) =>
      typeof at === "string" && Date.now() - +new Date(at) <= 60 * 1000;

    const actions = [
      ...(recent(status.read) ? ["mark_seen"] : []),
      ...(recent(status.typing) ? ["typing_on"] : []),
    ];

    try {
      for (const sender_action of actions) {
        await post(message.organization_address, access_token, {
          recipient: { id: message.conversation_address },
          sender_action,
        });
      }
    } catch (error) {
      await flagIfDead(error);
      throw error;
    }
  }

  return new Response();
});
