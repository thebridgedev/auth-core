# Hints that reach route rules

A flag's rule can read a **hint**: a fact your app knows that The Bridge does not, such as "this workspace is in the beta". This guide shows where hints go so that a route protected by such a flag is decided with them.

The example: a beta dashboard. The flag `dashboard-preview` has the rule `betaEnrolled eq true`, and your own database knows which workspaces are in the beta.

## Three places, three jobs

| Where | Give it | Read by |
|---|---|---|
| The server's hints function (your framework package: `bridgeHandle({ hints })`, `bridgeMiddleware({ hints })`, or `bridge.flags.forRequest(request, hints)` here) | facts the server looks up | server route rules and endpoint checks |
| The browser's hints, `createBridge({ hints })` (your framework package's bootstrap `hints`) | facts the page may know | route guards in the browser (`bridge.flags.forRoutes()`: the results route rules read: app hints only) |
| `bridge.flags.setHints(hints)` | things that change on a page (a tab, a filter) | the page's own flag reads, never a route rule |

## On the server

```ts
import { createBridgeServer } from '@nebulr-group/bridge-auth-core/server';

const bridge = createBridgeServer({ issuer, appKey });
// Cache per workspace: this runs for every request that needs a route decision.
const beta = new Map<string, { value: boolean; until: number }>();
async function serverHints(workspaceId: string | null) {
  if (workspaceId === null) return {};
  const kept = beta.get(workspaceId);
  if (kept !== undefined && kept.until > Date.now()) return { betaEnrolled: kept.value };
  const value = await db.isBetaEnrolled(workspaceId);
  beta.set(workspaceId, { value, until: Date.now() + 60_000 });
  return { betaEnrolled: value };
}

// A signed-in route: require throws a BridgeRefusal for no credential (answer it with refusal.response()).
const actor = await bridge.require(request);
const flags = await bridge.flags.forRequest(request, await serverHints(actor.workspaceId));
if (!flags.enabled('dashboard-preview')) return Response.redirect(new URL('/dashboard', request.url));
```

A framework package does this for you: its hints function gets the verified actor (null for a visitor) and its answer decides the route rules before the page loads.

## In the browser

```ts
const bridge = createBridge({
  issuer,
  hints: async ({ workspace }) => ({ betaEnrolled: workspace !== null && (await api.isBetaEnrolled(workspace.id)) }),
});
```

The function is called before the first flag load, so the first load already carries its answer, and again at every workspace switch (`workspace` is `{ id }`, or null for a visitor). The old workspace's hints are dropped the moment the switch happens. If the function throws or takes longer than `hintsTimeoutMs` (2000 by default), flags are read without your hints: a flag whose rule needs one stays off, and the route stays closed. A `[bridge]` warning says so once per session.

## Rules that always hold

- **Who the person is always comes from the token**, never from a hint. So does the workspace.
- **Keys starting with `bridge:` are The Bridge's own facts** (a plan feature, for instance). They are left out of every hint you give, with one `[bridge]` warning.
- **Browser hints can be changed by the visitor.** A route that protects data is decided on the server, with the server's hints. The browser's decision only chooses what to show.
- **`setHints` never changes a route decision.** It is a layer over the app's hints for the page's own reads; each call replaces that layer.
