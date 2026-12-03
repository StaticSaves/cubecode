import jwt from "jsonwebtoken";

export function registerSocketHandlers({
  io,
  pool,
  jwtSecret,
  findActiveUser,
  httpError,
  onlineSockets,
  userSockets,
}) {
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== "string") throw httpError(401, "Se requiere una sesión.");
      const claims = jwt.verify(token, jwtSecret, { algorithms: ["HS256"] });
      socket.data.user = await findActiveUser(claims.sub);
      next();
    } catch (error) {
      next(new Error(error.status === 401 ? error.message : "Sesión no válida."));
    }
  });

  io.on("connection", (socket) => {
    const { id: userId, role } = socket.data.user;
    console.info("Cliente Socket.IO conectado.");
    socket.join(`user:${userId}`);
    if (!onlineSockets.has(userId)) onlineSockets.set(userId, new Set());
    onlineSockets.get(userId).add(socket.id);
    if (role === "admin") socket.join("admins");
    io.to("admins").emit("admin:users-changed");
    io.emit("user:status", { user_id: userId, online: true });

    socket.on("chat:join", async ({ chatId } = {}, acknowledge = () => {}) => {
      try {
        const parsedId = Number(chatId);
        if (!Number.isSafeInteger(parsedId) || parsedId < 1) throw httpError(400, "Chat no válido.");
        await findActiveUser(userId);
        const { rows } = await pool.query(
          "SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2",
          [parsedId, userId],
        );
        if (!rows.length) throw httpError(403, "No perteneces a este chat.");
        const room = `chat:${parsedId}`;
        await socket.join(room);
        socket.data.chatRooms ||= new Set();
        socket.data.chatRooms.add(room);
        acknowledge({ ok: true });
      } catch (error) {
        acknowledge({ ok: false, error: error.message || "No se pudo abrir el chat." });
      }
    });

    socket.on("message:send", async (payload = {}, acknowledge = () => {}) => {
      let client;
      try {
        client = await pool.connect();
        const chatId = Number(payload.chatId);
        const content = typeof payload.content === "string" ? payload.content.trim() : "";
        const messageType = payload.type === "code" ? "code" : payload.type === "text" ? "text" : "";
        if (!Number.isSafeInteger(chatId) || chatId < 1) throw httpError(400, "Chat no válido.");
        if (!messageType || !content || content.length > 4000) {
          throw httpError(400, "El mensaje debe tener 1–4000 caracteres y tipo text o code.");
        }
        const room = `chat:${chatId}`;
        if (!socket.data.chatRooms?.has(room)) throw httpError(403, "Abre el chat antes de enviar mensajes.");
        await client.query("BEGIN");
        const { rows: activeRows } = await client.query(
          "SELECT id, username, avatar_data, is_active FROM users WHERE id = $1 FOR SHARE",
          [userId],
        );
        if (!activeRows[0]?.is_active) throw httpError(401, "La cuenta está bloqueada.");
        const { rows: membership } = await client.query(
          "SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2",
          [chatId, userId],
        );
        if (!membership.length) throw httpError(403, "No perteneces a este chat.");
        const { rows } = await client.query(
          `INSERT INTO messages (chat_id, sender_id, content, message_type)
           VALUES ($1, $2, $3, $4)
           RETURNING id, chat_id, content, message_type, created_at`,
          [chatId, userId, content, messageType],
        );
        const { rows: recipients } = await client.query(
          `SELECT u.id, u.username, u.avatar_data
           FROM chat_members member
           JOIN users u ON u.id = member.user_id
           WHERE member.chat_id = $1 AND member.user_id <> $2 AND u.is_active = TRUE`,
          [chatId, userId],
        );
        await client.query("COMMIT");
        const message = {
          ...rows[0],
          sender_id: userId,
          sender_username: activeRows[0].username,
          sender_avatar: activeRows[0].avatar_data,
        };
        io.to(room).emit("message:new", message);
        for (const recipient of recipients) {
          io.to(`user:${recipient.id}`).emit("chat:updated", {
            chat: {
              id: chatId,
              type: "private",
              peer_id: userId,
              peer_username: activeRows[0].username,
              peer_avatar: activeRows[0].avatar_data,
              peer_online: true,
              last_content: message.content,
              last_message_type: message.message_type,
              last_message_at: message.created_at,
              last_sender_id: userId,
            },
            message,
          });
        }
        acknowledge({ ok: true, message });
      } catch (error) {
        await client?.query("ROLLBACK").catch(() => {});
        if (error.status === 401) socket.disconnect(true);
        acknowledge({ ok: false, error: error.message || "No se pudo enviar el mensaje." });
      } finally {
        client?.release();
      }
    });

    socket.on("disconnect", () => {
      const sockets = userSockets(userId);
      sockets.delete(socket.id);
      if (!sockets.size) {
        onlineSockets.delete(userId);
        io.emit("user:status", { user_id: userId, online: false });
      }
      io.to("admins").emit("admin:users-changed");
    });
  });
}
