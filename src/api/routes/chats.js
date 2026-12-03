export function registerChatRoutes(app, { pool, authenticate, httpError, normalizeUsername, userSockets }) {
  app.get("/api/chats", authenticate, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT c.id, c.type, c.name, c.created_at,
                peer.id AS peer_id, peer.username AS peer_username, peer.avatar_data AS peer_avatar,
                latest.content AS last_content, latest.message_type AS last_message_type,
                latest.created_at AS last_message_at, latest.sender_id AS last_sender_id
         FROM chat_members mine
         JOIN chats c ON c.id = mine.chat_id
         LEFT JOIN chat_members other_member ON other_member.chat_id = c.id AND other_member.user_id <> mine.user_id
         LEFT JOIN users peer ON peer.id = other_member.user_id
         LEFT JOIN LATERAL (
           SELECT content, message_type, created_at, sender_id
           FROM messages WHERE chat_id = c.id ORDER BY created_at DESC LIMIT 1
         ) latest ON TRUE
         WHERE mine.user_id = $1
         ORDER BY COALESCE(latest.created_at, c.created_at) DESC`,
        [req.user.id],
      );
      res.json({ chats: rows.map((chat) => ({ ...chat, peer_online: userSockets(chat.peer_id).size > 0 })) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/chats/direct", authenticate, async (req, res, next) => {
    let client;
    try {
      client = await pool.connect();
      const username = normalizeUsername(req.body?.username);
      const { rows: targetRows } = await client.query(
        "SELECT id, username, avatar_data, is_active FROM users WHERE username = $1",
        [username],
      );
      const target = targetRows[0];
      if (!target || !target.is_active) throw httpError(404, "El usuario no existe o no está disponible.");
      if (target.id === req.user.id) throw httpError(400, "No puedes iniciar un chat contigo mismo.");

      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock($1, $2)",
        [Math.min(req.user.id, target.id), Math.max(req.user.id, target.id)],
      );
      const { rows: existing } = await client.query(
        `SELECT c.id
         FROM chats c
         JOIN chat_members a ON a.chat_id = c.id AND a.user_id = $1
         JOIN chat_members b ON b.chat_id = c.id AND b.user_id = $2
         WHERE c.type = 'private'
           AND (SELECT COUNT(*) FROM chat_members m WHERE m.chat_id = c.id) = 2
         LIMIT 1`,
        [req.user.id, target.id],
      );
      let chatId = existing[0]?.id;
      if (!chatId) {
        const { rows } = await client.query("INSERT INTO chats (type) VALUES ('private') RETURNING id");
        chatId = rows[0].id;
        await client.query(
          "INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2), ($1, $3)",
          [chatId, req.user.id, target.id],
        );
      }
      await client.query("COMMIT");
      res.status(existing.length ? 200 : 201).json({
        chat: {
          id: chatId,
          type: "private",
          peer_id: target.id,
          peer_username: target.username,
          peer_avatar: target.avatar_data,
          peer_online: userSockets(target.id).size > 0,
        },
      });
    } catch (error) {
      await client?.query("ROLLBACK").catch(() => {});
      next(error);
    } finally {
      client?.release();
    }
  });

  app.get("/api/chats/:id/messages", authenticate, async (req, res, next) => {
    try {
      const chatId = Number(req.params.id);
      if (!Number.isSafeInteger(chatId) || chatId < 1) throw httpError(400, "Chat no válido.");
      const { rows: membership } = await pool.query(
        "SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2",
        [chatId, req.user.id],
      );
      if (!membership.length) throw httpError(403, "No perteneces a este chat.");
      const { rows } = await pool.query(
        `SELECT m.id, m.chat_id, m.content, m.message_type, m.created_at,
                u.id AS sender_id, u.username AS sender_username, u.avatar_data AS sender_avatar
         FROM messages m JOIN users u ON u.id = m.sender_id
         WHERE m.chat_id = $1 ORDER BY m.created_at DESC LIMIT 100`,
        [chatId],
      );
      res.json({ messages: rows.reverse() });
    } catch (error) {
      next(error);
    }
  });
}
