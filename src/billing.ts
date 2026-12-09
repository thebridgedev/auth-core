import type { Endpoints } from './core/discovery.js';
import { call, type Fetch } from './core/http.js';
import { ROUTES, type Route } from './core/routes.js';
import { renewing } from './renewal.js';
import type { Session } from './session.js';

/**
 * Billing for the signed-in person's workspace: the plans on offer, the
 * workspace's billing facts, checkout and the billing portal.
 *
 * The facts are for showing (the plan's name, a trial's end, a limit and
 * what is used of it). They are never a gate: whether a page or button is
 * open is a flag, whose rule can name a plan feature. Whether the person may
 * manage billing is a flag too (by default `bridge-billing-manage`).
 */

export interface Price {
  readonly currency: string;
  readonly interval?: string | null;
  readonly amount: number;
  readonly [field: string]: unknown;
}

export interface Plan {
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly archived: boolean;
  readonly prices: readonly Price[];
  /**
   * The features the plan includes. Bridge answers each as `{ key, name }`: the key a flag's rule names, the name for
   * a pricing card. A plain key or a map are older shapes, still allowed here.
   */
  readonly features:
    | readonly { readonly key: string; readonly name: string }[]
    | readonly string[]
    | Readonly<Record<string, unknown>>;
  readonly limits: Readonly<Record<string, number | null>>;
  readonly trial: unknown;
  readonly free: boolean;
  readonly [field: string]: unknown;
}

/**
 * An add-on on offer: bought next to a plan, it adds features and to limits. `limits` say how much one unit adds to each
 * metric; a price with `usage` charges each unit of a metric beyond what it includes.
 */
export interface Addon {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly prices: readonly Price[];
  readonly features: readonly { readonly key: string; readonly name: string }[];
  readonly limits: readonly { readonly metric: string; readonly add: number }[];
  readonly [field: string]: unknown;
}

/** An add-on the workspace holds: how many, and whether it ends at the end of the period (it was taken off). */
export interface WorkspaceAddon {
  readonly key: string;
  readonly name: string;
  readonly quantity: number;
  readonly endsAtPeriodEnd: boolean;
}

/** One line of an invoice basis. Amounts are in the currency's minor units. */
export interface InvoiceLine {
  readonly kind: 'plan' | 'addon' | 'usage' | 'proration';
  readonly key: string;
  readonly name: string;
  readonly quantity: number;
  readonly listAmount: number;
  readonly amount: number;
  readonly discount?: { readonly percentOff: number | null; readonly amountOff: number | null } | null;
}

/** A line of the next invoice: an invoice line, and for usage above what is included its price per unit (minor units, may be a fraction) and what is included. */
export interface NextInvoiceLine extends InvoiceLine {
  readonly unitAmount?: string;
  readonly included?: number;
}

/**
 * A metric used past what the plan includes that nothing prices: a hard limit is never billed (`not_billed`); a metered
 * one with no price per unit for it has none set (`no_price`).
 */
export interface UnpricedExtra {
  readonly metric: string;
  readonly name: string;
  readonly extra: number;
  readonly reason: 'not_billed' | 'no_price';
}

/**
 * What this period's invoice comes to so far: the plan, each add-on and the usage above what is included, at the
 * prices Billing charges (a deal's own prices and discounts applied), with the total and `billedOn`, the date the invoice is
 * made (the end of the period). Amounts in the currency's minor units. Tax is in when Billing knows it (`tax.basisPoints`
 * is a number); otherwise the total is before tax.
 */
export interface NextInvoice {
  readonly basis: string | null;
  readonly billedOn: string;
  readonly period: { readonly start: string; readonly end: string };
  readonly plan: string;
  readonly currency: string;
  readonly lines: readonly NextInvoiceLine[];
  readonly dealDiscount: number;
  readonly tax: { readonly basisPoints: number | null; readonly amount: number };
  readonly subtotal: number;
  readonly total: number;
  readonly collection: 'card' | 'invoice';
  readonly unpriced: readonly UnpricedExtra[];
}

/** Where an invoice basis is: not issued yet, issued, paid, overdue, given up, or void. */
export type InvoiceStatus = 'open' | 'issued' | 'paid' | 'overdue' | 'given_up' | 'void';

/** The buyer's details on invoices, as they were when the period started. */
export interface InvoiceBuyer {
  readonly name: string | null;
  readonly address: string | null;
  readonly taxId: string | null;
  readonly invoiceEmail: string | null;
  readonly country: string | null;
}

/**
 * What the workspace owes for one billing period: Bridge's invoice basis, never the legal invoice. `issuer` is the
 * payment provider that issues it, or null when the app's own system does; `issued` is what the issuer reported.
 */
export interface Invoice {
  readonly id: string;
  readonly period: { readonly start: string | null; readonly end: string | null };
  readonly plan: string | null;
  readonly currency: string;
  readonly lines: readonly InvoiceLine[];
  readonly dealDiscount: number;
  readonly tax: { readonly basisPoints: number | null; readonly amount: number };
  readonly subtotal: number;
  readonly total: number;
  readonly buyer: InvoiceBuyer;
  readonly collection: 'card' | 'invoice';
  readonly daysUntilDue: number | null;
  readonly status: InvoiceStatus;
  readonly final: boolean;
  readonly issuer: string | null;
  readonly issued: { readonly by: string; readonly number: string; readonly issuedAt: string | null; readonly dueAt: string | null; readonly url: string | null } | null;
  readonly paidAt: string | null;
}

/** How the workspace pays: card, by invoice, or by invoice while it waits for a card. */
export type PaysBy = { readonly method: 'card'; readonly cardAddedAt: string | null } | { readonly method: 'invoice' | 'card_pending'; readonly daysUntilDue: number };

/** The workspace's billing details: who pays, the buyer on invoices, and how it pays. */
export interface BillingDetails {
  readonly email: string | null;
  readonly name: string | null;
  readonly country: string | null;
  readonly address: string | null;
  readonly taxId: string | null;
  readonly invoiceEmail: string | null;
  readonly paysBy: PaysBy;
  readonly [field: string]: unknown;
}

/** A change to the buyer's details on invoices: it applies from the next invoice. */
export type BillingDetailsChange = Partial<Pick<BillingDetails, 'name' | 'address' | 'taxId' | 'invoiceEmail' | 'country'>>;

export type BillingStatus = 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
/** Whether the workspace can be used: `ok`, needs a plan, has a payment due, or is blocked. */
export type BillingAccess = 'ok' | 'needs_plan' | 'payment_due' | 'blocked';

/**
 * The payment provider's retry schedule for an overdue payment: how many attempts failed, when it tries next (null: no
 * more tries), and whether that try is its last (the 0.9 plugins' `dunning_final_retry`).
 */
export interface BillingRetry {
  readonly attempts: number;
  readonly nextAt: string | null;
  readonly final: boolean;
}

export interface BillingFacts {
  readonly plan: { readonly key: string; readonly name: string } | null;
  readonly status: BillingStatus;
  readonly access: BillingAccess;
  readonly limits: Readonly<Record<string, number | null>>;
  readonly usage: Readonly<Record<string, number>>;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly trialEnd: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly waiting: { readonly plan: string; readonly waitsFor: 'period_end' | 'payment'; readonly at: string | null } | null;
  readonly locked: boolean;
  /** While a payment is overdue and the provider retries it: its schedule. Absent or null otherwise. */
  readonly retry?: BillingRetry | null;
  /** The add-ons the workspace holds. Absent from a Bridge that does not say. */
  readonly addons?: readonly WorkspaceAddon[];
  readonly [field: string]: unknown;
}

/**
 * Whether the workspace is locked for payment, as every person of it may read it (`GET /payer/gate`): the gate and
 * nothing of the payment. `access` is `payment_due` while a payment is overdue, before the lock.
 */
export interface BillingGateFacts {
  readonly locked: boolean;
  readonly access: BillingAccess;
  readonly status: BillingStatus;
  readonly cancelAtPeriodEnd: boolean;
  readonly trialEnd: string | null;
  /** While the payment is overdue and the provider retries it: its schedule, so a notice can say when and whether it is the last try. */
  readonly retry?: BillingRetry | null;
}

export interface UsageNumbers {
  readonly periodStart: string;
  readonly periodEnd: string;
  /** Each metric with its `name` in Bridge's catalog, when the developer gave it one. */
  readonly metrics: readonly { readonly metric: string; readonly name?: string; readonly used: number; readonly limit: number | null }[];
}

/** What choosing a plan came to: done (or scheduled), or a checkout to send the person to. */
export type PlanChange =
  | { readonly status: 'changed' | 'scheduled' | 'waiting_for_payment' }
  | { readonly status: 'payment_required'; readonly checkout: { readonly session: string; readonly url: string } };

/** A notice to show about the workspace's billing, worked out from its facts. */
export type BillingNotice =
  | { readonly kind: 'blocked' }
  | { readonly kind: 'payment-due'; readonly retry?: BillingRetry }
  | { readonly kind: 'needs-plan' }
  | { readonly kind: 'trial-ending'; readonly trialEnd: string; readonly daysLeft: number }
  | { readonly kind: 'ending'; readonly periodEnd: string | null }
  | { readonly kind: 'waiting'; readonly plan: string; readonly waitsFor: 'period_end' | 'payment' };

/** A trial ending within this many days gets a notice. */
const TRIAL_NOTICE_DAYS = 7;

/** The one notice worth showing now, the most urgent first, or null. */
export function billingNotice(facts: BillingFacts, now = Date.now()): BillingNotice | null {
  if (facts.access === 'blocked') return { kind: 'blocked' };
  if (facts.access === 'payment_due') return facts.retry == null ? { kind: 'payment-due' } : { kind: 'payment-due', retry: facts.retry };
  if (facts.access === 'needs_plan') return { kind: 'needs-plan' };
  if (facts.status === 'trialing' && facts.trialEnd !== null) {
    const daysLeft = Math.ceil((Date.parse(facts.trialEnd) - now) / 86_400_000);
    if (daysLeft <= TRIAL_NOTICE_DAYS) return { kind: 'trial-ending', trialEnd: facts.trialEnd, daysLeft: Math.max(0, daysLeft) };
  }
  if (facts.cancelAtPeriodEnd) return { kind: 'ending', periodEnd: facts.periodEnd };
  if (facts.waiting !== null) return { kind: 'waiting', plan: facts.waiting.plan, waitsFor: facts.waiting.waitsFor };
  return null;
}

/**
 * Reads a return from checkout from the page's address: the checkout
 * session to confirm, or null when the address is not one.
 */
export function readCheckoutReturn(url: string): { readonly session: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const session = parsed.searchParams.get('session_id');
  return session !== null && /^[A-Za-z0-9_-]{1,255}$/.test(session) ? { session } : null;
}

export interface BillingDeps {
  readonly endpoints: () => Endpoints;
  readonly fetch: Fetch;
  readonly session: Session;
  /** Called after anything that may change the facts, so flags whose rules read the plan are fetched again. */
  readonly changed: () => void;
  /** Called when a call was refused as signed out and went through after the session was renewed: the lock may have changed. */
  readonly renewed?: () => void;
  /**
   * The page a payer comes back to after checkout or the billing portal: sent with the call, and accepted by Bridge only
   * on an origin the app registered. Absent or undefined: none is sent, and the app's own setting decides.
   */
  readonly returnUrl?: () => string | undefined;
}

export function createBilling(deps: BillingDeps) {
  async function send<T>(route: Route, options: { params?: Record<string, string>; body?: unknown; query?: Record<string, string | undefined> } = {}, announce = true): Promise<T> {
    return renewing(
      deps.session,
      async () => {
        const token = await deps.session.accessToken();
        return (await call<T>(deps.fetch, deps.endpoints().url(route, options.params, options.query), { method: route.method, token, ...(options.body === undefined ? {} : { body: options.body }) })).body;
      },
      announce ? deps.renewed : undefined,
    );
  }
  const returnTo = (): { returnUrl: string } | Record<string, never> => {
    const url = deps.returnUrl?.();
    return url === undefined || url === '' ? {} : { returnUrl: url };
  };
  async function changing<T>(work: Promise<T>): Promise<T> {
    const result = await work;
    deps.changed();
    return result;
  }

  return {
    /** The plans on offer. */
    plans: () => send<Plan[]>(ROUTES.plans),
    /** The workspace's billing facts. */
    state: () => send<BillingFacts>(ROUTES.payer),
    /** Whether the workspace is locked for payment: open to every person of it, whatever their role. */
    gate: () => send<BillingGateFacts>(ROUTES.payerGate, {}, false),
    /** This period's usage of each metric, with its limit. */
    usage: () => send<UsageNumbers>(ROUTES.payerUsage),
    /**
     * Chooses or changes the plan. A paid plan without a payment method
     * answers `payment_required` with a checkout: send the person to its
     * `url`, and confirm the session when they come back.
     */
    choosePlan: (choice: { readonly plan: string; readonly currency?: string; readonly interval?: string; readonly returnUrl?: string }) =>
      changing(send<PlanChange>(ROUTES.payerPlan, { body: { ...returnTo(), ...choice } })),
    /**
     * Keeps the plan the workspace is on while a change to another plan waits for the end of the period: the change is
     * dropped. Does nothing the plan change does not: it fails when no change waits.
     */
    keepPlan: (plan: string) => changing(send<PlanChange>(ROUTES.payerPlan, { body: { plan } })),
    /** Confirms a checkout the person came back from (see `readCheckoutReturn`). */
    confirmCheckout: (session: string) => changing(send<BillingFacts>(ROUTES.checkoutConfirm, { params: { session } })),
    /** The billing portal's address, to send the person to. */
    portal: () => send<{ url: string }>(ROUTES.portal, { query: returnTo() }),
    startTrial: (plan: string) => changing(send<BillingFacts>(ROUTES.payerTrial, { body: { plan } })),
    cancel: () => changing(send<BillingFacts>(ROUTES.payerCancel)),
    reactivate: () => changing(send<BillingFacts>(ROUTES.payerReactivate)),
    /** Asks Bridge to read the subscription from the payment provider again. */
    refresh: () => changing(send<BillingFacts>(ROUTES.payerRefresh)),
    /** The add-ons on offer, to buy next to the plan (Bridge's products of kind `addon`). */
    addons: async () => (await send<(Addon & { kind?: string; archived?: boolean })[]>(ROUTES.addons)).filter((each) => (each.kind ?? 'addon') === 'addon' && each.archived !== true) as Addon[],
    /**
     * Adds an add-on to the workspace's plan. A paid one goes through the payment provider: a checkout to send the person
     * to (`payment_required`), or the running subscription changed and paid now (`waiting_for_payment`).
     */
    addAddon: (key: string, choice: { readonly currency?: string; readonly interval?: string; readonly returnUrl?: string } = {}) =>
      changing(send<PlanChange>(ROUTES.payerAddon, { params: { product: key }, body: { ...returnTo(), ...choice, quantity: 1 } })),
    /** Takes an add-on off: a paid one ends at the end of the period (`scheduled`), and the facts say so until then. */
    removeAddon: (key: string) => changing(send<PlanChange>(ROUTES.payerAddon, { params: { product: key }, body: { quantity: 0 } })),
    /**
     * What this period's invoice comes to so far: plan, add-ons, usage above what is included, total and the date it is made;
     * null when nothing is billed. Its billing people only (`billing:read`). Read it again when usage is counted to keep it live.
     */
    nextInvoice: async () => {
      const read = await send<NextInvoice | null | ''>(ROUTES.nextInvoice);
      return read !== null && typeof read === 'object' ? read : null;
    },
    /** The workspace's invoices, newest first: its billing people only (`billing:read`). */
    invoices: () => send<Invoice[]>(ROUTES.invoices),
    /** One invoice basis, for its printable page or the issuer's PDF. */
    invoice: (id: string) => send<Invoice>(ROUTES.invoice, { params: { id } }),
    /** The workspace's billing details: the buyer on invoices, and how it pays. */
    details: () => send<BillingDetails>(ROUTES.payerDetails),
    /** Changes the buyer's details on invoices (`billing:manage`); they apply from the next invoice. */
    updateDetails: (change: BillingDetailsChange) => changing(send<BillingDetails>(ROUTES.payerUpdate, { body: change })),
    /** The payment provider's own page where a workspace waiting for a card adds one: send the person to its `url`. */
    cardSetup: (returnUrl?: string) => send<{ url: string }>(ROUTES.cardSetup, { body: returnUrl === undefined ? returnTo() : { returnUrl } }),
  };
}
