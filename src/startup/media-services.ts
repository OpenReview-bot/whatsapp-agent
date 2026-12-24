import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import { LiveShareService } from '../domain/live-share-service';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import { type MetaCloudApi, MetaCloudMediaError } from '../transport/meta-cloud-api';
import { MediaRetrievalService, resolveMediaReferenceSecret } from '../agent/media-retrieval';
import { MediaRetrievalError } from '../domain/media-descriptor';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeError, describeErrorDetail, logEvent } from '../observability/safe-log';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';

/** Values startMediaServices reads from createFableWhatsAppAgent. */
export interface StartMediaServicesDeps {
  memoryStore: MemoryStore;
  dataDir: string;
  whatsappClient: WhatsAppSocketClient | undefined;
  metaClient: MetaCloudApi | undefined;
  sendIntents: SendIntentService;
}

/** Starts lazy media retrieval with its cache sweep, and the owner live-share sweep. */
export function startMediaServices(deps: StartMediaServicesDeps) {
  const { memoryStore, dataDir, metaClient, sendIntents } = deps;
  // #579: lazy media retrieval — durable descriptors fetch on demand through
  // the active transport (Baileys via the #494 fetchAgent egress, Meta by
  // media id), cached content-hash keyed under the data directory.
  const mediaRetrieval = new MediaRetrievalService({
    store: memoryStore.getMediaDescriptorStore(),
    cacheDir: dataDir === ':memory:' ? join(tmpdir(), `wa-media-cache-${process.pid}`) : join(dataDir, DATA_DIRECTORIES.mediaCache.dir),
    referenceSecret: resolveMediaReferenceSecret(dataDir),
    fetchers: {
      baileys: async (descriptor) => {
        if (!deps.whatsappClient) throw new MediaRetrievalError('transport_unavailable', 'Baileys transport is not connected');
        return deps.whatsappClient.downloadMediaStream(descriptor);
      },
      'meta-cloud': async (descriptor, capBytes) => {
        if (!metaClient || descriptor.retrieval.transport !== 'meta-cloud') {
          throw new MediaRetrievalError('transport_unavailable', 'Meta Cloud transport is not connected');
        }
        try {
          const downloaded = await metaClient.downloadMedia(descriptor.retrieval.mediaId, capBytes);
          return Readable.from([downloaded.bytes]);
        } catch (error) {
          if (error instanceof MetaCloudMediaError) {
            if (error.reason === 'too_large') throw new MediaRetrievalError('too_large', 'Meta media exceeds the size cap');
            if (error.metaError?.httpStatus === 404) throw new MediaRetrievalError('expired', 'Meta no longer serves this media');
          }
          throw error;
        }
      },
    },
  });
  // Cache retention: a boot sweep clears bytes orphaned by offline erasures,
  // then one sweep per retention interval prunes by age and size budget.
  const sweepMediaCache = () => {
    void mediaRetrieval.sweepCache().catch((error) => logEvent('warn', 'media_cache_sweep_failed', { error: describeErrorDetail(error) }));
  };
  sweepMediaCache();
  const mediaSweepTimer = setInterval(sweepMediaCache, 6 * 60 * 60_000);
  mediaSweepTimer.unref();
  // #504: owner live-share sessions over the same store + delivery;
  // the sweep settles expired/inactive shares beside the mirror drain.
  const liveShares = new LiveShareService({ store: memoryStore, delivery: sendIntents });
  const liveShareSweepTimer = setInterval(() => {
    void liveShares.sweep().catch((error) => logEvent('warn', 'live_share_sweep_failed', { error: describeError(error) }));
  }, 30_000);
  liveShareSweepTimer.unref();
  return { liveShares, mediaRetrieval, liveShareSweepTimer };
}
