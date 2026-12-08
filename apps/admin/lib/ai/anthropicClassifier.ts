import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import type { ProviderUsage } from '@/lib/ai/costControl';

// One structured-output classification call through the official Anthropic SDK, shared by the tenant WhatsApp
// assistant and the manager copilot (property side). Same request shape as the cemetery assistant's provider
// (lib/cemetery/messaging/anthropicIntent.ts), which has been through six verifier rounds.
//
// The model ONLY returns JSON matching `schema` (structured outputs), which the caller validates again in code. It
// never writes the reply: replies are reviewed templates filled from database reads. Thinking is off and effort low:
// this is a short routing decision, not reasoning. The stable instructions are a cacheable system prompt.
//
// A refusal or a truncated answer returns intent = null, and the caller falls back to the deterministic router or
// hands the conversation to a person. Never routed as if valid.

export interface ClassifyRequest {
  model: string;
  system: string;
  schema: Record<string, unknown>;
  content: string;
  maxOutputTokens: number;
}

export interface ClassifyResponse {
  intent: unknown;
  usage: ProviderUsage;
  refused: boolean;
}

const MAX_CLASSIFIER_OUTPUT_TOKENS = 300;

export async function classifyWithAnthropic(
  req: ClassifyRequest,
  client: Anthropic = new Anthropic(),
): Promise<ClassifyResponse> {
  const request = {
    model: req.model,
    max_tokens: Math.max(64, Math.min(req.maxOutputTokens, MAX_CLASSIFIER_OUTPUT_TOKENS)),
    system: [
      { type: 'text' as const, text: req.system, cache_control: { type: 'ephemeral' as const } },
    ],
    thinking: { type: 'disabled' as const },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: req.schema } },
    messages: [{ role: 'user' as const, content: req.content }],
  };
  // output_config / thinking are passed as documented for the Messages API; the cast keeps this compiling across SDK
  // minor versions whose type definitions lag the API (same as the cemetery provider).
  const response = await client.messages.create(
    request as unknown as Anthropic.MessageCreateParamsNonStreaming,
  );
  const usage: ProviderUsage = {
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
    cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: response.usage.cache_creation_input_tokens ?? 0,
  };
  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
    return { intent: null, usage, refused: true };
  }
  const block = response.content.find((b) => b.type === 'text');
  let intent: unknown = null;
  if (block && block.type === 'text') {
    try {
      intent = JSON.parse(block.text);
    } catch {
      intent = null;
    }
  }
  return { intent, usage, refused: false };
}
