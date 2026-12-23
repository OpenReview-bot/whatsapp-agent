/**
 * Sticker Studio conversion route, moved out of api.ts (#270) with no behavior change: an image
 * becomes a WhatsApp WebP sticker through cwebp, inside the shared media limits (WA-017).
 */
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { MEDIA_LIMITS, sharedMediaLimiter, sniffImageMime } from '../agent/media-bounds';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { buildSpawnEnv } from '../spawn-env';

export function registerStickerStudioRoutes(app: Hono): void {
  app.post('/api/media/sticker', async (c) => {
    // WA-017: reject oversized requests before JSON/base64 decoding allocates memory.
    const declaredLength = Number(c.req.header('content-length') ?? 0);
    if (declaredLength > MEDIA_LIMITS.maxStickerRequestBytes) {
      return c.json({ error: 'Sticker request exceeds maximum allowable size' }, 413);
    }
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.imageBase64 !== 'string' || !body.imageBase64.trim()) {
      return c.json({ error: 'imageBase64 is required' }, 400);
    }
    if (body.imageBase64.length > 15 * 1024 * 1024) {
      return c.json({ error: 'Image exceeds maximum allowable size (10MB)' }, 413);
    }

    try {
      const cleanBase64 = body.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
      const inputBuffer = Buffer.from(cleanBase64, 'base64');
      if (inputBuffer.length === 0) {
        return c.json({ error: 'Decoded image buffer is empty' }, 400);
      }
      // WA-017: decoded-size cap and magic-byte MIME validation; declared types are never trusted.
      if (inputBuffer.length > MEDIA_LIMITS.maxStickerDecodedBytes) {
        return c.json({ error: 'Decoded image exceeds maximum allowable size (10MB)' }, 413);
      }
      if (!sniffImageMime(inputBuffer)) {
        return c.json({ error: 'Unsupported image content: expected PNG, JPEG, GIF or WebP' }, 415);
      }

      if (!Bun.which('cwebp')) {
        return c.json({ error: 'cwebp utility is not installed on this server' }, 503);
      }

      const tempId = crypto.randomUUID();
      const inPath = join(tmpdir(), `wa_sticker_in_${tempId}`);
      const outPath = join(tmpdir(), `wa_sticker_out_${tempId}.webp`);

      try {
        await Bun.write(inPath, inputBuffer);

        const qualities = [75, 50, 30];

        // WA-017: bounded global media concurrency + subprocess deadline with kill/cleanup.
        const webpBuffer: Buffer | null = await sharedMediaLimiter.run(async () => {
          for (const q of qualities) {
            try {
              const proc = Bun.spawn(['cwebp', '-q', String(q), '-resize', '512', '512', inPath, '-o', outPath], {
                stdout: 'ignore',
                stderr: 'ignore',
                env: buildSpawnEnv(process.env)
              });
              const killTimer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch { /* already exited */ }
              }, MEDIA_LIMITS.stickerSubprocessTimeoutMs);
              let exitCode: number;
              try {
                exitCode = await proc.exited;
              } finally {
                clearTimeout(killTimer);
              }
              if (exitCode === 0) {
                const file = Bun.file(outPath);
                if (file.size > 0 && file.size <= 101888) {
                  return Buffer.from(await file.arrayBuffer());
                } else if (file.size > 101888 && q === qualities[qualities.length - 1]) {
                  return Buffer.from(await file.arrayBuffer());
                }
              }
            } catch (spawnErr) {
              logEvent('warn', 'sticker_cwebp_failed', { error: describeErrorDetail(spawnErr) });
              return null;
            }
          }
          return null;
        });

        if (!webpBuffer) {
          return c.json({ error: 'Failed to convert image to WhatsApp WebP sticker' }, 500);
        }

        if (webpBuffer.length > 101888) {
          return c.json({ error: `Generated sticker size (${webpBuffer.length} bytes) exceeds WhatsApp 100 KB limit (101,888 bytes)` }, 422);
        }

        return c.json({
          success: true,
          bytes: webpBuffer.length,
          stickerBase64: webpBuffer.toString('base64'),
          mimeType: 'image/webp'
        });
      } finally {
        try {
          unlinkSync(inPath);
        } catch (err: unknown) {
          const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
          if (code !== 'ENOENT') {
            logEvent('warn', 'sticker_temp_cleanup_failed', { file: 'input', error: describeErrorDetail(err) });
          }
        }
        try {
          unlinkSync(outPath);
        } catch (err: unknown) {
          const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
          if (code !== 'ENOENT') {
            logEvent('warn', 'sticker_temp_cleanup_failed', { file: 'output', error: describeErrorDetail(err) });
          }
        }
      }
    } catch (err: unknown) {
      return c.json({ error: `Sticker processing failed: ${err instanceof Error ? err.message : String(err)}` }, 500);
    }
  });
}
