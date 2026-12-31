/**
 * #901 part 2: what Embedded Signup connected, kept in the data directory. The business token is
 * sealed with the same key as saved MCP credentials and bound to this slot, so the file can be
 * read for its status without the key and never holds the token in the clear. The file is
 * owner-only and written atomically. Using the saved connection for the transport is a later part.
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSecretJson, sealSecretJson, type McpSecretBox } from '../mcp/mcp-secret-box';
import { isRecord } from '../mcp/records';
import { STATE_FILES } from '../persistence/sqlite/data-files';

const FILE = STATE_FILES.metaCloudConnection.file;
const TOKEN_AAD = 'meta-cloud:embedded-signup:access-token';
const VERSION = 1;

export type MetaCloudRegistration = 'registered' | 'skipped_coexistence' | 'needs_pin';

/** The saved connection without its token: safe for the cockpit and for logs. */
export interface MetaCloudConnection {
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber?: string;
  coexistence: boolean;
  registration: MetaCloudRegistration;
  connectedAt: number;
}

const REGISTRATIONS: readonly MetaCloudRegistration[] = ['registered', 'skipped_coexistence', 'needs_pin'];
const isRegistration = (value: unknown): value is MetaCloudRegistration =>
  REGISTRATIONS.some((registration) => registration === value);

function pathIn(dataDir: string): string {
  return join(dataDir, FILE);
}

function parse(raw: unknown): (MetaCloudConnection & { sealedToken: string }) | undefined {
  if (!isRecord(raw) || raw.v !== VERSION) return undefined;
  const { wabaId, phoneNumberId, displayPhoneNumber, coexistence, registration, connectedAt, sealedToken } = raw;
  if (typeof wabaId !== 'string' || typeof phoneNumberId !== 'string' || typeof coexistence !== 'boolean'
    || !isRegistration(registration) || typeof connectedAt !== 'number'
    || typeof sealedToken !== 'string') return undefined;
  return {
    wabaId, phoneNumberId, coexistence, connectedAt, sealedToken, registration,
    ...(typeof displayPhoneNumber === 'string' ? { displayPhoneNumber } : {}),
  };
}

function readRecord(dataDir: string): (MetaCloudConnection & { sealedToken: string }) | undefined {
  const path = pathIn(dataDir);
  if (!existsSync(path)) return undefined;
  try {
    return parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Saves the connection, replacing any earlier one. */
export function saveMetaCloudConnection(
  dataDir: string, box: McpSecretBox, connection: MetaCloudConnection, accessToken: string,
): void {
  const path = pathIn(dataDir);
  const temporary = `${path}.${process.pid}.tmp`;
  const record = { v: VERSION, ...connection, sealedToken: sealSecretJson(box, TOKEN_AAD, accessToken) };
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'w' });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

/** The saved connection without its token, or undefined when none is saved or the file is unreadable. */
export function readMetaCloudConnection(dataDir: string): MetaCloudConnection | undefined {
  const record = readRecord(dataDir);
  if (!record) return undefined;
  const { sealedToken: _sealed, ...connection } = record;
  return connection;
}

/** The saved connection with its token opened. Throws McpSecretBoxError when the key does not match. */
export function openMetaCloudConnection(
  dataDir: string, box: McpSecretBox,
): { connection: MetaCloudConnection; accessToken: string } | undefined {
  const record = readRecord(dataDir);
  if (!record) return undefined;
  const token = openSecretJson(box, TOKEN_AAD, record.sealedToken);
  if (typeof token !== 'string' || !token) return undefined;
  const { sealedToken: _sealed, ...connection } = record;
  return { connection, accessToken: token };
}
