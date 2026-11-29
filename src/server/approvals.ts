/**
 * Agents ask the person to approve a sensitive action: one call on the app's own server.
 *
 * An agent acting for a person (an AI assistant connected to the app's MCP
 * endpoint, the app's CLI, or the app's own automation) pauses before
 * something the person would want to check, such as sending 230 invoices.
 * `requestApproval` asks Bridge to ask the person, and waits: the person gets
 * the request by email and in the app, naming the agent, the action and the
 * workspace, and taps Approve or Deny. The answer is `approved` (with a
 * one-time approval for that action), `denied` or `timed_out`.
 *
 * This is OpenID Connect CIBA's shape (backchannel authentication, poll mode,
 * the action as `binding_message`) on the app's own issuer, asked with the
 * app's key. The agent named to the person is the session's own client, as
 * Bridge recorded it: the server names the session the agent acts in (the
 * token's `sid`), never the agent.
 *
 * Right before it acts, the server redeems the approval: `useApproval` is
 * true once, for that action only, while the agent's session is still open.
 *
 * Which actions need approval is the app's decision, held as a flag rule
 * (a gate): `approvalRequired(action, { workspace })` reads the flag
 * `approval-<action>` (or the one named) for the workspace, so a workspace can
 * require approval for chosen actions without a line of code changing.
 *
 * Runs on Node and edge runtimes: it uses only `fetch`.
 */
import { Discovery, endpointsFrom, type IssuerMetadata } from '../core/discovery.js';
import { BridgeError, isBridgeError } from '../core/errors.js';
import { call, platformFetch, type Fetch } from '../core/http.js';
import { ROUTES } from '../core/routes.js';
import { FlagSet, resultsOf } from '../flags.js';

/** Who the agent acts for: from the token the server checked (an MCP caller, or `verifyRequest`'s actor). */
export interface ApprovalSubject {
  /** The person: the token's `sub`. */
  readonly userId: string | null;
  /** The session the agent acts in: the token's `sid`. */
  readonly sessionId: string | null;
}

export interface ApprovalRequest {
  /** Who asks, from the token the server checked: `McpCaller`, or `{ userId, sessionId }`. */
  readonly for: ApprovalSubject;
  /** The action's name, as the app names it in code and in its flag rule: `invoices.send`. */
  readonly action: string;
  /** What the agent wants to do, as the person will read it: "Send 230 open invoices". At most 200 characters. */
  readonly message: string;
  /** How long the person has to answer, in seconds: 10 to 600. @default 300 */
  readonly timeoutSeconds?: number;
  /** Stops waiting (the agent's own call was cancelled); the request then expires unanswered. */
  readonly signal?: AbortSignal;
  /** Called once the request is made, before the wait: its id, for the agent to tell the person where to look. */
  readonly onRequested?: (request: { readonly id: string; readonly expiresInSeconds: number }) => void;
}

export type ApprovalResult =
  | { readonly outcome: 'approved'; readonly approval: string; readonly action: string; readonly request: string }
  | { readonly outcome: 'denied'; readonly request: string }
  | { readonly outcome: 'timed_out'; readonly request: string };

export interface ApprovalsOptions {
  /** The app's issuer. */
  readonly issuer?: string;
  /** Or the server `createBridgeServer` made, which has read the issuer's metadata already. */
  readonly server?: { readonly ready: Promise<void>; metadata(): IssuerMetadata };
  /** The app's own key. Keep it on the server. */
  readonly appKey: string;
  readonly fetch?: Fetch;
  /** Waits between polls; for tests. @default setTimeout */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The flag an action's approval rule is on, unless another is named: `approval-invoices.send`. */
export function approvalFlag(action: string): string {
  return `approval-${action}`;
}

const ACTION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createApprovals(options: ApprovalsOptions) {
  if (typeof options?.appKey !== 'string' || options.appKey === '') throw new BridgeError('misconfigured', "Approvals need the app's own key (appKey).");
  if (typeof window !== 'undefined' && typeof document !== 'undefined') throw new BridgeError('misconfigured', 'Approvals hold the app key and run only on a server, never in a browser.');
  if (options.server === undefined && (typeof options.issuer !== 'string' || options.issuer === '')) throw new BridgeError('misconfigured', 'Approvals need the issuer, or the server createBridgeServer made.');
  const fetchFn = options.fetch ?? platformFetch();
  const sleep = options.sleep ?? defaultSleep;
  const discovery = options.server === undefined ? new Discovery(options.issuer as string, fetchFn) : null;
  const appKey = options.appKey;

  async function endpoints() {
    if (discovery !== null) return discovery.get({ now: true });
    await options.server?.ready;
    return endpointsFrom((options.server as { metadata(): IssuerMetadata }).metadata());
  }

  async function post<T>(route: typeof ROUTES.approvalRequest, body: unknown, signal?: AbortSignal): Promise<T> {
    const at = await endpoints();
    if (!at.offers(route)) throw new BridgeError('not-offered', "This Bridge does not offer approvals: its issuer lists no approval endpoints.");
    return (await call<T>(fetchFn, at.url(route), { method: 'POST', apiKey: appKey, body, ...(signal === undefined ? {} : { signal }) })).body;
  }

  /**
   * Asks the person to approve one action, and waits for the answer: `approved` (with the approval to redeem with
   * `useApproval` right before acting), `denied`, or `timed_out`. Throws only when Bridge refuses the request itself
   * (`invalid`, such as a session that has ended) or cannot be reached.
   */
  async function requestApproval(request: ApprovalRequest): Promise<ApprovalResult> {
    const { userId, sessionId } = request.for ?? ({} as ApprovalSubject);
    if (typeof userId !== 'string' || userId === '' || typeof sessionId !== 'string' || sessionId === '') {
      throw new BridgeError('invalid', 'An approval is asked for a signed-in person: the checked token must name its user (sub) and session (sid).');
    }
    if (typeof request.action !== 'string' || !ACTION.test(request.action)) throw new BridgeError('invalid', `"${String(request.action)}" is not an action's name: 1 to 64 letters, digits and . _ : -.`);
    const asked = await post<{ auth_req_id: string; expires_in: number; interval: number; request: string }>(
      ROUTES.approvalRequest,
      { login_hint: userId, session: sessionId, action: request.action, binding_message: request.message, ...(request.timeoutSeconds === undefined ? {} : { requested_expiry: request.timeoutSeconds }) },
      request.signal,
    );
    request.onRequested?.({ id: asked.request, expiresInSeconds: asked.expires_in });
    let interval = Math.max(1, asked.interval) * 1000;
    // Waits a little past the request's own end, so the last poll hears expired_token from Bridge rather than guessing.
    const until = Date.now() + (asked.expires_in + 10) * 1000;
    for (;;) {
      await sleep(interval, request.signal);
      try {
        const answer = await post<{ approval: string; action: string }>(ROUTES.approvalPoll, { auth_req_id: asked.auth_req_id }, request.signal);
        return { outcome: 'approved', approval: answer.approval, action: answer.action, request: asked.request };
      } catch (error) {
        if (!isBridgeError(error)) throw error;
        if (error.code === 'authorization_pending') {
          if (Date.now() > until) return { outcome: 'timed_out', request: asked.request };
          continue;
        }
        if (error.code === 'slow_down') {
          interval += 5000;
          continue;
        }
        if (error.code === 'access_denied') return { outcome: 'denied', request: asked.request };
        if (error.code === 'expired_token') return { outcome: 'timed_out', request: asked.request };
        throw error;
      }
    }
  }

  /**
   * Redeems an approval right before the action: true once, for that action only, while the agent's session is open.
   * False for an approval used already, one for another action, expired, or whose session ended.
   */
  async function useApproval(approval: string, action: string): Promise<boolean> {
    if (typeof approval !== 'string' || approval === '') return false;
    try {
      await post(ROUTES.approvalRedeem, { approval, action });
      return true;
    } catch (error) {
      if (isBridgeError(error) && error.code === 'invalid_grant') return false;
      throw error;
    }
  }

  /**
   * Whether the workspace requires approval for this action: the flag rule on `approval-<action>` (or `flag`), read with
   * the app's key for the workspace. Fails closed: when Bridge cannot answer, approval is required.
   */
  async function approvalRequired(action: string, where: { readonly workspace: string | null; readonly flag?: string }): Promise<boolean> {
    const key = where.flag ?? approvalFlag(action);
    try {
      const at = await endpoints();
      const answer = await call<unknown>(fetchFn, at.url(ROUTES.flagsEvaluate), { method: 'POST', apiKey: appKey, ...(where.workspace === null ? {} : { headers: { 'Bridge-Workspace': where.workspace } }), body: { context: {} } });
      return new FlagSet(resultsOf(answer.body)).enabled(key);
    } catch {
      return true;
    }
  }

  /**
   * The gate in one call, in front of an action: when the workspace's flag rule requires approval, the action goes on
   * only with an approval redeemed for it now. `{ allowed: true }`, or `{ allowed: false, reason }` with
   * `approval_required` (none was given) or `approval_not_valid` (it was used, expired, or for another action).
   */
  async function guardAction(action: string, given: { readonly workspace: string | null; readonly approval?: string | null; readonly flag?: string }): Promise<{ readonly allowed: true; readonly approved: boolean } | { readonly allowed: false; readonly reason: 'approval_required' | 'approval_not_valid' }> {
    if (!(await approvalRequired(action, given))) return { allowed: true, approved: false };
    if (given.approval == null || given.approval === '') return { allowed: false, reason: 'approval_required' };
    return (await useApproval(given.approval, action)) ? { allowed: true, approved: true } : { allowed: false, reason: 'approval_not_valid' };
  }

  return { requestApproval, useApproval, approvalRequired, guardAction };
}

export type BridgeApprovals = ReturnType<typeof createApprovals>;
