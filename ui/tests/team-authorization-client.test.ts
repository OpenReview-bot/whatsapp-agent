import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  teamAuthorizationApi,
  type Challenge,
  type Grant,
  type GrantInput,
  type Inspection,
  type Participant,
  type Readiness,
} from '../src/api/team-authorization';
import { ApiError } from '../src/api/client';

const originalFetch = globalThis.fetch;

const PROJECT_ID = '10000000-0000-4000-8000-000000000001';
const OBJECTIVE_ID = '10000000-0000-4000-8000-000000000002';
const GRANT_ID = '10000000-0000-4000-8000-000000000003';
const MEMBER_ID = '10000000-0000-4000-8000-000000000004';
const INSTRUCTION_ID = '10000000-0000-4000-8000-000000000005';

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  });
}

describe('teamAuthorizationApi client (ui/src/api/team-authorization.ts)', () => {
  let interceptedRequests: Array<{ url: string; init?: RequestInit }> = [];

  beforeEach(() => {
    interceptedRequests = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      interceptedRequests.push({ url, init });
      return handler(url, init);
    };
  }

  it('readiness: calls /host/dependencies and validates valid Readiness payload', async () => {
    const validReadiness: Readiness = {
      provider: 'ready',
      policy: 'ready',
      policyRevision: 3,
      consent: 'ready',
      grants: 'ready',
      liveEffects: false,
    };

    mockFetch(() => jsonResponse(validReadiness));

    const result = await teamAuthorizationApi.readiness(PROJECT_ID);
    expect(result).toEqual(validReadiness);
    expect(interceptedRequests).toHaveLength(1);
    expect(interceptedRequests[0]?.url).toBe(`/api/team-coordinator/v1/host/dependencies?projectId=${PROJECT_ID}`);
    expect(interceptedRequests[0]?.init?.method).toBe('GET');
  });

  it('readiness: throws Error when response contains invalid provider or liveEffects !== false', async () => {
    mockFetch(() => jsonResponse({ provider: 'unrecognized_provider', policy: 'ready', policyRevision: 1, consent: 'ready', grants: 'ready', liveEffects: false }));
    expect(teamAuthorizationApi.readiness(PROJECT_ID)).rejects.toThrow('Invalid authorization response');

    mockFetch(() => jsonResponse({ provider: 'ready', policy: 'ready', policyRevision: 1, consent: 'ready', grants: 'ready', liveEffects: true }));
    expect(teamAuthorizationApi.readiness(PROJECT_ID)).rejects.toThrow('Invalid authorization response');
  });

  it('bind: sends POST to /host/transport/bind and succeeds on ready state', async () => {
    mockFetch((_url, init) => {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({ confirm: true });
      return jsonResponse({ state: 'ready' });
    });

    await teamAuthorizationApi.bind();
    expect(interceptedRequests).toHaveLength(1);
    expect(interceptedRequests[0]?.url).toBe('/api/team-coordinator/v1/host/transport/bind');
  });

  it('bind: throws Error on non-ready receipt', async () => {
    mockFetch(() => jsonResponse({ state: 'pending' }));
    expect(teamAuthorizationApi.bind()).rejects.toThrow('Invalid receipt');
  });

  it('policy: sends POST to /host/policy and requires revision increment', async () => {
    mockFetch((_url, init) => {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({ projectId: PROJECT_ID, expectedRevision: 2, mode: 'shadow' });
      return jsonResponse({ mode: 'shadow', revision: 3 });
    });

    await teamAuthorizationApi.policy(PROJECT_ID, 2);
    expect(interceptedRequests).toHaveLength(1);
    expect(interceptedRequests[0]?.url).toBe('/api/team-coordinator/v1/host/policy');
  });

  it('policy: throws Error when revision does not match expectedRevision + 1', async () => {
    mockFetch(() => jsonResponse({ mode: 'shadow', revision: 2 }));
    expect(teamAuthorizationApi.policy(PROJECT_ID, 2)).rejects.toThrow('Invalid receipt');
  });

  it('challenge: requests /host/consent/challenge and validates 64-character hex token', async () => {
    const validChallenge: Challenge = {
      token: 'a'.repeat(64),
      expiresAt: Date.now() + 60_000,
      scope: 'project_coordination',
      participantPhone: '+201000000001',
      receivingPhone: '+201000000009',
      projectName: 'Q1 Launch',
    };

    mockFetch(() => jsonResponse(validChallenge));

    const result = await teamAuthorizationApi.challenge(PROJECT_ID, 'enroll-123');
    expect(result).toEqual(validChallenge);
    expect(interceptedRequests[0]?.url).toBe('/api/team-coordinator/v1/host/consent/challenge');
  });

  it('challenge: throws on invalid token length or non-hex string', async () => {
    const invalidChallenge = {
      token: 'short_token',
      expiresAt: Date.now() + 60_000,
      scope: 'project_coordination',
      participantPhone: '+201000000001',
      receivingPhone: '+201000000009',
      projectName: 'Q1 Launch',
    };

    mockFetch(() => jsonResponse(invalidChallenge));
    expect(teamAuthorizationApi.challenge(PROJECT_ID, 'enroll-123')).rejects.toThrow('Invalid authorization response');
  });

  it('participants: requests /host/participants and parses paginated participants', async () => {
    const participantsList: Participant[] = [
      { memberId: MEMBER_ID, displayName: 'Sara', eligible: true, reason: null },
      { memberId: '10000000-0000-4000-8000-000000000009', displayName: 'Omar', eligible: false, reason: 'Pending verification' },
    ];
    const nextCursor = '10000000-0000-4000-8000-000000000009';

    mockFetch(() => jsonResponse({ items: participantsList, nextCursor }));

    const page = await teamAuthorizationApi.participants(PROJECT_ID, MEMBER_ID);
    expect(page.items).toEqual(participantsList);
    expect(page.nextCursor).toBe(nextCursor);
    expect(interceptedRequests[0]?.url).toBe(`/api/team-coordinator/v1/host/participants?projectId=${PROJECT_ID}&after=${MEMBER_ID}`);
  });

  it('participants: rejects participant where eligible is true but reason is non-null', async () => {
    mockFetch(() => jsonResponse({
      items: [{ memberId: MEMBER_ID, displayName: 'Sara', eligible: true, reason: 'contradictory reason' }],
      nextCursor: null,
    }));
    expect(teamAuthorizationApi.participants(PROJECT_ID)).rejects.toThrow('Invalid page');
  });

  it('grants: requests /grants and parses grants with currentPolicyRevision', async () => {
    const validGrant: Grant = {
      projectId: PROJECT_ID,
      objectiveId: OBJECTIVE_ID,
      grantId: GRANT_ID,
      revision: 1,
      memberIds: [MEMBER_ID],
      actions: ['ask', 'report'],
      purpose: 'Daily sync',
      mode: 'shadow',
      maxActions: 10,
      startsAt: 1000,
      endsAt: 2000,
      policyRevision: 1,
      approvedInstructionIds: [INSTRUCTION_ID],
      revokedAt: null,
    };

    mockFetch(() => jsonResponse({ items: [validGrant], nextCursor: null, currentPolicyRevision: 2 }));

    const res = await teamAuthorizationApi.grants(PROJECT_ID, OBJECTIVE_ID);
    expect(res.items).toEqual([validGrant]);
    expect(res.currentPolicyRevision).toBe(2);
    expect(res.nextCursor).toBeNull();
  });

  it('save: sends POST /grants with GrantInput and verifies returned grant properties', async () => {
    const input: GrantInput = {
      projectId: PROJECT_ID,
      objectiveId: OBJECTIVE_ID,
      grantId: GRANT_ID,
      expectedRevision: 2,
      memberIds: [MEMBER_ID],
      actions: ['ask'],
      purpose: 'Follow-ups',
      mode: 'shadow',
      maxActions: 5,
      startsAt: 1000,
      endsAt: 5000,
      policyRevision: 1,
      approvedInstructionIds: [INSTRUCTION_ID],
    };

    const savedGrant: Grant = {
      projectId: PROJECT_ID,
      objectiveId: OBJECTIVE_ID,
      grantId: GRANT_ID,
      revision: 3,
      memberIds: [MEMBER_ID],
      actions: ['ask'],
      purpose: 'Follow-ups',
      mode: 'shadow',
      maxActions: 5,
      startsAt: 1000,
      endsAt: 5000,
      policyRevision: 1,
      approvedInstructionIds: [INSTRUCTION_ID],
      revokedAt: null,
    };

    mockFetch((_url, init) => {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual(input);
      return jsonResponse(savedGrant);
    });

    const res = await teamAuthorizationApi.save(input);
    expect(res).toEqual(savedGrant);
  });

  it('revoke: sends POST to /grants/:grantId/revoke and requires non-null revokedAt and revision + 1', async () => {
    const initialGrant: Grant = {
      projectId: PROJECT_ID,
      objectiveId: OBJECTIVE_ID,
      grantId: GRANT_ID,
      revision: 1,
      memberIds: [MEMBER_ID],
      actions: ['ask'],
      purpose: 'Follow-ups',
      mode: 'shadow',
      maxActions: 5,
      startsAt: 1000,
      endsAt: 5000,
      policyRevision: 1,
      approvedInstructionIds: [INSTRUCTION_ID],
      revokedAt: null,
    };

    const revokedGrant: Grant = {
      ...initialGrant,
      revision: 2,
      revokedAt: Date.now(),
    };

    mockFetch((_url, init) => {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({
        projectId: PROJECT_ID,
        objectiveId: OBJECTIVE_ID,
        expectedRevision: 1,
      });
      return jsonResponse(revokedGrant);
    });

    const res = await teamAuthorizationApi.revoke(initialGrant);
    expect(res.revision).toBe(2);
    expect(res.revokedAt).not.toBeNull();
  });

  it('inspect: checks eligibility endpoint and returns Inspection object', async () => {
    const testGrant: Grant = {
      projectId: PROJECT_ID,
      objectiveId: OBJECTIVE_ID,
      grantId: GRANT_ID,
      revision: 1,
      memberIds: [MEMBER_ID],
      actions: ['ask'],
      purpose: 'Follow-ups',
      mode: 'shadow',
      maxActions: 5,
      startsAt: 1000,
      endsAt: 5000,
      policyRevision: 1,
      approvedInstructionIds: [INSTRUCTION_ID],
      revokedAt: null,
    };

    const inspection: Inspection = {
      eligible: false,
      grantValid: true,
      reason: 'Live effects disabled for shadow mode',
      liveEffects: false,
    };

    mockFetch(() => jsonResponse(inspection));

    const res = await teamAuthorizationApi.inspect(testGrant);
    expect(res).toEqual(inspection);
    expect(interceptedRequests[0]?.url).toBe(
      `/api/team-coordinator/v1/grants/${GRANT_ID}/eligibility?projectId=${PROJECT_ID}&objectiveId=${OBJECTIVE_ID}`
    );
  });

  it('handles HTTP error statuses with ApiError and status code', async () => {
    mockFetch(() => jsonResponse({ message: 'Unauthorized' }, 401));

    try {
      await teamAuthorizationApi.readiness(PROJECT_ID);
      expect().fail('Should have thrown ApiError');
    } catch (err) {
      if (!(err instanceof ApiError)) {
        throw new Error('Expected ApiError', { cause: err });
      }
      expect(err.status).toBe(401);
      expect(err.message).toBe('Authorization request failed');
    }
  });

  it('throws Error when Content-Type is not application/json', async () => {
    mockFetch(() => new Response('<html>Bad Gateway</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));

    expect(teamAuthorizationApi.readiness(PROJECT_ID)).rejects.toThrow('Invalid authorization response');
  });
});
