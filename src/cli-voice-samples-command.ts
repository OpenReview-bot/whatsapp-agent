import { join } from 'node:path';
import { resolveDataDir } from './domain/data-dir';
import { VOICE_SAMPLE_KEY_ENV, resolveVoiceSampleStoreKey } from './ai/voice-sample-store';
import { rotateVoiceSampleKey } from './ai/voice-sample-rotation';

export const VOICE_SAMPLE_PREVIOUS_KEY_ENV = 'WA_VOICE_SAMPLE_KEY_PREVIOUS';

const ROTATE_USAGE = `Usage: bun run cli rotate-voice-key [--apply]
Re-encrypts the retained voice samples in DATA_DIR/voice-samples.
  ${VOICE_SAMPLE_PREVIOUS_KEY_ENV}  the key the samples are encrypted with now
  ${VOICE_SAMPLE_KEY_ENV}           the new key (base64 or hex, 32 bytes)
Without --apply it only counts what would change. Stop the agent first, and start it again with the new key.`;

/** #718: `rotate-voice-key`, a dry run by default. */
export function rotateVoiceKeyCommand(flags: string[], env: Record<string, string | undefined> = process.env): void {
  const previousKey = resolveVoiceSampleStoreKey({ [VOICE_SAMPLE_KEY_ENV]: env[VOICE_SAMPLE_PREVIOUS_KEY_ENV] });
  const nextKey = resolveVoiceSampleStoreKey(env);
  if (!previousKey || !nextKey) {
    console.log(ROTATE_USAGE);
    process.exitCode = 1;
    return;
  }
  const apply = flags.includes('--apply');
  const result = rotateVoiceSampleKey({ directory: join(resolveDataDir(), 'voice-samples'), previousKey, nextKey, dryRun: !apply });
  console.log(JSON.stringify(result, null, 2));
  if (!apply) console.log('Dry run only; nothing was written. Stop the agent, then rerun with --apply.');
  else console.log(`Done. Start the agent with ${VOICE_SAMPLE_KEY_ENV} set to the new key and remove ${VOICE_SAMPLE_PREVIOUS_KEY_ENV}.`);
  if (result.unreadable.length > 0) {
    console.error(`${result.unreadable.length} entries could not be rotated and were left untouched; erase them from the dashboard or the voices API.`);
    process.exitCode = 1;
  }
}
