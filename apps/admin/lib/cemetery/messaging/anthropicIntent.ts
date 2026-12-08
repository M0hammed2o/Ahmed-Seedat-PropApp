import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import {
  INTENT_SCHEMA,
  buildInstructions,
  type ClassifyInput,
  type IntentProvider,
} from '@/lib/cemetery/messaging/aiIntent';

// Real model provider for the cemetery assistant's "understand" step (owner brief phase 2), using the official
// Anthropic SDK. Selected only when CEMETERY_AI_PROVIDER=anthropic and ANTHROPIC_API_KEY is set (aiIntent.ts).
//
// The model only chooses an intent: its answer is constrained by structured outputs to INTENT_SCHEMA and then
// validated again in code (aiIntent.validateIntent). The customer's message is untrusted input; whatever it says,
// the worst outcome is a different intent -- never a stated price, balance, date or booking status, because those
// replies come from database tools and reviewed templates.
//
// Cost / latency choices for a short routing task: Claude Haiku 5.5 by default, thinking off, effort low, a small
// output cap (the budget's cap is an upper bound), and the stable instructions sent as a cacheable system prompt.

const MAX_ROUTING_OUTPUT_TOKENS = 300;

export function anthropicIntentProvider(
  model: string,
  client: Anthropic = new Anthropic(),
): IntentProvider {
  return {
    model,
    async classify(input: ClassifyInput) {
      const { text, history, maxOutputTokens, topics, today } = input;
      const content = history.length
        ? `Earlier messages from this customer (oldest first):\n${history.join('\n')}\n\nLatest message:\n${text}`
        : text;
      const request = {
        model,
        max_tokens: Math.max(64, Math.min(maxOutputTokens, MAX_ROUTING_OUTPUT_TOKENS)),
        system: [
          {
            type: 'text' as const,
            text: buildInstructions(topics, today),
            cache_control: { type: 'ephemeral' as const },
          },
        ],
        thinking: { type: 'disabled' as const },
        output_config: { effort: 'low', format: { type: 'json_schema', schema: INTENT_SCHEMA } },
        messages: [{ role: 'user' as const, content }],
      };
      // output_config / thinking are passed as documented for the Messages API; the cast keeps this file compiling
      // across SDK minor versions whose type definitions lag the API.
      const response = await client.messages.create(
        request as unknown as Anthropic.MessageCreateParamsNonStreaming,
      );
      const usage = {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: response.usage.cache_creation_input_tokens ?? 0,
      };
      // A safety refusal or a cut-off answer is never routed as if it were valid: hand the customer to a person.
      if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
        return { intent: { kind: 'handover', reason: 'other', language: 'en' }, usage };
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
      return { intent, usage };
    },
  };
}
