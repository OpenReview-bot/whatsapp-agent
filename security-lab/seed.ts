// Seed the lab instance with synthetic CRM data so the pentest has real
// surface to attack (contacts, tags, automations, webhooks, API keys).
// Tolerant by design: every step logs and continues.

const base = `http://127.0.0.1:${process.env.LAB_PORT ?? 3210}`;
const tokenFile = new URL('./.lab-token', import.meta.url).pathname;
const token =
  process.env.LAB_DASHBOARD_TOKEN ??
  (await Bun.file(tokenFile).exists() ? (await Bun.file(tokenFile).text()).trim() : ['lab', 'dashboard', 'token'].join('-'));

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...init.headers },
  });
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`seed ok: ${name}`);
  } catch (error) {
    console.log(`seed skipped: ${name} (${error instanceof Error ? error.message : String(error)})`);
  }
}

await step('login', async () => {
  const res = await fetch(`${base}/api/auth/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error(`login ${res.status}`);
});

await step('contacts import', async () => {
  const csv = [
    'name,phone',
    'Lab Customer One,+201001234567',
    'عميل تجريبي,+201112345678',
    'Lab Customer Three,00201012345679',
    'Duplicate Variant,01012345679',
  ].join('\n');
  const res = await call('/api/crm/contacts/import', { method: 'POST', body: JSON.stringify({ csv }) });
  if (!res.ok) throw new Error(`import ${res.status}`);
});

await step('tag', async () => {
  const res = await call('/api/crm/tags', { method: 'POST', body: JSON.stringify({ name: 'lab-vip' }) });
  if (!res.ok) throw new Error(`tag ${res.status}`);
});

await step('automation', async () => {
  const res = await call('/api/crm/automations', {
    method: 'POST',
    body: JSON.stringify({
      name: 'lab-greeting',
      trigger: { type: 'keyword_contains', keywords: ['price'] },
      actions: [{ type: 'send_text', text: 'Lab price reply' }],
    }),
  });
  if (!res.ok) throw new Error(`automation ${res.status}`);
});

await step('webhook', async () => {
  const res = await call('/api/crm/webhooks', {
    method: 'POST',
    body: JSON.stringify({ url: 'https://hooks.lab.invalid/lab-hook', events: ['message.received'] }),
  });
  if (!res.ok) throw new Error(`webhook ${res.status}`);
});

await step('api key', async () => {
  const res = await call('/api/crm/api-keys', { method: 'POST', body: JSON.stringify({ name: 'lab-key' }) });
  if (!res.ok) throw new Error(`api-key ${res.status}`);
});

console.log('seed done');
