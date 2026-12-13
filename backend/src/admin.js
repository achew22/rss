import { HttpError, nowSeconds } from "./util.js";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USER_COLUMNS = `
  (u.role = 'member' AND u.invited_by IS NULL AND u.max_subscriptions = 0) AS pendingApproval,
  u.id, u.email, u.role, u.max_subscriptions AS maxSubscriptions, u.created_at AS invitedAt,
  u.first_login_at AS firstLoginAt, u.disabled_at IS NOT NULL AS disabled,
  (SELECT COUNT(*) FROM subscriptions s WHERE s.user_id = u.id) AS subscriptions`;

const shape = (row) => ({ ...row, disabled: Boolean(row.disabled), pendingApproval: Boolean(row.pendingApproval) });

function parseMaxSubscriptions(value) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new HttpError(400, "invalid_request", "maxSubscriptions must be an integer from 0 to 10000, or null");
  }
  return value;
}

export async function listUsers(env) {
  const { results } = await env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users u ORDER BY pendingApproval DESC, u.id`).all();
  return results.map(shape);
}

/**
 * Invites a person by creating their user row. They can log in once the
 * Access policy also admits their email.
 */
export async function inviteUser(env, admin, body, now = nowSeconds()) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, "invalid_request", "A valid email is required");
  const max = body.maxSubscriptions === undefined ? null : parseMaxSubscriptions(body.maxSubscriptions);
  const created = await env.DB.prepare(
    "INSERT INTO users (email, role, invited_by, max_subscriptions, created_at) VALUES (?, 'member', ?, ?, ?) ON CONFLICT DO NOTHING",
  ).bind(email, admin.id, max, now).run();
  if (!created.meta.changes) throw new HttpError(409, "already_exists", "That email already has an account");
  return shape(await env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users u WHERE u.email = ?`).bind(email).first());
}

export async function updateUser(env, admin, userId, body, now = nowSeconds()) {
  const sets = [];
  const args = [];
  if (body.maxSubscriptions !== undefined) {
    sets.push("max_subscriptions = ?");
    args.push(parseMaxSubscriptions(body.maxSubscriptions));
  }
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") throw new HttpError(400, "invalid_request", "disabled must be a boolean");
    if (body.disabled && userId === admin.id) throw new HttpError(400, "invalid_request", "You cannot disable your own account");
    sets.push("disabled_at = ?");
    args.push(body.disabled ? now : null);
  }
  if (!sets.length) throw new HttpError(400, "invalid_request", "Nothing to update");
  const result = await env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).bind(...args, userId).run();
  if (!result.meta.changes) throw new HttpError(404, "not_found", "No such user");
  return shape(await env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ?`).bind(userId).first());
}
