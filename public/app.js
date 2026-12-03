const STORAGE = {
  accounts: "deadbox.accounts",
  active: "deadbox.activeAccount",
  settings: "deadbox.settings",
};

const PALETTE = [
  "#0b0e10", "#4ce0f7", "#f4c430", "#ff6868", "#69e6a6", "#a58bff", "#f2f5f7",
  "#18232b", "#174c5a", "#126f85", "#88e8f4", "#1a355e", "#3267b2", "#7ca9f5",
  "#332454", "#7144a8", "#c5a0ff", "#57263e", "#b94370", "#f28aa8", "#71351f",
  "#c66a34", "#f5a85b", "#57431b", "#a88925", "#f4df77", "#1d4936", "#33865b",
  "#9bdc79", "#454c55", "#8a949e", "#ffffff",
];
const API_BASE = "/api";
const app = document.querySelector("#app");
const modalRoot = document.querySelector("#modal-root");
const toastRoot = document.querySelector("#toast-root");
const mobileLayoutQuery = window.matchMedia("(max-width: 720px)");
let notificationServiceWorkerPromise;

const state = {
  accounts: readJson(STORAGE.accounts, []),
  activeUsername: localStorage.getItem(STORAGE.active) || "",
  token: "",
  user: null,
  chats: [],
  messages: new Map(),
  unreadChats: new Map(),
  notifiedMessages: new Set(),
  contacts: [],
  adminUsers: [],
  adminMetrics: { total_users: 0, total_messages: 0, total_chats: 0 },
  activeChat: null,
  view: "chats",
  authMode: "login",
  composingCode: false,
  socket: null,
  settings: readJson(STORAGE.settings, { collapsed: false, highContrast: false, sound: true }),
  searchTimer: 0,
  searchRequest: 0,
  avatarDraft: null,
};

function readJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch (error) {
    console.warn(`No se pudo leer el almacenamiento local (${key}).`, error);
    return fallback;
  }
}

function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.error(`No se pudo guardar en el almacenamiento local (${key}).`, error);
    toast("No se pudo guardar en este navegador.");
  }
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function normalizeUsername(value = "") {
  return String(value).trim().replace(/^@/, "").toLowerCase();
}

function parseAvatar(value) {
  if (Array.isArray(value) && value.length === 144
    && value.every((pixel) => Number.isInteger(pixel) && pixel >= 0 && pixel < PALETTE.length)) return value;
  if (typeof value === "string") {
    const parsed = value.split(",").map(Number);
    if (parsed.length === 144 && parsed.every((pixel) => Number.isInteger(pixel) && pixel >= 0 && pixel < PALETTE.length)) return parsed;
  }
  return Array.from({ length: 144 }, (_, i) => ((i % 12 > 3 && i % 12 < 8 && Math.floor(i / 12) > 2 && Math.floor(i / 12) < 10) ? 1 : 0));
}

function avatarMarkup(person, size = "") {
  return `<canvas class="avatar ${size}" width="12" height="12" data-avatar="${parseAvatar(person?.avatar_data).join(",")}" aria-label="Avatar de @${escapeHtml(person?.username || "anon")}"></canvas>`;
}

function drawAvatarCanvases(scope = document) {
  scope.querySelectorAll("canvas[data-avatar]").forEach((canvas) => {
    const context = canvas.getContext("2d");
    const pixels = canvas.dataset.avatar.split(",").map(Number);
    if (!context || pixels.length !== 144) return;
    pixels.forEach((color, index) => {
      context.fillStyle = PALETTE[color] || PALETTE[0];
      context.fillRect(index % 12, Math.floor(index / 12), 1, 1);
    });
  });
}

function toast(message) {
  const element = document.createElement("div");
  element.className = "toast";
  element.textContent = message;
  toastRoot.append(element);
  window.setTimeout(() => element.remove(), 3500);
}

async function enableMessageNotifications() {
  if (!("Notification" in window)) {
    toast("Este navegador no admite notificaciones del sistema.");
    return;
  }
  if (Notification.permission === "granted") {
    toast("Las notificaciones de mensajes ya están activadas.");
    return;
  }
  if (Notification.permission === "denied") {
    toast("Permite las notificaciones de DEADBOX en los ajustes del navegador.");
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    toast(permission === "granted"
      ? "Notificaciones de mensajes activadas."
      : "No se concedió permiso para las notificaciones.");
  } catch (error) {
    console.warn("No se pudo solicitar permiso para las notificaciones.", error);
    toast("No se pudo activar las notificaciones en este navegador.");
  }
}

async function notifyIncomingMessage(chat, message) {
  const isOpen = state.view === "chats" && Number(state.activeChat?.id) === Number(chat.id);
  if (!isOpen) {
    const chatId = Number(chat.id);
    state.unreadChats.set(chatId, (state.unreadChats.get(chatId) || 0) + 1);
    toast(`Nuevo mensaje de @${chat.peer_username}.`);
  }
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    const options = {
      body: message.message_type === "code" ? "Te enviaron un bloque de código." : message.content,
      tag: `deadbox-chat-${chat.id}`,
      renotify: true,
      data: { chatId: Number(chat.id) },
    };
    try {
      notificationServiceWorkerPromise ||= registerNotificationServiceWorker();
      const registration = await notificationServiceWorkerPromise;
      if (registration) {
        await registration.showNotification(`Nuevo mensaje de @${chat.peer_username}`, options);
        return;
      }
      const notification = new Notification(`Nuevo mensaje de @${chat.peer_username}`, options);
      notification.onclick = () => {
        window.focus();
        const currentChat = state.chats.find((item) => Number(item.id) === Number(chat.id)) || chat;
        openChat(currentChat);
        notification.close();
      };
    } catch (error) {
      console.warn("No se pudo mostrar la notificación de mensaje.", error);
      toast("No se pudo mostrar la notificación del navegador.");
    }
  }
}

function registerNotificationServiceWorker() {
  if (!("serviceWorker" in navigator)) return Promise.resolve(null);
  return navigator.serviceWorker.register("/sw.js")
    .then(() => navigator.serviceWorker.ready)
    .catch((error) => {
      console.warn("No se pudo registrar el servicio de notificaciones.", error);
      return null;
    });
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
  const response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && state.token && path !== "/auth/login" && path !== "/auth/register") {
      signOut({ removeAccount: true, message: "La sesión caducó o la cuenta fue bloqueada." });
    }
    throw new Error(payload.error || `Error del servidor (${response.status}).`);
  }
  return payload;
}

function saveCurrentAccount() {
  if (!state.user || !state.token) return;
  state.accounts = state.accounts.filter((account) => account.username !== state.user.username);
  state.accounts.unshift({ username: state.user.username, token: state.token });
  state.accounts = state.accounts.slice(0, 5);
  saveJson(STORAGE.accounts, state.accounts);
  localStorage.setItem(STORAGE.active, state.user.username);
}

function clearSession() {
  state.socket?.disconnect();
  state.socket = null;
  state.token = "";
  state.user = null;
  state.chats = [];
  state.messages.clear();
  state.unreadChats.clear();
  state.notifiedMessages.clear();
  state.activeChat = null;
  state.view = "chats";
  localStorage.removeItem(STORAGE.active);
}

function signOut({ removeAccount = false, message = "" } = {}) {
  const username = state.user?.username || state.activeUsername;
  if (removeAccount && username) {
    state.accounts = state.accounts.filter((account) => account.username !== username);
    saveJson(STORAGE.accounts, state.accounts);
  }
  clearSession();
  renderAuth();
  if (message) toast(message);
}

function connectSocket() {
  if (typeof window.io !== "function") {
    toast("No se cargó Socket.IO. Comprueba que el cliente se sirve desde DEADBOX.");
    return;
  }
  state.socket?.disconnect();
  state.socket = window.io({ auth: { token: state.token }, reconnection: true });
  let hasConnected = false;
  state.socket.on("connect", () => {
    document.querySelector(".network-indicator")?.classList.remove("offline");
    const status = document.querySelector(".network-indicator");
    if (status) status.textContent = "EN LÍNEA";
    if (state.activeChat) joinChat(state.activeChat.id);
    if (hasConnected) loadChats();
    hasConnected = true;
  });
  state.socket.on("disconnect", () => {
    const status = document.querySelector(".network-indicator");
    if (status) {
      status.classList.add("offline");
      status.textContent = "DESCONECTADO";
    }
  });
  state.socket.on("connect_error", (error) => {
    if (/bloquead|sesión|session/i.test(error.message)) signOut({ removeAccount: true, message: "Sesión rechazada por el servidor." });
  });
  state.socket.on("account:blocked", (event) => {
    signOut({ removeAccount: true, message: event?.message || "Tu cuenta fue bloqueada." });
  });
  state.socket.on("message:new", (message) => receiveMessage(message));
  state.socket.on("chat:updated", ({ chat, message } = {}) => {
    if (!chat || !message) return;
    const chatId = Number(chat.id);
    const existingIndex = state.chats.findIndex((item) => Number(item.id) === chatId);
    if (existingIndex === -1) {
      state.chats = [chat, ...state.chats];
    } else {
      state.chats[existingIndex] = { ...state.chats[existingIndex], ...chat };
    }
    receiveMessage(message);
  });
  state.socket.on("user:status", (status) => {
    state.chats = state.chats.map((chat) => chat.peer_id === status.user_id
      ? { ...chat, peer_online: status.online }
      : chat);
    if (state.user?.role === "admin" && state.view === "admin") loadAdminUsers();
  });
  state.socket.on("admin:users-changed", () => {
    if (state.user?.role === "admin" && state.view === "admin") loadAdminUsers();
  });
}

async function restoreSession() {
  const stored = state.accounts.find((account) => account.username === state.activeUsername);
  if (!stored?.token) {
    clearSession();
    renderAuth();
    return;
  }
  state.token = stored.token;
  try {
    const { user } = await api("/auth/me");
    state.user = user;
    state.activeUsername = user.username;
    saveCurrentAccount();
    connectSocket();
    await loadChats();
  } catch (error) {
    if (state.user) return;
    state.accounts = state.accounts.filter((account) => account.username !== stored.username);
    saveJson(STORAGE.accounts, state.accounts);
    clearSession();
    renderAuth();
    if (!/sesión|session/i.test(error.message)) toast(error.message);
  }
}

async function loadChats() {
  try {
    const { chats } = await api("/chats");
    const currentChats = new Map(state.chats.map((chat) => [Number(chat.id), chat]));
    state.chats = chats.map((chat) => {
      const current = currentChats.get(Number(chat.id));
      if (!current) return chat;
      const currentTime = new Date(current.last_message_at || current.created_at || 0).getTime();
      const serverTime = new Date(chat.last_message_at || chat.created_at || 0).getTime();
      return currentTime > serverTime ? { ...chat, ...current } : { ...current, ...chat };
    });
    for (const chat of currentChats.values()) {
      if (!state.chats.some((item) => Number(item.id) === Number(chat.id))) state.chats.push(chat);
    }
    if (state.activeChat && !state.chats.some((chat) => Number(chat.id) === Number(state.activeChat.id))) state.activeChat = null;
    render();
  } catch (error) {
    toast(error.message);
  }
}

function joinChat(chatId) {
  return new Promise((resolve) => {
    if (!state.socket?.connected) return resolve(false);
    state.socket.emit("chat:join", { chatId }, (response) => {
      if (!response?.ok) toast(response?.error || "No se pudo abrir el canal.");
      resolve(Boolean(response?.ok));
    });
  });
}

async function openChat(chat) {
  state.activeChat = chat;
  state.view = "chats";
  state.unreadChats.delete(Number(chat.id));
  app.classList.remove("show-chat-list");
  render();
  const joined = await joinChat(chat.id);
  try {
    const { messages } = await api(`/chats/${chat.id}/messages`);
    const current = state.messages.get(chat.id) || [];
    const merged = new Map([...messages, ...current].map((message) => [String(message.id), message]));
    state.messages.set(chat.id, [...merged.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at)));
    render();
    if (!joined && state.socket?.connected) await joinChat(chat.id);
  } catch (error) {
    toast(error.message);
  }
}

function renderAuth() {
  app.className = "app-shell auth-shell";
  app.innerHTML = `
    <section class="auth-card" aria-label="Acceso a DEADBOX">
      <div class="auth-brand">[ DEADBOX ]</div>
      <p class="auth-tagline">MENSAJERÍA EN TIEMPO REAL · SOLO @USUARIO</p>
      <div class="hazard-stripe" style="margin-top:19px"></div>
      <div class="auth-tabs">
        <button class="auth-tab ${state.authMode === "login" ? "active" : ""}" data-action="auth-mode" data-mode="login">Iniciar sesión</button>
        <button class="auth-tab ${state.authMode === "register" ? "active" : ""}" data-action="auth-mode" data-mode="register">Crear cuenta</button>
      </div>
      <form id="auth-form" class="auth-fields">
        <label class="form-field"><span class="form-label">@usuario único</span><input class="form-input" name="username" required minlength="3" maxlength="24" pattern="@?[A-Za-z0-9_]+" autocomplete="username" placeholder="ej. ghostbyte"></label>
        <label class="form-field"><span class="form-label">Contraseña</span><input class="form-input" name="password" type="password" required minlength="8" maxlength="128" autocomplete="${state.authMode === "login" ? "current-password" : "new-password"}" placeholder="mínimo 8 caracteres"></label>
        <div class="security-note">La contraseña se valida en el servidor y se guarda como hash. Tu sesión usa un token en localStorage; este prototipo no implementa cifrado de extremo a extremo.</div>
        <button class="primary-button" type="submit">${state.authMode === "login" ? "INICIAR SESIÓN →" : "CREAR IDENTIDAD →"}</button>
        ${state.accounts.length ? `<div class="drawer-section"><div class="section-heading">CUENTAS GUARDADAS EN ESTE NAVEGADOR</div>${state.accounts.map((account) => `<button class="account-card" type="button" data-action="switch-account" data-username="${escapeHtml(account.username)}"><span class="account-label">@${escapeHtml(account.username)}</span><span class="chat-time">REANUDAR</span></button>`).join("")}</div>` : ""}
      </form>
    </section>`;
}

function renderMessage(message) {
  const own = Number(message.sender_id) === Number(state.user.id);
  const person = own ? state.user : {
    username: message.sender_username,
    avatar_data: message.sender_avatar || state.activeChat?.peer_avatar,
  };
  const date = new Date(message.created_at);
  const time = Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" });
  const code = message.message_type === "code";
  return `<article class="message-row ${own ? "own" : ""}" data-message-id="${escapeHtml(message.id)}">
    ${avatarMarkup(person, "small")}
    <div class="message-content">
      ${own ? "" : `<div class="message-author">${escapeHtml(person.username || "")}</div>`}
      ${code ? `<pre class="message-code"><code>${escapeHtml(message.content)}</code></pre>` : `<div class="message-text">${escapeHtml(message.content)}</div>`}
      <time class="message-time">${escapeHtml(time)}</time>
    </div>
  </article>`;
}

function renderChatRows() {
  return state.chats.map((chat) => {
    const messages = state.messages.get(chat.id) || [];
    const latest = messages[messages.length - 1];
    const preview = latest
      ? `${Number(latest.sender_id) === Number(state.user.id) ? "Tú: " : ""}${latest.message_type === "code" ? "[ código ]" : latest.content}`
      : chat.last_content
        ? `${Number(chat.last_sender_id) === Number(state.user.id) ? "Tú: " : ""}${chat.last_message_type === "code" ? "[ código ]" : chat.last_content}`
        : "Canal listo · sin mensajes";
    const person = { username: chat.peer_username, avatar_data: chat.peer_avatar };
    const latestAt = latest?.created_at || chat.last_message_at;
    const time = latestAt ? new Date(latestAt).toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" }) : "";
    const unread = state.unreadChats.get(Number(chat.id)) || 0;
    return `<button class="chat-row ${state.activeChat?.id === chat.id ? "active" : ""}" data-action="open-chat" data-chat-id="${chat.id}">
      ${avatarMarkup(person)}
      <span class="chat-copy"><span class="chat-name-row"><span class="chat-name">@${escapeHtml(chat.peer_username)}</span><span class="chat-time">${escapeHtml(time)}</span></span><span class="chat-preview">${escapeHtml(preview)}</span></span>${unread ? `<span class="unread-badge" aria-label="${unread} mensajes sin leer">${unread > 99 ? "99+" : unread}</span>` : ""}
    </button>`;
  }).join("") || `<div class="list-empty">No tienes conversaciones.<br>Busca un @usuario para iniciar un chat.</div>`;
}

function updateChatList() {
  state.chats.sort((a, b) => new Date(b.last_message_at || b.created_at || 0) - new Date(a.last_message_at || a.created_at || 0));
  const list = document.querySelector("#chat-list");
  if (list) {
    const scrollTop = list.scrollTop;
    list.innerHTML = renderChatRows();
    list.scrollTop = scrollTop;
    drawAvatarCanvases(list);
  }
  const count = document.querySelector(".chat-count");
  if (count) count.textContent = `${state.chats.length} CHATS`;
}

function receiveMessage(message) {
  if (!message || !Number.isSafeInteger(Number(message.chat_id))) return;
  const chatId = Number(message.chat_id);
  const messages = state.messages.get(chatId) || [];
  const isNew = !messages.some((item) => String(item.id) === String(message.id));
  if (isNew) {
    messages.push(message);
    messages.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    state.messages.set(chatId, messages);
  }

  const chat = state.chats.find((item) => Number(item.id) === chatId);
  if (chat) {
    chat.last_content = message.content;
    chat.last_message_type = message.message_type;
    chat.last_message_at = message.created_at;
    chat.last_sender_id = message.sender_id;
    if (Number(state.activeChat?.id) === chatId) {
      state.activeChat = chat;
    }
  }

  const stream = document.querySelector("#message-stream");
  const isOpen = state.view === "chats" && Number(state.activeChat?.id) === chatId;
  const alreadyRendered = stream && [...stream.querySelectorAll("[data-message-id]")]
    .some((element) => element.dataset.messageId === String(message.id));
  if (isOpen && stream && isNew && !alreadyRendered) {
    const wasNearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 120;
    stream.querySelector(".conversation-empty")?.remove();
    const container = document.createElement("div");
    container.innerHTML = renderMessage(message);
    const rendered = container.firstElementChild;
    stream.append(rendered);
    drawAvatarCanvases(rendered);
    if (wasNearBottom) stream.scrollTop = stream.scrollHeight;
  }

  if (chat && Number(message.sender_id) !== Number(state.user?.id)
    && !state.notifiedMessages.has(String(message.id))) {
    state.notifiedMessages.add(String(message.id));
    if (state.notifiedMessages.size > 500) {
      state.notifiedMessages.delete(state.notifiedMessages.values().next().value);
    }
    void notifyIncomingMessage(chat, message);
  }
  if (chat) updateChatList();
  if (state.user?.role === "admin" && state.view === "admin") loadAdminUsers();
}

function renderAdminDashboard() {
  const metrics = state.adminMetrics;
  return `<section class="admin-dashboard">
    <header class="admin-heading"><div><div class="eyebrow">CONTROL DE ACCESO</div><h2 class="admin-title">ADMIN / USUARIOS</h2></div><button class="secondary-button" data-action="refresh-admin">↻ ACTUALIZAR</button></header>
    <div class="metric-grid">
      <article class="metric-card"><span class="micro-label">Usuarios registrados</span><strong>${metrics.total_users}</strong></article>
      <article class="metric-card"><span class="micro-label">Mensajes persistidos</span><strong>${metrics.total_messages}</strong></article>
      <article class="metric-card"><span class="micro-label">Chats activos</span><strong>${metrics.total_chats}</strong></article>
    </div>
    <div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>IDENTIDAD</th><th>CONEXIÓN</th><th>CUENTA</th><th>ROL</th><th>ACCESO</th></tr></thead>
      <tbody>${state.adminUsers.map((user) => `<tr>
        <td><span class="admin-user">@${escapeHtml(user.username)}</span><span class="admin-date">${escapeHtml(new Date(user.created_at).toLocaleDateString("es"))}</span></td>
        <td><span class="network-indicator ${user.online ? "" : "offline"}">${user.online ? "EN LÍNEA" : "OFFLINE"}</span></td>
        <td><span class="account-status ${user.is_active ? "status-active" : "status-blocked"}">${user.is_active ? "OPERATIVO" : "BLOQUEADO"}</span></td>
        <td><span class="role-badge">${escapeHtml(user.role.toUpperCase())}</span></td>
        <td><button class="small-button ${user.is_active ? "danger-button" : "primary-button"}" data-action="toggle-user" data-user-id="${user.id}" data-blocked="${user.is_active}" ${Number(user.id) === Number(state.user.id) ? "disabled title='No puedes cambiar tu propio acceso'" : ""}>${user.is_active ? "BLOQUEAR" : "DESBLOQUEAR"}</button></td>
      </tr>`).join("") || `<tr><td colspan="5" class="list-empty">No hay usuarios registrados.</td></tr>`}</tbody>
    </table></div>
    <div class="security-note">Los cambios de acceso se aplican en PostgreSQL y desconectan inmediatamente las sesiones activas del usuario bloqueado.</div>
  </section>`;
}

function render() {
  if (!state.user) return renderAuth();
  const collapsed = state.settings.collapsed ? "drawer-collapsed" : "";
  const contrast = state.settings.highContrast ? "high-contrast" : "";
  const isMobile = mobileLayoutQuery.matches;
  const isAdmin = state.user.role === "admin";
  if (!isAdmin && state.view === "admin") state.view = "chats";
  const showChatList = isMobile && state.view !== "admin"
    && (app.classList.contains("show-chat-list") || !state.activeChat);
  const activeChat = state.activeChat;
  const messages = activeChat ? state.messages.get(activeChat.id) || [] : [];
  const profile = { ...state.user, avatar_data: state.user.avatar_data };

  app.className = `app-shell ${collapsed} ${contrast} ${showChatList ? "show-chat-list" : ""}`;
  app.innerHTML = `
    <aside class="drawer" aria-label="Menú principal">
      <div class="brand-row"><div class="brand"><span class="brand-mark">D</span><span class="brand-word">DEADBOX</span></div><button class="icon-button" data-action="collapse" aria-label="Colapsar menú">☰</button></div>
      <section class="profile-card"><div class="profile-head">${avatarMarkup(profile, "large")}<div class="profile-copy"><div class="micro-label">${escapeHtml(state.user.role.toUpperCase())}</div><div class="profile-name">@${escapeHtml(state.user.username)}</div><div class="handle">${state.user.is_active ? "ACCESO OPERATIVO" : "BLOQUEADO"}</div></div><button class="icon-button profile-copy" data-action="avatar" aria-label="Editar avatar" title="Avatar Studio">✎</button></div>
        <div class="profile-actions"><button class="small-button" data-action="accounts">▣ CUENTAS</button><button class="small-button" data-action="add-account">＋ AÑADIR</button></div>
      </section>
      <section class="drawer-section"><div class="section-heading">CUENTAS GUARDADAS <span>${state.accounts.length}</span></div>
        ${state.accounts.filter((account) => account.username !== state.user.username).slice(0, 3).map((account) => `<button class="account-card" data-action="switch-account" data-username="${escapeHtml(account.username)}"><span class="account-label">@${escapeHtml(account.username)}</span></button>`).join("") || `<div class="muted">Sin cuentas adicionales</div>`}
      </section>
      <nav class="drawer-nav" aria-label="Navegación">
        <button class="nav-button ${state.view === "chats" ? "active" : ""}" data-action="show-chats"><span class="nav-icon">▤</span><span class="nav-label">Conversaciones</span></button>
        <button class="nav-button" data-action="avatar"><span class="nav-icon">▦</span><span class="nav-label">Avatar Studio</span></button>
        ${isAdmin ? `<button class="nav-button ${state.view === "admin" ? "active" : ""}" data-action="show-admin"><span class="nav-icon">⌘</span><span class="nav-label">Administración</span></button>` : ""}
        <button class="nav-button" data-action="settings"><span class="nav-icon">⚙</span><span class="nav-label">Ajustes</span></button>
        <button class="nav-button" data-action="theme"><span class="nav-icon">◐</span><span class="nav-label">${state.settings.highContrast ? "Contraste normal" : "Alto contraste"}</span></button>
      </nav>
      <section class="network-card"><div class="network-line"><span class="micro-label">Socket.IO</span><span class="network-indicator ${state.socket?.connected ? "" : "offline"}">${state.socket?.connected ? "EN LÍNEA" : "CONECTANDO"}</span></div><div class="hazard-stripe"></div><div class="network-note">API autenticada · PostgreSQL persistente</div></section>
    </aside>
    <section class="chat-list-panel" aria-label="Conversaciones">
      <div class="panel-topline"><h1 class="panel-title">MENSAJES</h1><span class="chat-count">${state.chats.length} CHATS</span><button class="text-button" data-action="enable-notifications" aria-label="Activar notificaciones" title="Activar notificaciones">AVISOS</button></div>
      <label class="search-wrap"><span class="search-icon">⌕</span><input id="contact-search" class="search-input" type="search" autocomplete="off" placeholder="Buscar @usuario..." aria-label="Buscar usuario"><button class="text-button" data-action="new-chat" aria-label="Nuevo chat">＋</button></label>
      <div class="search-hint">DIRECTORIO · USUARIOS ACTIVOS</div>
      <div id="chat-list" class="chat-list">${renderChatRows()}</div>
      <div id="contact-results" class="chat-list" hidden></div>
    </section>
    <section class="conversation-panel" aria-label="${state.view === "admin" ? "Panel de administración" : "Conversación activa"}">
      ${state.view === "admin"
        ? renderAdminDashboard()
        : `<header class="conversation-header">
          <button class="icon-button mobile-menu" data-action="mobile-menu" aria-label="Abrir menú">☰</button>
          <button class="icon-button mobile-back" data-action="back-to-list" aria-label="Volver a conversaciones">←</button>
          ${activeChat ? `${avatarMarkup({ username: activeChat.peer_username, avatar_data: activeChat.peer_avatar })}<div class="header-copy"><h2 class="conversation-title">@${escapeHtml(activeChat.peer_username)}</h2><div class="conversation-handle">${activeChat.peer_online ? "en línea" : "canal privado · Socket.IO"}</div></div><div class="header-actions"><button class="icon-button" data-action="chat-info" aria-label="Información del chat">⋯</button></div>` : `<div class="conversation-empty"><div class="empty-glyph">▧</div><h2>CANAL EN ESPERA</h2><p>Busca un @usuario activo para iniciar una conversación privada.</p></div>`}
        </header>
        ${activeChat ? `<div id="message-stream" class="message-stream"><div class="day-divider">— HISTORIAL PERSISTIDO · HOY —</div>${messages.map(renderMessage).join("") || `<div class="conversation-empty"><div class="empty-glyph">▧</div><h2>CANAL EN ESPERA</h2><p>Envía el primer mensaje para iniciar la conversación.</p></div>`}</div>
        <form id="composer" class="composer"><div class="composer-toolbar"><button type="button" class="utility-button" data-action="attachment" aria-label="Adjuntar archivo">＋</button><button type="button" class="utility-button" data-action="toggle-code" aria-label="Insertar código">&lt;/&gt;</button><span class="micro-label">${state.composingCode ? "MENSAJE DE CÓDIGO" : "TEXTO · PERSISTE EN POSTGRESQL"}</span></div><div class="composer-row"><textarea id="message-input" class="composer-input" rows="1" maxlength="4000" placeholder="${state.composingCode ? "Escribe un bloque de código..." : "Escribe un mensaje..."}" aria-label="Mensaje"></textarea><button class="primary-button send-button" type="submit" aria-label="Enviar mensaje">➤</button></div><div class="composer-footnote">ENTER ENVÍA · SHIFT+ENTER NUEVA LÍNEA · CANAL SOCKET.IO</div></form>` : ""}`}
    </section>`;
  drawAvatarCanvases(app);
  const stream = document.querySelector("#message-stream");
  if (stream) stream.scrollTop = stream.scrollHeight;
}

async function submitAuth(form) {
  const data = new FormData(form);
  const username = normalizeUsername(data.get("username"));
  const password = String(data.get("password") || "");
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    const endpoint = state.authMode === "register" ? "/auth/register" : "/auth/login";
    const result = await api(endpoint, { method: "POST", body: JSON.stringify({ username, password }) });
    state.token = result.token;
    state.user = result.user;
    state.activeUsername = result.user.username;
    saveCurrentAccount();
    connectSocket();
    await loadChats();
  } catch (error) {
    toast(error.message);
    button.disabled = false;
  }
}

async function sendMessage(form) {
  const input = form.querySelector("#message-input");
  const content = input.value.trim();
  if (!content || !state.activeChat || !state.socket?.connected) {
    if (!state.socket?.connected) toast("No hay conexión con el servidor.");
    input.focus();
    return;
  }
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  state.socket.emit("message:send", {
    chatId: state.activeChat.id,
    content,
    type: state.composingCode ? "code" : "text",
  }, (response) => {
    button.disabled = false;
    if (!response?.ok) {
      toast(response?.error || "No se pudo enviar el mensaje.");
      return;
    }
    input.value = "";
    state.composingCode = false;
    playChiptune();
  });
}

function playChiptune() {
  if (!state.settings.sound) return;
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "square";
    oscillator.frequency.setValueAtTime(660, context.currentTime);
    oscillator.frequency.exponentialRampToValueAtTime(990, context.currentTime + 0.055);
    gain.gain.setValueAtTime(0.035, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.09);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.09);
    oscillator.onended = () => context.close();
  } catch (error) {
    console.warn("No se pudo reproducir el sonido chiptune.", error);
  }
}

async function searchUsers(value) {
  const results = document.querySelector("#contact-results");
  const list = document.querySelector("#chat-list");
  if (!results || !list) return;
  const query = normalizeUsername(value);
  const requestId = ++state.searchRequest;
  if (!query) {
    results.hidden = true;
    list.hidden = false;
    return;
  }
  if (query.length < 3) {
    list.hidden = true;
    results.hidden = false;
    results.innerHTML = `<div class="list-empty">Escribe al menos 3 caracteres.</div>`;
    return;
  }
  try {
    const { users } = await api(`/users/search?username=${encodeURIComponent(query)}`);
    if (requestId !== state.searchRequest) return;
    results.hidden = false;
    list.hidden = true;
    results.innerHTML = users.length ? users.map((person) => `<button class="chat-row" data-action="start-chat" data-user-id="${person.id}" data-username="${escapeHtml(person.username)}">${avatarMarkup(person)}<span class="chat-copy"><span class="chat-name-row"><span class="chat-name">@${escapeHtml(person.username)}</span></span><span class="chat-preview">${person.online ? "en línea" : "disponible"} · iniciar chat privado</span></span></button>`).join("") : `<div class="list-empty">No hay resultados para @${escapeHtml(query)}.</div>`;
    drawAvatarCanvases(results);
  } catch (error) {
    if (requestId === state.searchRequest) {
      results.hidden = false;
      list.hidden = true;
      results.innerHTML = `<div class="list-empty">${escapeHtml(error.message)}</div>`;
    }
  }
}

async function createDirectChat(username) {
  try {
    const { chat } = await api("/chats/direct", { method: "POST", body: JSON.stringify({ username }) });
    const existing = state.chats.find((item) => item.id === chat.id);
    const next = existing || {
      ...chat,
      peer_online: false,
    };
    if (!existing) state.chats = [next, ...state.chats];
    state.contacts = [];
    await openChat(next);
  } catch (error) {
    toast(error.message);
  }
}

async function loadAdminUsers() {
  if (state.user?.role !== "admin") return;
  try {
    const result = await api("/admin/users");
    state.adminUsers = result.users;
    state.adminMetrics = result.metrics;
    if (state.view === "admin") render();
  } catch (error) {
    toast(error.message);
    if (/administrador/i.test(error.message)) {
      state.view = "chats";
      render();
    }
  }
}

async function toggleUser(button) {
  const userId = button.dataset.userId;
  const blocked = button.dataset.blocked === "true";
  button.disabled = true;
  try {
    await api(`/admin/users/${encodeURIComponent(userId)}/block`, {
      method: "PUT",
      body: JSON.stringify({ blocked }),
    });
    await loadAdminUsers();
    toast(blocked ? "Acceso bloqueado y sesiones expulsadas." : "Acceso restaurado.");
  } catch (error) {
    toast(error.message);
    button.disabled = false;
  }
}

async function saveAvatar() {
  try {
    const { avatar_data } = await api("/users/me/avatar", {
      method: "PUT",
      body: JSON.stringify({ avatar: state.avatarDraft }),
    });
    state.user.avatar_data = avatar_data;
    saveCurrentAccount();
    closeModal();
    render();
    toast("Avatar guardado en el servidor.");
  } catch (error) {
    toast(error.message);
  }
}

function openModal(title, body, wide = false) {
  modalRoot.innerHTML = `<div class="modal-backdrop"><section class="modal ${wide ? "wide" : ""}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}"><header class="modal-heading"><h2 class="modal-title">${escapeHtml(title)}</h2><button class="icon-button" data-action="close-modal" aria-label="Cerrar">×</button></header>${body}</section></div>`;
  modalRoot.querySelector("input,button,textarea")?.focus();
}

function closeModal() {
  modalRoot.innerHTML = "";
}

function openAvatarStudio() {
  const pixels = parseAvatar(state.user?.avatar_data);
  state.avatarDraft = pixels;
  let selectedColor = 1;
  let tool = "pencil";
  let mirror = false;
  let drawing = false;
  const grid = pixels.map((pixel, index) => `<button type="button" class="pixel-cell" data-pixel="${index}" aria-label="Píxel ${index + 1}" style="background-color:${PALETTE[pixel]}"></button>`).join("");
  const swatches = PALETTE.map((color, index) => `<button type="button" class="color-swatch ${index === 1 ? "selected" : ""}" data-color="${index}" style="background:${color}" aria-label="Color ${index + 1}: ${color}" aria-pressed="${index === 1}" title="${color}"></button>`).join("");
  openModal("AVATAR STUDIO · 12 × 12", `<div class="modal-body"><div class="avatar-studio"><div><div class="pixel-grid">${grid}</div><div class="form-help" style="margin-top:9px">144 PÍXELES · EL CAMBIO SE GUARDA EN EL SERVIDOR</div></div><div class="studio-tools"><div class="form-label">Paleta</div><div class="pixel-palette">${swatches}</div><button class="secondary-button" data-tool="pencil">✎ LÁPIZ</button><button class="secondary-button" data-tool="eraser">⌫ BORRADOR</button><button class="secondary-button" data-action="mirror">↔ ESPEJO X <span class="mirror-label">OFF</span></button><button class="secondary-button" data-action="preset">▦ PREDETERMINADO</button></div></div><div style="display:flex;justify-content:flex-end;gap:8px"><button class="secondary-button" data-action="close-modal">CANCELAR</button><button class="primary-button" data-action="save-avatar">GUARDAR PIXELES</button></div></div>`, true);
  const pixelGrid = modalRoot.querySelector(".pixel-grid");
  const paint = (index) => {
    const x = index % 12;
    const y = Math.floor(index / 12);
    const colorIndex = tool === "eraser" ? 0 : selectedColor;
    [index, ...(mirror ? [y * 12 + (11 - x)] : [])].forEach((target) => {
      pixels[target] = colorIndex;
      pixelGrid.children[target].style.backgroundColor = PALETTE[colorIndex];
    });
  };
  pixelGrid.addEventListener("pointerdown", (event) => {
    const cell = event.target.closest("[data-pixel]");
    if (!cell) return;
    drawing = true;
    paint(Number(cell.dataset.pixel));
  });
  pixelGrid.addEventListener("pointermove", (event) => {
    if (drawing && event.target.matches("[data-pixel]")) paint(Number(event.target.dataset.pixel));
  });
  pixelGrid.addEventListener("pointerup", () => { drawing = false; });
  pixelGrid.addEventListener("pointerleave", () => { drawing = false; });
  modalRoot.querySelectorAll("[data-color]").forEach((button) => button.addEventListener("click", () => {
    selectedColor = Number(button.dataset.color);
    modalRoot.querySelectorAll("[data-color]").forEach((item) => {
      item.classList.toggle("selected", item === button);
      item.setAttribute("aria-pressed", String(item === button));
    });
  }));
  modalRoot.querySelectorAll("[data-tool]").forEach((button) => button.addEventListener("click", () => {
    tool = button.dataset.tool;
    modalRoot.querySelectorAll("[data-tool]").forEach((item) => item.classList.toggle("active", item === button));
  }));
  modalRoot.querySelector("[data-action='mirror']").addEventListener("click", (event) => {
    mirror = !mirror;
    event.currentTarget.querySelector(".mirror-label").textContent = mirror ? "ON" : "OFF";
  });
  modalRoot.querySelector("[data-action='preset']").addEventListener("click", () => {
    const preset = Array.from({ length: 144 }, (_, index) => {
      const x = index % 12;
      const y = Math.floor(index / 12);
      return (x > 2 && x < 9 && y > 1 && y < 10 && ((x + y) % 3 === 0))
        ? 1 + ((x + y) % (PALETTE.length - 1))
        : 0;
    });
    preset.forEach((pixel, index) => {
      pixels[index] = pixel;
      pixelGrid.children[index].style.backgroundColor = PALETTE[pixel];
    });
  });
}

function showSettings() {
  openModal("AJUSTES INDUSTRIALES", `<div class="modal-body">
    <div class="setting-row"><label><strong>Modo alto contraste</strong><span class="form-help">Refuerza contornos y cian eléctrico.</span></label><input type="checkbox" data-setting="highContrast" ${state.settings.highContrast ? "checked" : ""}></div>
    <div class="setting-row"><label><strong>Sonido chiptune</strong><span class="form-help">Tono corto al enviar mensajes.</span></label><input type="checkbox" data-setting="sound" ${state.settings.sound ? "checked" : ""}></div>
    <button class="secondary-button" data-action="enable-notifications">ACTIVAR NOTIFICACIONES ${"Notification" in window && Notification.permission === "granted" ? "· ACTIVAS" : ""}</button>
    <div class="security-note">El token se almacena en localStorage para permitir cambiar entre cuentas en este navegador. Cierra sesión en dispositivos compartidos.</div>
    <button class="secondary-button" data-action="logout">CERRAR SESIÓN</button>
  </div>`);
  modalRoot.querySelectorAll("[data-setting]").forEach((input) => input.addEventListener("change", () => {
    state.settings[input.dataset.setting] = input.checked;
    saveJson(STORAGE.settings, state.settings);
    closeModal();
    render();
    showSettings();
  }));
}

function showAccounts() {
  const accounts = state.accounts;
  openModal("CUENTAS GUARDADAS", `<div class="modal-body"><p class="modal-copy">Sesiones guardadas en este navegador. Los tokens se invalidan al caducar o cerrar la cuenta.</p>${accounts.map((account) => `<button class="account-card" data-action="switch-account" data-username="${escapeHtml(account.username)}"><span class="account-label">@${escapeHtml(account.username)}</span>${account.username === state.user.username ? `<span class="chat-time">ACTIVA</span>` : ""}</button>`).join("")}<button class="primary-button" data-action="add-account">＋ AÑADIR CUENTA</button></div>`);
}

function switchAccount(username) {
  const account = state.accounts.find((item) => item.username === username);
  if (!account?.token) return toast("No hay una sesión guardada para esa cuenta.");
  closeModal();
  state.token = account.token;
  state.activeUsername = account.username;
  localStorage.setItem(STORAGE.active, account.username);
  restoreSession();
}

app.addEventListener("input", (event) => {
  if (event.target.id === "contact-search") {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = window.setTimeout(() => searchUsers(event.target.value), 180);
  }
});

app.addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.id === "auth-form") submitAuth(event.target);
  if (event.target.id === "composer") sendMessage(event.target);
});

app.addEventListener("keydown", (event) => {
  if (event.target.id === "contact-search" && event.key === "Enter") {
    event.preventDefault();
    const first = document.querySelector("#contact-results [data-action='start-chat']");
    if (first) createDirectChat(first.dataset.username);
  }
  if (event.target.id === "message-input" && event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    event.target.closest("form").requestSubmit();
  }
  if (event.key === "Escape") closeModal();
});

app.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const { action, mode, username, chatId } = button.dataset;
  switch (action) {
    case "auth-mode":
      state.authMode = mode;
      renderAuth();
      break;
    case "switch-account":
      switchAccount(username);
      break;
    case "collapse":
      state.settings.collapsed = !state.settings.collapsed;
      saveJson(STORAGE.settings, state.settings);
      render();
      break;
    case "open-chat": {
      const selected = state.chats.find((chat) => chat.id === Number(chatId));
      if (selected) openChat(selected);
      break;
    }
    case "start-chat":
      await createDirectChat(username);
      break;
    case "back-to-list":
      app.classList.add("show-chat-list");
      break;
    case "mobile-menu":
      openModal("MENÚ DEADBOX", `<div class="modal-body">
        <button class="secondary-button" data-action="avatar">▦ AVATAR STUDIO</button>
        ${state.user.role === "admin" ? `<button class="secondary-button" data-action="show-admin">⌘ ADMINISTRACIÓN</button>` : ""}
        <button class="secondary-button" data-action="accounts">▣ CUENTAS GUARDADAS</button>
        <button class="secondary-button" data-action="settings">⚙ AJUSTES</button>
        <button class="secondary-button" data-action="theme">◐ ALTO CONTRASTE</button>
      </div>`);
      break;
    case "avatar":
      openAvatarStudio();
      break;
    case "settings":
      showSettings();
      break;
    case "enable-notifications":
      await enableMessageNotifications();
      showSettings();
      break;
    case "accounts":
      showAccounts();
      break;
    case "add-account":
      clearSession();
      state.authMode = "register";
      closeModal();
      renderAuth();
      break;
    case "show-chats":
      state.view = "chats";
      closeModal();
      render();
      break;
    case "show-admin":
      if (state.user.role !== "admin") {
        toast("Se requiere el rol admin.");
        break;
      }
      state.view = "admin";
      closeModal();
      render();
      await loadAdminUsers();
      break;
    case "refresh-admin":
      await loadAdminUsers();
      break;
    case "toggle-user":
      await toggleUser(button);
      break;
    case "new-chat":
      document.querySelector("#contact-search")?.focus();
      break;
    case "theme":
      state.settings.highContrast = !state.settings.highContrast;
      saveJson(STORAGE.settings, state.settings);
      closeModal();
      render();
      break;
    case "toggle-code":
      state.composingCode = !state.composingCode;
      render();
      document.querySelector("#message-input")?.focus();
      break;
    case "attachment":
      toast("Adjuntos no incluidos en esta versión.");
      break;
    case "chat-info":
      if (state.activeChat) openModal("FICHA DEL CANAL", `<div class="modal-body"><div class="form-label">IDENTIDAD</div><p>@${escapeHtml(state.activeChat.peer_username)}</p><div class="security-note">Canal privado persistido en PostgreSQL. El contenido no está cifrado de extremo a extremo.</div></div>`);
      break;
    case "logout":
      closeModal();
      signOut();
      break;
    case "close-modal":
      closeModal();
      break;
  }
});

modalRoot.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  if (button.dataset.action === "close-modal") closeModal();
  if (button.dataset.action === "logout") {
    closeModal();
    signOut();
  }
  if (button.dataset.action === "add-account") {
    clearSession();
    state.authMode = "register";
    closeModal();
    renderAuth();
  }
  if (button.dataset.action === "switch-account") switchAccount(button.dataset.username);
  if (button.dataset.action === "save-avatar") saveAvatar();
  if (button.dataset.action === "avatar") openAvatarStudio();
  if (button.dataset.action === "accounts") showAccounts();
  if (button.dataset.action === "settings") showSettings();
  if (button.dataset.action === "enable-notifications") {
    enableMessageNotifications().then(showSettings);
  }
  if (button.dataset.action === "show-chats") {
    state.view = "chats";
    closeModal();
    render();
  }
  if (button.dataset.action === "show-admin" && state.user?.role === "admin") {
    state.view = "admin";
    closeModal();
    render();
    loadAdminUsers();
  }
  if (button.dataset.action === "theme") {
    state.settings.highContrast = !state.settings.highContrast;
    saveJson(STORAGE.settings, state.settings);
    closeModal();
    render();
  }
});

mobileLayoutQuery.addEventListener("change", () => {
  if (state.user) render();
});

notificationServiceWorkerPromise = registerNotificationServiceWorker();
navigator.serviceWorker?.addEventListener("message", async ({ data }) => {
  if (data?.type !== "open-chat" || !state.user) return;
  const chatId = Number(data.chatId);
  if (!Number.isSafeInteger(chatId) || chatId < 1) return;
  let chat = state.chats.find((item) => Number(item.id) === chatId);
  if (!chat) {
    await loadChats();
    chat = state.chats.find((item) => Number(item.id) === chatId);
  }
  if (chat) openChat(chat);
});

restoreSession();
