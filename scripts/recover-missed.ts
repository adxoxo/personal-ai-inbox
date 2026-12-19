// One-off recovery of messages Telegram no longer delivers as updates.
// Copies each unseen message ID into the same chat, records owner messages, deletes the copy.
// Run only while the bot is stopped. Usage: tsx scripts/recover-missed.ts <fromId> <receiptDir>
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { runtimeConfig } from "../src/config.js";
import { InboxLog } from "../src/storage/inbox-log.js";
import { acceptText } from "../src/bot/telegram.js";

const [fromArg, receipts] = process.argv.slice(2);
const config = runtimeConfig();
const chat = Number(config.allowedUserId);
const bot = new Bot(config.botToken);
mkdirSync(receipts, { recursive: true, mode: 0o700 });
const log = new InboxLog(config.dataDir);
const result: Record<string, number[]> = { accepted: [], duplicate: [], unsupported: [], bot: [], unavailable: [] };
try {
  const probe = await bot.api.sendMessage(chat, "Recovery check, removing shortly.");
  await bot.api.deleteMessage(chat, probe.message_id).catch(() => {});
  for (let id = Number(fromArg); id < probe.message_id; id++) {
    if (log.get(chat + ":" + id)) { result.duplicate.push(id); continue; }
    let copy;
    try { copy = await bot.api.forwardMessage(chat, chat, id, { disable_notification: true }); }
    catch { result.unavailable.push(id); continue; }
    await bot.api.deleteMessage(chat, copy.message_id).catch(() => {});
    writeFileSync(join(receipts, id + ".json"), JSON.stringify(copy), { mode: 0o600 });
    const origin = copy.forward_origin;
    if (origin?.type !== "user" || String(origin.sender_user.id) !== config.allowedUserId) { result.bot.push(id); continue; }
    const message = { ...copy, message_id: id, from: origin.sender_user, date: origin.date } as any;
    delete message.forward_origin; delete message.forward_from; delete message.forward_date;
    const r = acceptText({ update_id: 0, message } as Update, config.allowedUserId, config.timezone, log);
    result[r.kind === "ignored" ? "bot" : r.kind].push(id);
    await new Promise((ok) => setTimeout(ok, 150));
  }
} finally { log.close(); }
writeFileSync(join(receipts, "summary.json"), JSON.stringify(result, null, 1), { mode: 0o600 });
console.log(JSON.stringify(Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.length + (v.length ? " (" + v.join(",") + ")" : "")])), null, 1));
