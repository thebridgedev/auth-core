import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QuotaStore } from '../billing/quota-store.js';
import type { QuotaUpdatedMessage } from '../flags/realtime.js';

// ---------------------------------------------------------------------------
// Billing 2.0 — Phase C / US-11 (TBP-263)
// SDK QuotaStore — in-memory snapshot cache + reactive surface.
// ---------------------------------------------------------------------------

vi.mock('../http.js', () => ({
  httpFetch: vi.fn(),
}));

import { httpFetch } from '../http.js';
const mockHttpFetch = httpFetch as ReturnType<typeof vi.fn>;

function makeMsg(overrides: Partial<QuotaUpdatedMessage> = {}): QuotaUpdatedMessage {
  return {
    kind: 'quota.updated',
    tenantId: 'ws-1',
    effectiveAt: '2026-05-19T12:00:00.000Z',
    metric: 'ai_completions',
    used: 30,
    limit: 100,
    remaining: 70,
    warningLevel: null,
    policy: 'metered',
    ...overrides,
  };
}

describe('QuotaStore', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // -------------------------------------------------------------------------
  // applyQuotaUpdated
  // -------------------------------------------------------------------------
  describe('applyQuotaUpdated', () => {
    it('replaces the cached snapshot and notifies subscribers', () => {
      const store = new QuotaStore();
      const listener = vi.fn();
      store.subscribe(listener);

      store.applyQuotaUpdated(makeMsg({ used: 50 }));

      const snap = store.get('ai_completions');
      expect(snap).toMatchObject({
        metric: 'ai_completions',
        used: 50,
        limit: 100,
        remaining: 70,
        warningLevel: null,
        policy: 'metered',
        label: 'ai_completions',
      });
      // percent_used derived from used/limit.
      expect(snap!.percent_used).toBeCloseTo(0.5);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('ai_completions', snap);
    });

    it("consumes `policy: 'hard'` from the message", () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ policy: 'hard' }));
      expect(store.get('ai_completions')!.policy).toBe('hard');
    });

    it("defaults to `policy: 'metered'` when the message omits it (older bridge-api builds)", () => {
      const store = new QuotaStore();
      // policy left undefined in the wire message.
      const msg = makeMsg({ policy: undefined });
      store.applyQuotaUpdated(msg);
      expect(store.get('ai_completions')!.policy).toBe('metered');
    });

    // TBP-699 — the push names the quota kind `quotaKind` (`kind` is the
    // message type); a server that predates gauges sends neither.
    it("carries `quotaKind: 'gauge'` from the push onto the snapshot's kind", () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ quotaKind: 'gauge' }));
      expect(store.get('ai_completions')!.kind).toBe('gauge');
    });

    it("defaults kind to 'counter' when the push has no quotaKind", () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg());
      expect(store.get('ai_completions')!.kind).toBe('counter');
    });

    it('successive applies are last-write-wins', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ used: 10 }));
      store.applyQuotaUpdated(makeMsg({ used: 90, warningLevel: 'critical' }));
      const snap = store.get('ai_completions');
      expect(snap!.used).toBe(90);
      expect(snap!.warningLevel).toBe('critical');
    });
  });

  // -------------------------------------------------------------------------
  // applyInitialSnapshot — REST hydration path
  // -------------------------------------------------------------------------
  describe('applyInitialSnapshot', () => {
    it('seeds the cache from a hydration payload and derives percent_used', () => {
      const store = new QuotaStore();
      store.applyInitialSnapshot('ai_completions', {
        metric: 'ai_completions',
        used: 80,
        limit: 100,
        remaining: 20,
        warningLevel: 'approaching',
        policy: 'hard',
      });
      const snap = store.get('ai_completions');
      expect(snap).toMatchObject({
        metric: 'ai_completions',
        used: 80,
        limit: 100,
        remaining: 20,
        warningLevel: 'approaching',
        policy: 'hard',
      });
      expect(snap!.percent_used).toBeCloseTo(0.8);
    });

    it('carries source membership (seats, TBP-763), and a later push keeps it', () => {
      const store = new QuotaStore();
      store.applyInitialSnapshot('seats', {
        metric: 'seats', used: 2, limit: 2, remaining: 0, warningLevel: 'critical', policy: 'hard',
        kind: 'gauge', source: 'membership',
      });
      expect(store.get('seats')!.source).toBe('membership');
      store.applyQuotaUpdated(makeMsg({ metric: 'seats', used: 1, limit: 2, remaining: 1, quotaKind: 'gauge', policy: 'hard' }));
      expect(store.get('seats')).toMatchObject({ used: 1, source: 'membership' });

      store.applyInitialSnapshot('projects', {
        metric: 'projects', used: 1, limit: 5, remaining: 4, warningLevel: null, policy: 'hard', kind: 'gauge',
      });
      expect(store.get('projects')!.source).toBeUndefined();
    });

    it("carries the hydration payload's kind (TBP-699), defaulting to 'counter'", () => {
      const store = new QuotaStore();
      store.applyInitialSnapshot('projects', {
        metric: 'projects',
        used: 8,
        limit: 10,
        remaining: 2,
        warningLevel: 'approaching',
        policy: 'hard',
        kind: 'gauge',
      });
      store.applyInitialSnapshot('ai_completions', {
        metric: 'ai_completions',
        used: 1,
        limit: 10,
        remaining: 9,
        warningLevel: null,
        policy: 'hard',
      });
      expect(store.get('projects')!.kind).toBe('gauge');
      expect(store.get('ai_completions')!.kind).toBe('counter');
    });

    it('removes the entry from the cache when the server returns null (no quota configured)', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg());
      expect(store.get('ai_completions')).toBeDefined();

      const listener = vi.fn();
      store.subscribe(listener);

      store.applyInitialSnapshot('ai_completions', null);
      expect(store.get('ai_completions')).toBeUndefined();
      expect(listener).toHaveBeenCalledWith('ai_completions', undefined);
    });
  });

  // -------------------------------------------------------------------------
  // ensureHydrated — lazy fetch
  // -------------------------------------------------------------------------
  describe('ensureHydrated', () => {
    it('triggers a fetch on first access; idempotent on the second access while still hydrating', () => {
      const store = new QuotaStore();
      // Make the fetch pend so the second call sees the hydrating mark.
      let resolveFetch!: (v: any) => void;
      mockHttpFetch.mockReturnValue(
        new Promise((res) => {
          resolveFetch = res;
        }),
      );

      store.configure({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'access-tok',
        appId: 'app-1',
      });

      const a = store.ensureHydrated('ai_completions');
      const b = store.ensureHydrated('ai_completions');

      expect(a).toBeUndefined();
      expect(b).toBeUndefined();
      // Only the first call triggered a fetch — the second was idempotent.
      expect(mockHttpFetch).toHaveBeenCalledTimes(1);

      // Unblock the pending promise so vitest can settle.
      resolveFetch(null);
    });

    it('a hydrated gauge keeps the kind the server reports (TBP-699)', async () => {
      const store = new QuotaStore();
      mockHttpFetch.mockResolvedValue({
        metric: 'projects',
        used: 8,
        limit: 10,
        remaining: 2,
        warningLevel: 'approaching',
        policy: 'hard',
        kind: 'gauge',
      });
      store.configure({ apiBaseUrl: 'https://api.example.com', accessToken: 'access-tok', appId: 'app-1' });

      store.ensureHydrated('projects');
      await vi.waitFor(() => expect(store.get('projects')).toBeDefined());

      expect(store.get('projects')).toMatchObject({ used: 8, limit: 10, kind: 'gauge' });
    });

    it('returns the cached snapshot without re-fetching when one is already present', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg());

      store.configure({
        apiBaseUrl: 'https://api.example.com',
        accessToken: 'access-tok',
        appId: 'app-1',
      });

      const result = store.ensureHydrated('ai_completions');
      expect(result).toBeDefined();
      expect(mockHttpFetch).not.toHaveBeenCalled();
    });

    it('does not fetch when not configured', () => {
      const store = new QuotaStore();
      // No configure() call — store is unwired.
      const result = store.ensureHydrated('ai_completions');
      expect(result).toBeUndefined();
      expect(mockHttpFetch).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // percent_used derivation
  // -------------------------------------------------------------------------
  describe('percent_used derivation', () => {
    it('used 0 / limit 100 → 0', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ used: 0, limit: 100 }));
      expect(store.get('ai_completions')!.percent_used).toBe(0);
    });

    it('used 50 / limit 100 → 0.5', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ used: 50, limit: 100 }));
      expect(store.get('ai_completions')!.percent_used).toBeCloseTo(0.5);
    });

    it('limit 0 → 0 (no division-by-zero)', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ used: 5, limit: 0 }));
      expect(store.get('ai_completions')!.percent_used).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // TBP-275 — metered overage fields
  // -------------------------------------------------------------------------
  describe('TBP-275 metered overage fields', () => {
    it('passes unitAmount / currency / overageEstimate / overcap from a push', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(
        makeMsg({
          used: 1200,
          limit: 1000,
          unitAmount: 0.002,
          currency: 'USD',
          overageEstimate: 0.4,
          overcap: true,
        }),
      );
      const snap = store.get('ai_completions')!;
      expect(snap.unitAmount).toBe(0.002);
      expect(snap.currency).toBe('USD');
      expect(snap.overageEstimate).toBeCloseTo(0.4);
      expect(snap.overcap).toBe(true);
    });

    it('derives overcap from used > limit when the server omits it', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ used: 1500, limit: 1000, overcap: undefined }));
      expect(store.get('ai_completions')!.overcap).toBe(true);
    });

    it('derives overcap = true for pure per-unit (limit 0, used > 0) when omitted', () => {
      const store = new QuotaStore();
      store.applyQuotaUpdated(makeMsg({ used: 5, limit: 0, overcap: undefined }));
      expect(store.get('ai_completions')!.overcap).toBe(true);
    });

    it('hydration (applyInitialSnapshot) carries the overage fields too', () => {
      const store = new QuotaStore();
      store.applyInitialSnapshot('ai_completions', {
        metric: 'ai_completions',
        used: 1100,
        limit: 1000,
        remaining: -100,
        warningLevel: null,
        policy: 'metered',
        unitAmount: 0.01,
        currency: 'EUR',
        overageEstimate: 1,
        overcap: true,
      });
      const snap = store.get('ai_completions')!;
      expect(snap.unitAmount).toBe(0.01);
      expect(snap.currency).toBe('EUR');
      expect(snap.overageEstimate).toBe(1);
      expect(snap.overcap).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // TBP-700 — reconcileAfterReport: a lost push for the client's own report
  // -------------------------------------------------------------------------
  describe('reconcileAfterReport (TBP-700)', () => {
    const OPTS = { apiBaseUrl: 'https://api.example.com', accessToken: 'access-tok', appId: 'app-1' };
    const serverAt = (used: number, limit = 200) => ({
      metric: 'ai_completions', used, limit, remaining: limit - used, warningLevel: null,
      policy: 'metered' as const, kind: 'counter' as const,
    });

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A store already showing used=80 of 200, as the page does before the report. */
    function showing80(): QuotaStore {
      const store = new QuotaStore();
      store.configure(OPTS);
      store.applyQuotaUpdated(makeMsg({ used: 80, limit: 200, remaining: 120 }));
      return store;
    }

    it('reads the server when the push for the report never arrives, so the page shows the new usage', async () => {
      const store = showing80();
      mockHttpFetch.mockResolvedValue(serverAt(120));

      store.reconcileAfterReport('ai_completions');
      // The push is lost: nothing reaches the store.
      await vi.advanceTimersByTimeAsync(1000);

      expect(mockHttpFetch).toHaveBeenCalledTimes(1);
      expect(mockHttpFetch.mock.calls[0][0]).toBe('https://api.example.com/legacy/usage/quota/ai_completions');
      expect(store.get('ai_completions')!.used).toBe(120);
    });

    it('does not read when the push arrives in time', async () => {
      const store = showing80();
      store.reconcileAfterReport('ai_completions');
      store.applyQuotaUpdated(makeMsg({ used: 120, limit: 200, remaining: 80 }));
      await vi.advanceTimersByTimeAsync(5000);

      expect(mockHttpFetch).not.toHaveBeenCalled();
      expect(store.get('ai_completions')!.used).toBe(120);
    });

    it('keeps a push that lands while the read is in flight — it is newer than the answer', async () => {
      const store = showing80();
      let answer!: (v: unknown) => void;
      mockHttpFetch.mockReturnValue(new Promise((r) => (answer = r)));

      store.reconcileAfterReport('ai_completions');
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockHttpFetch).toHaveBeenCalledTimes(1);
      // A later report's push lands first; the slower read then returns an older value.
      store.applyQuotaUpdated(makeMsg({ used: 130, limit: 200, remaining: 70 }));
      answer(serverAt(120));
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get('ai_completions')!.used).toBe(130);
    });

    it('does nothing for a metric the page is not showing', async () => {
      const store = new QuotaStore();
      store.configure(OPTS);
      store.reconcileAfterReport('never_read');
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockHttpFetch).not.toHaveBeenCalled();
    });

    it('folds a burst of reports into one read', async () => {
      const store = showing80();
      mockHttpFetch.mockResolvedValue(serverAt(150));
      for (let i = 0; i < 5; i++) {
        store.reconcileAfterReport('ai_completions');
        await vi.advanceTimersByTimeAsync(200);
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockHttpFetch).toHaveBeenCalledTimes(1);
      expect(store.get('ai_completions')!.used).toBe(150);
    });

    it('drops the answer when the session changed while the read was in flight', async () => {
      const store = showing80();
      let answer!: (v: unknown) => void;
      mockHttpFetch.mockReturnValue(new Promise((r) => (answer = r)));
      store.reconcileAfterReport('ai_completions');
      await vi.advanceTimersByTimeAsync(1000);
      store.configure({ ...OPTS, accessToken: 'other-workspace-tok' });
      answer(serverAt(120));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get('ai_completions')!.used).toBe(80);
    });
  });
});
