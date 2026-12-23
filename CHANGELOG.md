# Changelog

## [Unreleased]

## [1.0.0-alpha.43] - 2026-12-23

Docs only.

### Changed

- Docs only: signed-out visitors see only flags with no rule; any rule waits for sign-in. "Marked public" flags and `--public` are gone from the docs, and the `hints` argument of `flags.forVisitor` is marked deprecated in its doc comment (Bridge ignores hints for a visitor). No behaviour change.
- Docs only: a flag's rule now reads "can be changed in the dashboard without a code change" everywhere (it said "the owner can change"). No code change.

## [1.0.0-alpha.42] - 2026-12-23

Docs only.

### Changed

- **Docs wording: your own server checks again.** Where the docs say the signed-in person's role and privileges are never a security check on the page, they used to add "the server always checks again", which read as if Bridge's server did that check for your own endpoints. They now say: your server must check again (with a flag or the server Actor's privileges). Docs and doc comments only; no code change.
- **Docs: choosing the app.** The packaged integration guide says to choose the app after `bridge auth login`: `bridge app list` and `bridge app use <id>`, or `bridge app create --name` for a new one.

## [1.0.0-alpha.41] - 2026-12-23

### Added

- **Hints that reach route rules (TBP-1368).** `createBridge({ hints })` takes the app's hints for flag rules: fixed values, or a function `({ workspace }) => hints` (or a promise of them), `workspace` being `{ id }`, or null for a visitor or a person with no workspace. The function is called before the first flag load, so the first load already carries its answer (no load without hints first), and again for every other person or workspace: a sign-in, a workspace switch. The old workspace's hints are dropped the moment it changes, and the new one is never read with them. Fixed hints go with the first load too. `hintsTimeoutMs` (default 2000) limits how long the function may take: a function that throws or answers later fails closed, so flags are read without the app's hints for that load (a flag whose rule needs one stays off) with a `[bridge]` warning (once per client), and the function is asked again at the next load.
- **`flags.forRoutes()`** → `FlagSet`: the results route rules read: app hints only. Read-only; it ignores `setHints`. It exists so that a page's own hints (`setHints`) can never change a route decision. While the page has given none, it is the same answer as every other read (one request); while it has, each load asks Bridge twice, once for the app's hints alone and once with the page's over them.

### Changed

- **`flags.setHints` is now the page's layer over the app's hints.** Bridge reads both, the page's winning on the same key; each call replaces the page's layer only, and route rules (`forRoutes()`) never read it. Without `createBridge({ hints })` nothing changes.
- **App hints never carry Bridge's own facts.** A key starting with `bridge:` (a plan feature, for instance, which Bridge works out itself) is left out of every hint the app gives, in the browser (`createBridge({ hints })`, `setHints`) and on the server (`flags.forRequest`, `forVisitor`, `forWorkspace`), with one `[bridge]` warning per client. Before, such a key was sent.

### Fixed

- **The integration prompt says again that app code never reads the plan to decide (TBP-1367).** `mcp/integration-prompt.md` lost that clause in 1.0.0-alpha.40, when its gate rule was rewritten for the role and privileges. Docs only.

## [1.0.0-alpha.40] - 2026-12-23

### Added

- **The signed-in person's role and privileges, on the page and on the server (TBP-1367).** On the page, `SessionWorkspace` gains `role` (`string | null`) and `privileges` (`readonly string[]`), read as `session.workspace.role` and `session.workspace.privileges`. They are read from the access token's `role` and `privileges` claims (the names the verifier and the CLI's `whoami` read), never from the ID token, again at every renewal and workspace switch, and kept across a reload (a session stored by an older version reads them as none until its next renewal). Without a workspace, `workspace` stays null. On the server, the public `Actor` gains `role` and `privileges` with the same names, from the verified credential: a person's from their token; a job's privileges from its token; a key's privileges as Bridge answered when it checked the key; a job and every key have no role (null). On the `Actor` they are optional in the type, like `email`, so an `Actor` built by hand (a test fake) needs none; auth-core always sets them. They are for display and the developer's own choices: every gate is best made a feature flag, and on the page they are never a security check, because the server always checks again. They change at the next token renewal (minutes), not at once. The fake issuer (`/testing`) puts the membership's `role` and `privileges` (a new optional `privileges` on a `FakePerson` workspace) into its access tokens. Additive: nothing existing changes. Names in the naming table's "To add".

## [1.0.0-alpha.39] - 2026-12-18

### Fixed
- Server sign-in session: when Bridge refuses the sign-in request (for example an unregistered sign-in return), `/auth/session/start` answers 500 `misconfigured` with Bridge's reason and what to fix, and says so in the server log, instead of 503 "Bridge cannot be reached" (TBP-1355).

## [1.0.0-alpha.38] - 2026-12-18

### Added

- **`signInMismatch(options, { hosted })`, type `SignInMismatch` (TBP-1354).** Says when the app's "Users sign in" setting and the code disagree, so a front end can show the developer a clear message instead of a generic "not available": `'hosted-page-off'` when the app is set to sign people in on Bridge's hosted page but that page is off for it, whatever the code says (no hand-over to that page can work); `'code-uses-hosted'` when the app is set to sign people in on its own pages but the code passes `hosted`; otherwise null, also when it cannot be told (an app from before the setting, or an older Bridge that does not say whether the hosted page is on). It only says so: `signsInOnHostedPage` and every other routing answer are unchanged, and nobody is sent anywhere else. `SignInOptions` gains `hosted` (`{ page, programs, start }`), the field sign-in-options already answers. Both names are in the naming table's "To add".

## [1.0.0-alpha.37] - 2026-12-11

### Added

- **A sign-in session on the server, for apps whose server builds pages (`/server`, TBP-1320).** `createBridgeServer({ appKey, session })` (`ServerSessionOptions`: `secret`, `base`, `origin`) turns it on; it needs the app key. The server signs the person in itself (it starts the sign-in request and trades the code with the PKCE verifier and its app key), keeps the refresh token sealed in a cookie the page cannot read, and gives the page only 5-minute access tokens. `server.session.handle(request, { address })` answers the routes under `/auth/session` (`start`, `callback`, `token`, `workspace`, `sign-out`) as one Fetch handler; `server.session.resolve(request)` (type `ResolvedSession`: `actor`, `authorization`, `setCookie`, a string array of `Set-Cookie` lines) renews the access token when needed, checks it like any bearer, and applies the cross-site rule for writes. Two cookies, `__Host-bridge-rt-<h>` and `__Host-bridge-at-<h>` (`<h>`: 8 hex of SHA-256 of the app id; plain names without Secure on `http://localhost`), HttpOnly, SameSite=Lax, host-only, with no copy of who the person is. Sealing is AES-256-GCM through Web Crypto with a new HKDF key for every value, bound to the cookie's name and the issuer, with the app's own `session.secret` list (required: at least one, each at least 32 characters; the first seals, all open), separate from the app key, so a new app key signs nobody out. Without the secret or the app key, `createBridgeServer` refuses to start with a `[bridge]` message. Renewals are one at a time per session within a process, and the refresh cookie never outlives the 30-day ceiling on a session's absolute end (a longer one is held to 30 days, with one warning). Hardening: `403 cross-site` for a session route or a cookie-only write from another site, `start` limited to 10 a minute per address (`429 too-many`), a sealed flow cookie (at most three sign-ins at once), a callback with no referrer and an immediate redirect, `returnTo` checked at start and at the callback, and a sign-out that answers `{ ended, redirectTo }` and keeps trying to end the session at Bridge when it could not. A request with its own `Authorization` or `x-api-key` is left alone, so every backend credentials row answers as before. `require` and `flags.forRequest` are unchanged. Needs Bridge's app-key sign-in (the app key on sign-in requests, the code trade, renewal and revoke), the previous refresh token accepted while its replacement is unused, and an absolute end for app-key sessions; tested against a local stand-in of Bridge until those are on stage. Additive: without `session` nothing changes. The server's `Actor` now carries the person's `email`, read from the verified token (null for a key or a job). It is optional in the type, so an `Actor` built by hand (a test fake) needs none; read a missing one as null. Names approved by the owner on 11 Dec 2026 and by the lead dev and in the naming table's "To add". On the page, `createBridge({ serverSession })` (`true`, or the routes' path, which must equal the server's `session.base`) takes the 5-minute access tokens from the server's same-origin `token` route, switches workspace and signs out through the server, keeps nothing in storage (and removes a session the browser kept itself before), and never trades a code.

## [1.0.0-alpha.36] - 2026-12-11

### Fixed

- **A key keeps working after its workspace or the app changes plan (TBP-1321).** A `billing` entry on the revocation list (a workspace's or the whole app's new billing version) refused every key of that workspace for good: the key checked by Bridge's introspection carries no issue time, and a credential without one counted as older than every cutoff. Bridge itself accepts the key, since its Access Layer swaps a key for a new token when a billing cutoff refuses the old one. Now a key the issuer checks is not cut by `billing` entries; it carries no plan to renew. Everything else is as before: a person's token, and any token issued for a key, is still refused by the same entry until it is renewed; a key is still refused by a `key` entry, a personal key by a `person` entry for its maker, and every key of a workspace by a `workspace` entry (for example suspended or waiting to be deleted). The refusal and its message are unchanged.

## [1.0.0-alpha.35] - 2026-12-11

### Added

- **`packages` on `createBridgeManagement` (TBP-1288).** The management client now names the Bridge packages it runs in `Bridge-Client`, as the browser client and the server already do: the packages given, outermost first, then auth-core (`bridge-nestjs/1.0.0-alpha.12 auth-core/1.0.0-alpha.35`), on every call to the issuer's origin. Every call carries the app key; one to an address the metadata lists on another origin still gets the key, as before, but never the header. Without `packages` it says `auth-core/<version>` alone. Information only: Bridge never decides on it. Same name and shape as on `createBridge` and `createBridgeServer`; in the naming table's "To add" (TBP-840).
- **`bridgeClientFetch({ issuer, packages, fetch })` (`/server`, TBP-1288).** For a package with its own client for Bridge's API (bridge-nestjs's management client, and a port's): a fetch that adds `Bridge-Client` by the same rule as the rest of auth-core, only to the issuer's origin, only beside `Authorization` or `x-api-key`, never over a `Bridge-Client` already named. In the naming table's "To add".

## [1.0.0-alpha.34] - 2026-12-10

### Changed

- **The revocation list is read with the app key (TBP-1257).** Bridge now serves an app's revocation list to that app's own key only, so the server reads every lane with `x-api-key`, and only on the issuer's own origin (a lane listed anywhere else is refused as misconfigured, and the key is never sent there). Breaking, allowed while alpha: `createBridgeServer` without `appKey` no longer polls the list without a key; it checks no token at all, and every `check`, `verify` and `require` is refused as `misconfigured` (logged once at start). Flags for visitors, the passkey files and the start itself work as before. `bridgeMcpGuard` now takes `appKey` and will not start without it. The polling fallback stays for edge and serverless runtimes, Node before 22 and while Live cannot be reached, always with the key.

### Added

- **`Bridge-Client` on every request that carries a credential (TBP-1257).** The browser client (with the person's token) and the server (with the app key) name the Bridge packages and versions they run, outermost first, then auth-core: `bridge-svelte/1.0.0-alpha.39 auth-core/1.0.0-alpha.34`, from `packages` as before. Only to the issuer's origin, and only beside `Authorization` or `x-api-key`, so a browser request that is simple today stays simple and one with a token is preflighted once, as it already was; `bridge.fetch` to the app's own API never carries it. Information only: Bridge never decides on it.

### Removed

- **The packages report (`packages_seen`, TBP-1257).** The client no longer posts `POST /v2/app-registry/packages-seen` at start or sign-in, and the server no longer posts it with the app key: Bridge reads the packages from `Bridge-Client` instead, and has removed that route. The `packages` option stays, and now fills the header. The fake issuer no longer answers the route.

## [1.0.0-alpha.33] - 2026-12-09

### Changed

- **A refusal's `reason` from problem details (TBP-1274).** Bridge now names the cause of a refusal in the problem's `reason` (snake_case: `trial_used`, `no_payment_provider`, `no_provider_subscription`…) and says plain words in `detail`, instead of a code in front of the words ("trial-used: …"). `BridgeError.reason` now carries that `reason` for any problem-details refusal that sends one (it was null there); the message stays the `detail`. `checkoutSetupProblem` reads `no_return_url` / `return_url_not_registered` from `reason` first and still from the old prefix, so older servers keep working. Additive: nothing that was set before changes.

## [1.0.0-alpha.32] - 2026-12-09

### Added

- **`team.members.actions(memberId)` (TBP-1253).** What the signed-in person may do to one member, as Bridge judges it: give them another role (`role`), suspend or resume them (`suspend`), remove them (`remove`), each `{ allowed, reason, reasonWithKeys }`. Bridge's rule (owner, 9 Dec 2026): whoever may give someone their role may also act on them; only an Owner acts on an Owner; nobody on themselves. A team screen greys what is not allowed and never works it out. Types `MemberAction`, `MemberActions`; the fake issuer answers it. Reads `actions` from `GET /v2/accounts/assignable-roles?memberId=`; an older Bridge that answers none reads as every action allowed, as before. A refused action keeps its 403 (`no-action-on-higher`); its problem body now also says `heading`, `reason`, `reasonWithKeys` and `missing`. New public names in the naming table's "To add" (TBP-840).

## [1.0.0-alpha.31] - 2026-12-09

### Added

- **The revocation list by Bridge's notices, the recommended way (TBP-1255).** `createBridgeServer({ revocationUpdates })`: `'live'` (the default) holds one connection to Bridge's Live on the app's server channel, joined with a short ticket asked with the app key, and fetches the list when Bridge says it changed, plus a safety fetch once a minute; a revocation reaches a check within about a second, and a busy server asks the list about once a minute instead of 48 times. `'polling'` is today's behaviour, and the fallback by itself without the app key, on edge and serverless runtimes, on Node before 22 and while Live cannot be reached. Notices are hints only: the signed list stays the only proof and every fail-closed rule is unchanged. On the puller: `createRevocationPuller({ notices, safetyIntervalMs })`, types `RevocationNotices` and `RevocationNotice`, and `RevocationListStatus.updates`. Needs a Bridge that answers `POST /v2/live/server-ticket`; with an older one the server polls as before. New public names in the naming table's "To add" (TBP-840).

## [1.0.0-alpha.30] - 2026-12-09

### Added

- **`server.passkeyFiles()` (TBP-1247).** The two files the app's passkey domain serves so its own iPhone and Android apps may use its passkeys: Apple's `apple-app-site-association` (`webcredentials`) and Android's `assetlinks.json` (`get_login_creds`), with their exact contents, built by Bridge from the native apps registered in the dashboard (`rpId`, `appleAppSiteAssociation`, `assetLinks`; a file is null while no app of its platform is registered). Read from Bridge's public, app-scoped route, without the app key; an answer of another shape is no file. Types `PasskeyFiles`, `AppleAppSiteAssociation`, `AssetLink`. Needs a Bridge that answers `GET /v2/identity-access/apps/{appId}/sign-in-options/passkey-files`. New public names in the naming table's "To add" (TBP-840).

## [1.0.0-alpha.29] - 2026-12-09

### Fixed

- **`Plan.features` says what Bridge sends (TBP-1258).** Billing's plans answer gives each feature as `{ key, name }`; the type said only a list of keys or a map. The type now names `{ key, name }` first and keeps the two older shapes. Type only; nothing at run time changed. Code that treated an array of features as keys only now has to allow an object, which is what it always received.

## [1.0.0-alpha.28] - 2026-12-09

### Added

- **`team.roles.forAssigning({ memberId? })` (TBP-1252).** Every role of the app, each said assignable or not by the signed-in person, with Bridge's reason when not (`reason` in plain words, "Admins can't grant: Manage billing" or "Only an Owner can make someone Owner"; `reasonWithKeys` naming rights by key; `missing`). With `memberId`, for that member: nobody changes their own role. A team screen greys what the person may not assign and never works it out. Type `AssignableRole`; the fake issuer answers it. Needs a Bridge that answers `GET /v2/accounts/assignable-roles`. A refused assignment keeps its 403; its problem body now also says `heading` ("Can't assign Billing"), `reason`, `reasonWithKeys` and `missing` (read from `BridgeError.problem`). New public names in the naming table's "To add" (TBP-840).

## [1.0.0-alpha.27] - 2026-12-08

### Added

- **`SignInOptions.phoneSignIn`** (TBP-1216): how the app's sign-in page shows "Sign in with your phone" (`deviceSignIn` with a QR code): `option`, `only` or `link`; absent while the app has it off or from an older Bridge. Additive, type only. New public name in the naming table (TBP-840, To add).
- **`server.require(request, { accept, featureFlag, public })`, the one server sign-in check.** It decides a route as bridge-nestjs 1.0 does, the reference for every Bridge backend: which credential counts (`jwt`, `api_token`, `any`), a key refused on a route no flag gates unless it is `public` (`403 KEY_ROUTE_NOT_OPEN`), the flag gate with the feature-refusal body (`403 FEATURE_OFF`, `402 FEATURE_NOT_IN_PLAN`), the workspace's refusals for a person's write (`402 BILLING_GATE_ENGAGED`, `403`) and `503` while Bridge cannot be checked. A refusal is thrown as `BridgeRefusal`, a `BridgeError` with the `body` and `headers` to answer and `response()`. `verify` and `check` stay as they are. Type `RequireOptions`.
- **What the next invoice comes to so far (TBP-1221).** `billing.nextInvoice()` answers this period's invoice as Billing would make it now: the plan, each add-on and the usage above what is included at the prices Billing charges (a deal's prices and discounts applied), `subtotal`, `tax` (a rate when Billing knows one; otherwise the total is before tax), `total` and `billedOn`, the date the invoice is made; `unpriced` lists extras nothing prices (`not_billed` for a hard limit, `no_price` for a metered one without a price). Null when nothing is billed. Needs `billing:read` and a Bridge whose Billing answers `GET /v2/billing/payer/next-invoice`. Types `NextInvoice`, `NextInvoiceLine`, `UnpricedExtra`; the fake issuer's `setNextInvoice(estimate)`. New public names: in the naming table's "To add" (TBP-840).

## [1.0.0-alpha.26] - 2026-12-08

### Added

- **A metric's name (TBP-1208).** `QuotaSnapshot.label` is the name the developer gave the metric in Bridge (`bridge metric set <key> --name`) when Bridge sends one with the quota read, else the key as before; `billing.usage()` metrics carry `name` the same way. Needs a Bridge whose Billing sends the name; an older one keeps the key.

## [1.0.0-alpha.25] - 2026-12-07

### Added

- **Sign-in on a TV, a kiosk or a console (TBP-875): `deviceSignIn`.** On the device, `deviceSignIn.start({ name })` asks Bridge for a short code with the device's name ("Living room TV", 1 to 60 characters) and gives `code`, `url`, `urlWithCode` (for a QR code the app draws), `expiresAt`, `wait()` and `cancel()`. `wait()` polls as RFC 8628 says (its interval, five seconds more after `slow_down`) and resolves once the person approved and the device is signed in, the session kept as for any sign-in; it rejects with `cancelled` (denied) or `flow-expired` (expired or used). `page` points both addresses at the app's own code page instead of Bridge's hosted page. On the app's own approval page, `deviceSignIn.open(code)` gives the device's `name`, `approve()` and `deny()`, answered with the signed-in person's own token. Needs the app's short-code switch (Authentication › Tools); without it, `not-offered`. New public names: to add to the naming table (TBP-840): `deviceSignIn`, `DeviceSignInOptions`, `DeviceSignInStarted`, `DeviceSignInAsk`, `DEVICE_NAME_MAX`, `MySession`.
- **`sessions.list()` is typed as `MySession[]`**, with the `kind` (`device` for a device that named itself), `client`, `workspace` and `delete` a newer Bridge sends. Additive: the fields it typed before are unchanged.
- **Add-ons next to the plan (TBP-819).** `billing.addons()` (the add-ons on offer), `billing.addAddon(key, { currency?, interval?, returnUrl? })` and `billing.removeAddon(key)` (a paid one ends at the end of the period). The facts answer `addons`, the add-ons the workspace holds. New types `Addon`, `WorkspaceAddon`. The fake issuer (`testing`) answers them (`setAddons`, `addonChanges`).
- **The workspace's invoices and billing details (TBP-1015, TBP-1016), and a card page (TBP-838).** `billing.invoices()`, `billing.invoice(id)`, `billing.details()`, `billing.updateDetails(change)` (the buyer on invoices: company name, address, VAT number, invoice email; from the next invoice) and `billing.cardSetup(returnUrl?)` (the payment provider's own page where a workspace paying by invoice adds a card). New types `Invoice`, `InvoiceLine`, `InvoiceStatus`, `InvoiceBuyer`, `BillingDetails`, `BillingDetailsChange`, `PaysBy`. The fake issuer (`testing`) answers them (`setInvoices`, `setBillingDetails`, `cardSetups`).

### Fixed

- **Flags after a plan change right after sign-in (TBP-1201).** Bridge takes back the tokens issued until a moment after a plan or role change, so the token the SDK renewed at once could be refused too, and the flags gave up: `billingManage` and the other flags stayed off until a reload. A flag read refused as signed out now renews the session the way the billing and account reads do (at once, then after 1, 2 and 4 seconds) and reads the flags again on the new token. Token issuing and checking are unchanged.

## [1.0.0-alpha.24] - 2026-12-07

### Added

- **One workspace's flags and limits, with no request in hand (TBP-339).** For a scheduled job or an admin task: `flags.forWorkspace(workspaceId, hints?)` and `usage.quota(metric, { workspace })` read with the app key and `Bridge-Workspace`. The results are the app key's, so rules on a person never match. Bridge's refusal (a workspace of another app) is thrown; while Bridge cannot answer, `forWorkspace` gives every flag its fallback and `quota` throws. Each answer is kept per workspace for `workspaceReadsTtlMs` (30 seconds by default; 0 asks every time). `usage.quota(actor, metric, options?)` is unchanged.
- **A time limit on every call to Bridge (TBP-1041).** The SDK gives up on its own calls to Bridge after 10 seconds, the management client's figure, instead of waiting as long as the runtime does. A timeout is a `network` error, "Bridge did not answer within N ms.", never a sign-out: a person's write on the app's server answers 503 in time, and a renewal that never answers lets go of the cross-tab lock. `createBridge` and `createBridgeServer` take `timeoutMs` to choose another limit. The token checks keep their own 5 second limits; the app's own API called through `bridge.fetch` gets no limit.
- **`team.workspace.restore()`.** An Owner restores the workspace while it waits to be deleted (its session's standing `deletion_scheduled`), then the session and the flags are renewed at once, so writes work again without signing out. Refused with `conflict` (409) when it does not wait. Calls `POST /v2/accounts/workspace/restore`; the test issuer serves it and `GET /v2/accounts/workspace`, with `scheduleDeletion(workspaceId)` to set it up (TBP-1165). New public name: to add to the naming table (TBP-840).
- **`Workspace.deleteAt`.** When a workspace waiting to be deleted goes for good; null otherwise (TBP-1165).

### Fixed

- **A page that opens signed in reads the payment lock once (TBP-1040).** The restore's sign-in read it, and the start read it again and dropped the first answer. The start now reads it only when nobody has since the person or workspace last changed, or when that read failed.

## [1.0.0-alpha.23] - 2026-12-07

### Fixed

- **The MCP and CLI guide ships with the package.** `learning/` (the guide for an MCP endpoint and a CLI), `examples/` (the plain Node example) and `mcp/` (the agent guides) are now in the package, and the README has a section on the guard in MCP mode and the CLI helper that links to the guide on Bridge's public guides (the `guides` branch of bridge-cli, read live by `bridge guide` and Bridge's MCP server). The guide installs from the `alpha` tag.

## [1.0.0-alpha.22] - 2026-12-03

### Added

- **`workspaces.leave(workspaceId)`.** Removes the signed-in person's own user from the workspace they are signed in to, and only that one; their account and other workspaces stay. Then signs out here and in every tab, since their access there ended at Bridge. Needs a recent sign-in (`recheck.guard`); the workspace's only Owner is refused (`conflict`, 409). Calls `DELETE /v2/accounts/me/memberships/{workspaceId}`; the test issuer serves it (TBP-1148). New public name: to add to the naming table (TBP-840).

## [1.0.0-alpha.21] - 2026-12-03

### Fixed

- **A remembered device skips the second step at every sign-in.** A passkey sign-in and a social or company sign-in's finish now send the device this browser was remembered as, as password and email-code sign-ins already did, so "Remember this device" is honoured there too (TBP-1144).

## [1.0.0-alpha.20] - 2026-12-03

### Added

- **Who reads the workspace's activity, as a flag, and its filters.** `STANDARD_FLAGS.auditRead` (`bridge-audit-read`, on for those who hold `audit:read`: by default Owner and Admin) is the standard flag a plugin's Activity view shows on. `activity.list` takes `person` (what a person did and what was done to them), `from` and `to` (ISO 8601). The test issuer serves both (TBP-1098).
- **A server says which Bridge packages it runs.** `createBridgeServer` takes `packages`, as `createBridge` does, and with the app key tells Bridge once at start which packages and versions run there, so a backend (bridge-nestjs) shows in the app's command center without anyone signing in. A failure is logged once and never stops the start (TBP-1048).
- **`PasswordRules.strengthMeter`.** False when the app hides the password strength meter under its new-password fields; absent from an older Bridge, which means shown.
- **`password.leaked(password)`.** Whether a new password has appeared in a public data leak, for a page to say so as it is typed: only the first five characters of its SHA-1 leave the browser, Bridge answers the leaked suffixes under them and the match is made in the browser. `true`, `false` (also on an app set to Off) or `null` when it cannot be told; it never throws. `PasswordRules.leakedPasswords` says what the app does: `off`, `warn` or `refuse` (Block).

### Changed

- **auth-core is said only when an app uses it on its own.** A client that names a package built on auth-core (bridge-svelte, bridge-nestjs) says only that package, one request fewer per start; auth-core alone still says itself (TBP-1047).
- **Leaked passwords: Off, Warn or Block.** On Warn (the default) Bridge now takes a password found in a public leak: the page says so under the field and nobody is stopped, so `acceptLeaked` is no longer needed (still accepted). Block refuses one as Refuse did; apps that chose Refuse are on Block, all others on Warn.

## [1.0.0-alpha.19] - 2026-11-30

### Fixed

- **Flags are read once when a page opens signed in.** Restoring the stored session no longer reads the flags before the start reads them again: one request per page load instead of two.

### Changed

- **A server checking tokens asks Bridge far less often.** The revocation list is fetched every 5 seconds while tokens are being checked (was every 2 seconds, always), and once a minute while none are (`idleAfterMs`, `idleIntervalMs`). Each fetch asks Bridge once per lane, and every request counts against Bridge's limit per network address, so an idle server copy now makes 4 requests a minute instead of 120, and a busy one 48. A check still never answers from a copy more than 10 seconds old (`freshForMs`, twice the interval): the first check after a quiet spell fetches before it decides. `revocationIntervalMs` still sets the interval.

## [1.0.0-alpha.18] - 2026-11-30

### Added

- **The app's user fields at sign-up, and signing in with a username.** `signUp.fields()` says which built-in fields the app asks (first and last name, username, phone number: off, optional or required) and its own fields; `signUp.start` takes `username`, `phoneNumber` and `customParams`. On an app whose people sign in with a username (`signIn.options().signInWith`), `password.forgot(username, { username: true })` resets by username; the code still goes to the email.
- **Which Bridge packages an app runs.** `createBridge` tells Bridge its package and version once per start (`packages_seen`), so the app's command center can show them.
- **The workspace's own sign-in code.** A second step that is the workspace's requirement rather than the person's says `reason: 'workspace_code'`: only `verify` and `resend` apply.
- **The audit log the person may read.** `activity.list({ limit, search, cursor })` answers `{ events, next, scope }` from Bridge's audit log, newest first: the whole workspace for those whose role reads its log (by default Owner and Admin, which hold `audit:read`), else the person's own activity. `scope` (`workspace`, `own`) says which; Bridge decides it, so show it by `scope`, never by the person's role. The test issuer serves it (`addActivity`).

### Fixed

- **Signing out keeps the hosted landing.** When Bridge names no sign-out page, `logout()` on an app whose users sign in on Bridge's page lands there, as before.

- **A gauge limit holds in a burst.** A hold's `confirm({ level, countedAt })` carries a gauge's level, the confirmed unit included: Bridge sets it in the same step that lets the hold go, so a request right after sees the new level and is refused at the limit, instead of getting the unit while the level waits in the batch. It resolves `{ level }` when Bridge took the level and `{ level: null }` when it took none (a counter, or a Bridge from before): then report the level as before. Take `countedAt` just before counting; Bridge keeps the level counted last. Needs the Bridge server with this change.
- **A level counted earlier never wins.** `usage.set(actor, metric, level, { countedAt })` stamps the report with when the level was counted (default now), and a waiting level is replaced only by one counted later (of two counted at once, the higher). A delete's count read before another request's create, and sent after it, no longer puts the gauge below what exists.

## [1.0.0-alpha.17] - 2026-11-30

### Added

- **Login security.** New error kinds: `suspended` (the app's owner suspended the person; show it with `signIn.options().supportContact`), `domain-blocked`, `permanent-email-required` (sign-up protection on Block), `bot-check-failed`, `password-leaked` (with `leakedPasswords`: `warn` lets the person go on with `acceptLeaked: true`) and `password-change-required` (`code` `leaked_password`: no session; offer `password.forgot`).
- `signUp.start` takes `turnstileToken` (the invisible bot check, when `signIn.options().botCheck` asks for it), `formMs`, `website` (a hidden field) and `acceptLeaked`; `signUp.finish(token, password, { acceptLeaked })`, `password.set(token, password, { acceptLeaked })` and `invites.signUp({ acceptLeaked })` take the confirmation too. Social sign-in never sends a bot-check answer.
- Sign-in steps carry `passwordLeaked` (signed in with a password from a public leak, on Warn: offer to change it) and `alreadyHadAccount` (a repeat sign-up at the app's workspace limit signed the person in), on the workspace choice and the step that finishes.
- **Changing the email address.** `bridge.emailChange`: `status()` (the address, whether it can be changed, `managedBy` for an address Google or a company's sign-in manages, and a change waiting), `start(email)` (wants a recent sign-in: `reauthenticate`, then `recheck`), `cancel()`, `confirm(token)` for the links in the current and then the new inbox (`#bridge=email-change&token=…`), and `revert(token)` for "This wasn't me" (`#bridge=email-revert&token=…`). New error kind `managed-by-provider`, with `provider` and `managedByProvider(error)`. The routes wait for the issuer to list `me_login`, `email_change`, `email_change_confirm` and `email_change_revert`; until then they are `not-offered`.
- `Me` and `MeUpdate` carry the person's own `language` (one of `USER_LANGUAGES`) and the app's own fields (`customFields`).
- `Me.customFields` are the app's fields with the person's values in the session's workspace, each with `editable` (absent without a workspace). A value Bridge refuses in `me.update({ customFields })` is `invalid`; `fieldProblems(error)` gives each refused field's message by its label. The test issuer checks the values by Bridge's rules too.
- The test issuer: the email change (both inboxes, the notice and "This wasn't me", `emailChangeNotices`, `adminChangeEmail`, `withoutEmailChange`), and `language`, `managedBy` and `customFields` on a person.
- The test issuer: `leakPasswords`, `suspend`/`resume`, `blockDomain`, `markThrowaway`, `requireBotCheck`, `setSupportContact`, `setWorkspaceLimit`.
- **Email codes.** On an app set to codes (`emailConfirmationOf(await signIn.options()) === 'code'`), `emailCode.request(email)` emails a six-digit code and answers a step `{ next: 'verify_code', email, expiresIn, resendIn, verify(code), resend() }` (the address partly hidden; the same answer for an address with no account). `signUp.start` answers the same kind of step (`verify(code)`, then `choosePassword(password)` after `password_required`), and `password.forgot` answers one whose right code gives `{ next: 'reset_password', token }` for `password.set`; a code reset never signs in. Link apps are unchanged.
- **The second step's ways.** `next: 'second_step'` now names its `method` (`totp`, `email`, `sms`) and the other `methods`, with `chooseMethod(method)` ("Use another way"), `useRecoveryCode(code)`, `verify(code, { remember })`, `rememberDays`, `recovery`, `email`, `note: 'texts_unavailable'` and, while an authenticator app is set up on the way, `setup` (`secret` and the `otpauth://` `uri`). `next: 'second_step_setup'` has `methods` and `setUpTotp()`. The done step carries `recoveryCodes` once, `recoveryCodesLeft` and `rememberedForDays`. An older Bridge, which only texts, reads as `method: 'sms'`.
- **Remembered devices.** With "Remember this device" the SDK keeps Bridge's secret for this device per app (in `signUpStorage`) and sends it as `device` with a password sign-in, a workspace choice, a sign-in link and an email code, so the second step is skipped here for the app's days.
- **Security settings.** `security.status()`, `change({ first, on })`, `totp.start()` / `totp.confirm(code)`, `sms.start(phone)` / `sms.confirm(code)`, `remove(method)`, `newRecoveryCodes()` and `forgetDevices()` (which forgets this device too). Changes need a recent sign-in: they fail with `reauthenticate`, for `recheck.guard`.
- **Changing the password.** `password.change({ current?, password })`: `wrong_password`, `password_rules` with `failed: ['history']` for one used recently, `reauthenticate` without the current password and a recent sign-in. The person's other sessions end.
- **Expired passwords and code refusals.** `isPasswordExpired(error)` (a `password_change_required` with `reason: 'expired'`; the code now stays `password_change_required` and the reason is kept beside it); `codeRefusal(error)` names a wrong code (`error.triesLeft`), an expired one and one asked for too soon (`retryAfterSeconds`, read from the body when the browser hides `Retry-After`).
- The test issuer: `emailConfirmation`, `mfa` (ways, remembered days, `requiredIn`), `lastCode`, `authenticatorCode`, `recoveryCodes`, `expirePassword`, the Security settings routes and changing the password.

- **Passkeys belong to the app's own domain.** A passkey sign-in on Bridge's own pages is refused with `passkey_on_app_page` (a 409), and `passkeyHandOver(error)` gives the app's sign-in page the browser goes on to. `passkeys.list()` says `usable: false` for a passkey made for another domain (on Bridge's pages, before the change): tell the person, let them sign in another way, and offer a new passkey.
- **A return to localhost asks for a click.** On an app in production, a sign-in that returns to the person's own machine answers `confirmReturn: true` with its `handoff`, and the page shows a Continue button instead of going back by itself.
- **Passwords that must change.** `isPasswordChangeRequired(error)` is true when Bridge refused a sign-in with the right password because the app's password rules changed (`password_change_required`): a link to choose a new password was already emailed, and `error.failed` names the rules the password breaks.
- **Where users sign in.** The sign-in options carry `signIn` (the app's "Users sign in" setting, its main address, sign-in path and return path, where signed-out users go and where they land after signing out); `signInPlaceOf`, `signsInOnHostedPage`, `signedOutTarget` and `hostedPageRedirect` read it, so switching the setting needs no code change.
- **Password rules for a checklist.** `PasswordRules` (now exported) has `blockCommon` and `blockAppName`; a refused new password (`password_rules`) names its rules in `error.failed`.
- **Clearer refusals.** `needsUserVerification(error)` for a passkey or key without a PIN, fingerprint or face check (`passkey_needs_verification`); `socialRefusal(error)` for Microsoft's "who can sign in" (`microsoft_account_not_allowed`, reason `personal`, `work` or `directory`) and a provider error with a known cause (`error.reason`, also read from the social return).
- **Create an account in one click, and linking.** After a social sign-in with no account, `error.reason` names the provider used. A provider whose address Bridge emailed (Facebook, Microsoft outside the app's directory) is linked to the account once the person signs in the way they already do on this device: the done step says `linked`.
- **Passkeys.** `passkeys.rename(id, name)`; the list carries the provider's name and icon (`authenticator`), `credentialId`, `rpId` and `userHandle`; the browser is told through the Signal API (where it has it) which passkeys are still the person's after the list and a removal, and that one Bridge does not know is gone. The test issuer and `fakeWebAuthn` do the same (`signIn` option, `linkedProviders`, `signals`).
- **Signing out keeps people in the app, or where you choose: `logout()`.** `bridge.logout()` signs out here, in every tab and at Bridge (a copied token stops working), then goes where the app's settings on Bridge say, read from the sign-in options' `signOut` with nothing configured in the app: the sign-out address the app lists, or Bridge's sign-in page for an app whose users sign in there, else the app's own sign-in page (`signedOutPage`, `/auth/login` by default). `logout({ redirectTo })` goes to another page, only a path on this page's origin or an address on one of the app's browser origins as Bridge lists them (`signOut.origins`, wildcards matched as Bridge matches them): any other address is refused and the default is used. When the options cannot be read within 3 seconds, the sign-out still happens and goes to `signedOutPage`. `appOrigins` is no longer needed and is read for one more release. `logout({ silent: true })` signs out without leaving the page, so the app shows its own signed-out view. `signed-out` is heard in every case. `navigate` lets a framework plugin use its router, and `ownDestination()` is the check the plugins share.
- **The screen's language goes with every email request.** `createBridge({ language: 'da' })` (or a function that gives it) sends the language tag with sign-up (a social sign-up too), sign-in link, password recovery, passkey setup link and confirm-it-is-you requests; a new User keeps it as their own language, so Bridge writes the email in the language of the screen. A value that is not a language tag is left out.
- **The terms line.** `signIn.options()` lists `signUpNotice: { terms, privacy }` when the app shows "By continuing you accept [app]'s Terms of Service and Privacy Policy" where an account can be made.
- **Email links can be looked at without being used.** `links.preview(token)` answers `open` (with the page the link opens), `used` or `expired`, and spends nothing, so a page can show one button and a mail scanner that opens the link first spoils nothing. The testing issuer answers it too.

### Changed

- A refusal for a suspended person (`access_denied`, `user_suspended`) is now the kind `suspended`, not `forbidden`; its `code` is still `user_suspended`. Renewing a suspended person's session ends it (`access-removed`), as before.
- `createBridgeServer`'s `strictLagMs` (writes and sensitive actions) defaults to 90 seconds, as Bridge's own Access Layer; reads stay at 5 minutes.

## [1.0.0-alpha.16] - Unreleased

### Added

- **Billing return page.** `billingReturn` is the page a payer returns to after checkout: the plugin sends its own subscription page. Choosing the plan the workspace holds while a downgrade waits (`keepPlan`) drops the downgrade. A checkout that cannot start because of the app's setup is named in the error.
- **Social sign-in.** `social.start(provider, { intent, returnPage, … })` answers the provider's address (Google, LinkedIn, Facebook, GitHub, Microsoft: the app's sign-in options list the ones it offers in `social`); the provider's answer comes back to the page as `#bridge=social&…`, read with `takeSocialReturn()` and finished with `social.finish(answer)` in the browser that started. `intent: 'sign-up'` makes an account for an address that has none.
- **The text-message second step.** A workspace that requires it answers a sign-in step `next: 'second_step'` (`verify(code)`, `resend()`, `reset(backupCode)`) or `next: 'second_step_setup'` (`setUp(phone)`); after setup the done step carries `backupCode`, once. The test issuer offers both (`social`, `mfa` workspaces, `socialReturn`, `lastText`).
- **A social sign-up with an address the provider did not confirm (Facebook).** `social.finish` answers the step `{ done: false, next: 'verify_email', email }`: Bridge emailed its own link, as after a password sign-up, and `signUp.finish(token)` (the verify-email page) finishes it in this browser. An address that already has an account gets the same answer (Bridge emails it that the account exists, as for a password sign-up); Facebook never links to it.

### Changed

- A passkey autofill wait that the browser cannot run (headless Chromium, a browser with no passkey provider) now fails with `cancelled`, not `not-supported`: it is passive, so a page that treats `cancelled` as quiet shows no error on load. Without it, the sign-in form showed "Invalid email or password." as soon as it loaded. A passkey dialog the person opens still says what went wrong.
- The wrong-device message for a sign-up link now says the link works only in the browser where the sign-up was started (12 languages).
- `SignInStep` has more than one `done: false` step now: tell them apart by `next` (`'workspace'`, `'second_step'`, `'second_step_setup'`) before reading `workspaces` or calling `choose`.

### Fixed

- The test issuer (`@nebulr-group/bridge-auth-core/testing`): after `signedInLongAgo`, confirming it is you within the same second as the sign-in left a page waiting for the link (`recheck.emailOpened`) waiting. The tokens given before keep the sign-in time they carry, and a confirmation now always gives a later one, as Bridge does.

## [1.0.0-alpha.15] - Unreleased

### Added

- **Plan-specific sign-up links.** `signUp.start({ plan })` names the plan the new workspace starts on, by its key. Bridge applies it when the app offers that plan, and otherwise ignores it: the app's plan at sign-up applies. With `currency` and `interval` (both) it picks which of the plan's prices.
- **Opening Bridge's hosted page on its sign-up form.** `hosted.start({ page: 'sign-up', plan, currency, interval })`.
- **Sign-ins Bridge's hosted page asks the app to start.** `initiatedSignIn(location, issuer)` recognises the address the page sends a person to when they open it directly: the app's default sign-in return with `iss` naming the app's issuer (OpenID Connect third-party-initiated login). The app starts its own sign-in there, so it still only finishes sign-ins it started.

## [1.0.0-alpha.14] - Unreleased

### Added

- **Flags found in code show in the dashboard.** On the server, when your code reads a flag (`flags.forRequest(...)`, or the results `check` hands back) that The Bridge gave no result for, the SDK reports its key, with the type of the fallback you passed, to `POST /discoveries` on the flags endpoint, with the app key: once per key per process, in the background. The Bridge makes each key it does not have as a flag that is switched off, marked as found in code, until someone sets it up; a flag it has is left as it is. Without `appKey` nothing is reported. The app key needs the privilege `flags.discoveries:write` (give it to the key when you make it); a key without it is refused and nothing is made. A failed report is dropped and changes nothing your code sees. Needs a Bridge server that serves the route; until then the report fails quietly. `FlagSet` takes an optional second argument, called with each key read that has no result.
- **Flags for a caller who is not signed in: `flags.forVisitor(hints?)`.** For a public route on your server: the results Bridge gives a visitor, which are the flags you marked public and no others. It sends no credential, so the app key never speaks for a stranger. An answer is kept for `visitorFlagsTtlMs` per set of hints (10 seconds by default). A refusal or an unreachable Bridge gives an empty set, so every flag gives its fallback.
- **Usage that survives a crash or a restart (`usageStore`).** `createBridgeServer` takes a store for the usage reports that wait to be sent. `fileUsageQueue({ dir })` (`/server/node`) keeps them in a journal on disk, as 0.8 did; any object with `load`, `add` and `remove` can be a store. When the server starts, what waited is sent first with the ids it was counted with, so a report sent just before the crash and sent again counts once (The Bridge counts each id once for 35 days). A report older than `maxQueuedAgeMs` (30 days by default, at most 34) is dropped and logged instead of sent, a gauge keeps only its newest level, and a store that fails is logged without stopping the count. Without a store the queue is in memory, as before.
- **A management client for your server: `createBridgeManagement` (`/server`).** What 0.8's `BridgeManagement` did, on Bridge's new API with your app key: workspaces (also as `tenants`), users, invites, roles and privileges, flags and their segments, plans, events, and the `setupPayments` and `setupCommunication` workflows, with 0.8's method names where the new API allows. `request()` makes any other call on the API. A flag change reads the current revision first, or takes the one you saw (`ifMatch`). `flags.toggle(key, true)` keeps a flag's rule. Plan prices are in minor units. `app` (the app's own record), `branding` (how the sign-in page looks) and `onboarding` (how far setup has come) need the key to hold the privilege the dashboard asks for the same action (`apps.settings:manage`, `accounts.members:read`). `branding` has `getCss`, `updateCss` and `deleteCss`, as in 0.8, on the branding's `css` field. **Different from 0.8:** there is no `tokens`: keys cannot be made, listed or revoked with a key, only by people in the dashboard or CLI. It runs on a server only.

### Fixed

- **A live notice the SDK cannot read now counts as "something changed".** It was dropped; now listeners hear `bridge.live.many_changed`, so screens, flags, quotas and the billing gate fetch again, and the next notice is delivered as usual. The fake issuer (`/testing`) has `sendUnreadable(channel, event)`.

## [1.0.0-alpha.13] - Unreleased

### Added

- **Choosing the password at the email link.** `signUp.finish(token, password?)`: a sign-up started with no password on an app that takes passwords fails with the code `password_required` (and the link stays usable) until it is finished with the password the person chooses.
- **Sign-up attribution.** `signUp.start({ …, attribution })` sends where the visit came from (`{ first, last?, marketingConsent }`: campaign tags as strings, and the visitor's marketing consent) with the sign-up. Bridge keeps it until the address is proved and attaches it to the new account.
- **Flags for callers with an API key.** On the server, `flags.forRequest(request)` now works for a request that carries an `x-api-key` and no bearer token: it sends the key to Bridge, which evaluates the flags for that key. Rules on the key's privileges (`bridge:privileges`) apply; rules on a role, user or email never match a key. The SDK never reads or checks the key itself. Before, such a request always got an empty set, so every flag gave its fallback.
- `flags.forRequest(request, hints, { workspace })` names the workspace whose plan an app key's results use (sent as `Bridge-Workspace`). It is sent only with a key and only when you pass it; a workspace that is not your app's is refused by Bridge, and the set comes back empty.

### Unchanged

- A request with a bearer token sends only the token, even when it also carries a key. A request with neither still gets an empty set and Bridge is not asked.

## [1.0.0-alpha.12] - Unreleased

### Added

- **The payment-retry states of 0.9.** While a payment is overdue, the gate read (`GET /payer/gate`, and `GET /payer`) carries the payment provider's retry schedule as `retry` (`attempts`, `nextAt`, `final`). `deriveNoticeState` maps it back to the 0.9 states: `dunning_active` ("payment retrying", a warning) while a retry is still to come, `dunning_final_retry` (critical) for the last one, and `past_due` when none is left or none is known; an unpaid trial stays `past_due_trial`. A `payment-due` notice from `billingNotice` carries it as `retry`.

### Fixed

- **A locked workspace is read after the lock even while Bridge still refuses the new token.** Bridge refuses tokens issued before a lock for a moment. The session now renews at once, and while the renewed token is still refused it renews again after 1, 2 and 4 seconds, then gives up; before, it renewed once, so the lock read failed and the page never learned it was locked. `BillingGate.refresh` no longer renews on its own. The fake issuer (`/testing`) has `refuseTokensFor(ms)`.

## [1.0.0-alpha.11] - Unreleased

### Added

- **Plan limits and plan features, as in 0.9.** `bridge.quota(metric)` and `bridge.quotas` (a `QuotaStore`: `get`, `getAll`, `subscribe`, `ensureHydrated`, `read`, `refresh`) give the same snapshot the 0.9 plugins read (`used`, `limit`, `remaining`, `percent_used`, `policy`, `kind`, `source`, `warningLevel`, and a metered limit's price and overage), read from `GET /usage/quota/:metric`. They are read again on the workspace's `billing.quota_updated` and `billing.access_changed` notices, which carry no numbers. `bridge.entitlements.can(key)`, `all()` and `subscribe()` are the flags `bridge:billing.entitlement.<key>`; the plan is never read.
- **On the server:** `usage.set(actor, metric, level)` (a gauge), `usage.hold(actor, metric, { decision, quantity })` for strict limits (the hold has `confirm()` and `giveBack()`), and `usage.quota(actor, metric)`. A limit that is reached is a `plan-required` error with `code: 'limit-reached'` and `error.quota` (`metric`, `limit`, `used`); `quotaExceededBody(error)` is the 402 `QUOTA_EXCEEDED` body the 0.9 plugins answered with. `entitlementFlag(key)` names a plan feature's flag.

### Changed

- A `billing.quota_updated` notice no longer fetches flags again; other `billing.*` notices still do.
- **A person's write is refused when their workspace is not active or is locked for payment.** On the server, `check` and `verify` take the request's method (from the request, or `{ method }`). For a write by a signed-in person: a standing other than `active` refuses with 403 (`workspace-not-active`), a `bridge-workspace-paid` result of false refuses with 402 (`billing-locked`), and a missing result or flag results that cannot be fetched refuse with 503. Reads are never refused for this, and keys are unchanged. `check` hands back the flag results it read as `flags`, so a gate on the same request need not ask again. Needs a Bridge server that answers `bridge-workspace-active` and `bridge-workspace-paid`; until it does, a person's writes are refused with 503.

## [1.0.0-alpha.10] - Unreleased

### Fixed

- **A plan change reaches an open page.** After a `billing.*` notice the client fetches flag results again, and while the answer is still the one it holds (Bridge's copy of the plan follows the notice by a moment) it asks again after 1, 2 and 4 seconds, stopping once the answer changes. Before, a single fetch could see the old plan and nothing asked again.
- **A token Bridge refuses after a change is renewed.** Bridge refuses tokens issued before a workspace's plan or a person's role changed. Flags now renews the session once on a 401 and asks again, where it used to keep the old results silently. Live renews it, at most once a minute, when listing or joining the person's channels is refused, and joins again; before, the workspace's and account's channels stayed unjoined until the token expired. The fake issuer (`/testing`) has `refuseTokensSoFar()`.

## [1.0.0-alpha.9] - Unreleased

### Added

- **Confirming it is you**: an action that wants a recent sign-in fails with `reauthenticate`; instead of signing the person out, `recheck` lets them confirm it is them in the session they are in. `recheck.methods()` lists the ways the app offers (`password`, `passkeys`, `magicLink`); `recheck.password(password)`, `recheck.passkey()` (only the person's own passkeys are offered) and `recheck.email()` (a link to their own address, which opens on this device's sign-in link page and renews the session; `recheck.emailOpened()` resolves in the waiting tab) each renew the session, whose next token carries the new sign-in time. `recheck.guard(action, confirm)` runs an action, asks once on `reauthenticate`, and runs it again. `needsRecheck(error)` tells the refusal apart. A sign-in link opened for a confirmation finishes as `{ done: true, rechecked: true }` and makes no new session. Nothing on the client remembers that the person was checked: the token's `auth_time` is the only proof. The fake issuer (`/testing`) takes `recheck: { routes, maxAgeSeconds }` and `signedInLongAgo()`. Needs a Bridge server that offers the `recheck` endpoint.

## [1.0.0-alpha.8] - Unreleased

### Added

- **Sign-in protection's answers**: a sign-in refused because the account or the network address is paused is a `rate-limited` error with `code: 'too_many_attempts'` and `retryAfterSeconds`; a locked account is `code: 'account_locked'`. `waitMinutes(error)` gives the whole minutes to wait, and the catalogue has `login.error.tooManyAttempts` ("Too many attempts. Try again in {minutes} minutes."), its singular `login.error.tooManyAttemptsOneMinute` ("... in 1 minute.") for a wait of 1 minute, and `login.error.accountLocked` in every language. Bridge answers both the same whether or not the email has an account.

## [1.0.0-alpha.7] - Unreleased

### Changed

- **A sign-in link sent on a sign-in request is bound to the browser that asked for it**, as a sign-up link is. `magicLink.start` keeps a verifier in `signUpStorage` and sends its challenge with the request; `magicLink.finish` opens the link only in a tab of that browser, and fails with `wrong-device` anywhere else (a mail scanner that opens links, or a person who never asked), leaving the link and the request unused. The code is still the requesting app's. A link that lands on the app's own page opens there with the app's verifier for its hosted sign-in. Needs a Bridge server that accepts the challenge on a request.

## [1.0.0-alpha.6] - Unreleased

### Added

- **Hosted mode**: `hosted.start({ redirectUri, linkAddress? })` starts a sign-in on the page Bridge hosts for the app (the authorization code flow with PKCE, the request held by Bridge) and answers the page's address; `hosted.finish(location)` checks `iss` and `state` on the return and trades the code with the verifier and the same `redirect_uri`. `hosted.offered()` says whether the app registered the page. `isHostedReturn(location)` tells a return apart.
- **Signing in for another app's sign-in request**: `request.use(id)` makes every sign-in step (password, sign-in link, passkey, sign-up) send the request instead of the page's own challenge. A finished step is then `{ done: true, handoff }`, the app's return with `code`, `state` and `iss`; no session is made. A sign-in link sent on a request finishes in any tab, with no verifier; a sign-up link still finishes only where the sign-up started.
- **`linkAddress`** in `createBridge`: which of the app's registered email-links addresses sign-up, sign-in link and recovery emails link to, for an app with several sign-in pages.
- **`IssuerMetadata.signInPage`**: the hosted page's address, when the app registered it. The fake issuer in `/testing` serves sign-in requests and lists the page when given `returns`.

### Changed

- **A code made for a registered return is traded with that `redirect_uri`** (`hosted.finish`).

## [1.0.0-alpha.5] - Unreleased

### Added

- **Passkeys**: `passkeys.signIn({ email?, workspace?, autofill? })` signs in with a passkey (a discoverable one, or only that address's; `autofill` waits for a pick from an input's autofill list); `passkeys.add(name?)`, `passkeys.list()` and `passkeys.remove(id)` for the signed-in person; `passkeys.setupLink.request(email)` and `passkeys.setupLink.finish(token, name?)` make one from an emailed link on the device that asked, and sign in. `passkeys.supported()`, `passkeys.autofillSupported()` and `passkeys.cancel()` for the page.
- **The browser's side** runs on `@simplewebauthn/browser` (13.3.0), imported only when a passkey is used. `createBridge({ webauthn })` replaces it; `fakeWebAuthn()` in `/testing` stands in for the dialog, and the fake issuer serves passkeys when `methods` lists `'passkeys'`.
- **New error kinds**: `cancelled` (the dialog was closed or timed out) and `not-supported`. A passkey that could not be verified, or that the app does not know, is `wrong-credentials` (codes `passkey_refused`, `unknown_passkey`); a passkey request that expired is `flow-expired`.
- **`readEmailLink` and `takeEmailLink` read `#bridge=passkey-setup&token=…`.** Its verifier waits in `signUpStorage` as long as the link works (24 hours), and is removed once used or found expired.

## [1.0.0-alpha.4] - Unreleased

### Added

- **Sign-in links (magic links)**: `magicLink.start(email)` asks for a link that signs in, and `magicLink.finish(token)` signs in from it, on the device that asked. Each link works once, for 15 minutes; on another device `finish` fails with `wrong-device`, and used again with `link-invalid`. The answer to `start` is the same whether or not the address has an account. The verifier waits in `signUpStorage`, at most as long as the link works, and is removed once used or found expired.
- **`readEmailLink` and `takeEmailLink` read `#bridge=magic-link&token=…`.**
- **`signUp.start` and `invites.signUp` take no password** when the app offers only sign-in links: `password` is optional and is sent only when given.
- **`SignInOptions.password` carries the app's password rules** (`minLength`, `maxLength`, `requireUpper`, `requireLower`, `requireDigit`, `requireSymbol`, `blockEmail`), and is absent when the app offers no passwords.

## [1.0.0-alpha.3] - Unreleased

### Added

- **`signUpStorage`** in `createBridge`: where a sign-up's PKCE verifier waits for its email link. The link usually opens in a new tab, so a page that keeps its session in memory (`storage: memoryStorage()`) passes storage every tab shares, such as `localStorageAdapter()`. Then the link finishes the sign-up in a new tab of the same browser, even after the tab that started it is closed, and still answers `wrong-device` on another device. It defaults to `storage`, as before.

### Changed

- **The sign-up verifier is removed as soon as Bridge takes it**, and when it is found past its link's 15 minutes, instead of lingering until the next sign-up.

## [1.0.0-alpha.2] - Unreleased

### Added

- **Invites at sign-in.** `invites.preview(token)` shows an invite before anyone signs in: `open` with the workspace's name and logo and whether the address has an account, or only `revoked`, `used` or `expired`. `invites.signUp({ token, password, … })` signs a new person up from the invite and in, in the inviting workspace, with no second email. `invites.accept(token)` accepts as the signed-in person and moves the session into the workspace they joined. The token always travels in a request body.
- **`takeEmailLink(kind?)`** reads a Bridge email link (`#bridge=…&token=…`) from the page's address and clears it from the address bar and the history. Other fragments are left alone.
- **Invite refusals have their own codes.** A link that no longer works is `link-invalid` with `code` `invite_revoked`, `invite_used` or `invite_expired`; another address is `forbidden` (`invite_for_another_address`); a member already, or a sign-up for an address with an account, is `conflict` (`already_member`, `account_exists`).
- **The fake issuer** in `./testing` serves invites: `invite(email, workspace, role?)`, `invites()`, `expireInvites(email)`, and `lastLink(email, 'invite')`. Its invites last 30 days, and sending one again replaces its token.

### Changed

- **`signIn.start` and `signUp.start` no longer take `invite`.** A sign-up from an invite is `invites.signUp`, and a person with an account signs in, then calls `invites.accept`.
- **The invite endpoints are the issuer's** `invites` and `invite_preview`. `invites.preview` is a POST with the token in the body.

## [1.0.0-alpha.1] - Unreleased

### Changed

- **Hand-off returns `iss`.** `handoffReturnUrl(request, code, issuer)` now takes the issuer the page signed in with and adds it to the callback as `iss` (RFC 9207), so a program can check which issuer answered.
- **Hand-off returns only to `/callback`.** `isLoopbackRedirect` and `readHandoffRequest` accept `http://127.0.0.1:<port>/callback` and `http://[::1]:<port>/callback` only, so a crafted link cannot send a code to another service on the same port. A request that gives a parameter twice is refused. `HANDOFF_CALLBACK_PATH` names the path.

## [1.0.0-alpha.0] - Unreleased

The 1.0 line, for the new version of The Bridge. Published on the `alpha` tag; `latest` stays on 0.x. It does not keep the 0.x API: apps on 0.x keep working on 0.x.

### Changed

- **One setting: the issuer.** `createBridge({ issuer })` replaces `appId`, `apiBaseUrl` and `hostedUrl`. Every endpoint is read from the issuer's metadata, at version 2 of The Bridge's API, and every call is pinned to it.
- **Sign-in on your own pages, as steps.** `signIn.start` answers "done" or the next step (today, which workspace). Sign-up finishes from its email link on the same device, with PKCE. Forgot and set password, sign-out and switching workspace are on the client.
- **Sessions across tabs.** The access token stays in memory; the refresh token is replaced on every use, and tabs take turns refreshing, so two tabs never spend the same one. A failed refresh says whether the session ended or The Bridge could not be reached.
- **Flag results only.** Flags are The Bridge's results over OFREP, revalidated with an ETag. No rules reach the browser, and nothing reads a role, a privilege or the plan.
- **Billing, team and live updates** use the new endpoints: the payer, checkout and the portal; members, invites and roles over REST; Live channels named by The Bridge, with history to fill gaps.
- **One error type.** `BridgeError` with a `kind`, for both problem details and OAuth errors.
- **`./server`** checks tokens against every lane of the app's revocation list, reads flag results for the caller, and counts usage ("count this").
- **`./testing`** has a fake issuer for your own tests.
- **Safe by default.** Addresses must be https (http only on localhost) and redirects are never followed. `bridge.fetch` sends the token only to the page's origin, The Bridge's endpoints and `tokenOrigins`. The server entry cannot be bundled for a browser. A client or server that could not reach the issuer at start keeps trying, and never needs a restart.

### Removed

- Hosted-page sign-in, the 0.x `BridgeAuth` class, browser usage reporting, the in-browser flag engine, the GraphQL team service, `BridgeManagement` and `./backend`. Magic links, passkeys, two-step codes and company sign-in return as sign-in steps when The Bridge offers them.

### Added

- **One checker for every token and key.** `createCredentialVerifier`, from the new `@nebulr-group/bridge-auth-core/verifier` entry, checks a person's access token, a background job's token, an API key or a short-lived token issued for a key, and returns one `Actor`: who is calling, for which app, in which workspace, with which privileges. A refused credential comes back with the reason, such as `expired`, `wrong_audience` or `unknown_app`. Tokens are checked by signature against your app's keys, with the algorithm pinned; keys are checked with The Bridge.
- **Access tokens only.** A token must be typed `at+jwt` and name the `audience` you configure; there is no default audience. ID tokens and other plain JWTs are refused.
- **Keys fetched once.** `createKeySet` holds your app's published keys, fetches them again only for a key id it does not hold or once they are 10 minutes old, never more often than every 30 seconds, and can be shared between checkers.
- **Runs at the edge.** The verifier entry uses only `fetch` and Web Crypto, so it loads in Next.js middleware and other edge runtimes as well as on Node and in the browser.
- **Who is calling comes only from the credential.** `verifyRequest` reads only the `Authorization: Bearer` and `x-api-key` headers. Other headers, the query string and the body never change who the caller is.
- **No silent revocation opt-out.** The verifier's `revocationCheck` option is required: pass a revocation check, or `'none'` to rely on tokens expiring.

## [0.8.0] - 2026-09-30

### Added

- **Limits on things that exist.** A plan limit can now be a gauge: `bridge.usage.set(metric, value)` tells Bridge how many of something currently exist, such as tickets or projects, and the number never resets with the billing period. Deleting one frees room again. Counters that add up each period, such as API calls, work exactly as before.
- **Seat limits counted from membership.** A quota snapshot now says when Bridge counts a limit from the workspace's members, so a seat limit your app names always shows the real member count, pending invites included, however people are added or removed.
- **A feature flag that is off says why.** Flag evaluation now returns the reason next to the value: not on the workspace's plan, not allowed for this person's role or privileges, or switched off. Your app can offer an upgrade for the first, point to an admin for the second and simply hide the feature for the third. When a rule has several conditions, the one that failed is reported.
- **Plans list the features they include.** A plan's list of included features feeds flag rules, so a rule can say "the plan includes this feature" without naming plans, and changing what a plan sells needs no change to the rule.
- **The same flag rules on the backend.** `claimsToAttributes` and `flattenBillingSnapshot` are exported, so a backend can evaluate rules about role, privileges, plan and plan features exactly as the browser does.
- **`UsageReporter` exported.** It can now be imported by name from the package root.

### Fixed

- **Role changes during a reconnect.** A role or permission change made while the app was reconnecting could be lost, leaving the person on their old role until they reloaded. Every connection now catches up, so the change always arrives live.
- **Billing status right after checkout.** Returning from a Stripe checkout often showed "Subscription unavailable" until a reload. Billing and quota reads now renew an out-of-date sign-in and retry, so the new plan shows straight away.
- **Privilege rules match whole names.** A rule on a privilege such as `REPORTS_VIEW` no longer also matches a longer one such as `REPORTS_VIEW_ALL`.

## [0.7.3] - 2026-09-26

### Fixed

- **Live updates and browser usage reporting in React, Next.js and Angular apps.** Live updates now connect, so plans, entitlements and usage counters refresh without a page reload, and usage reported from the browser is recorded. Previously the browser rejected these calls, so live updates never connected and browser-side usage reports were lost.
