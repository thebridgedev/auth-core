import { bridgeApiRoot } from './api-address.js';
import { BridgeAuthError, HttpError } from './errors.js';
import { httpFetch } from './http.js';
import type { Logger } from './logger.js';
import { decodeJwtPayload } from './token-utils.js';
import type {
  TeamProfile,
  TeamProfileUpdateInput,
  TeamUser,
  TeamUserListResult,
  TeamUserUpdateInput,
  TeamWorkspace,
  TeamWorkspaceUpdateInput,
} from './team-types.js';
import type { ResolvedConfig, TokenSet } from './types.js';

/**
 * TBP-1229 — team operations over REST on Bridge 2027 (bridge-server), which
 * has no GraphQL. The calls are Accounts' own v2 endpoints, made with the
 * signed-in person's token, so Bridge checks every one exactly as it checks
 * the 1.0 SDKs' calls (users:read, users:write, workspace:read,
 * workspace:write, and who may grant which role). Nothing here decides who
 * may do what.
 *
 * The public `TeamService` shapes stay as in 0.8.0, so no app code changes.
 * Two differences come from Bridge 2027 itself and are documented in the
 * changelog: adding people sends an invite (they join when they accept), and
 * a workspace's `plan` is read from Billing elsewhere (null here).
 */

/** Whether a token was issued by Bridge 2027: its issuer is `…/identity-access/apps/<app id>`. */
export function isBridge2027Token(accessToken: string | null | undefined): boolean {
  if (!accessToken) return false;
  const iss = decodeJwtPayload(accessToken)?.iss;
  return typeof iss === 'string' && /\/identity-access\/apps\/[^/]+\/?$/.test(iss);
}

interface Member {
  id: string;
  user: { id: string; email: string; firstName: string | null; lastName: string | null; username: string | null };
  role: string;
  teams: string[];
  status: string;
  joinedAt: string | null;
}

interface Invite {
  id: string;
  email: string;
  role: string;
  state: string;
  firstName: string | null;
  lastName: string | null;
  createdAt: string | null;
}

interface Me {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  onboarded: boolean;
  workspaces: Array<{ id: string; member: string; role: string; status: string }>;
}

interface Workspace {
  id: string;
  name: string | null;
  logo: string | null;
  locale: string;
  mfa: boolean;
  onboarded: boolean;
}

/** One page of members; the list is read page by page until a short one. */
const PAGE = 500;

function fullName(firstName: string | null, lastName: string | null): string | null {
  const name = [firstName, lastName].filter((part) => part !== null && part !== '').join(' ');
  return name === '' ? null : name;
}

function memberToUser(member: Member): TeamUser {
  return {
    id: member.id,
    email: member.user.email,
    firstName: member.user.firstName,
    lastName: member.user.lastName,
    fullName: fullName(member.user.firstName, member.user.lastName),
    username: member.user.username ?? member.user.email,
    role: member.role,
    enabled: member.status !== 'suspended',
    // A member has signed in and joined; an open invite (below) has not.
    onboarded: true,
    teams: member.teams ?? [],
    createdAt: member.joinedAt ?? '',
  };
}

/** An open invite, listed with the members as today's list showed someone just added: not yet onboarded. */
function inviteToUser(invite: Invite): TeamUser {
  return {
    id: invite.id,
    email: invite.email,
    firstName: invite.firstName,
    lastName: invite.lastName,
    fullName: fullName(invite.firstName, invite.lastName),
    username: invite.email,
    role: invite.role,
    enabled: true,
    onboarded: false,
    teams: [],
    createdAt: invite.createdAt ?? '',
  };
}

function workspaceToTeam(workspace: Workspace): TeamWorkspace {
  return {
    id: workspace.id,
    name: workspace.name ?? '',
    locale: workspace.locale,
    logo: workspace.logo,
    mfa: Boolean(workspace.mfa),
    onboarded: Boolean(workspace.onboarded),
    plan: null,
  };
}

export class TeamRest {
  /** Ids of open invites seen in this session, so removing one revokes the invite. */
  private readonly inviteIds = new Set<string>();

  constructor(
    private readonly config: ResolvedConfig,
    private readonly getTokens: () => TokenSet | null,
    private readonly logger: Logger,
  ) {}

  async listUsers(): Promise<TeamUserListResult> {
    const [members, invites, workspace] = await Promise.all([this.allMembers(), this.openInvites(), this.workspace()]);
    return {
      users: [...members.map(memberToUser), ...invites.map(inviteToUser)],
      mfaEnabled: Boolean(workspace.mfa),
    };
  }

  /** The roles the signed-in person may give others, as today: role keys. */
  async listUserRoles(): Promise<string[]> {
    const roles = await this.accounts<Array<{ key: string }>>('GET', '/roles?assignable=true');
    return (roles ?? []).map((role) => role.key);
  }

  /**
   * Adds people by email. On Bridge 2027 a person adds others by invite: each gets an email and joins when they
   * accept. Each invite is returned in today's user shape, not yet onboarded, and is listed until accepted.
   */
  async createUsers(emails: string[]): Promise<TeamUser[]> {
    const invites = await Promise.all(emails.map((email) => this.accounts<Invite>('POST', '/invites', { email })));
    for (const invite of invites) this.inviteIds.add(invite.id);
    return invites.map(inviteToUser);
  }

  async updateUser(input: TeamUserUpdateInput): Promise<TeamUser> {
    if (this.inviteIds.has(input.id)) {
      throw new BridgeAuthError('This person has not accepted their invite yet. Remove the invite and invite them again with the right role.', 'INVITE_PENDING');
    }
    const change: Record<string, unknown> = {};
    if (input.role !== undefined) change.role = input.role;
    if (input.enabled !== undefined) change.enabled = input.enabled;
    return memberToUser(await this.accounts<Member>('PATCH', `/members/${encodeURIComponent(input.id)}`, change));
  }

  /** Removes a member from the workspace, or revokes an open invite. True when done, false when Bridge refused, as today. */
  async deleteUser(userId: string): Promise<boolean> {
    const path = this.inviteIds.has(userId) ? `/invites/${encodeURIComponent(userId)}` : `/members/${encodeURIComponent(userId)}`;
    try {
      await this.accounts('DELETE', path);
      this.inviteIds.delete(userId);
      return true;
    } catch (error) {
      this.logger.warn(`[team] removing ${userId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Emails the member a link to set a new password, as today: the link goes only to the member's own address.
   * Bridge 2027's "forgot password" step does exactly that for any address of the app.
   */
  async sendPasswordResetLink(userId: string): Promise<boolean> {
    const member = await this.accounts<Member>('GET', `/members/${encodeURIComponent(userId)}`);
    await this.request('POST', `/v2/identity-access/apps/${encodeURIComponent(this.config.appId)}/password/forgot`, { email: member.user.email }, false);
    return true;
  }

  async getProfile(): Promise<TeamProfile> {
    return this.profileOf(await this.accounts<Me>('GET', '/me'));
  }

  async updateProfile(input: TeamProfileUpdateInput): Promise<TeamProfile> {
    const change: Record<string, unknown> = {};
    if (input.firstName !== undefined) change.firstName = input.firstName;
    if (input.lastName !== undefined) change.lastName = input.lastName;
    await this.accounts('PATCH', '/me', change);
    return this.getProfile();
  }

  async getWorkspace(): Promise<TeamWorkspace> {
    return workspaceToTeam(await this.workspace());
  }

  async updateWorkspace(input: TeamWorkspaceUpdateInput): Promise<void> {
    const change: Record<string, unknown> = {};
    if (input.name !== undefined) change.name = input.name;
    if (input.locale !== undefined) change.locale = input.locale;
    await this.accounts('PATCH', '/workspace', change);
  }

  // --- Private helpers ---

  private workspace(): Promise<Workspace> {
    return this.accounts<Workspace>('GET', '/workspace');
  }

  private async allMembers(): Promise<Member[]> {
    const all: Member[] = [];
    let after: string | undefined;
    for (;;) {
      const query = `?limit=${PAGE}${after === undefined ? '' : `&after=${encodeURIComponent(after)}`}`;
      const page = (await this.accounts<Member[]>('GET', `/members${query}`)) ?? [];
      all.push(...page);
      if (page.length < PAGE) return all;
      after = page[page.length - 1].id;
    }
  }

  private async openInvites(): Promise<Invite[]> {
    try {
      const invites = ((await this.accounts<Invite[]>('GET', '/invites')) ?? []).filter((invite) => invite.state === 'open');
      for (const invite of invites) this.inviteIds.add(invite.id);
      return invites;
    } catch (error) {
      // Someone who may read members but not invites still gets the member list.
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return [];
      throw error;
    }
  }

  /** Today's profile: the person, with their member id and role in the workspace their token is for. */
  private profileOf(me: Me): TeamProfile {
    const tokens = this.getTokens();
    const tid = tokens?.accessToken ? decodeJwtPayload(tokens.accessToken)?.tid : undefined;
    const here = me.workspaces.find((each) => each.id === tid);
    return {
      id: here?.member ?? me.id,
      firstName: me.firstName,
      lastName: me.lastName,
      fullName: fullName(me.firstName, me.lastName),
      email: me.email,
      username: me.username ?? me.email,
      role: here?.role ?? null,
      onboarded: Boolean(me.onboarded),
    };
  }

  private accounts<T>(method: string, path: string, body?: unknown): Promise<T> {
    // 0.8's httpFetch always says the body is JSON, and Bridge 2027 refuses an empty JSON body (400): a DELETE sends `{}`.
    return this.request<T>(method, `/v2/accounts${path}`, body === undefined && method === 'DELETE' ? {} : body, true);
  }

  private request<T>(method: string, path: string, body: unknown, signedIn: boolean): Promise<T> {
    const tokens = this.getTokens();
    if (!tokens?.accessToken) {
      throw new BridgeAuthError('Not authenticated. Please log in first.', 'UNAUTHENTICATED');
    }
    const headers: Record<string, string> = signedIn ? { Authorization: `Bearer ${tokens.accessToken}` } : {};
    // Bridge 2027's own API, at the root, never under /legacy (TBP-1279).
    return httpFetch<T>(`${bridgeApiRoot(this.config.apiBaseUrl)}${path}`, { method, headers, ...(body === undefined ? {} : { body }) }, this.logger);
  }
}
