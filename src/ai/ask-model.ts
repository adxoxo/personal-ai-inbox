import type { AskModel } from "../services/ask.js";
import { ProviderError } from "../errors.js";
import { deepseekChat } from "./deepseek.js";

// The existing DeepSeek account and model, used for JSON answers about saved notes.
export class DeepSeekAskModel implements AskModel {
  constructor(private key: string, private model: string, private request: typeof fetch = fetch) {}

  async complete(system: string, user: string, maxTokens: number): Promise<unknown> {
    const choice = await deepseekChat({
      key: this.key, model: this.model, request: this.request, maxTokens,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }, "ask_answer_invalid");
    try {
      if (choice?.finish_reason !== "stop" || !choice.message?.content) throw new Error("Incomplete response");
      return JSON.parse(choice.message.content) as unknown;
    } catch { throw new ProviderError("ask_answer_invalid", { retryable: true }); }
  }
}
