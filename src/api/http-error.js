export function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function normalizeUsername(value) {
  const username = typeof value === "string" ? value.trim().replace(/^@/, "").toLowerCase() : "";
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    throw httpError(400, "El @usuario debe tener 3–24 caracteres: letras, números o guion bajo.");
  }
  return username;
}

export function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    is_active: user.is_active,
    avatar_data: user.avatar_data,
    created_at: user.created_at,
  };
}

export function createUserLookup(pool) {
  return async function findActiveUser(userId) {
    const { rows } = await pool.query(
      "SELECT id, username, role, is_active FROM users WHERE id = $1",
      [userId],
    );
    const user = rows[0];
    if (!user || !user.is_active) throw httpError(401, "La sesión no es válida o la cuenta está bloqueada.");
    return user;
  };
}
