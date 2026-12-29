import { dataFilePath } from '../persistence/sqlite/data-files';
import { AuditChain } from './audit-chain';

/**
 * #930: `bun run cli audit verify` walks the audit chain and prints its length and, when the
 * history was edited, the first row that no longer fits. Exit code 1 on a break.
 */
export function auditCommand(args: string[], dataDir: string | undefined, print: (line: string) => void): number {
  if (args[0] !== 'verify') {
    print('Usage: bun run cli audit verify');
    return 2;
  }
  const chain = new AuditChain({ dbPath: dataFilePath('auditChain', dataDir) });
  try {
    const result = chain.verify();
    if (result.ok) {
      print(`audit chain ok: ${result.length} rows`);
      return 0;
    }
    print(`audit chain broken at row ${result.firstBreak?.seq} (${result.firstBreak?.reason}); ${result.length} rows verified before it`);
    return 1;
  } finally {
    chain.close();
  }
}
