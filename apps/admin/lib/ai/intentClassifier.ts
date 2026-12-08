import 'server-only';
import type { ClassifyRequest, ClassifyResponse } from './anthropicClassifier';

// Vendor-neutral seam for the "understand this message" step (2026-11-22). The tenant assistant and
// the manager copilot ask a classifier to CHOOSE an intent from a JSON schema; they never let a
// model write a reply or touch data. Any vendor that can return schema-constrained JSON and token
// usage can be plugged in here without changing either feature:
//
//   registerIntentClassifier('vendor-x', {
//     credentialEnv: 'VENDOR_X_API_KEY',
//     load: async () => (await import('./vendorXClassifier')).classifyWithVendorX,
//   });
//
// Which vendor runs is a deployment decision (TENANT_AI_PROVIDER / COPILOT_AI_PROVIDER), the model
// a per-organisation setting (tenant_messaging_settings.ai_model), and every call is metered and
// budget-capped by meteredAiCall() (lib/ai/costControl.ts) whatever the vendor. Prices per model
// live in the ai_model_prices table, so a new vendor's models need a price row before use.

export type IntentClassifierRequest = ClassifyRequest;
export type IntentClassifierResponse = ClassifyResponse;
export type IntentClassifierFn = (
  req: IntentClassifierRequest,
) => Promise<IntentClassifierResponse>;

interface ClassifierRegistration {
  /** Environment variable that must hold a credential for this vendor to be selectable. */
  credentialEnv: string;
  load: () => Promise<IntentClassifierFn>;
}

const REGISTRY = new Map<string, ClassifierRegistration>([
  [
    'anthropic',
    {
      credentialEnv: 'ANTHROPIC_API_KEY',
      load: async () => (await import('./anthropicClassifier')).classifyWithAnthropic,
    },
  ],
]);

export function registerIntentClassifier(id: string, registration: ClassifierRegistration): void {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(id) || id === 'mock')
    throw new Error(`invalid classifier id: ${id}`);
  REGISTRY.set(id, registration);
}

export function registeredIntentClassifiers(): string[] {
  return [...REGISTRY.keys()];
}

/**
 * The classifier selected by an environment variable's value: 'mock' (no external call), a
 * registered vendor whose credential is present, or null (keyword rules only). An unknown vendor
 * or a missing credential is null, never an error: the features keep working on rules.
 */
export function selectIntentClassifier(
  value: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (value === 'mock') return 'mock';
  if (!value) return null;
  const reg = REGISTRY.get(value);
  if (!reg) return null;
  return env[reg.credentialEnv]?.trim() ? value : null;
}

export async function loadIntentClassifier(id: string): Promise<IntentClassifierFn> {
  const reg = REGISTRY.get(id);
  if (!reg) throw new Error(`no intent classifier registered as ${id}`);
  return reg.load();
}
