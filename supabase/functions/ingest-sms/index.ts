// Receives a bank SMS forwarded by my iPhone Shortcut, keeps the raw text, and records the
// transaction. Called with a shared token rather than a login, so the Shortcut can run unattended.
//
// POST  { "text": "<sms body>", "sender": "<optional>", "received_at": "<optional ISO time>" }
// Header  x-ingest-token: <INGEST_TOKEN>
import { createClient } from "npm:@supabase/supabase-js@2";
import { parseSms } from "./parse.ts";
import { categorise } from "./categorise.ts";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const INGEST_TOKEN = Deno.env.get("INGEST_TOKEN") ?? "";
const OWNER = Deno.env.get("OWNER_USER_ID") ?? "";

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  if (!INGEST_TOKEN || !OWNER) return reply(500, { error: "Server not configured yet" });
  if (!sameSecret(req.headers.get("x-ingest-token") ?? "", INGEST_TOKEN)) {
    return reply(401, { error: "Wrong or missing token" });
  }

  let payload: { text?: unknown; sender?: unknown; received_at?: unknown };
  try {
    payload = await req.json();
  } catch {
    return reply(400, { error: "Body must be JSON" });
  }
  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!text) return reply(400, { error: "Missing text" });
  const sender = typeof payload.sender === "string" && payload.sender.trim() ? payload.sender.trim() : null;
  const receivedAt = parseTime(payload.received_at) ?? new Date();

  // The Shortcut may fire twice for one SMS; the unique hash makes the second one a no-op.
  const { data: raw, error: rawError } = await db
    .from("raw_messages")
    .insert({
      user_id: OWNER,
      source: "sms",
      sender,
      body: text,
      received_at: receivedAt.toISOString(),
      body_hash: await sha256(`${sender ?? ""}\n${text}`),
    })
    .select("id")
    .single();
  if (rawError) {
    if (rawError.code === "23505") return reply(200, { status: "duplicate", message: "Already saved" });
    return reply(500, { error: rawError.message });
  }

  const parsed = parseSms(text, receivedAt);
  if (parsed.kind === "ignored") {
    await db.from("raw_messages").update({ status: "ignored", parse_note: parsed.reason }).eq("id", raw.id);
    return reply(200, { status: "ignored", message: `Not saved: ${parsed.reason}` });
  }

  const categoryId = await categorise(db, OWNER, {
    merchant: parsed.merchant,
    direction: parsed.direction,
    method: parsed.method,
    body: text,
  });

  const { error: txError } = await db.from("transactions").insert({
    user_id: OWNER,
    occurred_at: parsed.occurredAt.toISOString(),
    amount: parsed.amount,
    direction: parsed.direction,
    currency: parsed.currency,
    merchant: parsed.merchant,
    category_id: categoryId,
    account: parsed.account,
    method: parsed.method,
    source: "sms",
    raw_message_id: raw.id,
  });
  if (txError) {
    await db.from("raw_messages").update({ status: "failed", parse_note: txError.message }).eq("id", raw.id);
    return reply(500, { error: txError.message });
  }
  await db.from("raw_messages").update({ status: "parsed" }).eq("id", raw.id);

  const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: parsed.currency })
    .format(parsed.amount);
  const verb = parsed.direction === "debit" ? "Spent" : "Received";
  return reply(200, {
    status: "saved",
    message: `${verb} ${money}${parsed.merchant ? ` · ${parsed.merchant}` : ""}`,
    categorised: categoryId !== null,
  });
});

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parseTime(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const t = new Date(value);
  return Number.isNaN(t.getTime()) ? null : t;
}

async function sha256(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time comparison, so response timing doesn't leak how much of the token was right.
function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
