import { Bot, BotError, GrammyError, type Context } from "grammy";
import type { Update } from "grammy/types";
import { captureSchema, type Capture, type Entry, type SavedPage, MAX_IMAGE_BYTES, imageMimeSchema } from "../schemas/note.js";
import { InboxLog } from "../storage/inbox-log.js";
import { InboxProcessor, type Notifier } from "../services/process-message.js";
import { extractLinks } from "../services/content.js";
import { ProviderError } from "../errors.js";
import { NOTHING_FOUND, askError, type AskResult, type Turn } from "../services/ask.js";

export type IntakeResult = { kind: "ignored" | "unsupported" | "duplicate" } | { kind: "accepted"; capture: Capture };

export function acceptText(update: Update, allowedUserId: string, timezone: string, log: InboxLog,
  intent?: "question"): IntakeResult {
  const message = update.message;
  if (!message || message.chat.type !== "private" || String(message.from?.id) !== allowedUserId) return { kind: "ignored" };
  const photo = message.photo?.at(-1);
  const document = message.document;
  const mime = imageMimeSchema.safeParse(document?.mime_type);
  const image = photo ? { fileId: photo.file_id, uniqueId: photo.file_unique_id,
    mime: "image/jpeg" as const, ...(photo.file_size ? { size: photo.file_size } : {}) } :
    document && mime.success ? { fileId: document.file_id, uniqueId: document.file_unique_id,
      mime: mime.data, ...(document.file_size ? { size: document.file_size } : {}) } : undefined;
  if (image?.size && image.size > MAX_IMAGE_BYTES) return { kind: "unsupported" };
  const text = message.text ?? message.caption ?? "";
  if (!image && !message.text?.trim()) return { kind: "unsupported" };
  const hidden = [...(message.entities ?? []), ...(message.caption_entities ?? [])]
    .flatMap((entity) => entity.type === "text_link" ? [entity.url] : []);
  const links = extractLinks(text, hidden);
  const sourceId = String(message.chat.id) + ":" + message.message_id;
  if (log.get(sourceId)) return { kind: "duplicate" };
  const capture = captureSchema.parse({
    sourceId, updateId: String(update.update_id), chatId: String(message.chat.id),
    messageId: String(message.message_id), userId: String(message.from.id),
    capturedAt: new Date(message.date * 1000).toISOString(), timezone, text, ...(image ? { image } : {}), ...(links.length ? { links } : {}),
    ...(intent && !image ? { intent } : {}),
  });
  log.record({ type: "capture", capture });
  return { kind: "accepted", capture };
}

async function shortReply(ctx: Context, text: string, other?: Parameters<Context["reply"]>[1]): Promise<void> {
  try { await ctx.reply(text, other); } catch { /* A reply failure must not undo durable intake. */ }
}

// Ask mode: plain text becomes a question about saved notes. Notes stay the default.
export const ASK_IDLE_MS = 10 * 60 * 1000;
export const ASK_BUTTON = "🔎 Ask";
export const NOTES_BUTTON = "📝 Notes";
const SAVE_PREFIX = "save:";

export type Asker = { ask(question: string, history: Turn[]): Promise<AskResult> };
export type AskOptions = { asker: Asker; idleMs?: number; now?: () => number };
export type TelegramHandlers = {
  // Ends Ask mode after the idle time and says so. Call it about once a second.
  tick(): Promise<void>;
  // Resolves when every queued answer has been sent.
  idle(): Promise<void>;
};

const NOTE_HELP = "Send a text note, photo, image file, or link. Every note starts in Inbox. Use /status or /retry. Photos and image files up to 5 MiB are supported. Add a caption if you want. Public links include page context when available.";
const RECEIVED = "Received locally. I will confirm when the note is saved in Notion.";

export function askTexts(idleMs = ASK_IDLE_MS) {
  const minutes = Math.round(idleMs / 60000) + " minutes";
  return {
    help: NOTE_HELP + "\n\nAsk about your notes:\n" +
      "/ask <question> answers one question from your saved notes. The question is not saved as a note.\n" +
      "Tap " + ASK_BUTTON + " or send /ask to start Ask mode: your text messages become questions. " +
      "Tap " + NOTES_BUTTON + " or send /notes to go back. Ask mode ends by itself after " + minutes + " without a message.\n" +
      "In Ask mode, photos, files, forwarded messages, and messages with links are still saved as notes.",
    askOn: "🔎 Ask mode is on. Your text messages are now questions about your saved notes. They are not saved as notes.\n" +
      "Photos, files, forwarded messages, and links are still saved as notes.\n" +
      "Tap " + NOTES_BUTTON + " or send /notes to go back. Ask mode ends by itself after " + minutes + " without a message.",
    notesOn: "📝 Notes mode is on. Every message is saved as a note.",
    expired: "📝 Ask mode ended after " + minutes + " without a message. Notes mode is on: every message is saved as a note.",
    noteInAsk: RECEIVED + "\n🔎 Ask mode is still on. Photos, files, forwarded messages, and links are always saved as notes.",
    noteAfterExpiry: RECEIVED + "\n📝 Ask mode had ended after " + minutes + " without a message, so this was saved as a note.",
    askHeader: "🔎 Ask mode · not saved",
    oneOffHeader: "🔎 Answer · not saved · Notes mode stays on",
  };
}

export function modeKeyboard(ask: boolean) {
  return {
    keyboard: [[{ text: ASK_BUTTON }, { text: NOTES_BUTTON }]], resize_keyboard: true, is_persistent: true,
    input_field_placeholder: ask ? "Ask about your notes" : "Send a note",
  };
}

// Only typed plain text can be a question in Ask mode. Anything else is a note.
export function isPlainQuestion(message: NonNullable<Update["message"]>): boolean {
  if (!message.text?.trim() || message.forward_origin || message.via_bot) return false;
  // Telegram marks bare domains and emails as url or email entities; any of them makes the message a note.
  if ((message.entities ?? []).some((entity) => ["url", "text_link", "email"].includes(entity.type))) return false;
  return extractLinks(message.text, []).length === 0;
}

export function formatAnswer(result: AskResult, header: string): string {
  const lines = [header, result.answer];
  if (result.found && result.sources.length) {
    lines.push("", "Sources:");
    for (const source of result.sources) {
      const meta = [source.category, source.date].filter(Boolean).join(", ");
      lines.push("• " + source.title + (meta ? " (" + meta + ")" : ""), source.url);
    }
  }
  if (result.partial) lines.push("", "Only your newest notes were searched.");
  const text = lines.join("\n");
  return text.length <= 4000 ? text : text.slice(0, 3999) + "…";
}

export function installTelegramHandlers(
  bot: Bot,
  options: { allowedUserId: string; timezone: string; log: InboxLog; processor: InboxProcessor; kick: () => void; ask?: AskOptions },
): TelegramHandlers {
  const ask = options.ask;
  const idleMs = ask?.idleMs ?? ASK_IDLE_MS;
  const now = () => ask?.now?.() ?? Date.now();
  const texts = askTexts(idleMs);
  // Mode lives in memory. A restart always returns to Notes mode, the safe default.
  const modes = new Map<string, { lastActive: number; history: Turn[]; answering: number }>();
  let queue: Promise<void> = Promise.resolve();

  const expire = async (chatId: string) => {
    modes.delete(chatId);
    try { await bot.api.sendMessage(chatId, texts.expired, { reply_markup: modeKeyboard(false) }); } catch { /* The mode already ended. */ }
  };

  const answer = async (capture: Capture, question: string, oneOff: boolean) => {
    const state = oneOff ? undefined : modes.get(capture.chatId);
    if (state) state.answering++;
    try {
      try { await bot.api.sendChatAction(capture.chatId, "typing"); } catch { /* Cosmetic only. */ }
      let text: string;
      let result: AskResult | undefined;
      try {
        result = await ask!.asker.ask(question, state ? [...state.history] : []);
        text = formatAnswer(result, oneOff ? texts.oneOffHeader : texts.askHeader);
      } catch (error) {
        text = (oneOff ? texts.oneOffHeader : texts.askHeader) + "\nI could not search your notes right now (" + askError(error) +
          "). Your question is kept locally. Send it again in a moment.";
      }
      try {
        await bot.api.sendMessage(capture.chatId, text, {
          link_preview_options: { is_disabled: true },
          reply_parameters: { message_id: Number(capture.messageId), allow_sending_without_reply: true },
          reply_markup: { inline_keyboard: [[{ text: "Save question as note", callback_data: SAVE_PREFIX + capture.sourceId }]] },
        });
      } catch { /* The question stays in the journal; /status counts it. */ }
      if (state && modes.get(capture.chatId) === state) {
        state.history.push({ question, answer: result?.answer ?? "" });
        state.history.splice(0, Math.max(0, state.history.length - 6));
      }
    } finally { if (state) state.answering--; }
  };

  bot.use(async (ctx) => {
    const callback = ctx.callbackQuery;
    if (callback) {
      if (!ask || String(callback.from.id) !== options.allowedUserId || callback.message?.chat.type !== "private" ||
          !callback.data?.startsWith(SAVE_PREFIX)) return;
      const state = options.log.get(callback.data.slice(SAVE_PREFIX.length));
      let notice = "I cannot find that question any more.";
      if (state?.question) {
        options.log.record({ type: "promote", sourceId: state.capture.sourceId });
        options.kick();
        notice = "Saving your question as a note. I will confirm when it is in Notion.";
        try { await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }); } catch { /* Cosmetic only. */ }
      } else if (state) {
        notice = state.confirmed ? "This question is already saved as a note." :
          "This question is already on its way to Notion as a note.";
      }
      try { await ctx.answerCallbackQuery({ text: notice, show_alert: false }); } catch { /* Telegram shows nothing. */ }
      if (state) await shortReply(ctx, notice);
      return;
    }
    const message = ctx.message;
    if (!message || message.chat.type !== "private" || String(message.from.id) !== options.allowedUserId) return;
    const pattern = ask ? /^\/(start|help|status|retry|ask|notes)(?:@\w+)?(?:\s|$)/ : /^\/(start|help|status|retry)(?:@\w+)?(?:\s|$)/;
    const command = message.text?.match(pattern)?.[1];
    const chatId = String(message.chat.id);
    if (command === "start" || command === "help") {
      if (ask) await shortReply(ctx, texts.help, { reply_markup: modeKeyboard(modes.has(chatId)) });
      else await shortReply(ctx, NOTE_HELP);
      return;
    }
    if (command === "status") {
      const status = options.log.status();
      await shortReply(ctx, "Captured: " + status.captured + ". Saved and confirmed: " + status.saved +
        ". Pending: " + status.pending + ". Need review: " + status.needsReview + "." +
        (ask ? " Questions (not saved): " + status.questions + "." : ""));
      return;
    }
    if (command === "retry") {
      const count = options.processor.retryFailed();
      await shortReply(ctx, "Requeued " + count + " message(s). Uncertain writes will be reconciled before any new page.");
      options.kick();
      return;
    }
    let afterExpiry = false;
    let inAsk = false;
    if (ask) {
      const sentAt = message.date * 1000;
      const question = command === "ask" ? message.text!.replace(/^\/ask(?:@\w+)?\s*/, "").trim() : "";
      const notesText = command === "notes" && message.text!.replace(/^\/notes(?:@\w+)?\s*/, "").trim();
      if ((command === "notes" && !notesText) || message.text === NOTES_BUTTON) {
        modes.delete(chatId);
        await shortReply(ctx, texts.notesOn, { reply_markup: modeKeyboard(false) });
        return;
      }
      // "/notes some text" switches to Notes mode and still saves the whole message as a note.
      if (command === "notes") modes.delete(chatId);
      // The idle time counts from when Adam sent the message, not from when the bot read it.
      if ((command === "ask" && !question) || message.text === ASK_BUTTON) {
        const state = modes.get(chatId);
        if (state) state.lastActive = Math.max(state.lastActive, sentAt);
        else modes.set(chatId, { lastActive: sentAt, history: [], answering: 0 });
        await shortReply(ctx, texts.askOn, { reply_markup: modeKeyboard(true) });
        return;
      }
      const state = modes.get(chatId);
      // The send time decides: a message sent after the idle time is a note, even if the notice was not sent yet.
      if (state && sentAt > state.lastActive + idleMs) {
        modes.delete(chatId);
        afterExpiry = true;
      }
      inAsk = modes.has(chatId);
      if (command === "ask" || (inAsk && isPlainQuestion(message))) {
        // The journal comes first; the answer follows in the background so intake never waits on it.
        const result = acceptText(ctx.update, options.allowedUserId, options.timezone, options.log, "question");
        if (result.kind === "accepted") {
          const oneOff = !inAsk;
          if (!oneOff) modes.get(chatId)!.lastActive = Math.max(modes.get(chatId)!.lastActive, sentAt);
          queue = queue.then(() => answer(result.capture, question || result.capture.text, oneOff)).catch(() => {});
        }
        return;
      }
    }
    const result = acceptText(ctx.update, options.allowedUserId, options.timezone, options.log);
    if (result.kind === "unsupported") {
      await shortReply(ctx, "Send text or a JPEG, PNG, GIF, or WebP image up to 5 MiB. Voice and other files are not supported.");
    } else if (result.kind === "accepted") {
      await shortReply(ctx, afterExpiry ? texts.noteAfterExpiry : inAsk ? texts.noteInAsk : RECEIVED,
        afterExpiry ? { reply_markup: modeKeyboard(false) } : undefined);
      options.kick();
    } else if (result.kind === "duplicate") {
      // Replayed Telegram updates never trigger another capture or provider write.
      options.kick();
    }
  });

  return {
    async tick() {
      for (const [chatId, state] of [...modes]) {
        if (state.answering === 0 && now() > state.lastActive + idleMs) await expire(chatId);
      }
    },
    idle: () => queue,
  };
}

export class TelegramNotifier implements Notifier {
  constructor(private bot: Bot) {}
  async saved(capture: Capture, entries: Entry[], pages: Map<number, SavedPage>): Promise<void> {
    const lines = entries.map((entry, index) => entry.category + ": " + entry.title + "\n" + pages.get(index)!.url);
    // One confirmation can hold up to 20 entries; chunk it without repeating Notion writes.
    const text = "Saved " + entries.length + " note(s) in Inbox.\n\n" + lines.join("\n\n");
    // Keep the confirmation in one message, even for a large capture.
    const reply = text.length <= 4000 ? text :
      "Saved " + entries.length + " notes in Inbox. Open Notion to review them.\n" + [...pages.values()].map((page) => page.url).join("\n");
    try { await this.bot.api.sendMessage(capture.chatId, reply, { link_preview_options: { is_disabled: true } }); }
    catch (error) {
      const retryAfter = error instanceof GrammyError ? error.parameters.retry_after : undefined;
      throw new ProviderError("telegram_confirmation_failed", {
        retryable: true, retryAfterMs: retryAfter ? retryAfter * 1000 : 0,
      });
    }
  }
  async pending(capture: Capture, code: string): Promise<void> {
    await this.bot.api.sendMessage(capture.chatId,
      "Your capture is preserved locally, but delivery is pending (" + code + "). Use /status or /retry.");
  }
}

// Use grammY for API calls and middleware, but own the offset explicitly.
// Built-in bot.stop() can confirm the last attempted update after a fatal storage failure.
export async function pollTelegram(bot: Bot, signal: AbortSignal): Promise<void> {
  await bot.init();
  let offset: number | undefined;
  let errors = 0;
  while (!signal.aborted) {
    let updates: Update[];
    try {
      // grammY declares its older AbortSignal shim; native Node signals implement the runtime API.
      const apiSignal = signal as unknown as NonNullable<Parameters<typeof bot.api.getUpdates>[1]>;
      updates = await bot.api.getUpdates({ offset, timeout: 20, allowed_updates: ["message", "callback_query"] }, apiSignal);
      errors = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GrammyError && [401, 403, 409].includes(error.error_code)) {
        throw new ProviderError("telegram_poll_" + error.error_code);
      }
      if (++errors >= 5) throw new ProviderError("telegram_poll_unavailable");
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, Math.min(1000 * 2 ** errors, 15000));
        signal.addEventListener("abort", done, { once: true });
      });
      continue;
    }
    for (const update of updates) {
      if (signal.aborted) return;
      try { await bot.handleUpdate(update); }
      catch (error) { throw error instanceof BotError ? error.error : error; }
      // All accepted text is on disk at this point. A fatal handler error skips this update's acknowledgement.
      offset = update.update_id + 1;
    }
  }
}


// The token-bearing download URL stays inside this adapter and is never persisted or sent to the model.
export function telegramImageDownload(bot: Bot, token: string, request: typeof fetch = fetch): (fileId: string) => Promise<Response> {
  return async (fileId) => {
    try {
      const file = await bot.api.getFile(fileId);
      if (!file.file_path || !/^[a-zA-Z0-9_/.-]+$/.test(file.file_path) || file.file_path.includes("..")) {
        throw new ProviderError("telegram_image_path_invalid");
      }
      return await request("https://api.telegram.org/file/bot" + token + "/" + file.file_path,
        { signal: AbortSignal.timeout(25000), redirect: "error" });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const retryAfter = error instanceof GrammyError ? error.parameters.retry_after : undefined;
      throw new ProviderError("telegram_image_download_failed", {
        retryable: true, retryAfterMs: retryAfter ? retryAfter * 1000 : 0,
      });
    }
  };
}
