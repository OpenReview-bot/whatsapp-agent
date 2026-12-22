import { describe, expect, it } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootWithRuntimeAttach, readRuntimeAttachConfig, runtimeAttachAllowedTools, startRuntimeAttachGateway } from '../src/server/runtime-attach';

import { ProcessLifecycleCoordinator } from '../src/server/lifecycle';

const token = randomBytes(32).toString('base64url');
const runtimeId = randomUUID();
const config = { token, runtimeId, port: 0 };

describe('private runtime attach', () => {
  it('is disabled by default and rejects partial or weak configuration', () => {
    expect(readRuntimeAttachConfig({})).toBeUndefined();
    expect(() => readRuntimeAttachConfig({ RUNTIME_ATTACH_PORT: '9876' })).toThrow();
    expect(() => readRuntimeAttachConfig({
      RUNTIME_ATTACH_PORT: '9876', RUNTIME_ATTACH_TOKEN: 'weak', RUNTIME_ATTACH_ID: runtimeId
    })).toThrow();
    expect(() => readRuntimeAttachConfig({
      RUNTIME_ATTACH_PORT: '9876', RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_ID: runtimeId,
      AGENT_DASHBOARD_TOKEN: token
    })).toThrow();
    expect(() => readRuntimeAttachConfig({
      RUNTIME_ATTACH_PORT: '9876', RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_ID: runtimeId,
      AGENT_CAPABILITIES_OWNER_TOKEN: token
    })).toThrow();
    expect(readRuntimeAttachConfig({
      RUNTIME_ATTACH_PORT: '9876', RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_ID: runtimeId
    })).toEqual({ token, runtimeId, port: 9876 });
  });

  it('keeps writes off unless the owner opts in, and then adds only the two delivery tools', () => {
    const base = { RUNTIME_ATTACH_PORT: '9876', RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_ID: runtimeId };
    expect(readRuntimeAttachConfig(base)?.write ?? false).toBe(false);
    // Anything but an explicit 1 leaves it off, and writes never run on the plaintext listener.
    expect(readRuntimeAttachConfig({ ...base, RUNTIME_ATTACH_WRITE: 'true' })?.write ?? false).toBe(false);
    expect(() => readRuntimeAttachConfig({ ...base, RUNTIME_ATTACH_WRITE: '1' })).toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'wa-attach-write-cfg-'));
    try {
      const certFile = join(dir, 'cert.pem');
      const keyFile = join(dir, 'key.pem');
      writeFileSync(certFile, 'certificate');
      writeFileSync(keyFile, 'key');
      const writable = readRuntimeAttachConfig({
        ...base, RUNTIME_ATTACH_WRITE: '1', RUNTIME_ATTACH_CERT_FILE: certFile, RUNTIME_ATTACH_KEY_FILE: keyFile,
      });
      expect(writable).toMatchObject({ write: true, tls: { cert: 'certificate', key: 'key' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect([...runtimeAttachAllowedTools(false)]).toEqual([
      'whatsapp_get_status', 'whatsapp_list_chats', 'whatsapp_get_messages', 'whatsapp_search_chat_memory',
      'whatsapp_search_messages', 'whatsapp_get_message_context', 'whatsapp_download_media', 'whatsapp_get_chat_history_coverage'
    ]);
    expect([...runtimeAttachAllowedTools(true)]).toEqual([
      'whatsapp_get_status', 'whatsapp_list_chats', 'whatsapp_get_messages', 'whatsapp_search_chat_memory',
      'whatsapp_search_messages', 'whatsapp_get_message_context', 'whatsapp_download_media', 'whatsapp_get_chat_history_coverage',
      'whatsapp_send_message', 'whatsapp_approve_draft'
    ]);
  });

  it('reserves the listener before invoking the runtime boot callback and closes it on shutdown', async () => {
    const lifecycle = new ProcessLifecycleCoordinator();
    const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    let bootCalls = 0;
    try {
      const bindFailure = await bootWithRuntimeAttach({ ...config, port: occupied.port }, lifecycle, async () => {
        bootCalls++;
      }).then(() => null, (error: unknown) => error);
      expect(bindFailure).toBeInstanceOf(Error);
      expect(bootCalls).toBe(0);
    } finally {
      await occupied.stop(true);
    }
    let endpoint = '';
    const request = () => fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ runtimeId, protocolVersion: 1, scope: 'runtime:attach' })
    });
    try {
      await bootWithRuntimeAttach(config, lifecycle, async (port) => {
        bootCalls++;
        endpoint = `http://127.0.0.1:${port}/internal/runtime/v1/attach`;
        expect((await request()).status).toBe(503);
      });
      expect(bootCalls).toBe(1);
      expect((await request()).status).toBe(200);
    } finally {
      expect(await lifecycle.shutdown()).toBe(0);
    }
    const result = await request().then(() => 'connected', () => 'closed');
    expect(result).toBe('closed');
  });

  it('rejects an oversized streamed request and remains available for a valid handshake', async () => {
    const server = startRuntimeAttachGateway(config);
    const url = `http://127.0.0.1:${server.port}/internal/runtime/v1/attach`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(3000)));
        controller.enqueue(new TextEncoder().encode('x'.repeat(2000)));
        controller.close();
      }
    });
    try {
      expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(413);
      expect((await fetch(url, {
        method: 'POST', headers,
        body: JSON.stringify({ runtimeId, protocolVersion: 1, scope: 'runtime:attach' })
      })).status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  it('binds to loopback and grants only authenticated attach with the exact identity and version', async () => {
    const server = startRuntimeAttachGateway(config);
    const url = `http://127.0.0.1:${server.port}/internal/runtime/v1/attach`;
    const request = (body: unknown, headers: Record<string, string> = {}) => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify(body)
    });
    const valid = { runtimeId, protocolVersion: 1, scope: 'runtime:attach' };
    try {
      expect(server.hostname).toBe('127.0.0.1');
      expect((await request(valid, { authorization: '' })).status).toBe(401);
      expect((await request(valid, { authorization: 'Bearer incorrect' })).status).toBe(401);
      expect((await request({ ...valid, runtimeId: randomUUID() })).status).toBe(403);
      expect((await request({ ...valid, protocolVersion: 2 })).status).toBe(409);
      expect((await request({ ...valid, scope: 'runtime:send' })).status).toBe(403);
      expect((await request({ ...valid, role: 'owner' })).status).toBe(400);
      expect((await request(valid, { host: 'example.invalid' })).status).toBe(403);
      expect((await request(valid, { authorization: `Bearer ${randomBytes(32).toString('base64url')}` })).status).toBe(401);
      expect((await request(valid, { origin: 'http://127.0.0.1' })).status).toBe(403);
      expect((await request(valid, { 'x-forwarded-for': '127.0.0.1' })).status).toBe(403);
      expect((await request({ ...valid, padding: 'x'.repeat(5000) })).status).toBe(413);
      expect((await request(valid, { 'content-type': 'text/plain' })).status).toBe(415);
      const rawRequest = (body: string) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body
      });
      for (const body of [
        `{"runtimeId":"wrong","runtimeId":"${runtimeId}","protocolVersion":1,"scope":"runtime:attach"}`,
        `{"runtimeId":"${runtimeId}","runtimeId":"wrong","protocolVersion":1,"scope":"runtime:attach"}`,
        `{"runtimeId":"${runtimeId}","protocolVersion":2,"protocolVersion":1,"scope":"runtime:attach"}`,
        `{"runtimeId":"${runtimeId}","protocolVersion":1,"protocolVersion":2,"scope":"runtime:attach"}`,
      ]) {
        expect((await rawRequest(body)).status).toBe(400);
      }
      const response = await request(valid);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ runtimeId, protocolVersion: 1, grants: ['runtime:attach'] });
      expect((await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}'
      })).status).toBe(404);
    } finally {
      await server.stop(true);
    }
  });
});
