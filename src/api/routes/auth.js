import jwt from "jsonwebtoken";

export function registerAuthRoutes(app, {
  pool,
  authLimiter,
  authenticate,
  bcrypt,
  dummyPasswordHash,
  jwtSecret,
  httpError,
  normalizeUsername,
  publicUser,
}) {
  const makeToken = (user) => jwt.sign(
    { sub: String(user.id) },
    jwtSecret,
    { algorithm: "HS256", expiresIn: "12h" },
  );

  app.post("/api/auth/register", authLimiter, async (req, res, next) => {
    try {
      const username = normalizeUsername(req.body?.username);
      const password = req.body?.password;
      if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password, "utf8") > 72) {
        throw httpError(400, "La contraseña debe tener al menos 8 caracteres y no superar 72 bytes UTF-8.");
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const { rows } = await pool.query(
        `INSERT INTO users (username, password_hash)
         VALUES ($1, $2)
         RETURNING id, username, role, is_active, avatar_data, created_at`,
        [username, passwordHash],
      );
      const user = rows[0];
      res.status(201).json({ token: makeToken(user), user: publicUser(user) });
    } catch (error) {
      if (error.code === "23505") return next(httpError(409, "Ese @usuario ya está registrado."));
      next(error);
    }
  });

  app.post("/api/auth/login", authLimiter, async (req, res, next) => {
    try {
      const username = normalizeUsername(req.body?.username);
      const password = req.body?.password;
      if (typeof password !== "string" || Buffer.byteLength(password, "utf8") > 72) {
        throw httpError(400, "Credenciales no válidas.");
      }
      const { rows } = await pool.query(
        "SELECT id, username, password_hash, role, is_active, avatar_data, created_at FROM users WHERE username = $1",
        [username],
      );
      const user = rows[0];
      const fallbackHash = await dummyPasswordHash;
      const validPassword = await bcrypt.compare(password, user?.password_hash || fallbackHash);
      if (!user || !validPassword || !user.is_active) {
        throw httpError(401, "Usuario o contraseña incorrectos, o cuenta bloqueada.");
      }
      res.json({ token: makeToken(user), user: publicUser(user) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/auth/me", authenticate, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        "SELECT id, username, role, is_active, avatar_data, created_at FROM users WHERE id = $1",
        [req.user.id],
      );
      res.json({ user: publicUser(rows[0]) });
    } catch (error) {
      next(error);
    }
  });
}
