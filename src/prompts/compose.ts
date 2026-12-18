/**
 * #459: byte-deterministic composition. The same published versions always compose to the
 * same bytes, in the same order, with no clock, no randomness and no ordering inherited from
 * however the caller happened to collect them. That is what makes a published prompt a thing
 * you can diff, hash and roll back to.
 */
import { createHash } from 'node:crypto';
import { MAX_LAYER_LINES, PROMPT_LAYERS, layerLineCount, type PromptLayer, type PromptVersion } from './prompt-versions';

export interface ComposedPrompt {
  text: string;
  /** SHA-256 of the composed text, so two runs can be compared without comparing text. */
  hash: string;
  /** The version each layer resolved to, in composition order. */
  layers: { layer: PromptLayer; versionId: string; version: number }[];
  /** Layers with no published version: named, not silently missing. */
  unpublished: PromptLayer[];
}

const HEADER: Record<PromptLayer, string> = {
  platform: '### platform',
  tenant: '### tenant',
  campaign: '### campaign',
};

/**
 * Composes the published layers for one scope in the fixed order platform → tenant → campaign.
 * A layer with no published version is reported as unpublished rather than skipped silently,
 * because "this prompt has no tenant layer" and "the tenant layer was never published" are
 * different facts and only one of them is fine.
 */
export function composePrompt(versions: ReadonlyMap<PromptLayer, PromptVersion>): ComposedPrompt {
  const parts: string[] = [];
  const layers: ComposedPrompt['layers'] = [];
  const unpublished: PromptLayer[] = [];
  for (const layer of PROMPT_LAYERS) {
    const version = versions.get(layer);
    if (!version) {
      unpublished.push(layer);
      continue;
    }
    parts.push(`${HEADER[layer]}\n${version.content.trim()}`);
    layers.push({ layer, versionId: version.id, version: version.version });
  }
  const text = parts.join('\n\n');
  return { text, hash: createHash('sha256').update(text).digest('hex'), layers, unpublished };
}

export interface PublishGateInput {
  version: PromptVersion;
  /** Runs before the pointer moves; a false answer refuses the publish. */
  test?: (version: PromptVersion) => boolean | Promise<boolean>;
}

export interface PublishGateResult {
  ok: boolean;
  reason?: 'too_many_lines' | 'gate_failed';
  detail?: string;
}

/** The gate a version has to pass before a pointer may name it. */
export async function runPublishGate(input: PublishGateInput): Promise<PublishGateResult> {
  const lines = layerLineCount(input.version.content);
  if (lines > MAX_LAYER_LINES) {
    return { ok: false, reason: 'too_many_lines', detail: `${lines} lines, cap ${MAX_LAYER_LINES}` };
  }
  if (input.test) {
    const passed = await input.test(input.version);
    if (!passed) return { ok: false, reason: 'gate_failed', detail: 'the version did not pass its own test' };
  }
  return { ok: true };
}
