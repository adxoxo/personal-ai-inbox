import { ProviderError } from "../errors.js";

export type DeepSeekChoice = { message?: { content?: string }; finish_reason?: string };

// One DeepSeek chat call with the shared error mapping. The caller validates the returned choice.
export async function deepseekChat(
  options: { key: string; model: string; request?: typeof fetch; maxTokens: number; messages: unknown[] },
  invalidCode: string,
): Promise<DeepSeekChoice | undefined> {
  let response: Response;
  try {
    response = await (options.request ?? fetch)("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + options.key, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
        model: options.model,
        response_format: { type: "json_object" },
        max_tokens: options.maxTokens,
        messages: options.messages,
      }),
    });
  } catch { throw new ProviderError("deepseek_network_error", { retryable: true }); }
  if (!response.ok) {
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new ProviderError("deepseek_http_" + response.status, {
      retryable: response.status === 429 || response.status >= 500,
      retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : 0,
    });
  }
  try {
    const body = await response.json() as { choices?: DeepSeekChoice[] };
    return body.choices?.[0];
  } catch { throw new ProviderError(invalidCode, { retryable: true }); }
}
