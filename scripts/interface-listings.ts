/**
 * #1061: writes or checks the generated interface listings in docs/architecture/interfaces/.
 *
 *   bun scripts/interface-listings.ts          check; exits 1 and prints the drift when a listing is stale
 *   bun scripts/interface-listings.ts --write  regenerate every listing
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildListings, LISTINGS_DIR, listingDrift, REGENERATE_COMMAND, renderListing } from './interface-listings-core';

/** Reads the committed listing in one step, so nothing can change it between a check and the read. */
function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return undefined;
    throw err;
  }
}

function run(rootDir: string, write: boolean): number {
  const dir = join(rootDir, LISTINGS_DIR);
  if (write) mkdirSync(dir, { recursive: true });
  let stale = 0;
  for (const listing of buildListings(rootDir)) {
    const path = join(dir, listing.file);
    const fresh = renderListing(listing);
    const committed = readIfPresent(path);
    if (committed === fresh) continue;
    if (write) {
      writeFileSync(path, fresh);
      console.log(`wrote ${LISTINGS_DIR}/${listing.file}`);
      continue;
    }
    stale += 1;
    console.error(`${LISTINGS_DIR}/${listing.file} is out of date:`);
    for (const line of listingDrift(committed, fresh)) console.error(`  ${line}`);
  }
  if (stale > 0) console.error(`\nA public surface changed. Run \`${REGENERATE_COMMAND}\` and commit the listings so reviewers see the change.`);
  else if (!write) console.log('interface listings are current');
  return stale > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(run(process.cwd(), process.argv.includes('--write')));
