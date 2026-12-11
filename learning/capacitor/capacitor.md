# A Capacitor or Ionic phone app

Your web app runs on iPhone and Android in a web view (Capacitor, Ionic). The person signs in on Bridge's sign-in page in the phone's own browser, which has every method your app offers (Google and company sign-in included, which refuse a web view), and comes back to your app through its own address, such as `swudemo://auth/callback`. The app keeps the session in the phone's secure storage, renews it, and signs out. It is the same `@nebulr-group/bridge-auth-core` 1.0 your web app uses; nothing else to install from Bridge.

## Before you start

- Your app's **issuer**, from its page in the dashboard: `https://<bridge>/identity-access/apps/<app id>`.
- A **scheme** for your app, such as `swudemo`, and its return address, such as `swudemo://auth/callback`.
- Capacitor 6 or later, and three plugins:

```sh
npm install @nebulr-group/bridge-auth-core @capacitor/browser @capacitor/app @aparajita/capacitor-secure-storage
npx cap sync
```

## 1. Tell Bridge about the app

In the dashboard, Authentication › Your app:

1. Add the address the web view runs at to the addresses: `capacitor://localhost` on iPhone (`ionic://localhost` for an Ionic app that sets that scheme). Only `<scheme>://localhost` is taken; no port, path or other host.
   On Android, Capacitor runs at `https://localhost`, which is accepted as it is; add it the same way.
2. Under Advanced, add the full return URL `swudemo://auth/callback`.

Without step 1 the app's calls are refused with "origin not allowed". A native app (Swift, Flutter) needs no address here: its calls carry no origin.

## 2. Open the app from its return address

iPhone, `ios/App/App/Info.plist`:

```xml
<key>CFBundleURLTypes</key>
<array>
  <dict>
    <key>CFBundleURLSchemes</key>
    <array><string>swudemo</string></array>
  </dict>
</array>
```

Android, `android/app/src/main/AndroidManifest.xml`, inside the main activity:

```xml
<intent-filter>
  <action android:name="android.intent.action.VIEW" />
  <category android:name="android.intent.category.DEFAULT" />
  <category android:name="android.intent.category.BROWSABLE" />
  <data android:scheme="swudemo" />
</intent-filter>
```

## 3. Keep the session in secure storage

The client keeps the refresh token and the ID token in the storage you give it (the access token lives in memory only). In a phone app that is the Keychain (iPhone) or the Keystore (Android):

```ts
import { createBridge, type BridgeStorage } from '@nebulr-group/bridge-auth-core';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';

const secureStorage: BridgeStorage = {
  get: (key) => SecureStorage.getItem(key),
  set: (key, value) => SecureStorage.setItem(key, value),
  remove: (key) => SecureStorage.removeItem(key),
};

export const bridge = createBridge({ issuer: import.meta.env.VITE_BRIDGE_ISSUER, storage: secureStorage });
```

On start, the client restores the stored session and renews it with the refresh token. When Bridge cannot be reached (flight mode), it stays signed in on what is stored and tries again; once the phone is back online it renews quietly. Only a session that has ended at Bridge signs the person out.

## 4. Sign in on Bridge's page in the phone's browser

```ts
import { Browser } from '@capacitor/browser';
import { App } from '@capacitor/app';
import { isHostedReturn } from '@nebulr-group/bridge-auth-core';

const RETURN = 'swudemo://auth/callback';

export async function signIn(): Promise<void> {
  // A sign-in request with a PKCE pair and a state kept on the phone; the page's address to open.
  await Browser.open({ url: await bridge.hosted.start({ redirectUri: RETURN }) });
}

// The page sends the browser to swudemo://auth/callback?code=…&state=…&iss=…; the phone opens the app with it.
App.addListener('appUrlOpen', async ({ url }) => {
  if (!url.startsWith(RETURN) || !isHostedReturn(url)) return;
  await Browser.close().catch(() => undefined); // Android closes it by itself
  await bridge.hosted.finish(url); // checks iss and state, trades the code with the verifier
});
```

`hosted.finish` refuses a return the app did not start, another issuer's, or one already used. A person who closes the browser without signing in never comes back: the app stays signed out (show the Sign in button again on `Browser`'s `browserFinished` event).

## 5. Follow the signed-in state, read flags, sign out

```ts
bridge.session.subscribe((state) => {
  if (state.status === 'signed-in') show(state.user.email, state.workspace?.id); // the workspace's name: bridge.workspaces
  else showSignedOut();
});

await bridge.ready;
const newDeckView = bridge.flags.enabled('new-deck-view');

// Your own API: bridge.fetch adds the access token and renews it when needed.
const decks = await bridge.fetch('https://api.example.com/decks');

export async function signOut(): Promise<void> {
  await bridge.signOut(); // ends the session at Bridge and clears the secure storage
}
```

Use `bridge.signOut()` rather than `bridge.logout()`: there is no page to navigate to in a phone app.

## What it does not cover

- **Signing in inside the web view.** Google and company sign-in refuse embedded web views, and the session would not be the phone browser's. Always use the phone's browser.
- **Passkeys in the web view.** A passkey belongs to a web domain; the web view's address has none, so Bridge refuses passkey ceremonies there. People use passkeys on Bridge's page in the phone's browser.
- **Native apps.** Swift and Flutter apps call Bridge directly, with no origin, and sign in the same way through the system browser; see their own packages.

## Check it

1. Before step 1, tap Sign in: the app's call is refused with "origin not allowed".
2. With the address added, tap Sign in, sign in on Bridge's page, and the app shows the person's email and workspace.
3. Quit the app and open it again: still signed in. In flight mode it opens with the saved session; back online it renews.
4. Sign out: the session is gone from the person's sessions.
