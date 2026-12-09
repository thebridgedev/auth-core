import type { Profile, Workspace } from './types.js';

/**
 * TBP-918 — whether `workspace` is the one the person is signed in to.
 * Compared by the workspace (tenant) id when both sides know it: on Bridge 2027
 * a workspace list entry's `id` is the workspace, not today's tenant user, and
 * the profile's `id` is the person. Today's lists still match by `id`.
 */
export function isCurrentWorkspace(workspace: Pick<Workspace, 'id' | 'tenant'>, profile: Pick<Profile, 'id' | 'tenant'> | null | undefined): boolean {
  if (!profile) return false;
  const current = profile.tenant?.id;
  if (current && workspace.tenant?.id) return workspace.tenant.id === current;
  return workspace.id === profile.id;
}
