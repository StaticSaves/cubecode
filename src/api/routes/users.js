export function registerUserRoutes(app, { pool, authenticate, httpError, normalizeUsername, userSockets }) {
  app.put("/api/users/me/avatar", authenticate, async (req, res, next) => {
    try {
      const avatar = req.body?.avatar;
      if (!Array.isArray(avatar) || avatar.length !== 144
        || avatar.some((color) => !Number.isInteger(color) || color < 0 || color > 31)) {
        throw httpError(400, "El avatar debe contener exactamente 144 píxeles válidos.");
      }
      const avatarData = avatar.join(",");
      await pool.query("UPDATE users SET avatar_data = $1 WHERE id = $2", [avatarData, req.user.id]);
      res.json({ avatar_data: avatarData });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/users/search", authenticate, async (req, res, next) => {
    try {
      const query = normalizeUsername(req.query.username);
      const { rows } = await pool.query(
        `SELECT id, username, role, is_active, avatar_data
         FROM users
         WHERE is_active = TRUE AND id <> $1 AND username LIKE $2
         ORDER BY username LIMIT 20`,
        [req.user.id, `${query}%`],
      );
      res.json({
        users: rows.map((user) => ({
          id: user.id,
          username: user.username,
          role: user.role,
          avatar_data: user.avatar_data,
          online: userSockets(user.id).size > 0,
        })),
      });
    } catch (error) {
      next(error);
    }
  });
}
