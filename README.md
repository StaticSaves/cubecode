# DEADBOX

Aplicación de mensajería de tiempo real con interfaz industrial 8-bit, cliente SPA, Express, Socket.IO y PostgreSQL. Las cuentas usan únicamente un `@usuario` y contraseña; no se solicitan correos ni teléfonos.

## Requisitos

- Node.js 20 o posterior
- PostgreSQL 14 o posterior

## Puesta en marcha

1. Crea una base de datos y un usuario de PostgreSQL para DEADBOX.
2. Copia `.env.example` a `.env` y configura `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` y `DB_NAME`. Para una instalación local estándar usa `localhost`, `5432`, `postgres` y `deadbox_db`. Configura también `JWT_SECRET` con un secreto aleatorio de al menos 32 caracteres y `CLIENT_ORIGIN` con el origen del cliente.
3. Configura `BOOTSTRAP_ADMIN_USERNAME` y `BOOTSTRAP_ADMIN_PASSWORD` para crear la primera cuenta administradora. La contraseña debe tener al menos 12 caracteres y no superar 72 bytes UTF-8 (límite de bcrypt). No uses `admin` como única medida de control de acceso.
4. Instala dependencias e inicia el servidor:

   ```sh
   npm install
   npm start
   ```

5. Abre `http://localhost:8080`. El servidor crea/verifica las tablas de `src/database/schema.sql` al arrancar. `DB_PORT` acepta el puerto personalizado de PostgreSQL; si no se define, usa `5432`.

## Estructura

```text
public/                  Cliente web y recursos estáticos
src/
  api/
    middleware/          Autenticación y autorización
    routes/              Endpoints agrupados por dominio
    http-error.js        Validaciones y utilidades HTTP compartidas
  database/              Esquema PostgreSQL
  realtime/              Eventos y autenticación Socket.IO
  server.js              Configuración HTTP y arranque
server.js                Entrada compatible con el comando node server.js
```

Los routers de la API están organizados en `src/api/routes/` por funcionalidad (`auth`, `users`, `chats` y `admin`); los eventos en tiempo real se gestionan por separado en `src/realtime/socket.js`.

La cuenta bootstrap solo se crea cuando el nombre no existe. No eleva automáticamente una cuenta de usuario preexistente. Si no existen las variables bootstrap, el registro crea únicamente usuarios con rol `user`. El registro público nunca asigna privilegios.

Si el nombre bootstrap ya pertenecía a una cuenta normal, inicia sesión y verifica su identidad antes de promoverla mediante una operación controlada de base de datos:

```sql
UPDATE users SET role = 'admin' WHERE username = 'usuario_verificado';
```

## API

- `POST /api/auth/register` — `{ "username": "usuario", "password": "..." }`
- `POST /api/auth/login` — devuelve un token JWT y el perfil público
- `GET /api/auth/me` — valida la sesión vigente
- `GET /api/users/search?username=ana` — busca usuarios activos
- `POST /api/chats/direct` — `{ "username": "ana" }`; crea o devuelve el chat privado
- `GET /api/chats` y `GET /api/chats/:id/messages` — chats e historial del usuario autenticado
- `PUT /api/users/me/avatar` — guarda los 144 píxeles del avatar
- `GET /api/admin/users` — usuarios, estado de conexión y métricas; requiere rol `admin`
- `PUT /api/admin/users/:id/block` — `{ "blocked": true }` o `{ "is_active": false }`; requiere rol `admin`

La API exige `Authorization: Bearer <token>` en los endpoints autenticados. Las sesiones JWT duran 12 horas; cada petición y conexión Socket.IO vuelve a comprobar que el usuario siga activo.

## Socket.IO

El cliente se autentica con el token de sesión, solicita acceso a un chat y transmite eventos `message:send`, `message:new`, `chat:join`, `user:status` y `admin:users-changed`. Al enviar un mensaje, el servidor también emite `chat:updated` a una sala privada de cada destinatario conectado para que la conversación y su último mensaje aparezcan inmediatamente en la bandeja, aunque todavía no haya abierto el chat. Los mensajes nuevos actualizan solo la fila correspondiente y se agregan al final del historial sin reconstruir el chat activo. Muestran un contador de no leídos y, si el navegador tiene permiso y la página está en segundo plano, una notificación del sistema mediante un service worker (incluidos navegadores móviles compatibles). El permiso se puede activar desde Ajustes. Las notificaciones requieren HTTPS (o localhost) y no llegan si el navegador cerró la conexión; para eso se necesita integrar Web Push. La lista se carga desde PostgreSQL al iniciar sesión, así que los mensajes enviados mientras el usuario estaba desconectado también aparecen al volver. El editor de avatares ofrece 32 colores y guarda el diseño personalizado en la cuenta. El servidor verifica membresía y persiste cada mensaje antes de emitirlo. Bloquear una cuenta actualiza PostgreSQL y desconecta sus sockets activos.

## Notas de seguridad y operación

- Los hashes se generan con bcryptjs; los registros públicos nunca pueden escoger su rol.
- Mantén `.env` fuera del control de versiones y usa HTTPS en producción. `localStorage` es accesible para JavaScript del navegador; protege el origen contra XSS y cierra sesión en equipos compartidos.
- Los mensajes se almacenan en PostgreSQL como texto normal. Esta aplicación **no implementa cifrado de extremo a extremo**.
- El estado de presencia de Socket.IO vive en memoria de un único proceso. Para varias instancias, configura un adaptador Socket.IO compartido y un mecanismo de presencia compartido antes de escalar horizontalmente.
- Los adjuntos y chats de grupo no están implementados. El esquema reserva `group`, pero la API expone solo mensajes de texto y código en chats directos.
