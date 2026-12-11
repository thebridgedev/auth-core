import type { Endpoints } from './core/discovery.js';
import { call, type Fetch } from './core/http.js';
import { ROUTES, type Route } from './core/routes.js';
import { renewing } from './renewal.js';
import type { Session } from './session.js';

/**
 * Accounts: the signed-in person, their workspaces, and the workspace's team.
 *
 * What a person may do here is decided by Bridge on every call, never by the
 * SDK. To show or hide a team admin's controls, use a flag (by default
 * `bridge-team-manage`), not the person's role.
 */

/**
 * One of the person's signed-in sessions. `kind` and `client` come from a newer Bridge: `device` is a device that signed in
 * with a short code and named itself, its name in `client.name` ("Living room TV").
 */
export interface MySession {
  readonly id: string;
  readonly current: boolean;
  readonly signedInAt: string;
  readonly lastUsedAt: string;
  readonly methods: string[];
  readonly kind?: 'browser' | 'cli' | 'assistant' | 'device';
  readonly clientId?: string;
  readonly client?: { readonly id: string; readonly name: string };
  readonly workspace?: { readonly id: string; readonly name: string | null } | null;
  readonly delete?: boolean;
}

/** The languages Bridge's screens and emails are in: a person's own language is one of them. */
export const USER_LANGUAGES = ['en', 'da', 'de', 'es', 'fi', 'fr', 'it', 'nb', 'nl', 'pl', 'pt', 'sv'] as const;
export type UserLanguage = (typeof USER_LANGUAGES)[number];

/** One of the app's own fields on the person's profile, as Bridge sends it with `me.get()`. */
export interface ProfileField {
  /** The field's key, as the app's custom fields name it. */
  readonly label: string;
  /** What the person sees, when the app set a label of its own. */
  readonly userLabel?: string;
  readonly type: 'text' | 'email' | 'phone' | 'number' | 'integer' | 'regex' | 'boolean' | (string & {});
  readonly regex?: string;
  /** The person's value in the workspace their session is for, or null for none yet. */
  readonly value: string | null;
  /** Whether the person may change it here: the app's field settings say so. False shows it read-only. */
  readonly editable?: boolean;
}

export interface Me {
  readonly id: string;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly phoneNumber: string | null;
  /** The person's own language (one of `USER_LANGUAGES`), or null when they chose none: screens and emails use it after the screen's own. */
  readonly language?: UserLanguage | null;
  /**
   * The app's own fields, with the person's values in the workspace their session is for: only the fields the app
   * defines, in its order. Absent when the session has no workspace.
   */
  readonly customFields?: readonly ProfileField[];
  readonly onboarded: boolean;
  readonly consentsToPrivacyPolicy: boolean;
  readonly suspended: boolean;
  readonly workspaces: readonly MyWorkspace[];
}

export interface MyWorkspace {
  readonly id: string;
  readonly name: string | null;
  readonly logo: string | null;
  /** The person's membership in it. */
  readonly member: string;
  readonly role: string;
  readonly status: string;
}

/** One entry of the audit log, as Bridge gives it out: never a session, a client or a secret-named field. */
export interface ActivityEvent {
  readonly id: string;
  /** The event's type, such as `accounts.member_updated`. */
  readonly type: string;
  /** When Bridge recorded it; the order of the log. */
  readonly time: string;
  /** When it happened, as the sender said. */
  readonly occurredAt: string;
  readonly workspaceId: string | null;
  readonly userId: string | null;
  /** Who did it: a person (`person`), a key of the app, or Bridge itself (`service`). */
  readonly actor: { readonly kind: string; readonly id: string | null } | null;
  readonly subject: unknown;
  readonly data: Readonly<Record<string, unknown>>;
}

/**
 * Which part of the log Bridge gave: `workspace` (everything in the person's workspace, for those whose role lets them read
 * its audit log, by default Owner and Admin), `own` (the person's own activity) or `app` (the app's key, every workspace).
 */
export type ActivityScope = 'workspace' | 'own' | 'app';

export interface ActivityPage {
  readonly events: readonly ActivityEvent[];
  /** The cursor of the page after this one; null on the last page. */
  readonly next: string | null;
  readonly scope: ActivityScope;
}

export interface MeUpdate {
  readonly firstName?: string;
  readonly lastName?: string;
  readonly phoneNumber?: string;
  /** The person's own language, or null for none. */
  readonly language?: UserLanguage | null;
  /**
   * New values for the app's own fields, by label: only fields whose `editable` is true, in the session's workspace.
   * Bridge checks each by the field's rules; a refusal (`invalid`) names every wrong one, read with {@link fieldProblems}.
   */
  readonly customFields?: readonly { readonly label: string; readonly value: string }[];
  readonly onboarded?: boolean;
  readonly consentsToPrivacyPolicy?: boolean;
}

export interface Workspace {
  readonly id: string;
  readonly name: string | null;
  readonly logo: string | null;
  readonly locale: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly onboarded: boolean;
  /** `active`, `suspended`, or `deletion_scheduled` while it waits to be deleted (then only its Owners may enter, and only read). */
  readonly state: string;
  /** When a workspace waiting to be deleted is deleted for good (ISO 8601); null otherwise. Absent from an older Bridge. */
  readonly deleteAt?: string | null;
  readonly joinRole: string | null;
  readonly createdAt: string | null;
  readonly [field: string]: unknown;
}

export interface WorkspaceUpdate {
  readonly name?: string;
  readonly logo?: string;
  readonly locale?: string;
  readonly joinRole?: string;
  readonly onboarded?: boolean;
}

/** An agent's request for the person's approval of one action, as the person sees it. */
export interface Approval {
  readonly id: string;
  /** Who asks: an AI assistant connected to the app, the app's CLI, or the app itself. */
  readonly agent: { readonly kind: 'assistant' | 'cli' | 'app'; readonly name: string };
  /** The action's name, as the app names it: `invoices.send`. */
  readonly action: string;
  /** What the agent wants to do, in its words. */
  readonly message: string;
  readonly workspace: { readonly id: string; readonly name: string | null };
  readonly status: 'pending' | 'approved' | 'denied' | 'expired' | 'used';
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly answeredAt: string | null;
}

export interface Member {
  readonly id: string;
  readonly user: { readonly id: string; readonly email: string; readonly firstName: string | null; readonly lastName: string | null };
  readonly role: string;
  readonly teams: readonly string[];
  readonly status: string;
  readonly customParams: Readonly<Record<string, unknown>>;
  readonly ownerOffered: boolean;
  readonly lastSignIn: string | null;
  readonly joinedAt: string | null;
}

export interface MemberUpdate {
  readonly role?: string;
  readonly enabled?: boolean;
  readonly teams?: readonly string[];
  readonly firstName?: string;
  readonly lastName?: string;
  readonly phoneNumber?: string;
  readonly customParams?: Readonly<Record<string, unknown>>;
}

/** An open invite, as the workspace's list shows it. Accepted and revoked ones leave the list. */
export interface Invite {
  readonly id: string;
  readonly email: string;
  readonly role: string;
  /** `open` while the link works; `expired` once its 30 days have passed. */
  readonly state: 'open' | 'expired' | (string & {});
  readonly expiresAt: string;
  readonly invitedBy: string | null;
  readonly createdAt: string | null;
}

export interface Role {
  readonly key: string;
  readonly name: string;
  readonly description?: string | null;
  readonly isDefault?: boolean;
  readonly privileges: readonly string[];
}

/**
 * One of the app's roles as the signed-in person may or may not assign it, with Bridge's reason when not. A
 * screen shows exactly this, greyed with `reason`, and never works out who may assign what itself.
 */
export interface AssignableRole {
  readonly key: string;
  readonly name: string;
  readonly assignable: boolean;
  /** Why not, in plain words ("Admins can't grant: Manage billing", "Only an Owner can make someone Owner"); null when assignable. */
  readonly reason: string | null;
  /** The same, naming rights by key ("Admins can't grant: billing:manage"), for developers' screens; null when assignable. */
  readonly reasonWithKeys: string | null;
  /** The rights, by key, the person's role may not grant; empty when assignable or when the reason is another. */
  readonly missing: readonly string[];
}

/** One action on a member, allowed or not by the signed-in person, with Bridge's reason when not. */
export interface MemberAction {
  readonly allowed: boolean;
  /** Why not, in plain words ("Only an Owner can change, suspend or remove an Owner"); null when allowed. */
  readonly reason: string | null;
  /** The same, naming rights by key, for developers' screens; null when allowed. */
  readonly reasonWithKeys: string | null;
}

/**
 * What the signed-in person may do to one member, as Bridge will judge it: give them another role (`role`),
 * suspend or resume them (`suspend`), remove them from the workspace (`remove`). Whoever may give someone their role
 * may act on them; only an Owner acts on an Owner; nobody on themselves. A screen greys what is not allowed, with
 * `reason`, and never works it out.
 */
export interface MemberActions {
  readonly role: MemberAction;
  readonly suspend: MemberAction;
  readonly remove: MemberAction;
}

export interface Page {
  /** At most this many, 1 to 500. @default 100 */
  readonly limit?: number;
  /** The id of the last one already shown. */
  readonly after?: string;
}

export interface AccountsDeps {
  readonly endpoints: () => Endpoints;
  readonly fetch: Fetch;
  readonly session: Session;
  /** Called when a call was refused as signed out and went through after the session was renewed: the lock may have changed. */
  readonly renewed?: () => void;
}

export function createAccounts(deps: AccountsDeps) {
  async function send<T>(route: Route, options: { params?: Record<string, string>; query?: Record<string, string | undefined>; body?: unknown } = {}): Promise<T> {
    return renewing(
      deps.session,
      async () => {
        const token = await deps.session.accessToken();
        const url = deps.endpoints().url(route, options.params, options.query);
        return (await call<T>(deps.fetch, url, { method: route.method, token, ...(options.body === undefined ? {} : { body: options.body }) })).body;
      },
      deps.renewed,
    );
  }
  const paging = (page: Page = {}) => ({ limit: page.limit === undefined ? undefined : String(page.limit), after: page.after });

  return {
    me: {
      get: () => send<Me>(ROUTES.me),
      update: (fields: MeUpdate) => send<Omit<Me, 'workspaces'>>(ROUTES.meUpdate, { body: fields }),
      /**
       * Deletes the person's own account in this app, for good: every membership, session and connected tool, and the
       * personal data Bridge keeps. Needs a recent sign-in: wrap it in `recheck.guard`. Refused for a workspace's last Owner.
       */
      delete: () => send<{ readonly deleted: boolean; readonly workspaces: number }>(ROUTES.meDelete),
    },

    workspaces: {
      /** The workspaces the person belongs to, with names and logos for a chooser. */
      list: async (): Promise<readonly MyWorkspace[]> => (await send<Me>(ROUTES.me)).workspaces,
      /** Moves the session to another of the person's workspaces. Every tab follows. */
      switch: (workspaceId: string) => deps.session.refresh({ workspace: workspaceId }),
      /** Makes a workspace the person owns. Switch to it to work in it. */
      create: (fields: { readonly name?: string; readonly logo?: string; readonly locale?: string }) => send<Workspace>(ROUTES.workspaceCreate, { body: fields }),
      /**
       * Removes the person's own user from the workspace they are signed in to, and only that one: their other
       * workspaces and their account stay. Needs a recent sign-in: wrap it in `recheck.guard`. Refused
       * (`conflict`) for the workspace's only Owner.
       */
      leave: (workspaceId: string) => send<{ readonly removed: boolean; readonly workspace: string; readonly member: string }>(ROUTES.workspaceLeave, { params: { workspaceId } }),
    },

    team: {
      workspace: {
        get: () => send<Workspace>(ROUTES.workspace),
        update: (fields: WorkspaceUpdate) => send<Workspace>(ROUTES.workspaceUpdate, { body: fields }),
        /**
         * Restores the workspace while it waits to be deleted (its standing `deletion_scheduled`): one of its Owners.
         * Refused with `conflict` (409) when it does not wait. See the client's `team.workspace.restore`, which renews the session.
         */
        restore: () => send<Workspace>(ROUTES.workspaceRestore),
      },
      members: {
        list: (options: Page & { readonly search?: string } = {}) => send<Member[]>(ROUTES.members, { query: { ...paging(options), search: options.search } }),
        get: (memberId: string) => send<Member>(ROUTES.member, { params: { memberId } }),
        update: (memberId: string, fields: MemberUpdate) => send<Member>(ROUTES.memberUpdate, { params: { memberId }, body: fields }),
        remove: (memberId: string) => send<unknown>(ROUTES.memberRemove, { params: { memberId } }),
        /**
         * What the signed-in person may do to this member (change their role, suspend or resume them, remove them),
         * and why not, as Bridge judges it. Needs a Bridge that answers `actions` on `GET /v2/accounts/assignable-roles`;
         * an older one answers nothing here, which reads as every action allowed, as before (Bridge still decides on save).
         */
        actions: async (memberId: string): Promise<MemberActions> => {
          const answer = await send<{ actions?: MemberActions }>(ROUTES.assignableRoles, { query: { memberId } });
          const allowed: MemberAction = { allowed: true, reason: null, reasonWithKeys: null };
          return answer.actions ?? { role: allowed, suspend: allowed, remove: allowed };
        },
        /** What removing the member would delete, to show before asking. */
        deletionPreview: (memberId: string) => send<unknown>(ROUTES.memberDeletionPreview, { params: { memberId } }),
      },
      invites: {
        /** The workspace's open invites. */
        list: () => send<Invite[]>(ROUTES.invites),
        /**
         * Invites an email with a role (the workspace's default when left out),
         * or sends the invite again: the old link stops working. Bridge emails
         * the link; it works for 30 days. Refused with `conflict` when the app
         * has no email-links address or the person is a member already, and
         * with `rate-limited` when the workspace has sent too many for now.
         */
        create: (invite: { readonly email: string; readonly role?: string }) => send<Invite>(ROUTES.inviteCreate, { body: invite }),
        revoke: (inviteId: string) => send<{ revoked: boolean }>(ROUTES.inviteRevoke, { params: { inviteId } }),
      },
      roles: {
        /** The app's roles. With `assignable`, only those the person may give. */
        list: (options: { readonly assignable?: boolean } = {}) => send<Role[]>(ROUTES.roles, { query: { assignable: options.assignable ? 'true' : undefined } }),
        /**
         * Every role, each said assignable or not by the signed-in person, and why not. With `memberId`, for that
         * member: their own role is nobody's to change. Show the ones not assignable greyed, with `reason`.
         */
        forAssigning: async (options: { readonly memberId?: string } = {}) =>
          (await send<{ roles: AssignableRole[] }>(ROUTES.assignableRoles, { query: { memberId: options.memberId } })).roles,
      },
    },

    approvals: {
      /**
       * The person's approval requests: agents asking to do an action, pending ones and the past 30 days', in
       * every workspace, newest first. Only in the person's own session: an assistant's or the CLI's is refused.
       */
      list: () => send<{ approvals: Approval[]; pending: number }>(ROUTES.approvals),
      /** The person's answer, once: approve or deny. Refused with `conflict` when it was answered already or expired. */
      answer: (approvalId: string, approve: boolean, options: { readonly via?: 'app' | 'hosted' } = {}) =>
        send<{ approval: Approval }>(ROUTES.approvalAnswer, { params: { approvalId }, body: { approve, ...(options.via === undefined ? {} : { via: options.via }) } }),
    },

    activity: {
      /**
       * The audit log the person may read, newest first: their workspace's when their role lets them (by default Owner
       * and Admin), else their own activity. `scope` says which; Bridge decides it on every call. `search` is the start
       * of an event type, a whole email address, or a whole person or workspace id; `cursor` is the page before's `next`.
       * `person` (a person's id) keeps what they did and what was done to them; `from` and `to` (ISO 8601) keep that time.
       */
      list: (options: { readonly limit?: number; readonly search?: string; readonly cursor?: string; readonly person?: string; readonly from?: string; readonly to?: string } = {}) =>
        send<ActivityPage>(ROUTES.activity, {
          query: { limit: options.limit === undefined ? undefined : String(options.limit), search: options.search, cursor: options.cursor, people: options.person, from: options.from, to: options.to },
        }),
    },

    sessions: {
      /** The person's signed-in devices. */
      list: () => send<MySession[]>(ROUTES.sessions),
      /** Signs one of the person's other devices out. */
      end: (sessionId: string) => send<void>(ROUTES.sessionEnd, { params: { sessionId } }),
    },
  };
}
