import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { buildSpawnEnv } from '../spawn-env';

/**
 * The shared media pipeline step every TTS implementation ends with:
 * transcode synthesized audio to WhatsApp-acceptable Ogg Opus (PTT) via
 * ffmpeg. Fail-closed — a transcode failure throws instead of sending
 * audio WhatsApp would reject or mislabel.
 */

export type OpusTranscoder = (input: Buffer) => Promise<Buffer>;

export async function transcodeToOggOpus(input: Buffer): Promise<Buffer> {
  try {
    const ffmpeg = Bun.spawn(
      ['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '24k', '-application', 'voip', '-f', 'ogg', 'pipe:1'],
      {
        stdin: input,
        stdout: 'pipe',
        stderr: 'ignore',
        env: buildSpawnEnv(process.env),
      },
    );
    const arrayBuf = await new Response(ffmpeg.stdout).arrayBuffer();
    const exitCode = await ffmpeg.exited;
    if (exitCode === 0 && arrayBuf.byteLength > 0) {
      return Buffer.from(arrayBuf);
    }
    throw new Error(`ffmpeg transcoding failed with exit code ${exitCode}`);
  } catch (err: unknown) {
    logEvent('warn', 'voice_transcode_failed', { error: describeErrorDetail(err) });
    throw err;
  }
}

/** True when the buffer already carries an Ogg container (native Opus passthrough). */
export function isOggContainer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'OggS';
}
