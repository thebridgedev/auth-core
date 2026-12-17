# Changelog

## [0.8.1] - Unreleased

### Changed

- **Team management works on Bridge 2027.** The new Bridge has no GraphQL. When the signed-in person comes from Bridge 2027, the team panel's calls (members, roles, profile, workspace, adding and removing people, password links) use Bridge's REST API instead. On today's Bridge nothing changes until the switch-over. No app code or setting changes: apps only need this version before the old Bridge is switched off.
- On Bridge 2027, adding people sends each one an invite. They appear in the list as not yet onboarded and join when they accept; removing one of them cancels the invite, and their role can be changed once they have joined. The team panel's workspace answer has no plan there (it is null): read the plan from billing as before.
- **Signed-in people from Bridge 2027 are accepted** (TBP-918). Bridge 2027 gives each app its own token issuer and keys. The server check (`JwksService`, used by bridge-nestjs, bridge-express and bridge-nextjs) and the browser's profile check now read them from the app's discovery document at `<apiBaseUrl>/identity-access/apps/<appId>/.well-known/openid-configuration`. They still check the issuer, the audience, the key, the algorithm (PS256) and the app on every token. Today's tokens are checked exactly as before, so this version works before and after the switch-over. No setting changes.
- On Bridge 2027 tokens, `sub` is the workspace member, as today, and the person's user id is in `uid`. `tenant_id` repeats `tid`. Email and plan are not in Bridge 2027's access token: read them from the profile and from billing.
- **Bridge 2027 keys** (`bk.…`) are checked at the app's own introspection endpoint. A key of another app is refused without a call.
- **Sign-in steps tied to this browser.** Hosted sign-in, sign-in links and passkey setup links now send a PKCE challenge, and the step that finishes them sends the matching verifier. Bridge 2027 refuses these steps without it; today's Bridge ignores the extra fields. Switching workspace also sends the refresh token, which Bridge 2027 switches on.
- **Flag answers for plan rules come from Bridge 2027.** Bridge 2027's tokens carry no plan: Bridge works it out. `getServerFeatureFlags()` returns the answers of the signed-in read that `loadFeatureFlags()` / `isFeatureEnabled()` already make, for the person and workspace they were read for, and `flags:loaded` fires after each read. Null on today's Bridge, so framework SDKs keep evaluating there as before.
- **No flag telemetry from a browser on Bridge 2027.** Bridge 2027 takes today's flag telemetry only with the app's key and keeps none of it, so a browser, which has only the app id, sends none there. Today's Bridge, and a server with its key, send as before.
- **Live updates connect the way Bridge 2027 asks.** The live connection opens as anonymous and the person's token goes only in each channel subscription. Bridge 2027 refuses a token in the connection header; channel names stay as today (`/app/<app>`, `/workspace/<workspace>`, `/user/<user>`).
- **Bridge 2027's email links work on the app's home page.** Bridge 2027 emails every link as `<the app's main address>#bridge=<step>&token=…`. The link the page opens with is kept as this package loads, so the sign-in form still finds it after the app's own redirects drop it from the address. `takeEmailLinkToken('reset-password')` reads a password-reset link and `takeMagicLinkToken()` a sign-in link; each is read once. `takeEmailLinkToken('verify-email')` reads a sign-up link and `takeEmailLinkToken('invite')` an invite link. Apps set nothing.
- **Sign-up and invites finish in the app on Bridge 2027.** Sign-up sends a PKCE challenge, and `finishSignUp(token, password)` finishes it from the email link on the same device. `previewInvite(token)` names the workspace and says whether the invitee already has an account; `acceptInvite(token, { password, firstName, lastName })` creates the account and signs the new person in, and `acceptInvite(token)` lets someone already signed in join and switches to that workspace. Texts for these steps in all 12 languages.
- **Several workspaces on Bridge 2027.** Bridge 2027's tokens have no `multi_tenant` claim, so `getProfile()` reads the workspace list once per token and sets `multiTenantAccess` when there is more than one.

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
