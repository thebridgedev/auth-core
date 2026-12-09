import { graphqlFetch } from './graphql.js';
import type { Logger } from './logger.js';
import {
  CREATE_USERS,
  DELETE_USER,
  GET_ME,
  GET_TENANT,
  LIST_USER_ROLES,
  LIST_USERS,
  SEND_PASSWORD_RESET_LINK,
  UPDATE_ME,
  UPDATE_TENANT,
  UPDATE_USER,
} from './team-queries.js';
import { TeamRest, isBridge2027Token } from './team-rest.js';
import type {
  TeamProfile,
  TeamUser,
  TeamUserListResult,
  TeamUserUpdateInput,
  TeamProfileUpdateInput,
  TeamWorkspace,
  TeamWorkspaceUpdateInput,
} from './team-types.js';
import type { ResolvedConfig, TokenSet } from './types.js';

/**
 * Team management for the signed-in person's workspace.
 *
 * TBP-1229 — Bridge 2027 has no GraphQL. When the person's token comes from
 * Bridge 2027 (its issuer is `…/identity-access/apps/<app id>`), every call
 * goes to Accounts' REST endpoints (`TeamRest`). Against today's Bridge, the
 * calls stay as in 0.8.0 until the switch-over, because today's Bridge checks
 * the person's privileges (users:write and the rest) on these operations only
 * on that path. The choice is made per call from the token, so an app that
 * signs in again after the switch-over needs no restart and no setting.
 */
export class TeamService {
  private readonly rest: TeamRest;

  constructor(
    private readonly config: ResolvedConfig,
    private readonly getTokens: () => TokenSet | null,
    private readonly logger: Logger,
  ) {
    this.rest = new TeamRest(config, getTokens, logger);
  }

  /** True when the signed-in person's token comes from Bridge 2027, where team operations use REST. */
  private get onBridge2027(): boolean {
    return isBridge2027Token(this.getTokens()?.accessToken);
  }

  // --- User Management ---

  async listUsers(): Promise<TeamUserListResult> {
    if (this.onBridge2027) return this.rest.listUsers();
    const data = await this.query<{
      listUsers: TeamUser[];
      getTenant: { mfa: boolean };
    }>(LIST_USERS);

    return {
      users: data.listUsers ?? [],
      mfaEnabled: Boolean(data.getTenant?.mfa),
    };
  }

  async listUserRoles(): Promise<string[]> {
    if (this.onBridge2027) return this.rest.listUserRoles();
    const data = await this.query<{ listUserRoles: string[] }>(LIST_USER_ROLES);
    return data.listUserRoles ?? [];
  }

  async createUsers(emails: string[]): Promise<TeamUser[]> {
    if (this.onBridge2027) return this.rest.createUsers(emails);
    const data = await this.query<{ createUsers: TeamUser[] }>(CREATE_USERS, {
      userNames: emails,
    });
    return data.createUsers ?? [];
  }

  async updateUser(input: TeamUserUpdateInput): Promise<TeamUser> {
    if (this.onBridge2027) return this.rest.updateUser(input);
    const data = await this.query<{ updateUser: TeamUser }>(UPDATE_USER, {
      user: input,
    });
    return data.updateUser;
  }

  async deleteUser(userId: string): Promise<boolean> {
    if (this.onBridge2027) return this.rest.deleteUser(userId);
    const data = await this.query<{ deleteUser: boolean }>(DELETE_USER, {
      userId,
    });
    return data.deleteUser ?? false;
  }

  async sendPasswordResetLink(userId: string): Promise<boolean> {
    if (this.onBridge2027) return this.rest.sendPasswordResetLink(userId);
    const data = await this.query<{ sendPasswordResetLink: boolean }>(
      SEND_PASSWORD_RESET_LINK,
      { userId },
    );
    return data.sendPasswordResetLink ?? false;
  }

  // --- Profile (current user) ---

  async getProfile(): Promise<TeamProfile> {
    if (this.onBridge2027) return this.rest.getProfile();
    const data = await this.query<{ getMe: TeamProfile }>(GET_ME);
    return data.getMe;
  }

  async updateProfile(input: TeamProfileUpdateInput): Promise<TeamProfile> {
    if (this.onBridge2027) return this.rest.updateProfile(input);
    const data = await this.query<{ updateMe: TeamProfile }>(UPDATE_ME, {
      user: input,
    });
    return data.updateMe;
  }

  // --- Workspace (tenant) ---

  async getWorkspace(): Promise<TeamWorkspace> {
    if (this.onBridge2027) return this.rest.getWorkspace();
    const data = await this.query<{ getTenant: TeamWorkspace }>(GET_TENANT);
    return data.getTenant;
  }

  async updateWorkspace(input: TeamWorkspaceUpdateInput): Promise<void> {
    if (this.onBridge2027) return this.rest.updateWorkspace(input);
    await this.query(UPDATE_TENANT, { tenant: input });
  }

  // --- Private helper ---

  /** Today's Bridge only: never reached with a Bridge 2027 token. */
  private query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    return graphqlFetch<T>(
      this.config,
      this.getTokens(),
      query,
      variables,
      this.logger,
    );
  }
}
