import { dataDirectory } from "./config.js";
import { InboxLog, recoverLock } from "./storage/inbox-log.js";
import { safeCode } from "./errors.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeConfig } from "./config.js";
import { envelopeSchema } from "./schemas/note.js";
import { createNotionClient } from "./notion/client.js";
import { NotionReader } from "./notion/reader.js";
import { notionId } from "./notion/ids.js";
import { DeepSeekAskModel } from "./ai/ask-model.js";
import { NoteAsker, journalExcerpts } from "./services/ask.js";
import { formatAnswer } from "./bot/telegram.js";

// Read-only view of the journal for Ask excerpts. It takes no lock and writes nothing,
// so it can run while the bot runs. An incomplete last line is ignored.
function readExcerpts(directory: string): Map<string, string> {
  const path = join(directory, "inbox.jsonl");
  if (!existsSync(path)) return new Map();
  const states = new Map<string, { entries?: { content: string }[]; pages: Map<number, { id: string }> }>();
  for (const line of readFileSync(path, "utf8").split("\n").slice(0, -1)) {
    const event = envelopeSchema.parse(JSON.parse(line)).event;
    if (event.type === "capture") states.set(event.capture.sourceId, { pages: new Map() });
    else if (event.type === "extraction") states.get(event.sourceId)!.entries = event.entries;
    else if (event.type === "saved") states.get(event.sourceId)!.pages.set(event.index, event.page);
  }
  return journalExcerpts(states.values(), notionId);
}

try {
  const command = process.argv[2];
  const directory = dataDirectory();
  if (command === "recover-lock") {
    recoverLock(directory);
    console.log("Removed a verified dead process lock. No captured data changed.");
  } else if (command === "status" || command === "retry") {
    // Offline CLI commands require sole ownership. Use Telegram /status while the bot runs.
    const log = new InboxLog(directory);
    try {
      if (command === "retry") {
        let count = 0;
        for (const state of log.messages()) {
          if (state.failure && !state.confirmed) {
            log.record({ type: "retry", sourceId: state.capture.sourceId, resetAttempts: true });
            count++;
          }
        }
        console.log("Requeued " + count + " message(s). Start the service to process them.");
      }
      console.log(JSON.stringify(log.status()));
    } finally { log.close(); }
  } else if (command === "ask") {
    // Read-only: Notion query and block reads, two DeepSeek calls, nothing saved.
    const question = process.argv.slice(3).join(" ").trim();
    if (!question) throw new Error("Usage: npm run ask -- \"your question\"");
    const config = runtimeConfig();
    const asker = new NoteAsker(new NotionReader(createNotionClient(config.notionToken), config.dataSourceId),
      new DeepSeekAskModel(config.deepseekKey, config.deepseekModel),
      { timezone: config.timezone, excerpts: () => readExcerpts(directory) });
    console.log(formatAnswer(await asker.ask(question), "Answer from your notes (not saved)"));
  } else {
    throw new Error("Unsupported command");
  }
} catch (error) {
  console.error("Command failed: " + safeCode(error));
  process.exitCode = 1;
}

