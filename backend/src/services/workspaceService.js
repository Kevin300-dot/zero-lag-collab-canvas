import { USER_COLORS } from '../config.js';
import { newId, newToken } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';
import { HttpError, optionalHexColor, requireNonEmptyString } from '../utils/validation.js';

export class WorkspaceService {
  constructor(db, yjsManager) {
    this.db = db;
    this.yjsManager = yjsManager;
  }

  listUsers() {
    return this.db.prepare('SELECT * FROM users ORDER BY user_id').all();
  }

  upsertUser({ userId, displayName, role = 'editor', colorHex = null, avatarUrl = null }) {
    const id = userId ? requireNonEmptyString(userId, 'userId') : newId('USR');
    const existing = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(id);
    const validColor = colorHex ? optionalHexColor(colorHex, 'colorHex') : null;
    const chosenColor = validColor || existing?.color_hex || USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];
    const name = displayName ? requireNonEmptyString(displayName, 'displayName') : (existing?.display_name || id);
    const avatar = avatarUrl || existing?.avatar_url || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`;

    this.db.prepare(`
      INSERT INTO users (user_id, display_name, role, color_hex, avatar_url, user_group)
      VALUES (?, ?, ?, ?, ?, 'live_user')
      ON CONFLICT(user_id) DO UPDATE SET
        display_name = excluded.display_name,
        role = excluded.role,
        color_hex = excluded.color_hex,
        avatar_url = excluded.avatar_url
    `).run(id, name, role, chosenColor, avatar);

    return this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(id);
  }

  listWorkspaces() {
    return this.db.prepare(`
      SELECT w.*,
        (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.workspace_id AND m.member_status = 'active') AS member_count,
        (SELECT COUNT(*) FROM canvas_objects o WHERE o.workspace_id = w.workspace_id AND o.is_deleted = 0) AS active_object_count
      FROM workspaces w
      ORDER BY w.created_at_utc DESC
    `).all();
  }

  getWorkspace(workspaceId) {
    const ws = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    if (!ws) return null;
    const members = this.listMembers(workspaceId);
    const invites = this.listInvites(workspaceId);
    return { ...ws, members, invites };
  }

  isMember(workspaceId, userId) {
    if (!workspaceId || !userId) return false;
    const row = this.db
      .prepare("SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND member_status = 'active'")
      .get(workspaceId, userId);
    return Boolean(row);
  }

  assertMember(workspaceId, userId) {
    const ws = this.db.prepare('SELECT workspace_id FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    if (!ws) {
      throw new HttpError(404, `Workspace ${workspaceId} not found`, 'NOT_FOUND');
    }
    if (!userId || !this.isMember(workspaceId, userId)) {
      throw new HttpError(403, `User ${userId || '(anonymous)'} is not an active member of workspace ${workspaceId}`, 'FORBIDDEN');
    }
  }

  createWorkspace({ workspaceId, workspaceName, purpose = '', ownerUserId = 'USR_OWNER', ownerDisplayName = 'Owner' }) {
    const id = workspaceId ? requireNonEmptyString(workspaceId, 'workspaceId') : newId('WS');
    const name = requireNonEmptyString(workspaceName || `Workspace ${id}`, 'workspaceName');
    const ownerId = requireNonEmptyString(ownerUserId, 'ownerUserId');
    const ts = nowIso();

    this.upsertUser({ userId: ownerId, displayName: ownerDisplayName, role: 'owner' });

    this.db.prepare(`
      INSERT INTO workspaces (workspace_id, workspace_name, purpose, workspace_type, created_at_utc, data_origin, current_sequence_no)
      VALUES (?, ?, ?, 'collaborative_canvas', ?, 'live_app', 0)
    `).run(id, name, String(purpose || ''), ts);

    this.db.prepare(`
      INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, member_role, joined_at_utc, member_status)
      VALUES (?, ?, 'owner', ?, 'active')
    `).run(id, ownerId, ts);

    this.yjsManager.getDoc(id);
    this.yjsManager.createBoardVersionSnapshot(id, ownerId, 0);

    return this.getWorkspace(id);
  }

  createInvite(workspaceId, { invitedByUserId, inviteeAlias = null, baseUrl = '' }) {
    this.assertMember(workspaceId, requireNonEmptyString(invitedByUserId, 'invitedByUserId'));

    const inviteId = newId('INV');
    const inviteToken = newToken('INV-TOKEN');
    const ts = nowIso();

    this.db.prepare(`
      INSERT INTO workspace_invites (
        invite_id, workspace_id, invited_by_user_id, invitee_alias,
        invite_token, created_at_utc, invite_status, data_origin
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 'live_app')
    `).run(inviteId, workspaceId, invitedByUserId, inviteeAlias, inviteToken, ts);

    const shareUrl = baseUrl
      ? `${baseUrl.replace(/\/$/, '')}/join?token=${inviteToken}&workspaceId=${workspaceId}`
      : `/join?token=${inviteToken}&workspaceId=${workspaceId}`;

    return {
      invite_id: inviteId,
      workspace_id: workspaceId,
      invited_by_user_id: invitedByUserId,
      invitee_alias: inviteeAlias,
      invite_token: inviteToken,
      share_url: shareUrl,
      created_at_utc: ts,
      invite_status: 'pending'
    };
  }

  joinWorkspace({ workspaceId = null, inviteToken = null, userId, displayName, role = 'editor' }) {
    const validUserId = requireNonEmptyString(userId, 'userId');
    let targetWsId = workspaceId;
    const ts = nowIso();

    if (inviteToken) {
      const token = requireNonEmptyString(inviteToken, 'inviteToken');
      const inv = this.db.prepare('SELECT * FROM workspace_invites WHERE invite_token = ?').get(token);
      if (!inv) throw new HttpError(404, 'Invalid invite token', 'INVALID_INVITE');
      targetWsId = inv.workspace_id;
      this.db.prepare(`
        UPDATE workspace_invites SET invite_status = 'accepted', accepted_at_utc = ?
        WHERE invite_id = ?
      `).run(ts, inv.invite_id);
    }

    if (!targetWsId) throw new HttpError(400, 'workspaceId or inviteToken is required', 'VALIDATION_ERROR');
    const ws = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(targetWsId);
    if (!ws) throw new HttpError(404, `Workspace ${targetWsId} not found`, 'NOT_FOUND');

    const user = this.upsertUser({ userId: validUserId, displayName, role });

    this.db.prepare(`
      INSERT INTO workspace_members (workspace_id, user_id, member_role, joined_at_utc, member_status)
      VALUES (?, ?, ?, ?, 'active')
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        member_status = 'active',
        member_role = excluded.member_role
    `).run(targetWsId, user.user_id, role, ts);

    return {
      workspace: this.getWorkspace(targetWsId),
      user
    };
  }

  listMembers(workspaceId) {
    return this.db.prepare(`
      SELECT m.workspace_id, m.user_id, m.member_role, m.joined_at_utc, m.member_status,
             u.display_name, u.color_hex, u.avatar_url
      FROM workspace_members m
      LEFT JOIN users u ON u.user_id = m.user_id
      WHERE m.workspace_id = ?
      ORDER BY m.joined_at_utc ASC
    `).all(workspaceId);
  }

  listInvites(workspaceId) {
    return this.db.prepare('SELECT * FROM workspace_invites WHERE workspace_id = ? ORDER BY created_at_utc DESC').all(workspaceId);
  }
}
