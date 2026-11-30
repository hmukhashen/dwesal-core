//===================================
// Messenger Webhook Payload Types
// (Messenger Platform, Facebook Pages)
// https://developers.facebook.com/docs/messenger-platform/webhooks
//
// Messenger is event-oriented like Instagram: an entry is a Page, and its
// `messaging[]` events carry sender + recipient + timestamp plus zero-or-one of
// {message, postback, reaction, read, delivery, referral}. Comments on the
// Page's posts come as `changes[]` of the `feed` field.
//===================================

export type MessengerAttachmentType =
  | "audio"
  | "file"
  | "image"
  | "video"
  | "fallback"
  | "template"
  | "location"
  | "reel"
  | "ig_reel"
  | "sticker";

export type MessengerAttachment = {
  type: MessengerAttachmentType;
  title?: string;
  url?: string;
  payload?: { url?: string; title?: string; sticker_id?: number } | null;
};

export type MessengerReferral = {
  ref?: string;
  ad_id?: string;
  source: string;
  type?: "OPEN_THREAD";
  ads_context_data?: {
    ad_title?: string;
    photo_url?: string;
    video_url?: string;
    post_id?: string;
  };
};

export type MessengerMessage = {
  mid: string;
  text?: string;
  attachments?: MessengerAttachment[];
  quick_reply?: { payload: string };
  reply_to?: { mid?: string };
  referral?: MessengerReferral;
  is_echo?: boolean;
  app_id?: number;
  metadata?: string;
};

export type MessengerPostback = {
  mid?: string;
  title: string;
  payload: string;
};

export type MessengerReaction = {
  mid: string;
  action: "react" | "unreact";
  reaction?: string;
  emoji?: string;
};

// Every message the Page sent before the watermark (ms) was read.
export type MessengerRead = { watermark: number; mid?: string };

export type MessengerDelivery = { watermark: number; mids?: string[] };

export type MessengerEvent = {
  sender: { id: string };
  recipient: { id: string };
  timestamp: number;
  message?: MessengerMessage;
  postback?: MessengerPostback;
  reaction?: MessengerReaction;
  read?: MessengerRead;
  delivery?: MessengerDelivery;
  referral?: MessengerReferral;
};

/**
 * A change of the `feed` field. Only comments are read: `item` "comment" with
 * `verb` "add". A top-level comment's `parent_id` is its post; a reply's is
 * the comment it answers. `from` needs pages_read_user_content.
 */
export type MessengerFeedValue = {
  item: string;
  verb?: string;
  comment_id?: string;
  post_id?: string;
  parent_id?: string;
  message?: string;
  created_time?: number; // seconds
  from?: { id: string; name?: string };
  post?: { id?: string; permalink_url?: string; status_type?: string };
};

export type MessengerChange = { field: string; value?: MessengerFeedValue };

export type MessengerEntry = {
  id: string; // the Page id
  time: number;
  messaging?: MessengerEvent[];
  changes?: MessengerChange[];
};

export type MessengerWebhookPayload = {
  object: "page";
  entry: MessengerEntry[];
};
