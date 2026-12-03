import "dotenv/config";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import pg from "pg";
import { Server } from "socket.io";
import { registerSocketHandlers } from "./realtime/socket.js";
import { createAuthenticate, requireAdmin } from "./api/middleware/authenticate.js";
import { createUserLookup, httpError, normalizeUsername, publicUser } from "./api/http-error.js";
import { registerAdminRoutes } from "./api/routes/admin.js";
import { registerAuthRoutes } from "./api/routes/auth.js";
import { registerChatRoutes } from "./api/routes/chats.js";
import { registerUserRoutes } from "./api/routes/users.js";

const { Pool } = pg;
const dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(dirname, "..", "public");
const port = Number(process.env.PORT || 8080);
const dbPort = Number(process.env.DB_PORT || 5432);
const jwtSecret = process.env.JWT_SECRET;
const databaseUrl = process.env.DATABASE_URL;
const clientOrigin = process.env.CLIENT_ORIGIN || `http://localhost:${port}`;

const requiredDatabaseConfig = ["DB_HOST", "DB_USER", "DB_PASSWORD", "DB_NAME"];
const missingDatabaseConfig = databaseUrl
  ? []
  : requiredDatabaseConfig.filter((key) => !process.env[key]);
if (missingDatabaseConfig.length) {
  throw new Error(`Configura las variables de PostgreSQL: ${missingDatabaseConfig.join(", ")}.`);
}
if (!jwtSecret || jwtSecret.length < 32) throw new Error("JWT_SECRET debe tener al menos 32 caracteres aleatorios.");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT no es válido.");
if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) throw new Error("DB_PORT no es válido.");

const pool = new Pool(databaseUrl ? { connectionString: databaseUrl } : {
  host: process.env.DB_HOST,
  port: dbPort,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});
const dummyPasswordHash = bcrypt.hash("deadbox-invalid-password", 12);
const findActiveUser = createUserLookup(pool);
const authenticate = createAuthenticate({ jwtSecret, findActiveUser });
const app = express();
app.set("trust proxy", "loopback");
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: clientOrigin, methods: ["GET", "POST"] },
});
const onlineSockets = new Map();

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", "ws:", "wss:"],
      imgSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
}));
app.use(cors({ origin: clientOrigin, methods: ["GET", "POST", "PUT"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json({ limit: "16kb" }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
});

function userSockets(userId) {
  return onlineSockets.get(Number(userId)) || new Set();
}

async function ensureSchema() {
  const schema = await readFile(path.join(dirname, "database", "schema.sql"), "utf8");
  await pool.query(schema);
}

async function bootstrapAdmin() {
  const usernameValue = process.env.BOOTSTRAP_ADMIN_USERNAME;
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!usernameValue && !password) return;
  if (!usernameValue || !password) throw new Error("Configura ambas variables BOOTSTRAP_ADMIN_USERNAME y BOOTSTRAP_ADMIN_PASSWORD.");
  const username = normalizeUsername(usernameValue);
  if (password.length < 12 || Buffer.byteLength(password, "utf8") > 72) {
    throw new Error("BOOTSTRAP_ADMIN_PASSWORD debe tener al menos 12 caracteres y no superar 72 bytes UTF-8.");
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const { rows: inserted } = await pool.query(
    `INSERT INTO users (username, password_hash, role)
     VALUES ($1, $2, 'admin')
     ON CONFLICT (username) DO NOTHING
     RETURNING id`,
    [username, passwordHash],
  );
  if (inserted.length) {
    console.info(`Cuenta admin bootstrap creada: @${username}`);
  } else {
    const { rows } = await pool.query("SELECT role FROM users WHERE username = $1", [username]);
    if (rows[0]?.role === "admin") console.info(`Cuenta admin bootstrap existente: @${username}`);
    else console.warn(`@${username} ya existe como usuario normal; no se elevó su rol.`);
  }
}

registerAuthRoutes(app, { pool, authLimiter, authenticate, bcrypt, dummyPasswordHash, jwtSecret, httpError, normalizeUsername, publicUser });
registerUserRoutes(app, { pool, authenticate, httpError, normalizeUsername, userSockets });
registerChatRoutes(app, { pool, authenticate, httpError, normalizeUsername, userSockets });
registerAdminRoutes(app, { pool, authenticate, requireAdmin, httpError, publicUser, userSockets, onlineSockets, io });

app.get(["/", "/index.html"], (_req, res, next) => {
  res.sendFile(path.join(publicDir, "index.html"), (error) => { if (error) next(error); });
});

app.get("/sw.js", (_req, res, next) => {
  res.set("Service-Worker-Allowed", "/");
  res.set("Cache-Control", "no-cache");
  res.sendFile(path.join(publicDir, "sw.js"), (error) => { if (error) next(error); });
});

app.use(express.static(publicDir, { index: false }));
app.use((req, res) => res.status(404).json({ error: "No se encontró el recurso solicitado." }));
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error.code === "23505") return res.status(409).json({ error: "El usuario ya existe." });
  if (error.code === "23503" || error.code === "23514") return res.status(400).json({ error: "Los datos no cumplen las reglas del servidor." });
  if (!error.status) console.error("Error en el servidor:", error);
  res.status(error.status || 500).json({ error: error.status ? error.message : "Error interno del servidor." });
});

registerSocketHandlers({ io, pool, jwtSecret, findActiveUser, httpError, onlineSockets, userSockets });

async function start() {
  await pool.query("SELECT 1");
  console.info(`PostgreSQL conectado: ${process.env.DB_HOST}:${dbPort}/${process.env.DB_NAME}`);
  await ensureSchema();
  console.info("Esquema PostgreSQL verificado.");
  await bootstrapAdmin();
  httpServer.listen(port, () => console.info(`API y Socket.IO escuchando en http://localhost:${port}`));
}

start().catch(async (error) => {
  console.error("No se pudo iniciar DEADBOX:", error);
  await pool.end();
  process.exitCode = 1;
});

async function shutdown(signal) {
  console.info(`${signal}: cerrando DEADBOX...`);
  io.close();
  await pool.end();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
