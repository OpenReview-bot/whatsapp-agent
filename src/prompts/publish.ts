/**
 * #459: publishing is one step - gate, then move the pointer - so a version that fails its
 * gate never becomes the version a run resolves. The pointer move is the only mutation, and
 * because the pointer is read per run, rolling back is moving it back.
 */
import { composePrompt, runPublishGate, type ComposedPrompt } from './compose';
import { PROMPT_LAYERS, PromptVersionError, type PromptLayer, type PromptVersion, type PromptVersionStore } from './prompt-versions';

export interface PublishResult {
  published: boolean;
  version?: PromptVersion;
  reason?: 'too_many_lines' | 'gate_failed';
  detail?: string;
}

export async function publishVersion(
  store: Pick<PromptVersionStore, 'getVersion' | 'movePointer'>,
  input: { versionId: string; test?: (version: PromptVersion) => boolean | Promise<boolean>; now?: number }
): Promise<PublishResult> {
  const version = store.getVersion(input.versionId);
  if (!version) throw new PromptVersionError('not_found', 'Prompt version not found');
  const gate = await runPublishGate({ version, ...(input.test ? { test: input.test } : {}) });
  if (!gate.ok) return { published: false, ...(gate.reason ? { reason: gate.reason } : {}), ...(gate.detail ? { detail: gate.detail } : {}) };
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
