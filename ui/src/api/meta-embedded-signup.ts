import { BASE_URL, handleResponse } from './http';
import { boolean, fields, nullable, number, oneOf, optional, optionalString, strings, string, type ContractOutput } from './response-contract-primitives';

/** #901: the dashboard side of Meta Embedded Signup. The business token never reaches the browser. */
const connection = fields({
  wabaId: string,
  phoneNumberId: string,
  displayPhoneNumber: optionalString,
  coexistence: boolean,
  registration: oneOf('registered', 'skipped_coexistence', 'needs_pin'),
  connectedAt: number,
});
export type MetaCloudConnectionView = ContractOutput<typeof connection>;

const status = fields({
  state: oneOf('off', 'incomplete', 'ready'),
  missing: optional(strings),
  appId: optionalString,
  configId: optionalString,
  graphVersion: optionalString,
  connection: nullable(connection),
});
export type EmbeddedSignupStatusView = ContractOutput<typeof status>;

const saved = fields({ connection: nullable(connection) });
const PATH = `${BASE_URL}/meta/embedded-signup`;
const post = (url: string, body: unknown) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
});

export const metaEmbeddedSignupApi = {
  async status(signal?: AbortSignal): Promise<EmbeddedSignupStatusView> {
    return handleResponse(await fetch(PATH, { cache: 'no-store', signal }), 'Failed to load Embedded Signup', status);
  },
  async complete(input: { code: string; wabaId: string; phoneNumberId: string }): Promise<MetaCloudConnectionView | null> {
    return (await handleResponse(await post(PATH, input), 'Meta did not finish connecting the number', saved)).connection;
  },
  async register(pin: string): Promise<MetaCloudConnectionView | null> {
    return (await handleResponse(await post(`${PATH}/register`, { pin }), 'Meta did not register the number', saved)).connection;
  },
};
