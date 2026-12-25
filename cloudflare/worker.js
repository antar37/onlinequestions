const ROOM_TTL_SECONDS = 60 * 60 * 24 * 180;
const ADMIN_REMEMBER_SECONDS = 60 * 60 * 24 * 30;
const encoder = new TextEncoder();

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const CHUNK_CHARS = 400_000;

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';

      if (request.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders() });
      }

      if (request.method === 'POST' && POST_ROUTES[pathname]) {
        const input = await parseJson(request);
        let roomId = sanitizeRoomId(input && input.room_id);
        if (!roomId && pathname === '/api/create') roomId = randomId('', 4);
        return sendToRoom(env, roomId, new Request(request.url, {
          method: 'POST',
          headers: request.headers,
          body: JSON.stringify({ ...input, room_id: roomId }),
        }));
      }

      if (pathname === '/api/room' && request.method === 'GET') return sendToRoom(env, roomIdFor(url, pathname), request);
      if (pathname.startsWith('/room/') || (pathname === '/' && url.searchParams.get('room'))) {
        return sendToRoom(env, roomIdFor(url, pathname), request);
      }

      if (pathname === '/') return htmlResponse(renderHome(request));

      return htmlResponse(renderNotFound(request), 404);
    } catch (error) {
      console.error(error);
      return json({ success: false, error: 'Server error' }, 500);
    }
  }
};

const POST_ROUTES = {
  '/api/create': createRoom,
  '/api/question': addQuestion,
  '/api/vote': voteQuestion,
  '/api/admin/login': adminLogin,
  '/api/admin/action': adminAction,
};

function roomIdFor(url, pathname) {
  if (pathname.startsWith('/room/')) return sanitizeRoomId(decodeURIComponent(pathname.slice('/room/'.length)));
  return sanitizeRoomId(url.searchParams.get('room_id') || url.searchParams.get('room') || '');
}

function sendToRoom(env, roomId, request) {
  return env.ROOMS.get(env.ROOMS.idFromName(roomId || '-')).fetch(request);
}

/**
 * One instance per room. Requests that change a room run one at a time, so
 * questions and votes that arrive together cannot overwrite each other.
 * Rooms created before this class existed are copied from KV on first use.
 */
export class Room {
  constructor(state, env) {
    this.storage = state.storage;
    this.kv = env.ONLINEQUESTIONS_ROOMS;
    this.room = undefined;
    this.queue = Promise.resolve();
  }

  fetch(request) {
    const run = this.queue.then(() => this.handle(request));
    this.queue = run.catch(() => {});
    return run;
  }

  async handle(request) {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      if (request.method === 'POST') return await POST_ROUTES[pathname](request, this);
      const roomId = roomIdFor(url, pathname);
      if (pathname === '/api/room') return await roomJson(request, this, roomId);
      return await renderRoom(request, this, roomId);
    } catch (error) {
      console.error(error);
      this.room = undefined;
      return json({ success: false, error: 'Server error' }, 500);
    }
  }

  async load(roomId) {
    if (!roomId) return null;
    if (this.room === undefined) this.room = (await this.read()) || (await this.kv.get(kvKey(roomId), { type: 'json' }));
    if (this.room && this.room.expiresAt && this.room.expiresAt < Date.now()) {
      await this.kv.delete(kvKey(roomId));
      await this.storage.deleteAll();
      this.room = null;
    }
    // A copy, so a handler that fails halfway never leaves unsaved changes in memory.
    return this.room ? structuredClone(this.room) : null;
  }

  // Stored in pieces because a single stored value is limited to 2 MB.
  async read() {
    const count = await this.storage.get('chunks');
    if (!count) return null;
    const parts = [];
    for (let i = 0; i < count; i++) parts.push(await this.storage.get(`room:${i}`));
    return JSON.parse(parts.join(''));
  }

  async save(room) {
    const text = JSON.stringify(room);
    const count = Math.ceil(text.length / CHUNK_CHARS);
    const entries = { chunks: count };
    for (let i = 0; i < count; i++) entries[`room:${i}`] = text.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
    await this.storage.put(entries);
    await this.storage.setAlarm(room.expiresAt || Date.now() + ROOM_TTL_SECONDS * 1000);
    this.room = structuredClone(room);
  }

  async alarm() {
    await this.storage.deleteAll();
    this.room = undefined;
  }

  async loginBlocked(ip) {
    const record = await this.storage.get(`login:${ip}`);
    return !!record && record.until > Date.now() && record.count >= LOGIN_MAX_FAILURES;
  }

  async loginFailed(ip) {
    const record = await this.storage.get(`login:${ip}`);
    const active = record && record.until > Date.now();
    await this.storage.put(`login:${ip}`, {
      count: active ? record.count + 1 : 1,
      until: active ? record.until : Date.now() + LOGIN_WINDOW_MS,
    });
  }

  async loginSucceeded(ip) {
    await this.storage.delete(`login:${ip}`);
  }
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function htmlResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function parseJson(request) {
  try {
    return await request.json();
  } catch (_) {
    return {};
  }
}

function sanitizeRoomId(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 50);
}

function randomId(prefix = '', bytes = 8) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return prefix + [...data].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function kvKey(roomId) {
  return `room:${roomId}`;
}

async function loadRoom(store, roomId) {
  const data = await store.load(roomId);
  if (!data) return null;
  data.questions ||= [];
  data.votes ||= {};
  data.adminTokens ||= [];
  return data;
}

async function saveRoom(store, room) {
  room.updatedAt = Date.now();
  await store.save(room);
}

function getCookies(request) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookies = {};
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rawValue] = part.trim().split('=');
    if (!rawKey) continue;
    cookies[rawKey] = decodeURIComponent(rawValue.join('=') || '');
  }
  return cookies;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function adminCookieName(roomId) {
  return `oq_admin_${(await sha256Hex(roomId)).slice(0, 24)}`;
}

function cookieString(name, value, maxAge, httpOnly = true) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `Max-Age=${maxAge}`, 'SameSite=Lax', 'Secure'];
  if (httpOnly) parts.push('HttpOnly');
  return parts.join('; ');
}

function clearCookieString(name) {
  return `${name}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`;
}

function base64Url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function hashPassword(password, saltBytes = null) {
  // Cloudflare Workers do not run PHP's password_hash(), and high-iteration
  // PBKDF2 can exceed the CPU budget on the free/standard Worker runtime.
  // This salted SHA-256 hash preserves admin-password behavior for the Worker
  // port while keeping the original PHP version untouched.
  const salt = saltBytes || crypto.getRandomValues(new Uint8Array(16));
  const saltString = base64Url(salt);
  return {
    algorithm: 'SALTED-SHA256',
    salt: saltString,
    hash: await sha256Hex(`${saltString}:${password}`),
  };
}

async function verifyPassword(password, passwordHash) {
  if (!passwordHash || !passwordHash.salt || !passwordHash.hash) return false;
  const computed = await hashPassword(password, fromBase64Url(passwordHash.salt));
  return timingSafeEqual(computed.hash, passwordHash.hash);
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

async function isAdmin(request, room) {
  if (!room.passwordHash) return false;
  const cookies = getCookies(request);
  const name = await adminCookieName(room.id);
  const token = cookies[name];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return false;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  let matched = false;
  room.adminTokens = (room.adminTokens || []).filter((record) => {
    if (!record.hash || !record.expiresAt || record.expiresAt <= now) return false;
    if (timingSafeEqual(record.hash, tokenHash)) {
      record.lastUsed = now;
      matched = true;
    }
    return true;
  });
  return matched;
}

async function grantAdmin(room) {
  const token = randomId('', 32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  room.adminTokens = (room.adminTokens || []).filter((record) => record.expiresAt > now).slice(-19);
  room.adminTokens.push({ hash: tokenHash, createdAt: now, lastUsed: now, expiresAt: now + ADMIN_REMEMBER_SECONDS * 1000 });
  return token;
}

function publicRoom(room, userId, admin = false) {
  const questions = [...(room.questions || [])].map((q) => ({
    ...q,
    votes: q.votes || 0,
    answered: q.answered === true,
    border_color: q.border_color || null,
    user_vote: room.votes?.[`${q.id}:${userId}`] || null,
  }));
  questions.sort(sortQuestions);
  return {
    id: room.id,
    name: room.name,
    has_password: !!room.passwordHash,
    is_admin: admin,
    questions,
  };
}

function sortQuestions(a, b) {
  const answeredA = a.answered === true;
  const answeredB = b.answered === true;
  if (answeredA !== answeredB) return answeredA ? 1 : -1;
  if ((b.votes || 0) !== (a.votes || 0)) return (b.votes || 0) - (a.votes || 0);
  return (b.timestamp || 0) - (a.timestamp || 0);
}

function getOrCreateUserCookie(request) {
  const cookies = getCookies(request);
  const existing = cookies.oq_user;
  if (existing && /^[a-f0-9]{24,64}$/.test(existing)) return { userId: existing, setCookie: null };
  const userId = randomId('', 16);
  return { userId, setCookie: cookieString('oq_user', userId, ROOM_TTL_SECONDS, true) };
}

async function createRoom(request, store) {
  const input = await parseJson(request);
  const name = String(input.room_name || '').trim().slice(0, 120);
  if (!name) return json({ success: false, error: 'Room name is required' }, 400);

  let id = sanitizeRoomId(input.room_id || '');
  if (!id) id = randomId('', 4);
  if (id.length < 3) return json({ success: false, error: 'Room ID must be at least 3 characters' }, 400);
  if (await loadRoom(store, id)) return json({ success: false, error: 'Room ID already exists' }, 409);

  const password = String(input.password || '').trim();
  const now = Date.now();
  const room = {
    id,
    name,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + ROOM_TTL_SECONDS * 1000,
    questions: [],
    votes: {},
    adminTokens: [],
  };
  if (password) {
    room.passwordHash = await hashPassword(password);
    const token = await grantAdmin(room);
    await saveRoom(store, room);
    const cookieName = await adminCookieName(id);
    return json({ success: true, room_id: id, url: `/room/${id}` }, 200, {
      'Set-Cookie': cookieString(cookieName, token, ADMIN_REMEMBER_SECONDS, true),
    });
  }

  await saveRoom(store, room);
  return json({ success: true, room_id: id, url: `/room/${id}` });
}

async function roomJson(request, store, roomId) {
  const room = await loadRoom(store, roomId);
  if (!room) return json({ success: false, error: 'Room not found' }, 404);
  const { userId, setCookie } = getOrCreateUserCookie(request);
  const admin = await isAdmin(request, room);
  const headers = setCookie ? { 'Set-Cookie': setCookie } : {};
  return json({ success: true, room: publicRoom(room, userId, admin) }, 200, headers);
}

async function addQuestion(request, store) {
  const input = await parseJson(request);
  const roomId = sanitizeRoomId(input.room_id || '');
  const questionText = String(input.question || '').trim().slice(0, 2000);
  if (!questionText) return json({ success: false, error: 'Question is required' }, 400);
  const room = await loadRoom(store, roomId);
  if (!room) return json({ success: false, error: 'Room not found' }, 404);
  const question = {
    id: randomId('', 8),
    text: questionText,
    timestamp: Math.floor(Date.now() / 1000),
    votes: 0,
    answered: false,
    border_color: null,
  };
  room.questions.push(question);
  await saveRoom(store, room);
  return json({ success: true, question });
}

async function voteQuestion(request, store) {
  const input = await parseJson(request);
  const roomId = sanitizeRoomId(input.room_id || '');
  const questionId = String(input.question_id || '');
  const voteType = input.vote_type === 'downvote' ? 'downvote' : 'upvote';
  const room = await loadRoom(store, roomId);
  if (!room) return json({ success: false, error: 'Room not found' }, 404);
  const question = room.questions.find((q) => q.id === questionId);
  if (!question) return json({ success: false, error: 'Question not found' }, 404);
  const { userId, setCookie } = getOrCreateUserCookie(request);
  const key = `${questionId}:${userId}`;
  const previous = room.votes[key];

  if (previous === voteType) {
    delete room.votes[key];
  } else {
    room.votes[key] = voteType;
  }

  question.votes = Object.entries(room.votes).reduce((total, [voteKey, vote]) => {
    if (!voteKey.startsWith(`${questionId}:`)) return total;
    return total + (vote === 'upvote' ? 1 : -1);
  }, 0);

  await saveRoom(store, room);
  const headers = setCookie ? { 'Set-Cookie': setCookie } : {};
  return json({ success: true, question, user_vote: room.votes[key] || null }, 200, headers);
}

async function adminLogin(request, store) {
  const input = await parseJson(request);
  const roomId = sanitizeRoomId(input.room_id || '');
  const password = String(input.password || '');
  const room = await loadRoom(store, roomId);
  if (!room || !room.passwordHash) return json({ success: false, error: 'Room not found or has no admin password' }, 404);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (await store.loginBlocked(ip)) return json({ success: false, error: 'Too many attempts. Try again in 15 minutes.' }, 429);
  if (!(await verifyPassword(password, room.passwordHash))) {
    await store.loginFailed(ip);
    return json({ success: false, error: 'Invalid password' }, 401);
  }
  await store.loginSucceeded(ip);
  const token = await grantAdmin(room);
  await saveRoom(store, room);
  const cookieName = await adminCookieName(room.id);
  return json({ success: true, room_id: room.id, url: `/room/${room.id}` }, 200, {
    'Set-Cookie': cookieString(cookieName, token, ADMIN_REMEMBER_SECONDS, true),
  });
}

async function adminAction(request, store) {
  const input = await parseJson(request);
  const roomId = sanitizeRoomId(input.room_id || '');
  const room = await loadRoom(store, roomId);
  if (!room) return json({ success: false, error: 'Room not found' }, 404);
  if (!(await isAdmin(request, room))) return json({ success: false, error: 'Admin authentication required' }, 401);

  const question = room.questions.find((q) => q.id === String(input.question_id || ''));
  if (['delete_question', 'mark_answered', 'set_color'].includes(input.action) && !question) {
    return json({ success: false, error: 'Question not found' }, 404);
  }

  if (input.action === 'delete_question') {
    room.questions = room.questions.filter((q) => q.id !== question.id);
    for (const key of Object.keys(room.votes || {})) {
      if (key.startsWith(`${question.id}:`)) delete room.votes[key];
    }
  } else if (input.action === 'mark_answered') {
    question.answered = input.answered === true;
  } else if (input.action === 'set_color') {
    const color = String(input.color || '');
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return json({ success: false, error: 'Invalid color' }, 400);
    question.border_color = color;
  } else {
    return json({ success: false, error: 'Invalid action' }, 400);
  }

  await saveRoom(store, room);
  return json({ success: true });
}

async function renderRoom(request, store, roomId) {
  const room = await loadRoom(store, roomId);
  if (!room) return htmlResponse(renderNotFound(request, translate(getLang(request), 'roomNotFound', { roomId: escapeHtml(roomId) })), 404);
  const { userId, setCookie } = getOrCreateUserCookie(request);
  const admin = await isAdmin(request, room);
  const data = publicRoom(room, userId, admin);
  return htmlResponse(roomHtml(request, data), 200, setCookie ? { 'Set-Cookie': setCookie } : {});
}

const TRANSLATIONS = {
  en: {
    appTitle: 'Online Questions',
    tagline: 'Live Q&A',
    intro: 'Create a room, share the link, collect questions, vote, and moderate with a remembered admin login.',
    roomName: 'Room name',
    optionalRoomId: 'Optional custom room ID',
    adminPasswordOptional: 'Admin password (optional)',
    createRoom: 'Create room',
    accessRoom: 'Access a room',
    roomId: 'Room ID',
    go: 'Go',
    room: 'Room',
    adminLogin: 'Admin login',
    adminRemembered: 'Admin remembered',
    copyLink: 'Copy link',
    askQuestion: 'Ask a question…',
    submitQuestion: 'Submit question',
    questions: 'Questions',
    live: 'Live',
    password: 'Admin password',
    cancel: 'Cancel',
    logIn: 'Log in',
    notFoundTitle: 'Not found',
    notFoundMessage: 'That page was not found.',
    createOrAccess: 'Create or access a room',
    answered: 'Answered',
    markAnswered: 'Mark answered',
    markUnanswered: 'Mark unanswered',
    color: 'Color',
    delete: 'Delete',
    noQuestions: 'No questions yet.',
    copied: 'Copied',
    offline: 'Offline',
    error: 'Error',
    failed: 'Failed',
    invalidPassword: 'Invalid password',
    deleteConfirm: 'Delete this question?',
    roomNotFound: 'Room “{roomId}” was not found.',
  },
  es: {
    appTitle: 'Preguntas en línea',
    tagline: 'Preguntas y respuestas en vivo',
    intro: 'Crea una sala, comparte el enlace, recibe preguntas, vota y modera con un inicio de administrador recordado.',
    roomName: 'Nombre de la sala',
    optionalRoomId: 'ID personalizado opcional',
    adminPasswordOptional: 'Contraseña de administrador (opcional)',
    createRoom: 'Crear sala',
    accessRoom: 'Entrar a una sala',
    roomId: 'ID de sala',
    go: 'Entrar',
    room: 'Sala',
    adminLogin: 'Entrar como administrador',
    adminRemembered: 'Administrador recordado',
    copyLink: 'Copiar enlace',
    askQuestion: 'Haz una pregunta…',
    submitQuestion: 'Enviar pregunta',
    questions: 'Preguntas',
    live: 'En vivo',
    password: 'Contraseña de administrador',
    cancel: 'Cancelar',
    logIn: 'Entrar',
    notFoundTitle: 'No encontrado',
    notFoundMessage: 'No se encontró esa página.',
    createOrAccess: 'Crear o entrar a una sala',
    answered: 'Respondida',
    markAnswered: 'Marcar respondida',
    markUnanswered: 'Marcar no respondida',
    color: 'Color',
    delete: 'Eliminar',
    noQuestions: 'Todavía no hay preguntas.',
    copied: 'Copiado',
    offline: 'Sin conexión',
    error: 'Error',
    failed: 'Falló',
    invalidPassword: 'Contraseña inválida',
    deleteConfirm: '¿Eliminar esta pregunta?',
    roomNotFound: 'No se encontró la sala “{roomId}”.',
  },
};

function getLang(request) {
  const url = new URL(request.url);
  const queryLang = url.searchParams.get('lang');
  if (queryLang === 'en' || queryLang === 'es') return queryLang;

  const cookieLang = getCookies(request).oq_lang;
  if (cookieLang === 'en' || cookieLang === 'es') return cookieLang;

  const accepted = request.headers.get('Accept-Language') || '';
  return accepted.toLowerCase().startsWith('es') ? 'es' : 'en';
}

function translate(lang, key, replacements = {}) {
  let value = (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) || TRANSLATIONS.en[key] || key;
  for (const [name, replacement] of Object.entries(replacements)) {
    value = value.replace(`{${name}}`, replacement);
  }
  return value;
}

function languageSwitcher(lang) {
  return `<nav class="language-switcher" aria-label="Language"><a class="${lang === 'en' ? 'active' : ''}" href="${languageHref('en')}">EN</a><a class="${lang === 'es' ? 'active' : ''}" href="${languageHref('es')}">ES</a></nav>`;
}

function languageHref(lang) {
  return `?lang=${lang}`;
}

function renderHome(request) {
  const lang = getLang(request);
  const tr = (key, replacements) => translate(lang, key, replacements);
  return pageShell(tr('appTitle'), lang, `
    <section class="card hero">
      <div class="hero-top">
        <p class="eyebrow">${escapeHtml(tr('tagline'))}</p>
        ${languageSwitcher(lang)}
      </div>
      <h1>${escapeHtml(tr('appTitle'))}</h1>
      <p>${escapeHtml(tr('intro'))}</p>
      <form id="create-form" class="stack">
        <input id="room-name" required maxlength="120" placeholder="${escapeHtml(tr('roomName'))}" />
        <input id="room-id" maxlength="50" pattern="[a-zA-Z0-9-]+" placeholder="${escapeHtml(tr('optionalRoomId'))}" />
        <input id="room-password" type="password" placeholder="${escapeHtml(tr('adminPasswordOptional'))}" />
        <button type="submit">${escapeHtml(tr('createRoom'))}</button>
      </form>
    </section>
    <section class="card">
      <h2>${escapeHtml(tr('accessRoom'))}</h2>
      <form id="access-form" class="inline-form">
        <input id="access-room" required placeholder="${escapeHtml(tr('roomId'))}" />
        <button type="submit">${escapeHtml(tr('go'))}</button>
      </form>
    </section>
    <script>${homeScript(lang)}</script>
  `);
}

function roomHtml(request, room) {
  const lang = getLang(request);
  const tr = (key, replacements) => translate(lang, key, replacements);
  return pageShell(room.name, lang, `
    <header class="room-header">
      <div>
        <p class="eyebrow">${escapeHtml(tr('room'))} ${escapeHtml(room.id)}</p>
        <h1>${escapeHtml(room.name)}</h1>
      </div>
      <div class="header-actions">
        ${languageSwitcher(lang)}
        ${room.has_password && !room.is_admin ? `<button id="admin-login-open" class="secondary">${escapeHtml(tr('adminLogin'))}</button>` : ''}
        ${room.is_admin ? `<span class="admin-pill">${escapeHtml(tr('adminRemembered'))}</span>` : ''}
        <button id="copy-link" class="secondary">${escapeHtml(tr('copyLink'))}</button>
      </div>
    </header>

    <section class="card">
      <form id="question-form" class="question-form">
        <textarea id="question-text" required maxlength="2000" placeholder="${escapeHtml(tr('askQuestion'))}"></textarea>
        <button type="submit">${escapeHtml(tr('submitQuestion'))}</button>
      </form>
    </section>

    <section class="questions-section">
      <div class="section-title"><h2>${escapeHtml(tr('questions'))}</h2><span id="status">${escapeHtml(tr('live'))}</span></div>
      <div id="questions"></div>
    </section>

    <dialog id="admin-dialog">
      <form id="admin-login-form" method="dialog" class="stack">
        <h2>${escapeHtml(tr('adminLogin'))}</h2>
        <input id="admin-password" type="password" required placeholder="${escapeHtml(tr('password'))}" />
        <div class="modal-actions">
          <button type="button" id="admin-cancel" class="secondary">${escapeHtml(tr('cancel'))}</button>
          <button type="submit">${escapeHtml(tr('logIn'))}</button>
        </div>
      </form>
    </dialog>

    <script id="room-data" type="application/json">${escapeHtml(JSON.stringify(room))}</script>
    <script id="i18n-data" type="application/json">${escapeHtml(JSON.stringify(TRANSLATIONS[lang] || TRANSLATIONS.en))}</script>
    <script>${roomScript()}</script>
  `);
}

function renderNotFound(request, message = null) {
  const lang = getLang(request);
  const tr = (key) => translate(lang, key);
  const body = message || tr('notFoundMessage');
  return pageShell(tr('notFoundTitle'), lang, `<section class="card"><div class="hero-top">${languageSwitcher(lang)}</div><h1>${escapeHtml(tr('notFoundTitle'))}</h1><p>${body}</p><p><a href="/">${escapeHtml(tr('createOrAccess'))}</a></p></section>`);
}

function pageShell(title, lang, content) {
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} · Online Questions</title>
  <style>${styles()}</style>
</head>
<body>
  <script>document.cookie='oq_lang='+encodeURIComponent('${escapeHtml(lang)}')+'; Path=/; Max-Age=15552000; SameSite=Lax; Secure';</script>
  <main class="container">${content}</main>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function styles() {
  return `
:root{color-scheme:dark;--bg:#070816;--card:#111427;--muted:#9ba3b4;--text:#f7f8fb;--line:#262b44;--accent:#7c3aed;--accent2:#06b6d4;--danger:#ef4444;--ok:#22c55e}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(circle at top left,#20114d,transparent 36rem),linear-gradient(135deg,#060713,#10142a);color:var(--text);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.container{width:min(980px,92vw);margin:0 auto;padding:48px 0}.card{background:rgba(17,20,39,.84);border:1px solid var(--line);box-shadow:0 24px 80px rgba(0,0,0,.35);border-radius:24px;padding:24px;margin:18px 0}.hero{padding:36px}.hero-top{display:flex;align-items:center;justify-content:space-between;gap:12px}.language-switcher{display:inline-flex;gap:6px;background:rgba(255,255,255,.06);border:1px solid var(--line);border-radius:999px;padding:4px}.language-switcher a{color:#cbd5e1;text-decoration:none;border-radius:999px;padding:6px 10px;font-weight:900;font-size:.82rem}.language-switcher a.active{background:#fff;color:#111827}.eyebrow{text-transform:uppercase;letter-spacing:.14em;color:var(--accent2);font-size:.76rem;font-weight:800}h1{font-size:clamp(2rem,8vw,4.5rem);line-height:.95;margin:.2em 0}h2{margin:0 0 12px}p{color:var(--muted);line-height:1.6}a{color:#93c5fd}input,textarea{width:100%;border:1px solid var(--line);background:#090b18;color:var(--text);border-radius:14px;padding:14px 16px;font:inherit}textarea{min-height:110px;resize:vertical}button{border:0;border-radius:14px;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;padding:13px 18px;font-weight:800;cursor:pointer}button.secondary{background:#1b2038;color:#dbeafe;border:1px solid var(--line)}button.danger{background:rgba(239,68,68,.18);color:#fecaca;border:1px solid rgba(239,68,68,.35)}button:disabled{opacity:.55;cursor:not-allowed}.stack{display:grid;gap:12px}.inline-form{display:grid;grid-template-columns:1fr auto;gap:12px}.room-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:20px}.header-actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end}.admin-pill{display:inline-flex;align-items:center;border:1px solid rgba(34,197,94,.35);color:#bbf7d0;background:rgba(34,197,94,.12);border-radius:999px;padding:10px 14px;font-weight:800}.question-form{display:grid;gap:12px}.section-title{display:flex;align-items:center;justify-content:space-between;margin:28px 0 14px}.section-title span{color:var(--muted);font-size:.9rem}.question{display:grid;grid-template-columns:auto 1fr;gap:16px;border:1px solid var(--line);background:rgba(17,20,39,.78);border-left:5px solid #7c3aed;border-radius:20px;padding:18px;margin:12px 0}.question.answered{opacity:.68}.votes{display:grid;gap:8px;align-content:start;justify-items:center}.vote-count{font-weight:900}.question-text{white-space:pre-wrap;line-height:1.55}.meta{display:flex;gap:12px;align-items:center;justify-content:space-between;margin-top:12px;color:var(--muted);font-size:.86rem}.admin-controls{display:flex;gap:8px;flex-wrap:wrap}.answered-badge{display:inline-flex;margin-bottom:8px;border-radius:999px;background:rgba(34,197,94,.12);color:#bbf7d0;border:1px solid rgba(34,197,94,.35);padding:4px 8px;font-size:.78rem;font-weight:800}dialog{border:1px solid var(--line);border-radius:24px;background:var(--card);color:var(--text);padding:24px;max-width:420px;width:92vw}dialog::backdrop{background:rgba(0,0,0,.65)}.modal-actions{display:flex;justify-content:flex-end;gap:10px}.empty{color:var(--muted);border:1px dashed var(--line);border-radius:18px;padding:28px;text-align:center}@media(max-width:720px){.room-header,.meta{display:grid}.inline-form{grid-template-columns:1fr}.header-actions{justify-content:flex-start}.question{grid-template-columns:1fr}.votes{display:flex}}
  `;
}

function homeScript(lang) {
  return `
document.cookie='oq_lang='+encodeURIComponent('${lang}')+'; Path=/; Max-Age=15552000; SameSite=Lax; Secure';
const createForm=document.getElementById('create-form');
const accessForm=document.getElementById('access-form');
createForm.addEventListener('submit',async e=>{e.preventDefault();const btn=createForm.querySelector('button');btn.disabled=true;try{const res=await fetch('/api/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({room_name:document.getElementById('room-name').value,room_id:document.getElementById('room-id').value,password:document.getElementById('room-password').value})});const data=await res.json();if(!data.success)throw new Error(data.error||'Failed');location.href=data.url;}catch(err){alert(err.message);}finally{btn.disabled=false;}});
accessForm.addEventListener('submit',e=>{e.preventDefault();const id=document.getElementById('access-room').value.trim().toLowerCase().replace(/[^a-z0-9-]/g,'');if(id)location.href='/room/'+encodeURIComponent(id);});
  `;
}

function roomScript() {
  return `
let room=JSON.parse(document.getElementById('room-data').textContent);let i18n=JSON.parse(document.getElementById('i18n-data').textContent);let polling=false;let timer=null;
const questionsEl=document.getElementById('questions');const statusEl=document.getElementById('status');
function t(key){return i18n[key]||key;}
function esc(s){return String(s||'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));}
function fmt(ts){return new Date((ts||0)*1000).toLocaleString();}
function render(){questionsEl.innerHTML=room.questions.length?room.questions.map(q=>'<article class="question '+(q.answered?'answered':'')+'" data-id="'+esc(q.id)+'" style="border-left-color:'+(q.border_color||'#7c3aed')+'"><div class="votes"><button class="secondary vote" data-vote="upvote" aria-label="Upvote">▲</button><span class="vote-count">'+(q.votes||0)+'</span><button class="secondary vote" data-vote="downvote" aria-label="Downvote">▼</button></div><div><div>'+(q.answered?'<span class="answered-badge">'+esc(t('answered'))+'</span>':'')+'</div><div class="question-text">'+esc(q.text)+'</div><div class="meta"><span>'+fmt(q.timestamp)+'</span>'+(room.is_admin?'<span class="admin-controls"><button class="secondary admin" data-action="mark_answered">'+esc(q.answered?t('markUnanswered'):t('markAnswered'))+'</button><input class="color" type="color" value="'+(q.border_color||'#7c3aed')+'" title="'+esc(t('color'))+'"/><button class="danger admin" data-action="delete_question">'+esc(t('delete'))+'</button></span>':'')+'</div></div></article>').join(''):'<div class="empty">'+esc(t('noQuestions'))+'</div>';}
async function refresh(){if(document.hidden||polling)return;polling=true;try{const res=await fetch('/api/room?room_id='+encodeURIComponent(room.id)+'&t='+Date.now(),{cache:'no-store',credentials:'same-origin'});const data=await res.json();if(data.success){room=data.room;render();statusEl.textContent=t('live');}else{statusEl.textContent=data.error||t('error');}}catch(e){statusEl.textContent=t('offline');console.error(e);}finally{polling=false;}}
render();timer=setInterval(refresh,3000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
document.getElementById('copy-link').addEventListener('click',async()=>{await navigator.clipboard.writeText(location.href);statusEl.textContent=t('copied');});
document.getElementById('question-form').addEventListener('submit',async e=>{e.preventDefault();const text=document.getElementById('question-text');const res=await fetch('/api/question',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({room_id:room.id,question:text.value})});const data=await res.json();if(data.success){text.value='';await refresh();}else alert(data.error||t('failed'));});
questionsEl.addEventListener('click',async e=>{const article=e.target.closest('.question');if(!article)return;const id=article.dataset.id;if(e.target.matches('.vote')){await fetch('/api/vote',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({room_id:room.id,question_id:id,vote_type:e.target.dataset.vote})});refresh();}if(e.target.matches('.admin')){const action=e.target.dataset.action;const payload={room_id:room.id,question_id:id,action};if(action==='mark_answered')payload.answered=!article.classList.contains('answered');if(action==='delete_question'&&!confirm(t('deleteConfirm')))return;const res=await fetch('/api/admin/action',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify(payload)});const data=await res.json();if(!data.success)alert(data.error||t('failed'));refresh();}});
questionsEl.addEventListener('change',async e=>{const article=e.target.closest('.question');if(!article||!e.target.matches('.color'))return;await fetch('/api/admin/action',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({room_id:room.id,question_id:article.dataset.id,action:'set_color',color:e.target.value})});refresh();});
const open=document.getElementById('admin-login-open'),dialog=document.getElementById('admin-dialog');if(open)open.addEventListener('click',()=>dialog.showModal());document.getElementById('admin-cancel').addEventListener('click',()=>dialog.close());document.getElementById('admin-login-form').addEventListener('submit',async e=>{e.preventDefault();const res=await fetch('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({room_id:room.id,password:document.getElementById('admin-password').value})});const data=await res.json();if(data.success)location.reload();else alert(data.error||t('invalidPassword'));});
  `;
}
