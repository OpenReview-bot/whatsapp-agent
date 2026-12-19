/**
 * #459: publishing is one step - gate, then move the pointer - so a version that fails its
 * gate never becomes the version a run resolves. The pointer move is the only mutation, and
 * because the pointer is read per run, rolling back is moving it back.
 *
 * The gate is a coded first-reason check. Cheap deterministic refusals (schema, hash,
 * line cap, provider, channel) run before the version test, because replaying the
 * evaluation lab for a publish that cannot proceed would waste the one expensive check;
 * the version test is the last word before the pointer moves, and anything short of a
 * pass — regression or inconclusive — keeps the gate closed.
 */
import { scrubCredentials } from '../domain/credential-scrubber';
import { composePrompt, type ComposedPrompt } from './compose';
import {
  MAX_LAYER_LINES,
  PROMPT_LAYERS,
  PromptVersionError,
  layerLineCount,
  verifyVersionHash,
  type PromptLayer,
  type PromptVersion,
  type PromptVersionStore,
} from './prompt-versions';
import type { VersionTestVerdict } from './version-test';
import { parsePersonaPrompt, parseSalesPrompt } from './wiring';

export type PublishGateReason =
  | 'schema_invalid'
  | 'unsaved_changes'
  | 'hash_mismatch'
  | 'too_many_lines'
  | 'provider_not_configured'
  | 'channel_not_connected'
  | 'version_test_regression'
  | 'version_test_inconclusive'
  | 'gate_failed';

export interface PublishGateContext {
  /** Runs the evaluation-lab version test for the draft; absent means no test is wired. */
  versionTest?: (version: PromptVersion) => Promise<VersionTestVerdict>;
  providerConfigured?: boolean;
  channelConnected?: boolean;
  /** The hash the author last saved; a mismatch means the draft changed under them. */
  expectedContentHash?: string;
}

export interface PublishGateVerdict {
  ok: boolean;
  reason?: PublishGateReason;
  detail?: string;
  failingCaseIds?: string[];
}

function schemaProblem(version: PromptVersion): string | undefined {
  if (!version.content.trim()) return 'the version content is empty';
  if (scrubCredentials(version.content) !== version.content) {
    return 'the version content carries credential-shaped text';
  }
  if (version.layer === 'tenant' && !parsePersonaPrompt(version.content).systemPrompt.trim()) {
    return 'the tenant layer has no system prompt';
  }
  if (version.layer === 'campaign') {
    const sales = parseSalesPrompt(version.content);
    if (!sales.personaStyle || !sales.dialect) return 'the campaign layer is missing its style or dialect';
  }
  return undefined;
}

/** The gate a version has to pass before a pointer may name it. First coded reason wins. */
export async function evaluatePublishGate(version: PromptVersion, gate: PublishGateContext = {}): Promise<PublishGateVerdict> {
  const schema = schemaProblem(version);
  if (schema) return { ok: false, reason: 'schema_invalid', detail: schema };
  if (gate.expectedContentHash !== undefined && gate.expectedContentHash !== version.contentHash) {
    return { ok: false, reason: 'unsaved_changes', detail: 'the draft changed since it was last saved' };
  }
  if (!verifyVersionHash(version)) {
    return { ok: false, reason: 'hash_mismatch', detail: 'the stored content no longer matches its hash' };
  }
  const lines = layerLineCount(version.content);
  if (lines > MAX_LAYER_LINES) {
    return { ok: false, reason: 'too_many_lines', detail: `${lines} lines, cap ${MAX_LAYER_LINES}` };
  }
  if (gate.providerConfigured === false) {
    return { ok: false, reason: 'provider_not_configured', detail: 'no model provider is configured' };
  }
  if (gate.channelConnected === false) {
    return { ok: false, reason: 'channel_not_connected', detail: 'the WhatsApp channel is not connected' };
  }
  if (gate.versionTest) {
    const verdict = await gate.versionTest(version);
    if (verdict.outcome === 'regression') {
      return {
        ok: false,
        reason: 'version_test_regression',
        detail: verdict.detail ?? 'the version test found a critical regression',
        ...(verdict.failingCaseIds ? { failingCaseIds: verdict.failingCaseIds } : {}),
      };
    }
    if (verdict.outcome === 'inconclusive') {
      return {
        ok: false,
        reason: 'version_test_inconclusive',
        detail: verdict.detail ?? 'the version test could not decide',
        ...(verdict.failingCaseIds ? { failingCaseIds: verdict.failingCaseIds } : {}),
      };
    }
  }
  return { ok: true };
}

export interface PublishResult {
  published: boolean;
  version?: PromptVersion;
  reason?: PublishGateReason;
  detail?: string;
  failingCaseIds?: string[];
}

export async function publishVersion(
  store: Pick<PromptVersionStore, 'getVersion' | 'movePointer'>,
  input: {
    versionId: string;
    /** Legacy boolean test from the composition half; prefer gate.versionTest. */
    test?: (version: PromptVersion) => boolean | Promise<boolean>;
    gate?: PublishGateContext;
    now?: number;
  }
): Promise<PublishResult> {
  const version = store.getVersion(input.versionId);
  if (!version) throw new PromptVersionError('not_found', 'Prompt version not found');
  const gate: PublishGateContext = { ...input.gate };
  const verdict = await evaluatePublishGate(version, gate);
  if (verdict.ok && input.test && !gate.versionTest) {
    // Composition-half boolean test, kept for callers that predate the coded gate.
    const passed = await input.test(version);
    if (!passed) return { published: false, reason: 'gate_failed', detail: 'the version did not pass its own test' };
  }
  if (!verdict.ok) {
    return {
      published: false,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      ...(verdict.detail ? { detail: verdict.detail } : {}),
      ...(verdict.failingCaseIds ? { failingCaseIds: verdict.failingCaseIds } : {}),
    };
  }
  const moved = store.movePointer({
    scopeId: version.scopeId, layer: version.layer, versionId: version.id,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  return { published: true, version: moved };
}

/** What a run would see right now: the pointer resolved per call, not cached anywhere. */
export function resolvePrompt(store: Pick<PromptVersionStore, 'pointedVersion'>, scopeId: string): ComposedPrompt {
  const versions = new Map<PromptLayer, PromptVersion>();
  for (const layer of PROMPT_LAYERS) {
    const version = store.pointedVersion(scopeId, layer);
    if (version) versions.set(layer, version);
  }
  return composePrompt(versions);
}
