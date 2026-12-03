export function registerAdminRoutes(app, {
  pool,
  authenticate,
  requireAdmin,
  httpError,
  publicUser,
  userSockets,
  onlineSockets,
  io,
}) {
  app.get("/api/admin/users", authenticate, requireAdmin, async (req, res, next) => {
    try {
      const [users, metrics] = await Promise.all([
        pool.query(
          `SELECT id, username, role, is_active, avatar_data, created_at
           FROM users ORDER BY created_at DESC, id DESC`,
        ),
        pool.query(
          `SELECT (SELECT COUNT(*)::int FROM users) AS total_users,
                  (SELECT COUNT(*)::int FROM messages) AS total_messages,
                  (SELECT COUNT(*)::int FROM chats) AS total_chats`,
        ),
      ]);
      res.json({
        users: users.rows.map((user) => ({ ...publicUser(user), online: userSockets(user.id).size > 0 })),
        metrics: metrics.rows[0],
      });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/admin/users/:id/block", authenticate, requireAdmin, async (req, res, next) => {
    let client;
    try {
      client = await pool.connect();
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw httpError(400, "ID de usuario no válido.");
      if (id === req.user.id) throw httpError(400, "No puedes bloquear tu propia cuenta.");
      const isActive = req.body?.is_active;
      const blocked = req.body?.blocked;
      if (typeof isActive !== "boolean" && typeof blocked !== "boolean") {
        throw httpError(400, "Indica is_active o blocked con un valor booleano.");
      }
      const shouldBeActive = typeof isActive === "boolean" ? isActive : !blocked;
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(78423109)");
      const { rows: targetRows } = await client.query(
        "SELECT id, username, role, is_active FROM users WHERE id = $1 FOR UPDATE",
        [id],
      );
      const target = targetRows[0];
      if (!target) throw httpError(404, "Usuario no encontrado.");
      if (target.role === "admin" && !shouldBeActive) {
        const { rows } = await client.query("SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND is_active = TRUE");
        if (rows[0].count <= 1) throw httpError(409, "No se puede bloquear al último administrador activo.");
      }
      const { rows } = await client.query(
        "UPDATE users SET is_active = $1 WHERE id = $2 RETURNING id, username, role, is_active, avatar_data, created_at",
        [shouldBeActive, id],
      );
      await client.query("COMMIT");
      if (!shouldBeActive) {
        for (const socketId of userSockets(id)) {
          io.to(socketId).emit("account:blocked", { message: "Tu cuenta ha sido bloqueada por un administrador." });
          io.sockets.sockets.get(socketId)?.disconnect(true);
        }
        onlineSockets.delete(id);
      }
      io.to("admins").emit("admin:users-changed");
      io.emit("user:status", { user_id: id, username: target.username, online: false, is_active: shouldBeActive });
      res.json({ user: publicUser(rows[0]) });
    } catch (error) {
      await client?.query("ROLLBACK").catch(() => {});
      next(error);
    } finally {
      client?.release();
    }
  });
}
