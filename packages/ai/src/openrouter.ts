// A JSON-schema chat completion through OpenRouter, for the admin food bank
// check and need item categorisation (itemCategory.ts). The same shape as geminiJsonCall beside it (one retry after a 5xx,
// a throw for anything else that is not a usable answer), so the check page
// and the admin MCP report a failure the way they always have.
//
// workers/jobs' needcheck has its own OpenRouter call (needcheck/openrouter.ts).
// It is not shared on purpose: that one runs on a queue, classifies 401/402/403
// as permanent so a whole sweep does not burn its retries on them, and never
// throws. This one runs inside an admin's request and throws, like Gemini's.
const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

export interface OpenRouterJsonCallParams {
  apiKey: string;
  model: string;
  prompt: string;
  // Sent as a system message ahead of the prompt when given.
  system?: string;
  responseSchema: unknown;
  // Off unless asked for: see the note on response_format below.
  strict?: boolean;
  // Left out of the request when not given. Not every model takes them, and
  // require_parameters turns an unsupported one into a 404.
  temperature?: number;
  seed?: number;
  // Sent as OpenRouter's `reasoning` object when given, e.g. { effort: "none" }.
  reasoning?: Record<string, unknown>;
  retryDelayMs: number;
  timeoutMs: number;
}

export async function openRouterJsonCall(params: OpenRouterJsonCallParams): Promise<unknown> {
  const body: Record<string, unknown> = {
    model: params.model,
    messages: [...(params.system ? [{ role: "system", content: params.system }] : []), { role: "user", content: params.prompt }],
    // strict: false by default. The food bank check's schema is Django's, transcribed for Gemini, and has
    // no additionalProperties: false, which OpenAI's strict mode insists on.
    // Benchmarked as sent here (Dec 2026): every reply parsed.
    response_format: { type: "json_schema", json_schema: { name: "response", strict: params.strict ?? false, schema: params.responseSchema } },
    // Only providers that honour response_format, as needcheck does: without
    // it OpenRouter can route to one that answers in prose.
    provider: { require_parameters: true },
  };
  if (params.reasoning) body.reasoning = params.reasoning;
  if (params.temperature !== undefined) body.temperature = params.temperature;
  if (params.seed !== undefined) body.seed = params.seed;

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, params.retryDelayMs));
    try {
      const res = await fetch(OPENROUTER_ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${params.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(params.timeoutMs),
      });
      if (res.status >= 500) {
        lastError = new Error(`OpenRouter server error: ${res.status} ${await res.text()}`);
        continue;
      }
      if (!res.ok) throw new Error(`OpenRouter API error: ${res.status} ${await res.text()}`);

      const json = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
      const text = json.choices?.[0]?.message?.content;
      if (!text) throw new Error("OpenRouter response had no content");
      return JSON.parse(text);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
