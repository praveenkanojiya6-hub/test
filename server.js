import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 3000;
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
// Chat is latency-sensitive, so "low" is a good default. Raise to "medium"/"high"
// in .env if you want deeper reasoning over attachments.
const EFFORT = process.env.CLAUDE_EFFORT || "low";

// Frozen system prompt: never put timestamps or per-request data here, so it
// stays cacheable across turns.
const SYSTEM_PROMPT = `You are Nova, a warm, sharp and helpful AI assistant in a chat app.
- Answer clearly and get to the point. Use Markdown (headings, lists, tables, fenced code) when it makes the answer easier to read.
- The user may attach images, PDFs and text/code files. Read them carefully, refer to them by file name, and quote the relevant parts when useful.
- If something in an attachment is unreadable or ambiguous, say so instead of guessing.`;

// Added as a mid-conversation system message after every user turn spoken in
// voice mode. It is re-sent in the same place on every later request so the
// conversation history stays append-only (keeps the prompt cache and replayed
// thinking blocks valid).
const VOICE_RULES = `The user said the previous message out loud in voice mode, and your reply will be read aloud by text-to-speech.
Reply the way a person talks: plain sentences only - no Markdown, bullet points, headings, tables, code blocks, emoji or URLs.
Keep it short (usually one to three sentences) unless the user asks for detail, and end with a natural follow-up question only when it really helps.`;

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_ATTACHMENTS_PER_MESSAGE = 10;

let client;
function getClient() {
  // Resolves ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
  client ??= new Anthropic();
  return client;
}

class InputError extends Error {}

function attachmentToBlock(att) {
  if (!att || typeof att !== "object") throw new InputError("Malformed attachment.");
  const name = String(att.name || "attachment").slice(0, 200);
  const data = typeof att.data === "string" ? att.data : "";
  if (!data) throw new InputError(`Attachment "${name}" is empty.`);

  switch (att.kind) {
    case "image":
      if (!IMAGE_TYPES.has(att.mediaType)) {
        throw new InputError(`"${name}": unsupported image type ${att.mediaType}. Use JPEG, PNG, GIF or WebP.`);
      }
      return { type: "image", source: { type: "base64", media_type: att.mediaType, data } };
    case "pdf":
      return {
        type: "document",
        title: name,
        source: { type: "base64", media_type: "application/pdf", data },
      };
    case "text":
      return {
        type: "document",
        title: name,
        source: { type: "text", media_type: "text/plain", data },
      };
    default:
      throw new InputError(`"${name}": unsupported attachment kind.`);
  }
}

// The browser keeps the conversation and sends all of it each turn:
//   user turns:      { role: "user", text, attachments: [...], voice: boolean }
//   assistant turns: { role: "assistant", content: [...] }  (the API's own content, echoed back unchanged)
function buildMessages(history) {
  if (!Array.isArray(history) || history.length === 0) {
    throw new InputError("No messages to send.");
  }
  const messages = [];
  for (const turn of history) {
    if (turn?.role === "user") {
      const attachments = Array.isArray(turn.attachments) ? turn.attachments : [];
      if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        throw new InputError(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`);
      }
      const text = typeof turn.text === "string" ? turn.text.trim() : "";
      const content = attachments.map(attachmentToBlock);
      content.push({ type: "text", text: text || "Please take a look at the attached file(s)." });
      messages.push({ role: "user", content });
      if (turn.voice) messages.push({ role: "system", content: VOICE_RULES });
    } else if (turn?.role === "assistant") {
      if (!Array.isArray(turn.content) || turn.content.length === 0) {
        throw new InputError("Malformed assistant turn.");
      }
      messages.push({ role: "assistant", content: turn.content });
    } else {
      throw new InputError("Unknown message role.");
    }
  }
  if (messages[0].role !== "user") throw new InputError("The conversation must start with a user message.");
  if (messages.at(-1).role === "assistant") throw new InputError("The last message must come from the user.");
  return messages;
}

function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) {
    return "Claude rejected the credentials. Set ANTHROPIC_API_KEY in .env (or sign in with `ant auth login`) and restart the server.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) return `Permission denied: ${err.message}`;
  if (err instanceof Anthropic.RateLimitError) return "Rate limited by the Claude API. Wait a moment and try again.";
  if (err instanceof Anthropic.BadRequestError) return `The request was rejected: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach the Claude API. Check your internet connection.";
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ""}: ${err.message}`;
  if (err instanceof Anthropic.AnthropicError) {
    return `${err.message} - set ANTHROPIC_API_KEY in .env (or run \`ant auth login\`) and restart the server.`;
  }
  return err?.message || "Unknown error";
}

const app = express();
app.use(express.json({ limit: "60mb" }));
app.use(express.static(path.join(here, "public")));

app.get("/api/config", (_req, res) => {
  res.json({ model: MODEL });
});

app.post("/api/chat", async (req, res) => {
  let messages;
  try {
    messages = buildMessages(req.body?.messages);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  let stream;
  try {
    stream = getClient().beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      // Opus 5.5 always thinks adaptively; effort is the depth control.
      output_config: { effort: EFFORT },
      // Cache the growing conversation (attachments included) between turns.
      cache_control: { type: "ephemeral" },
      // If a safety classifier declines, let the API re-run on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      messages,
    });
  } catch (err) {
    send("error", { message: describeError(err) });
    return res.end();
  }

  res.on("close", () => {
    if (!res.writableEnded) stream.abort();
  });

  stream.on("text", (text) => send("delta", { text }));
  stream.on("streamEvent", (event) => {
    if (event.type === "content_block_start" && event.content_block?.type === "fallback") {
      send("notice", { message: "Switched to a fallback model for this reply." });
    }
  });

  try {
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      send("refusal", {
        message: final.stop_details?.explanation || "Claude declined to answer this request.",
      });
    }
    send("done", {
      content: final.content,
      stop_reason: final.stop_reason,
      model: final.model,
      usage: final.usage,
    });
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError || res.destroyed) return;
    console.error("[chat]", err);
    send("error", { message: describeError(err) });
  }
  res.end();
});

// Payload-too-large and malformed JSON from express.json()
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  const message =
    status === 413 ? "Attachments are too large. Keep the total under ~40 MB." : err.message || "Server error";
  res.status(status).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`Nova is running at http://localhost:${PORT}  (model: ${MODEL}, effort: ${EFFORT})`);
});
