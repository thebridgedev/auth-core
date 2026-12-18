/**
 * @nebulr-group/bridge-auth-core
 *
 * The Bridge client for the browser (and any JavaScript runtime): sign-in in
 * the Child App's own pages, the session and its tokens, accounts and the
 * team, flag results, billing and Live updates. It needs one setting, the
 * issuer, and reads everything else from the issuer's metadata.
 *
 * Framework plugins build on `createBridge`. Servers use
 * `@nebulr-group/bridge-auth-core/server`.
 */
import { registerInstance } from './instance-guard.js';

registerInstance();

export { createBridge } from './bridge.js';
export type { Bridge, BridgeEvents, BridgeOptions } from './bridge.js';

export { BridgeError, checkoutSetupProblem, fieldProblems, isBridgeError, managedByProvider, waitMinutes, codeRefusal, isPasswordChangeRequired, isPasswordExpired, needsUserVerification, passkeyHandOver, socialRefusal } from './core/errors.js';
export { hostedPageRedirect, signedOutTarget, signInMismatch, signInPlaceOf, signsInOnHostedPage, type SignInMismatch, type SignInPlace } from './sign-in-place.js';
export type { BridgeErrorKind, LimitReached, Problem } from './core/errors.js';
export { API_VERSION } from './core/routes.js';
export type { IssuerMetadata } from './core/discovery.js';
export { localStorageAdapter, memoryStorage } from './core/storage.js';
export type { BridgeStorage } from './core/storage.js';
export type { Readable } from './core/util.js';

export type { SessionState, SessionUser, SessionWorkspace, SignedInState, SignedOutReason } from './session.js';
export { emailConfirmationOf, readCompanyReturn, readEmailLink, readSocialReturn, takeCompanyReturn, takeEmailLink, takeSocialReturn } from './sign-in.js';
export { securityStatusOf } from './security.js';
export type { Security, SecondStepWay, SecurityStatus, SecuritySetUp } from './security.js';
export { browserCeremonies } from './passkeys.js';
export { needsRecheck } from './recheck.js';
export type { EmailChange, EmailChangeConfirmed, EmailChangeReverted, EmailChangeStarted, MyLogin, PendingEmailChange } from './email-change.js';
export type { Recheck, RecheckMethod } from './recheck.js';
export type { PasskeyInfo, PasskeySignInInput, WebAuthnCeremonies } from './passkeys.js';
export type { AcceptedInvite, EmailLink, EmailLinkWindow, HandoffInput, HandoffStep, InvitePreview, InviteSignUpInput, LinkPreview, SignInInput, SignInNotes, SignInOptions, SignInStep, SignUpAttribution, SignUpFields, FieldAsked, SignUpInput, SocialProvider, SocialReturn, SocialStartInput, WorkspaceChoice, CompanyLinkRequired, CompanyLoginStart, CompanyReturn, EmailCodeStep, PasswordResetToken, SecondStepMethod, SignUpCodeStep, PasswordRules } from './sign-in.js';
export { HANDOFF_CALLBACK_PATH, handoffReturnUrl, isLoopbackRedirect, readHandoffRequest } from './handoff.js';
export type { HandoffRequest } from './handoff.js';
export { ownDestination } from './logout.js';
export type { LogoutOptions, LogoutResult } from './logout.js';
export { initiatedSignIn, isHostedReturn } from './hosted.js';
export { DEVICE_NAME_MAX } from './device-sign-in.js';
export type { DeviceSignInAsk, DeviceSignInOptions, DeviceSignInStarted } from './device-sign-in.js';
export type { HostedStartOptions, InitiatedSignIn } from './hosted.js';

export { USER_LANGUAGES } from './accounts.js';
export type { ActivityEvent, ActivityPage, ActivityScope, Approval, Invite, Me, MeUpdate, Member, MemberUpdate, MySession, MyWorkspace, Page, ProfileField, Role, AssignableRole, MemberAction, MemberActions, UserLanguage, Workspace, WorkspaceUpdate } from './accounts.js';
export { FlagSet, STANDARD_FLAGS } from './flags.js';
export type { FlagReason, FlagResult, FlagsStatus, Hint } from './flags.js';
export { DEFAULT_MANAGE_ROUTE, ENTITLEMENT_FLAG_PREFIX, entitlementFlag, isLimitReached, quotaExceededBody, snapshotOf } from './quota.js';
export type { QuotaExceededBody, QuotaRead, QuotaSnapshot } from './quota.js';
export { BillingLockedError, isBillingLocked } from './billing-gate.js';
export type { BillingGateState, BillingLockedPayload, BillingNoticeState, BillingSeverity } from './billing-gate.js';
export type { BillingEventHandlers, QuotaUpdatedMessage } from './quota-events.js';
export { QuotaStore } from './quota-store.js';
export type { QuotaListener, QuotaStoreDeps } from './quota-store.js';
export { createEntitlements } from './entitlements.js';
export type { Entitlements } from './entitlements.js';
export { billingNotice, readCheckoutReturn } from './billing.js';
export type { Addon, BillingAccess, BillingDetails, BillingDetailsChange, BillingFacts, BillingGateFacts, BillingNotice, BillingRetry, BillingStatus, Invoice, InvoiceBuyer, InvoiceLine, InvoiceStatus, NextInvoice, NextInvoiceLine, PaysBy, Plan, PlanChange, Price, UnpricedExtra, UsageNumbers, WorkspaceAddon } from './billing.js';
export { MANY_CHANGED } from './live.js';
export type { LiveNotice, LiveOptions, LiveStatus, WebSocketFactory, WebSocketLike } from './live.js';

export { DEFAULT_RETURN_TO_PARAM, readReturnTo, sanitizeReturnTo, stashReturnTo, takeReturnTo, withReturnTo } from './return-to.js';
export { createTranslator, hasLocale, interpolate, normalizeLocale } from './i18n/index.js';
export type { MessageKey, MessageOverrides, Messages, Translator } from './i18n/index.js';
