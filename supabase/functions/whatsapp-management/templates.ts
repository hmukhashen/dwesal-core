import {
  createUnsecureClient,
  type Database,
  type TemplateData,
} from "../_shared/supabase.ts";
import {
  fetchAllTemplates,
  MetaError,
  saveTemplates,
  syncTemplates,
} from "../_shared/whatsapp_templates.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import { ContentfulStatusCode } from "jsr:@hono/hono/utils/http-status";
import { applyHeaderSample, type HeaderSample } from "./header_sample.ts";

const API_VERSION = "v24.0";

export async function getBusinessCredentials(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
): Promise<{ waba_id: string; access_token: string }> {
  const { data, error } = await client
    .from("organizations_addresses")
    .select("status, issue, extra->>waba_id, extra->>access_token")
    .eq("organization_id", organization_id)
    .eq("address", organization_address)
    .single();

  if (error || !data) {
    log.error("Could not fetch business access token", error);
    throw new HTTPException(403, {
      message: "Could not fetch business access token",
      cause: error,
    });
  }

  // Meta answers a disconnected account's requests with errors of its own
  // (an unshared or deleted WABA does not exist for us), so they are not asked.
  if (data.status !== "connected") {
    throw new HTTPException(409, {
      message: "The WhatsApp account is disconnected",
      cause: data.issue,
    });
  }

  // A number registered by hand (README, "For any number you add") carries
  // no token of its own; fall back to the system user's, as the dispatcher
  // does when sending.
  return {
    waba_id: data.waba_id,
    access_token: data.access_token ||
      Deno.env.get("META_SYSTEM_USER_ACCESS_TOKEN") || "",
  };
}

// The organization's copy follows each change; best-effort, since the change
// itself is done.
async function resync(
  organization_id: string,
  waba_id: string,
  access_token: string,
) {
  await syncTemplates(
    createUnsecureClient(),
    organization_id,
    waba_id,
    access_token,
  ).catch((error) =>
    log.warn("Could not sync the WhatsApp templates", {
      organization_id,
      waba_id,
      error: error instanceof Error ? error.message : error,
    })
  );
}

/** Every template of the account, which refreshes the organization's copy. */
export async function listTemplates(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
): Promise<{ data: TemplateData[]; paging?: unknown }> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const data = await fetchAllTemplates(waba_id, access_token).catch((error) => {
    throw error instanceof MetaError
      ? new HTTPException(error.status as ContentfulStatusCode, {
        message: "Could not fetch templates",
        cause: error.body,
      })
      : error;
  });

  await saveTemplates(createUnsecureClient(), organization_id, waba_id, data)
    .catch((error) =>
      log.warn("Could not save the WhatsApp templates", {
        organization_id,
        waba_id,
        error: error instanceof Error ? error.message : error,
      })
    );

  return { data };
}

export async function fetchTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
): Promise<TemplateData> {
  const { access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${template.id}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${access_token}` },
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not fetch template",
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

export async function createTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
  header_sample?: HeaderSample,
): Promise<{
  id: string;
  status: string;
  category: string;
}> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const { name, category, language } = template;
  // A media header needs a sample at Meta (example.header_handle), uploaded
  // here with the same token, so callers send the file instead of a handle.
  const components = await applyHeaderSample(
    template.components,
    header_sample,
    access_token,
  );

  const filteredTemplate = {
    name,
    category,
    allow_category_change: true,
    language,
    components,
  };

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/message_templates`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(filteredTemplate),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not create template",
      cause: await response.json().catch(() => ({})),
    });
  }

  const created = await response.json();
  await resync(organization_id, waba_id, access_token);
  return created;
}

export async function editTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
  header_sample?: HeaderSample,
): Promise<{
  success: boolean;
}> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const { category } = template;
  const components = await applyHeaderSample(
    template.components,
    header_sample,
    access_token,
  );
  const filteredTemplate = { category, components };

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${template.id}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(filteredTemplate),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not update template",
      cause: await response.json().catch(() => ({})),
    });
  }

  const updated = await response.json();
  await resync(organization_id, waba_id, access_token);
  return updated;
}

export async function deleteTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
): Promise<{
  success: boolean;
}> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const response = await fetch(
    // With the template id (hsm_id) Meta deletes only that language; by name
    // alone every language of the name goes.
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/message_templates?name=${
      encodeURIComponent(template.name)
    }${template.id ? `&hsm_id=${encodeURIComponent(template.id)}` : ""}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${access_token}`,
      },
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not delete template",
      cause: await response.json().catch(() => ({})),
    });
  }

  const deleted = await response.json();
  await resync(organization_id, waba_id, access_token);
  return deleted;
}
