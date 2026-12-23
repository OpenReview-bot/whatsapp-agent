/**
 * Diagnostics routes, moved out of api.ts (#270) with no behavior change: the persisted and
 * in-process delivery counts, and the redacted support bundle export (#212).
 */
import type { Hono } from 'hono';
import { buildDiagnosticBundle, diagnosticBundleFileName, readAppVersion } from '../observability/diagnostic-bundle';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import { capabilityMatrix, resolveRuntimeProfile } from '../runtime-profile';
import type { ApiDependencies } from './api';

export type DiagnosticsRouteDeps = Pick<ApiDependencies, 'diagnostics' | 'memoryStore'>;

export function registerDiagnosticsRoutes(app: Hono, deps: DiagnosticsRouteDeps): void {
  // Both scopes are explicit: persisted SQLite counts survive restarts; traces do not.
  app.get('/api/diagnostics', (c) => {
    c.header('Cache-Control', 'no-store');
    let snapshot = null as ReturnType<DiagnosticsCore['snapshot']> | null;
    try {
      snapshot = deps.diagnostics?.snapshot() ?? null;
    } catch {
      // A failed in-memory collector cannot hide durable delivery statistics.
    }
    return c.json({
      persisted: deps.memoryStore.getSendLedger().getDiagnosticsSummary(),
      inboundArchive: deps.memoryStore.getWebhookArchive().summary(Date.now()),
      inboundJobs: { failed: deps.memoryStore.getInboundJobLedger().failedCount() },
      process: {
        scope: 'current_process',
        status: snapshot ? 'available' : 'unavailable',
        snapshot
      }
    });
  });

  // #212: the same counts as /api/diagnostics, redacted into a bundle the
  // owner can attach to a support request. Behind the dashboard owner
  // session like every /api route; nothing here uploads anywhere.
  app.get('/api/diagnostics/export', (c) => {
    const generatedAt = Date.now();
    const sections: Record<string, unknown> = {
      deliveryLedger: deps.memoryStore.getSendLedger().getDiagnosticsSummary(),
      inboundArchive: deps.memoryStore.getWebhookArchive().summary(generatedAt),
      inboundJobs: { failed: deps.memoryStore.getInboundJobLedger().failedCount() },
    };
    try {
      sections.processDiagnostics = deps.diagnostics?.snapshot() ?? { status: 'unavailable' };
    } catch {
      sections.processDiagnostics = { status: 'unavailable' };
    }
    const transport = (process.env.WHATSAPP_TRANSPORT ?? 'baileys').trim().toLowerCase() === 'meta-cloud' ? 'meta-cloud' : 'baileys';
    let runtimeProfile: string | undefined;
    let capabilities: ReturnType<typeof capabilityMatrix> | undefined;
    try {
      const profile = resolveRuntimeProfile();
      runtimeProfile = profile.name;
      capabilities = capabilityMatrix(profile, transport);
    } catch {
      sections.runtimeProfile = { status: 'invalid' };
    }
    const bundle = buildDiagnosticBundle({
      appVersion: readAppVersion(),
      bunVersion: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      runtimeProfile,
      transport,
      generatedAt,
      env: process.env,
      capabilities,
      sections,
    });
    c.header('Cache-Control', 'no-store');
    c.header('Content-Disposition', `attachment; filename="${diagnosticBundleFileName(generatedAt)}"`);
    return c.json(bundle);
  });
}
