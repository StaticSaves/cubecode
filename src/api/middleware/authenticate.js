import jwt from "jsonwebtoken";
import { httpError } from "../http-error.js";

export function createAuthenticate({ jwtSecret, findActiveUser }) {
  return async function authenticate(req, _res, next) {
    try {
      const token = req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (!token) throw httpError(401, "Se requiere una sesión.");
      const claims = jwt.verify(token, jwtSecret, { algorithms: ["HS256"] });
      req.user = await findActiveUser(claims.sub);
      next();
    } catch (error) {
      if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
        next(httpError(401, "La sesión ha expirado. Inicia sesión de nuevo."));
      } else {
        next(error);
      }
    }
  };
}

export function requireAdmin(req, _res, next) {
  if (req.user?.role !== "admin") return next(httpError(403, "Se requiere el rol de administrador."));
  next();
}
