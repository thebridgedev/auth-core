import { KEY_KINDS, type Actor } from './actor.js';
import type { RevocationVerdict } from './revocation.js';

/**
 * The revocation list's entry format, version 1, and how an entry is matched
 * against an Actor.
 *
 * The list is one per app, split into lanes: one lane per writer. Each lane
 * is numbered on its own, from 1, with no gaps. An entry is a compact JWS
 * (ES256) whose payload is one JSON object:
 *
 * | Field       | Means                                                                 |
 * |-------------|-----------------------------------------------------------------------|
 * | `v`         | The format version: `1`                                               |
 * | `app`       | The app the entry belongs to                                          |
 * | `lane`      | The lane that wrote it                                                |
 * | `seq`       | Its number in the lane: 1, 2, 3 …                                     |
 * | `at`        | When it was written, in milliseconds since the epoch                  |
 * | `kind`      | What it takes away (below)                                            |
 * | `id`        | Which one: a token id, session id, key id, client id, person id, …    |
 * | `workspace` | The workspace it is limited to, where the kind allows one            |
 * | `scope`     | For `billing`: `workspace` or `app`                                   |
 * | `version`   | For `billing`: the workspace's or app's new billing version           |
 * | `before`    | Credentials issued before this time (ms) are refused                  |
 *
 * What each kind takes away:
 *
 * | Kind        | Refuses                                                                   |
 * |-------------|---------------------------------------------------------------------------|
 * | `token`     | The token whose `jti` is `id`                                             |
 * | `session`   | Every token of the sign-in session `id` (`sid`)                           |
 * | `key`       | The key `id`                                                              |
 * | `client`    | Tokens issued to the client `id` (`client_id`) before `before`           |
 * | `person`    | The person's tokens and personal keys issued before `before`, in `workspace` only when it is set |
 * | `workspace` | Every credential bound to workspace `id` issued before `before`          |
 * | `role`      | Tokens carrying role `id` in `workspace`, issued before `before`         |
 * | `billing`   | Credentials of the workspace `id` (scope `workspace`) or of the whole app (scope `app`) issued before `before`, so they are renewed with the new plan |
 * | `ownership` | Nothing by itself: who owns the app `id` changed. It reaches `onEntry` listeners, which drop what they cached about it |
 *
 * A credential that does not say when it was issued is refused by every
 * entry with a `before` that matches it: nothing proves it is newer.
 */

/** The format version this package reads and asks the list for. */
export const REVOCATION_FORMAT_VERSION = 1;

/** The JWS `typ` every entry carries. */
export const REVOCATION_ENTRY_TYPE = 'revocation+jws';

/** The JWS `typ` every lane's checkpoint carries. */
export const REVOCATION_CHECKPOINT_TYPE = 'revocation-checkpoint+jws';

/** The one algorithm entries are signed with. */
/**
 * The JWS `typ` of a combined statement: one signed value for every lane of
 * an app's list, saying how far each lane goes and as of when.
 */
export const REVOCATION_COMBINED_TYPE = 'revocation-combined+jws';

export const REVOCATION_ALGORITHMS: readonly string[] = Object.freeze(['ES256']);

export type RevocationKind =
  | 'token'
  | 'session'
  | 'key'
  | 'client'
  | 'person'
  | 'workspace'
  | 'role'
  | 'billing'
  | 'ownership';

/** One checked entry of the revocation list. */
export interface RevocationEntry {
  readonly v: 1;
  readonly app: string;
  readonly lane: string;
  readonly seq: number;
  readonly at: number;
  readonly kind: RevocationKind;
  readonly id: string | null;
  readonly workspace: string | null;
  readonly scope: 'workspace' | 'app' | null;
  readonly version: number | null;
  readonly before: number | null;
}

const WITHOUT_CUTOFF: ReadonlySet<RevocationKind> = new Set(['token', 'session', 'key']);

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isWholeNumber(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

/**
 * Read an entry's payload. Anything this version does not understand fully
 * is refused (null): an unknown kind, a missing field, a field of the wrong
 * type. A refused entry stops its lane rather than being skipped, so nothing
 * is ever silently ignored.
 */
export function parseRevocationEntry(payload: unknown): RevocationEntry | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (p.v !== REVOCATION_FORMAT_VERSION) return null;
  if (!isText(p.app) || !isText(p.lane)) return null;
  if (!isWholeNumber(p.seq, 1) || !isWholeNumber(p.at, 0)) return null;

  const kind = p.kind as RevocationKind;
  const id = p.id === undefined ? null : p.id;
  const workspace = p.workspace === undefined ? null : p.workspace;
  const before = p.before === undefined ? null : p.before;
  if (id !== null && !isText(id)) return null;
  if (workspace !== null && !isText(workspace)) return null;
  if (before !== null && !isWholeNumber(before, 0)) return null;

  let scope: RevocationEntry['scope'] = null;
  let version: number | null = null;

  switch (kind) {
    case 'token':
    case 'session':
    case 'key':
    case 'client':
    case 'workspace':
    case 'ownership':
      if (id === null || workspace !== null) return null;
      break;
    case 'person':
      if (id === null) return null;
      break;
    case 'role':
      if (id === null || workspace === null) return null;
      break;
    case 'billing':
      if (p.scope !== 'workspace' && p.scope !== 'app') return null;
      scope = p.scope;
      if (!isWholeNumber(p.version, 1)) return null;
      version = p.version;
      if (workspace !== null) return null;
      if (scope === 'workspace' ? id === null : id !== null) return null;
      break;
    default:
      return null;
  }
  if (WITHOUT_CUTOFF.has(kind) ? before !== null : before === null) return null;
  if (kind !== 'billing' && (p.scope !== undefined || p.version !== undefined)) return null;

  return Object.freeze({
    v: 1,
    app: p.app,
    lane: p.lane,
    seq: p.seq,
    at: p.at,
    kind,
    id: id as string | null,
    workspace: workspace as string | null,
    scope,
    version,
    before: before as number | null,
  });
}

/**
 * A lane's checkpoint: what the list says about the lane at one moment,
 * signed with the lane's key like its entries, so a page that was cached,
 * withheld or replayed cannot pass for a fresh one.
 *
 * | Field     | Means                                                                   |
 * |-----------|-------------------------------------------------------------------------|
 * | `v`       | The format version: `1`                                                 |
 * | `app`     | The app                                                                 |
 * | `lane`    | The lane                                                                |
 * | `head`    | The number of the lane's latest entry; 0 before the first               |
 * | `floor`   | The number of the oldest entry the list still keeps; `head + 1` when it keeps none, 1 when it never dropped one |
 * | `floorAt` | In ms: no entry below the floor was written, or cuts off credentials issued, after this time. 0 when the floor is 1 |
 * | `at`      | When the checkpoint was signed, in ms; `head` was the latest entry then |
 */
export interface RevocationCheckpoint {
  readonly v: 1;
  readonly app: string;
  readonly lane: string;
  readonly head: number;
  readonly floor: number;
  readonly floorAt: number;
  readonly at: number;
}

/** Read a checkpoint's payload. Anything this version does not read fully is refused (null). */
export function parseRevocationCheckpoint(payload: unknown): RevocationCheckpoint | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (p.v !== REVOCATION_FORMAT_VERSION) return null;
  if (!isText(p.app) || !isText(p.lane)) return null;
  if (!isWholeNumber(p.head, 0) || !isWholeNumber(p.floor, 1) || !isWholeNumber(p.floorAt, 0)) return null;
  if (!isWholeNumber(p.at, 0)) return null;
  if (p.floor > p.head + 1) return null;
  return Object.freeze({ v: 1, app: p.app, lane: p.lane, head: p.head, floor: p.floor, floorAt: p.floorAt, at: p.at });
}

/** What a combined statement says of one lane. */
export interface RevocationCombinedLane {
  readonly head: number;
  readonly floor: number;
  readonly floorAt: number;
  /** Every entry of the lane written before this time (ms) is numbered `head` or below. */
  readonly at: number;
}

/** A combined statement, once its signature has been checked. */
export interface RevocationCombined {
  readonly v: 1;
  readonly app: string;
  /** The lane whose key signed it. */
  readonly by: string;
  readonly lanes: Readonly<Record<string, RevocationCombinedLane>>;
}

/**
 * Read a combined statement's payload (after its signature was verified).
 * Returns `null` for anything this version does not read; the reader then
 * refuses to trust the list.
 */
export function parseRevocationCombined(payload: unknown): RevocationCombined | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (p.v !== REVOCATION_FORMAT_VERSION) return null;
  if (!isText(p.app) || !isText(p.by)) return null;
  if (!p.lanes || typeof p.lanes !== 'object' || Array.isArray(p.lanes)) return null;
  const lanes: Record<string, RevocationCombinedLane> = {};
  for (const [lane, value] of Object.entries(p.lanes as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const l = value as Record<string, unknown>;
    if (!isWholeNumber(l.head, 0) || !isWholeNumber(l.floor, 1) || !isWholeNumber(l.floorAt, 0) || !isWholeNumber(l.at, 0)) return null;
    if (l.floor > l.head + 1) return null;
    lanes[lane] = Object.freeze({ head: l.head, floor: l.floor, floorAt: l.floorAt, at: l.at });
  }
  return Object.freeze({ v: 1, app: p.app, by: p.by, lanes: Object.freeze(lanes) });
}

const NOT_REVOKED: RevocationVerdict = Object.freeze({ revoked: false });

function revoked(message: string): RevocationVerdict {
  return Object.freeze({ revoked: true, message });
}

const SEP = '\u0000';

/**
 * Every accepted entry, indexed for the checks the verifier makes on each
 * request. Cutoffs keep only the latest time per subject: a credential issued
 * before the latest cutoff is refused, whatever came before it.
 */
export class RevocationIndex {
  private readonly tokens = new Set<string>();
  private readonly sessions = new Set<string>();
  private readonly keys = new Set<string>();
  private readonly clients = new Map<string, number>();
  private readonly people = new Map<string, number>();
  private readonly workspaces = new Map<string, number>();
  private readonly roles = new Map<string, number>();
  private appCutoff: number | null = null;

  add(entry: RevocationEntry): void {
    const later = (map: Map<string, number>, key: string, at: number) => {
      const current = map.get(key);
      if (current === undefined || at > current) map.set(key, at);
    };
    const id = entry.id ?? '';
    const before = entry.before ?? 0;
    switch (entry.kind) {
      case 'token':
        this.tokens.add(id);
        break;
      case 'session':
        this.sessions.add(id);
        break;
      case 'key':
        this.keys.add(id);
        break;
      case 'client':
        later(this.clients, id, before);
        break;
      case 'person':
        later(this.people, entry.workspace === null ? id : `${id}${SEP}${entry.workspace}`, before);
        break;
      case 'workspace':
        later(this.workspaces, id, before);
        break;
      case 'role':
        later(this.roles, `${id}${SEP}${entry.workspace}`, before);
        break;
      case 'billing':
        if (entry.scope === 'app') {
          if (this.appCutoff === null || before > this.appCutoff) this.appCutoff = before;
        } else {
          later(this.workspaces, id, before);
        }
        break;
      case 'ownership':
        // Changes who owns an app. It refuses no credential by itself.
        break;
    }
  }

  /** Whether any accepted entry takes this Actor's access away. */
  check(actor: Actor): RevocationVerdict {
    const credential = actor.credential;
    if (credential.tokenId !== null && this.tokens.has(credential.tokenId)) {
      return revoked('The token was revoked.');
    }
    if (credential.sessionId !== null && this.sessions.has(credential.sessionId)) {
      return revoked('The sign-in session was ended.');
    }
    if (KEY_KINDS.includes(actor.kind) && this.keys.has(actor.id)) {
      return revoked('The key was revoked.');
    }

    // A credential that does not say when it was issued cannot be newer than any cutoff.
    const issuedAt = credential.issuedAt === null ? -Infinity : credential.issuedAt * 1000;
    const cut = (cutoff: number | undefined | null) => cutoff !== undefined && cutoff !== null && issuedAt < cutoff;

    const clientId = actor.claims.client_id;
    if (typeof clientId === 'string' && cut(this.clients.get(clientId))) {
      return revoked("The client's access was taken away.");
    }
    if (actor.personId !== null) {
      if (cut(this.people.get(actor.personId))) return revoked("The person's access was taken away.");
      if (actor.workspaceId !== null && cut(this.people.get(`${actor.personId}${SEP}${actor.workspaceId}`))) {
        return revoked("The person's access to the workspace was taken away.");
      }
    }
    if (actor.workspaceId !== null) {
      if (cut(this.workspaces.get(actor.workspaceId))) {
        return revoked('Access to the workspace changed; a new credential is needed.');
      }
      if (actor.role !== null && cut(this.roles.get(`${actor.role}${SEP}${actor.workspaceId}`))) {
        return revoked('The role changed; a new credential is needed.');
      }
    }
    if (cut(this.appCutoff)) return revoked("The app's plan changed; a new credential is needed.");
    return NOT_REVOKED;
  }
}
