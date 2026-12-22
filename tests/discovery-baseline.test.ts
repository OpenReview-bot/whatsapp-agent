import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  captureDiscoveryBaseline,
  estimateTokens,
  measureTaskOnPages,
  simulatePaging,
  TASK_FIXTURES,
} from '../scripts/discovery-baseline';

/**
 * #207 option 1B: decision-free baseline study. These tests pin the harness's
 * deterministic outputs (bytes, token estimates, paging math, fixtures) so the
 * numbers in docs/architecture/discovery-baseline-207.md stay reproducible.
 * Latency fields are environment-dependent and asserted only for shape.
 */
describe('#207 discovery baseline harness', () => {
  it('token estimate is the stated reproducible chars/4 ceiling', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('a'.repeat(101))).toBe(26);
  });

  it('paging simulation counts sequential pages until every needed tool is seen', () => {
    const tools = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({
      name,
      bytes: 10,
    }));
    const result = simulatePaging(tools, ['b', 'e'], 2);
    // pages: [a,b] [c,d] [e,f] -> 3 calls, 60 bytes transferred.
    expect(result.calls).toBe(3);
    expect(result.bytesTransferred).toBe(60);
    expect(result.pagesTotal).toBe(3);
    expect(simulatePaging(tools, ['a'], 2).calls).toBe(1);
    expect(simulatePaging(tools, [], 2).calls).toBe(0);
    expect(() => simulatePaging(tools, ['missing'], 2)).toThrow('not advertised');
    expect(() => simulatePaging(tools, ['a'], 0)).toThrow('page size');
  });

  it('every fixture tool is advertised in full mode and fixtures are deterministic', async () => {
    const baseline = await captureDiscoveryBaseline({ latencyIterations: 3, cursorLatencyWalks: 1 });
    const full = baseline.scopeStates.find((state) => state.id === 'full');
    expect(full).toBeDefined();
    const advertised = new Set(full?.names ?? []);
    expect(TASK_FIXTURES.length).toBeGreaterThanOrEqual(10);
    const ids = TASK_FIXTURES.map((fixture) => fixture.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const fixture of TASK_FIXTURES) {
      expect(fixture.tools.length).toBeGreaterThan(0);
      for (const tool of fixture.tools) expect(advertised.has(tool)).toBe(true);
      const row = baseline.tasks.find((task) => task.id === fixture.id);
      expect(row?.fullMode.calls).toBe(1);
      for (const pageSize of baseline.pageSizes) {
        const paged = row?.paging[String(pageSize)];
        if (!paged) throw new Error('paging row missing for page size ' + pageSize);
        expect(paged.calls).toBeGreaterThanOrEqual(1);
        expect(paged.bytesTransferred).toBeLessThanOrEqual(full?.toolListJsonBytes ?? 0);
      }
    }
  });

  it('scope states reconcile with the #203 inventory bytes', async () => {
    const baseline = await captureDiscoveryBaseline({ latencyIterations: 3, cursorLatencyWalks: 1 });
    const parsed: unknown = JSON.parse(
      readFileSync(new URL('../docs/architecture/mcp-contract-inventory.json', import.meta.url), 'utf8'),
    );
    if (typeof parsed !== 'object' || parsed === null || !('modes' in parsed) || !Array.isArray(parsed.modes)) {
      throw new Error('inventory modes missing');
    }
    const inventory = {
      modes: parsed.modes.map((mode: unknown) => {
        if (typeof mode !== 'object' || mode === null || !('id' in mode) || !('count' in mode) || !('toolListJsonBytes' in mode)) {
          throw new Error('inventory mode malformed');
        }
        return { id: String(mode.id), count: Number(mode.count), toolListJsonBytes: Number(mode.toolListJsonBytes) };
      }),
    };
    const managed = inventory.modes.find((mode) => mode.id === 'standalone-managed');
    const none = inventory.modes.find((mode) => mode.id === 'standalone-none');
    const full = baseline.scopeStates.find((state) => state.id === 'full');
    const readOnly = baseline.scopeStates.find((state) => state.id === 'read-only');
    if (!managed || !none || !full || !readOnly) throw new Error('scope state or inventory mode missing');
    expect(full.count).toBe(managed.count);
    expect(full.toolListJsonBytes).toBe(managed.toolListJsonBytes);
    expect(readOnly.count).toBe(none.count);
    expect(readOnly.toolListJsonBytes).toBe(none.toolListJsonBytes);
    expect(baseline.inventory.fileBytes).toBeGreaterThan(0);
    expect(baseline.inventory.contractSchemaBytesTotal).toBeGreaterThan(0);
    // Deterministic fields must not drift between captures.
    const again = await captureDiscoveryBaseline({ latencyIterations: 3, cursorLatencyWalks: 1 });
    expect(again.scopeStates).toEqual(baseline.scopeStates);
    expect(again.tasks).toEqual(baseline.tasks);
    expect(again.inventory).toEqual(baseline.inventory);
    expect(again.cursorBenchmark.tasks).toEqual(baseline.cursorBenchmark.tasks);
    expect(again.verdict).toEqual(baseline.verdict);
  });

  it('latency block reports percentiles for tools/list and describeCapabilities', async () => {
    const baseline = await captureDiscoveryBaseline({ latencyIterations: 5, cursorLatencyWalks: 1 });
    for (const series of [baseline.latency.toolsList, baseline.latency.describeCapabilitiesAllPresent]) {
      expect(series.samples).toBeGreaterThan(0);
      expect(series.p50Ms).toBeGreaterThanOrEqual(0);
      expect(series.p95Ms).toBeGreaterThanOrEqual(series.p50Ms);
      expect(series.maxMs).toBeGreaterThanOrEqual(series.p95Ms);
    }
    expect(baseline.capabilities.payloadBytes).toBeGreaterThan(0);
    expect(baseline.method.tokenCounting).toContain('chars/4');
  });
  it('measured task paging counts real pages and flags an unreachable tool', () => {
    const pages = [
      { names: ['a', 'b'], bytes: 30, hasNextCursor: true },
      { names: ['c', 'd'], bytes: 40, hasNextCursor: true },
      { names: ['e'], bytes: 20, hasNextCursor: false },
    ];
    expect(measureTaskOnPages(pages, ['b', 'c'])).toEqual({ calls: 2, bytesTransferred: 70, reachable: true });
    expect(measureTaskOnPages(pages, ['a'])).toEqual({ calls: 1, bytesTransferred: 30, reachable: true });
    expect(measureTaskOnPages(pages, [])).toEqual({ calls: 0, bytesTransferred: 0, reachable: true });
    expect(measureTaskOnPages(pages, ['missing'])).toEqual({ calls: 3, bytesTransferred: 90, reachable: false });
  });

  it('AC-12 on #206\'s real cursors: safety clauses hold, enablement stays off', async () => {
    const baseline = await captureDiscoveryBaseline({ latencyIterations: 3, cursorLatencyWalks: 1 });
    const { cursorBenchmark, verdict } = baseline;
    const full = baseline.scopeStates.find((state) => state.id === 'full');
    if (!full) throw new Error('full scope state missing');
    // Paging off must leave the recorded full-mode payload byte-identical.
    expect(cursorBenchmark.fullModeParity.identical).toBe(true);
    expect(cursorBenchmark.fullModeParity.unpagedBytes).toBe(full.toolListJsonBytes);
    expect(cursorBenchmark.arms.length).toBe(3 * baseline.pageSizes.length);
    for (const arm of cursorBenchmark.arms) {
      for (const [clause, holds] of Object.entries(arm.safety)) {
        if (!holds) throw new Error(arm.arm + ' page ' + arm.pageSize + ' fails ' + clause);
      }
      expect(arm.pages).toBe(Math.max(1, Math.ceil(arm.visibleTools / arm.pageSize)));
      // A full walk always costs at least the unpaged payload of that scope.
      const scope = baseline.scopeStates.find((state) => state.id === arm.arm);
      if (scope) expect(arm.fullWalkBytes).toBeGreaterThanOrEqual(scope.toolListJsonBytes);
    }
    const readOnlyArm = cursorBenchmark.arms.find((arm) => arm.arm === 'read-only');
    const reader = cursorBenchmark.arms.find((arm) => arm.arm === 'allowlist-reader');
    expect(readOnlyArm?.visibleTools).toBeLessThan(full.count);
    expect(reader?.visibleTools).toBeLessThan(readOnlyArm?.visibleTools ?? 0);
    for (const task of cursorBenchmark.tasks) {
      expect(task.fullMode.reachable).toBe(true);
      for (const size of baseline.pageSizes) expect(task.paged[String(size)]?.reachable).toBe(true);
    }
    // The no-regression bar needs live-model task success, which is not measured here.
    expect(verdict.clauses.pagingSafetyClausesHold).toBe(true);
    expect(verdict.clauses.everyNeededToolReachable).toBe(true);
    expect(verdict.clauses.liveModelTaskSuccess).toContain('not measured');
    expect(verdict.enable).toBe(false);
  });
});
