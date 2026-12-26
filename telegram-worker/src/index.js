import { COURSE_MAP } from './course-map.js';
import { BOOK_INDEX } from './book-index.js';
import { courseNameKey, COURSES_BY_NAME } from './course-names.js';

const FILE_PREFIX = 'file:';
const ACTIVE_COURSE_KEY = 'state:active-course';
const PPT_PREFIX = 'ppt:';
const ACTIVE_PPT_COURSE_KEY = 'state:active-ppt-course';
const MENU_STATE_PREFIX = 'state:menu:';
const COURSE_CODE_PATTERN = /^[a-z][a-z0-9-]*\s*\d{3,4}$/i;
const MEDIA_FIELDS = ['document', 'photo', 'video', 'audio', 'animation', 'voice', 'video_note'];
let cachedBotUsername = '';
let botUsernameExpiresAt = 0;
let webhookConnectionCheckAt = 0;
const WEBHOOK_CONNECTIONS = 40;
const CHAT_SEND_INTERVAL = 1100;
// Red equals sticker from the IrisMovies sticker set.
const COMPLETION_STICKER = 'CAACAgQAAxUAAWsrbp9MCpyo7lOwtkfexPbRT9u0AAJ9DAACHYfwUYR0zY-yz-3CPQQ';

// Names are the primary catalog keys. Accept codes only for existing links.
function courseFor(value) {
  return COURSES_BY_NAME.get(courseNameKey(value)) || COURSE_MAP[normalizeCode(value)] || null;
}

function booksFor(course) {
  return course ? BOOK_INDEX[courseNameKey(course.title)] || [] : [];
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (url.pathname === '/api/files' && request.method === 'GET') {
      return getFiles(url, env);
    }
    if (url.pathname === '/api/config' && request.method === 'GET') {
      if (ctx) ctx.waitUntil(syncWebhookConnections(env, url.origin));
      return json({ botUsername: await getBotUsername(env) });
    }
    if (url.pathname === '/api/stats' && request.method === 'GET') {
      return getPublicStats(env);
    }
    if (url.pathname === '/api/visit' && request.method === 'POST') {
      return registerVisitor(request, env);
    }
    if (url.pathname === '/api/diagnostics' && request.method === 'GET') {
      return getDiagnostics(url, env);
    }
    if (url.pathname === '/api/ensure-webhook' && request.method === 'POST') {
      return ensureWebhook(request, url, env);
    }
    if (url.pathname === '/webhook' && request.method === 'POST') {
      return handleWebhook(request, env, ctx);
    }
    return json({ error: 'Not found' }, 404);
  }
};

export class AnalyticsCounter {
  constructor(ctx) {
    this.storage = ctx.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/stats') {
      const [uniqueVisitors, filesSent] = await Promise.all([
        this.storage.get('uniqueVisitors'), this.storage.get('filesSent')
      ]);
      return json({ uniqueVisitors: uniqueVisitors || 0, filesSent: filesSent || 0 });
    }
    if (request.method === 'POST' && url.pathname === '/visit') {
      const { visitorHash } = await request.json();
      if (!/^[a-f0-9]{64}$/.test(visitorHash || '')) return json({ error: 'Invalid visitor id' }, 400);
      await this.storage.transaction(async txn => {
        const key = `visitor:${visitorHash}`;
        if (!(await txn.get(key))) {
          await txn.put(key, true);
          await txn.put('uniqueVisitors', (await txn.get('uniqueVisitors') || 0) + 1);
        }
      });
      return json({ ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/delivered') {
      const { count } = await request.json();
      if (!Number.isInteger(count) || count < 1 || count > 1000) return json({ error: 'Invalid delivery count' }, 400);
      await this.storage.transaction(async txn => {
        await txn.put('filesSent', (await txn.get('filesSent') || 0) + count);
      });
      return json({ ok: true });
    }
    return json({ error: 'Not found' }, 404);
  }
}

// One durable queue per private chat. Each alarm sends at most one message,
// allowing other chats and menu requests to proceed independently.
export class BookDelivery {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
  }

  async fetch(request) {
    const { chatId, courseName, code } = await request.json();
    const course = courseFor(courseName || code);
    const kind = request.headers.get('X-Delivery-Kind') === 'ppt' ? 'ppt' : 'book';
    const files = kind === 'ppt' ? await pptFilesFor(course, this.env) : booksFor(course);
    if (!files.length) return json({ error: 'No books' }, 404);
    const nameKey = courseNameKey(course.title);
    const status = await this.storage.transaction(async txn => {
      const jobs = await txn.get('jobs') || [];
      if (jobs.some(job => (job.kind || 'book') === kind && courseNameKey((job.courseName || courseFor(job.code)?.title || '')) === nameKey)) return 'already_queued';
      if (jobs.length >= 5) return 'full';
      jobs.push({ id: crypto.randomUUID(), chatId, courseName: course.title, kind, files, phase: 'heading', cursor: 0, sent: 0, failed: 0, attempts: 0 });
      await txn.put('jobs', jobs);
      return 'queued';
    });
    if (status !== 'full') {
      const next = await this.storage.get('nextSendAt') || 0;
      if (await this.storage.getAlarm() === null) await this.storage.setAlarm(Math.max(Date.now() + 50, next));
    }
    return json({ status });
  }

  async alarm() {
    try {
      const jobs = await this.storage.get('jobs') || [];
      const job = jobs[0];
      if (!job) return;
      const next = await this.storage.get('nextSendAt') || 0;
      if (next > Date.now()) return this.storage.setAlarm(next);

      let result;
      let batchSize = 1;
      let copied = false;
      try {
        if (job.phase === 'heading') {
          result = await sendCourseHeading(job.chatId, courseFor(job.courseName || job.code), job.files, this.env);
        } else if (job.phase === 'file') {
          const delivery = await deliverBookBatch(this.env, job.chatId, job.files, job.cursor);
          result = delivery.result;
          batchSize = delivery.count;
          copied = delivery.copied;
        } else if (job.phase === 'capture') {
          result = await captureBookReference(this.env, job.chatId, job.copiedMessageId, job.files[job.cursor], job.kind);
        } else if (job.phase === 'complete') {
          result = await telegramCall(this.env, 'sendSticker', { chat_id: job.chatId, sticker: COMPLETION_STICKER });
          if (!result.ok && !isTransientTelegramError(result)) {
            result = await sendMessage(this.env, job.chatId, '────────── ✓');
          }
        } else {
          result = await sendMessage(this.env, job.chatId,
            job.sent ? 'Some files are currently unavailable.' : 'No files are available for this course right now.');
        }
      } catch {
        result = { ok: false, error_code: 503 };
      }

      const updated = { ...job };
      const now = Date.now();
      let delay = result?.ok ? CHAT_SEND_INTERVAL : 100;
      let done = false;
      let counted = 0;
      const transient = result?.error_code === 429 || result?.error_code >= 500;
      if (!result?.ok && transient && updated.attempts < 8) {
        updated.attempts++;
        delay = result.error_code === 429
          ? Math.max(1, Number(result.parameters?.retry_after) || 2) * 1000 + 250
          : Math.min(30000, 1000 * 2 ** updated.attempts);
      } else {
        updated.attempts = 0;
        if (job.phase === 'heading') {
          if (result?.ok) updated.phase = 'file';
          else done = true;
        } else if (job.phase === 'file') {
          if (result?.ok) {
            updated.sent += batchSize;
            counted = batchSize;
            delay = CHAT_SEND_INTERVAL * batchSize;
            if (copied) {
              updated.copiedMessageId = result.result.message_id;
              updated.phase = 'capture';
            } else updated.cursor += batchSize;
          } else {
            updated.failed++;
            updated.cursor++;
          }
          if (updated.phase === 'file' && updated.cursor >= updated.files.length) {
            if (updated.failed) updated.phase = 'summary';
            else updated.phase = 'complete';
          }
        } else if (job.phase === 'capture') {
          delete updated.copiedMessageId;
          updated.cursor++;
          updated.phase = 'file';
          if (updated.cursor >= updated.files.length) {
            if (updated.failed) updated.phase = 'summary';
            else updated.phase = 'complete';
          }
        } else done = true;
      }

      let hasMore = false;
      await this.storage.transaction(async txn => {
        const latest = await txn.get('jobs') || [];
        if (latest[0]?.id !== job.id) return;
        if (done) latest.shift();
        else latest[0] = updated;
        await txn.put('jobs', latest);
        await txn.put('nextSendAt', now + delay);
        hasMore = latest.length > 0;
      });
      if (hasMore) await this.storage.setAlarm(now + delay);
      if (counted) await incrementFilesSent(this.env, counted);
    } catch (error) {
      console.error('Book delivery will retry:', error instanceof Error ? error.message : 'unknown error');
      await this.storage.setAlarm(Date.now() + 5000);
    }
  }
}

function analyticsStub(env) {
  return env.ANALYTICS?.get(env.ANALYTICS.idFromName('astu-ece-map-stats'));
}

async function getPublicStats(env) {
  const stub = analyticsStub(env);
  if (!stub) return json({ error: 'Analytics is not configured' }, 503);
  return stub.fetch('https://analytics.internal/stats');
}

async function registerVisitor(request, env) {
  const stub = analyticsStub(env);
  if (!stub) return json({ error: 'Analytics is not configured' }, 503);
  let visitorId;
  try { visitorId = (await request.json()).visitorId; } catch { return json({ error: 'Invalid request' }, 400); }
  if (typeof visitorId !== 'string' || !/^[a-f0-9-]{36}$/i.test(visitorId)) return json({ error: 'Invalid visitor id' }, 400);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(visitorId));
  const visitorHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return stub.fetch('https://analytics.internal/visit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ visitorHash })
  });
}

async function incrementFilesSent(env, count) {
  const stub = analyticsStub(env);
  if (!stub || count < 1) return;
  try {
    await stub.fetch('https://analytics.internal/delivered', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count })
    });
  } catch (error) {
    console.error('Could not update delivery count:', error instanceof Error ? error.message : 'unknown error');
  }
}

async function getFiles(url, env) {
  if (!env.FILES) return json({ error: 'Catalog is not configured' }, 503);
  const kind = url.searchParams.get('kind') === 'ppt' ? 'ppt' : 'book';
  const requestedCode = normalizeCode(url.searchParams.get('code') || '');
  const requestedName = url.searchParams.get('course') || '';
  if (requestedCode || requestedName) {
    const course = courseFor(requestedName || requestedCode);
    if (!course) return json([]);
    const files = kind === 'ppt' ? await pptFilesFor(course, env) : booksFor(course);
    return json(files.map(file => ({ ...file, id: String(file.messageId),
      courseCode: course.code, courseTitle: course.title })));
  }
  if (kind === 'ppt') {
    const entries = [];
    let cursor;
    do {
      const page = await env.FILES.list({ prefix: PPT_PREFIX, cursor, limit: 1000 });
      const values = await Promise.all(page.keys.map(key => env.FILES.get(key.name, 'json')));
      for (const value of values) if (value) entries.push(value);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return json(entries.sort((a, b) => Number(b.messageId) - Number(a.messageId)));
  }
  const entries = [];
  let cursor;

  do {
    const page = await env.FILES.list({ prefix: FILE_PREFIX, cursor, limit: 1000 });
    const values = await Promise.all(page.keys.map(key => env.FILES.get(key.name, 'json')));
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (!value) continue;
      const corrected = await reindexCatalogRecord(env, page.keys[index].name, value);
      if (!requestedCode || normalizeCode(corrected.courseCode) === requestedCode) entries.push(corrected);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  entries.sort((a, b) => Number(b.messageId) - Number(a.messageId));
  return json(deduplicateCourseFiles(entries).sort((a, b) => Number(b.messageId) - Number(a.messageId)));
}

async function getBotUsername(env) {
  if (Date.now() < botUsernameExpiresAt) return cachedBotUsername;
  const token = botToken(env);
  if (!token) return '';
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const result = await response.json();
    cachedBotUsername = result.ok && typeof result.result?.username === 'string'
      ? result.result.username
      : '';
    botUsernameExpiresAt = Date.now() + 5 * 60 * 1000;
  } catch {
    cachedBotUsername = '';
    botUsernameExpiresAt = Date.now() + 30 * 1000;
  }
  return cachedBotUsername;
}

async function getDiagnostics(url, env) {
  if (!botToken(env)) return json({ botConfigured: false }, 503);
  const [me, webhook, channel] = await Promise.all([
    telegramCall(env, 'getMe', {}),
    telegramCall(env, 'getWebhookInfo', {}),
    telegramCall(env, 'getChat', { chat_id: env.CHANNEL_ID })
  ]);
  const member = me.ok && channel.ok
    ? await telegramCall(env, 'getChatMember', { chat_id: env.CHANNEL_ID, user_id: me.result.id })
    : { ok: false };
  const activeCourse = await env.FILES?.get(ACTIVE_COURSE_KEY, 'json');
  const catalog = await env.FILES?.list({ prefix: FILE_PREFIX, limit: 1000 });
  const expectedWebhookUrl = new URL('/webhook', url.origin).href;
  const allowedUpdates = webhook.result?.allowed_updates;

  return json({
    botConfigured: Boolean(me.ok),
    botUsername: me.ok ? me.result.username : '',
    webhook: {
      configured: Boolean(webhook.result?.url),
      matchesWorker: webhook.result?.url === expectedWebhookUrl,
      pendingUpdates: webhook.result?.pending_update_count ?? null,
      maxConnections: webhook.result?.max_connections ?? null,
      receivesChannelPosts: !Array.isArray(allowedUpdates) || allowedUpdates.includes('channel_post'),
      lastErrorAt: webhook.result?.last_error_date ?? null
    },
    channel: {
      found: Boolean(channel.ok),
      usernameMatches: channel.ok && String(channel.result.username || '').toLowerCase() === String(env.CHANNEL_ID || '').replace(/^@/, '').toLowerCase(),
      botStatus: member.ok ? member.result.status : 'unknown',
      botIsAdmin: member.ok && member.result.status === 'administrator',
      lookupErrorCode: channel.ok ? null : channel.error_code ?? null,
      membershipErrorCode: member.ok ? null : member.error_code ?? null
    },
    catalog: {
      indexedCount: catalog?.keys.length ?? 0,
      activeCourseCode: activeCourse?.courseCode ?? null
    }
  });
}

async function ensureWebhook(request, url, env) {
  if (!botToken(env) || !env.WEBHOOK_SECRET) return json({ ok: false, error: 'Bot credentials are not configured' }, 503);
  const suppliedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (suppliedSecret !== env.WEBHOOK_SECRET) return json({ ok: false, error: 'Unauthorized' }, 401);
  const expectedUrl = new URL('/webhook', url.origin).href;
  const current = await telegramCall(env, 'getWebhookInfo', {});
  if (!current.ok) return json({ ok: false, error: 'Telegram could not report the current webhook' }, 502);
  if (current.result?.url && current.result.url !== expectedUrl) {
    return json({ ok: false, error: 'The bot already has a different webhook configured' }, 409);
  }

  const allowedUpdates = current.result?.allowed_updates;
  const isReady = current.result?.url === expectedUrl
    && current.result?.max_connections === WEBHOOK_CONNECTIONS
    && Array.isArray(allowedUpdates)
    && ['message', 'channel_post', 'edited_channel_post', 'callback_query'].every(update => allowedUpdates.includes(update));
  if (isReady) return json({ ok: true, alreadyConfigured: true });

  const result = await telegramCall(env, 'setWebhook', {
    url: expectedUrl,
    secret_token: env.WEBHOOK_SECRET,
    max_connections: WEBHOOK_CONNECTIONS,
    allowed_updates: ['message', 'channel_post', 'edited_channel_post', 'callback_query']
  });
  return result.ok
    ? json({ ok: true, alreadyConfigured: false })
    : json({ ok: false, errorCode: result.error_code ?? null, error: String(result.description || '').slice(0, 180) }, 502);
}

async function syncWebhookConnections(env, origin) {
  if (!botToken(env) || !env.WEBHOOK_SECRET || Date.now() < webhookConnectionCheckAt) return;
  webhookConnectionCheckAt = Date.now() + 15 * 60 * 1000;
  try {
    const current = await telegramCall(env, 'getWebhookInfo', {});
    const expectedUrl = new URL('/webhook', origin).href;
    if (!current.ok || current.result?.url !== expectedUrl || current.result?.max_connections === WEBHOOK_CONNECTIONS) return;
    const result = await telegramCall(env, 'setWebhook', {
      url: expectedUrl, secret_token: env.WEBHOOK_SECRET, max_connections: WEBHOOK_CONNECTIONS,
      allowed_updates: ['message', 'channel_post', 'edited_channel_post', 'callback_query']
    });
    if (!result.ok) webhookConnectionCheckAt = 0;
  } catch {
    webhookConnectionCheckAt = 0;
  }
}

async function handleWebhook(request, env, ctx) {
  const suppliedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!env.WEBHOOK_SECRET || suppliedSecret !== env.WEBHOOK_SECRET) {
    return json({ error: 'Unauthorized' }, 401);
  }
  if (ctx) ctx.waitUntil(syncWebhookConnections(env, new URL(request.url).origin));

  let update;
  try {
    update = await request.json();
  } catch {
    return json({ error: 'Invalid update' }, 400);
  }

  try {
    if (update.channel_post) await indexChannelPost(update.channel_post, env);
    if (update.edited_channel_post) await indexChannelPost(update.edited_channel_post, env, true);
    if (update.message?.chat?.type === 'private' && typeof update.message.text === 'string') {
      await handlePrivateMessage(update.message, env);
    }
    if (update.callback_query) await handleCallbackQuery(update.callback_query, env);
  } catch (error) {
    console.error('Telegram update handling failed:', error instanceof Error ? error.message : 'unknown error');
  }

  // Acknowledge valid Telegram updates even if an individual Bot API call fails.
  return json({ ok: true });
}

async function indexChannelPost(message, env, isEdited = false) {
  if (!env.FILES) return;
  const isPptChannel = isConfiguredChannel(message.chat, env.PPT_CHANNEL_ID);
  if (!isPptChannel && !isConfiguredChannel(message.chat, env.CHANNEL_ID)) return;
  const key = `${isPptChannel ? PPT_PREFIX : FILE_PREFIX}${message.message_id}`;
  const activeCourseKey = isPptChannel ? ACTIVE_PPT_COURSE_KEY : ACTIVE_COURSE_KEY;
  const caption = message.caption || '';
  const hasMedia = MEDIA_FIELDS.some(field => message[field]);

  if (!hasMedia) {
    const heading = parseCourseHeading(message.text || caption);
    if (heading && !isEdited) await env.FILES.put(activeCourseKey, JSON.stringify(heading));
    await env.FILES.delete(key);
    return;
  }

  const legacy = parseCaption(caption);
  const existing = await env.FILES.get(key, 'json');
  let course = legacy;
  if (!course) {
    if (existing && COURSE_MAP[normalizeCode(existing.courseCode)]) course = existing;
  }
  if (!course) {
    if (!isEdited) {
      const active = await env.FILES.get(activeCourseKey, 'json');
      if (active && COURSE_MAP[normalizeCode(active.courseCode)]) course = active;
    }
  }

  if (!course || !COURSE_MAP[normalizeCode(course.courseCode)]) {
    await env.FILES.delete(key);
    return;
  }

  const media = getMediaDetails(message);
  const record = {
    id: String(message.message_id),
    courseCode: course.courseCode,
    courseTitle: COURSE_MAP[normalizeCode(course.courseCode)].title,
    type: legacy?.type || 'Material',
    title: legacy?.title || caption.trim() || media.fileName || `${media.type} ${message.message_id}`,
    fileName: media.fileName,
    fileUniqueId: media.fileUniqueId,
    fileId: media.fileId,
    mediaType: media.mediaType,
    sourceChatId: message.chat.id,
    messageId: message.message_id
  };
  await env.FILES.put(key, JSON.stringify(record));
}

async function pptFilesFor(course, env) {
  if (!course || !env.FILES) return [];
  const files = [];
  let cursor;
  do {
    const page = await env.FILES.list({ prefix: PPT_PREFIX, cursor, limit: 1000 });
    const values = await Promise.all(page.keys.map(key => env.FILES.get(key.name, 'json')));
    for (const file of values) if (file && normalizeCode(file.courseCode) === normalizeCode(course.code)) files.push(file);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return files.sort((a, b) => Number(a.messageId) - Number(b.messageId));
}

function parseCourseHeading(text) {
  const match = String(text || '').trim().match(/^([a-z][a-z0-9-]*\s*\d{3,4})\s*(?:(?:\||:|[-–—])\s*)?([\s\S]+)?$/i);
  if (!match || !COURSE_CODE_PATTERN.test(match[1])) return null;
  const course = resolveCourse(match[1], match[2] || '');
  if (!course) return null;
  return { courseCode: course.code, courseTitle: match[2]?.trim() || course.title };
}

function resolveCourse(codeValue, titleValue) {
  const code = normalizeCode(codeValue);
  const title = normalizeWords(titleValue);
  const exact = COURSE_MAP[code];
  if (exact) return exact;
  if (!title) return null;
  const candidates = Object.entries(COURSE_MAP).map(([key, course]) => {
    const candidateCode = normalizeCode(course.code);
    const distance = editDistance(code, candidateCode);
    const words = normalizeWords(course.title).split(' ').filter(Boolean);
    const titleWords = new Set(title.split(' ').filter(Boolean));
    const overlap = words.filter(word => titleWords.has(word)).length / Math.max(words.length, 1);
    return { course, distance, overlap };
  }).filter(item => item.distance <= 1 && item.overlap >= 0.5)
    .sort((a, b) => b.overlap - a.overlap || a.distance - b.distance);
  return candidates.length && (!candidates[1] || candidates[0].overlap > candidates[1].overlap)
    ? candidates[0].course
    : null;
}

function normalizeWords(value) {
  return String(value || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
}

function editDistance(left, right) {
  if (!left || !right) return Infinity;
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[right.length];
}

function correctKnownCourseAssignment(file) {
  const id = Number(file.messageId || file.id);
  let code = '';
  if (id === 571) code = 'epce3201'; // Network Analysis and Synthesis
  else if (id >= 585 && id <= 586) code = 'cseg2202'; // Java and object-oriented programming
  else if ((id >= 594 && id <= 599) || id === 603) code = 'eceg3306'; // Microelectronic devices and circuits
  else if (id >= 600 && id <= 602) code = 'eceg3318'; // Optoelectronics
  else if (id >= 653 && id <= 659) code = 'epce3206'; // Power systems
  else if (id >= 699 && id <= 701) code = 'eceg4310'; // Microwave devices and systems
  else if (id >= 703 && id <= 704) code = 'eceg4312'; // Integrated circuit technology
  else if (id >= 758 && id <= 763) code = 'eceg5302'; // Optics and optical communication
  else if (id === 777) code = 'eceg5308'; // Computer vision
  else if (id >= 797 && id <= 801) code = 'eceg5316'; // Semiconductor Devices
  else if ((id >= 792 && id <= 795) || id === 778) code = 'eceg5314'; // Digital Image Processing
  else if (id >= 786 && id <= 790) code = 'eceg5312'; // Digital Hardware Design
  else if (id >= 780 && id <= 784) code = 'eceg5310'; // Satellite Communication
  const course = code ? COURSE_MAP[code] : null;
  return course ? { ...file, courseCode: course.code, courseTitle: course.title } : file;
}

async function reindexCatalogRecord(env, key, file) {
  const corrected = correctKnownCourseAssignment(file);
  if (corrected.courseCode !== file.courseCode || corrected.courseTitle !== file.courseTitle) {
    await env.FILES.put(key, JSON.stringify(corrected));
  }
  return corrected;
}

function getMediaDetails(message) {
  for (const field of MEDIA_FIELDS) {
    const item = message[field];
    if (!item) continue;
    const media = Array.isArray(item) ? item[item.length - 1] : item;
    const fileName = media?.file_name || '';
    const type = field === 'document' ? 'File'
      : field === 'photo' ? 'Photo'
        : field === 'video' || field === 'video_note' ? 'Video'
          : field === 'audio' || field === 'voice' ? 'Audio'
            : 'Animation';
    return { type, fileName, fileUniqueId: media?.file_unique_id || '', fileId: media?.file_id || '', mediaType: field };
  }
  return { type: 'Material', fileName: '' };
}

function isConfiguredChannel(chat, configuredChannel) {
  const value = String(configuredChannel || '').trim();
  if (!value || value.startsWith('REPLACE_')) return false;
  if (/^-?\d+$/.test(value)) return String(chat?.id) === value;
  return String(chat?.username || '').toLowerCase() === value.replace(/^@/, '').toLowerCase();
}

function parseCaption(caption) {
  const parts = String(caption).split('|').map(part => part.trim());
  if (parts.length < 3) return null;
  const courseCode = parts.shift();
  const type = parts.shift();
  const title = parts.join(' | ').trim();
  if (!COURSE_CODE_PATTERN.test(courseCode) || !type || !title) return null;
  return { courseCode, type, title };
}

async function handlePrivateMessage(message, env) {
  const text = String(message.text || '').trim();
  const chatId = message.chat.id;
  if (/^\/help(?:@\w+)?(?:\s|$)/i.test(text)) {
    await showBottomMenu(chatId, env, { level: 'root' }, 'Choose a study year below to browse course materials.');
    return;
  }
  const isStart = /^\/start(?:@\w+)?(?:\s|$)/i.test(text);
  if (isStart) {
    const payload = text.replace(/^\/start(?:@\w+)?\s*/i, '').trim();
    const courseFilesMatch = payload.match(/^course(files|ppt)_([a-z0-9]+)$/i);
    if (courseFilesMatch) {
      const code = normalizeCode(courseFilesMatch[2]);
      if (!COURSE_MAP[code]) {
        await showBottomMenu(chatId, env, { level: 'root' }, 'I could not find that course. Choose a year below to browse.');
        return;
      }
      await sendCourseFiles(chatId, code, env, courseFilesMatch[1] === 'ppt' ? 'ppt' : 'book');
      return;
    }
    const courseMatch = payload.match(/^course_([a-z0-9]+)$/i);
    if (courseMatch) {
      const code = normalizeCode(courseMatch[1]);
      if (!COURSE_MAP[code]) {
        await showBottomMenu(chatId, env, { level: 'root' }, 'I could not find that course. Choose a year below to browse.');
        return;
      }
      const course = COURSE_MAP[code];
      await showBottomMenu(chatId, env, { level: 'course', code }, `${course.code} · ${course.title}. Choose Get All Materials below.`);
      return;
    }
    if (!payload) {
      await showBottomMenu(chatId, env, { level: 'root' }, 'Welcome to ECE course materials. Choose a study year below.');
      return;
    }
    if (/^\d{1,20}$/.test(payload)) {
      const file = await env.FILES?.get(`${FILE_PREFIX}${payload}`, 'json');
      if (!file || String(file.messageId) !== payload) {
        await sendMessage(env, chatId, 'That material is no longer in the catalog.');
        return;
      }
      await sendCourseHeading(chatId, COURSE_MAP[normalizeCode(file.courseCode)], [file], env);
      const result = await telegramCall(env, 'copyMessage', {
        chat_id: chatId,
        from_chat_id: file.sourceChatId || env.CHANNEL_ID,
        message_id: file.messageId
      });
      if (!result.ok) await sendMessage(env, chatId, 'I could not send that material right now. Please try again later.');
      return;
    }
    await showBottomMenu(chatId, env, { level: 'root' }, 'Choose a study year below to browse course materials.');
    return;
  }

  if (text === '🏠 Main Menu' || text === '📚 Browse Courses') {
    await showBottomMenu(chatId, env, { level: 'root' }, 'Choose a study year below.');
    return;
  }
  if (text === '❓ Help') {
    await showBottomMenu(chatId, env, { level: 'root' }, 'Choose a year, semester, then course. Selecting a course sends all its cataloged materials together.');
    return;
  }
  if (COURSES_BY_NAME.has(courseNameKey(text))) return sendCourseFiles(chatId, text, env);

  // Menu labels carry their own location, so navigation works immediately even
  // when a previous menu state has not propagated through KV yet.
  let match = text.match(/^Year ([1-5])$/);
  if (match) return showBottomMenu(chatId, env, { level: 'year', year: Number(match[1]) }, `Year ${match[1]}: choose a semester.`);
  match = text.match(/^Semester (I|II) · Year ([1-5])$/);
  if (match) return showBottomMenu(chatId, env, { level: 'semester', year: Number(match[2]), semester: match[1] === 'II' ? 2 : 1 }, 'Choose a course.');
  if (text === '‹ Years') return showBottomMenu(chatId, env, { level: 'root' }, 'Choose a study year below.');
  match = text.match(/^‹ Year ([1-5])$/);
  if (match) return showBottomMenu(chatId, env, { level: 'year', year: Number(match[1]) }, `Year ${match[1]}: choose a semester.`);
  match = text.match(/^‹ Semester (I|II) · Year ([1-5])$/);
  if (match) return showBottomMenu(chatId, env, { level: 'semester', year: Number(match[2]), semester: match[1] === 'II' ? 2 : 1 }, 'Choose a course.');
  match = text.match(/^📦 Get all materials · (.+)$/);
  if (match && courseFor(match[1])) return sendCourseFiles(chatId, match[1], env);
  if (text.includes(' · ')) {
    const code = normalizeCode(text.split(' · ')[0]);
    if (COURSE_MAP[code]) return sendCourseFiles(chatId, code, env);
  }
  const menuState = await env.FILES?.get(`${MENU_STATE_PREFIX}${chatId}`, 'json');
  const option = menuState?.options?.find(item => item.text === text);
  if (!option) return;
  if (option.action === 'back') {
    const selection = menuState.selection;
    if (selection.level === 'year') return showBottomMenu(chatId, env, { level: 'root' }, 'Choose a study year below.');
    if (selection.level === 'semester') return showBottomMenu(chatId, env, { level: 'year', year: selection.year }, `Year ${selection.year}: choose a semester.`);
    if (selection.level === 'course') {
      const course = COURSE_MAP[selection.code];
      return showBottomMenu(chatId, env, { level: 'semester', year: course.year, semester: course.semester === 'Semester II' ? 2 : 1 }, 'Choose a course.');
    }
  }
  if (option.action === 'year') {
    await showBottomMenu(chatId, env, { level: 'year', year: option.value }, `Year ${option.value}: choose a semester.`);
  } else if (option.action === 'semester') {
    await showBottomMenu(chatId, env, { level: 'semester', year: option.year, semester: option.value }, `Year ${option.year}, Semester ${option.value === 1 ? 'I' : 'II'}: choose a course.`);
  } else if (option.action === 'course' || option.action === 'send_course') {
    await sendCourseFiles(chatId, option.value, env);
  }
}

async function showBottomMenu(chatId, env, selection, messageText, send = true) {
  let options = [];
  let text = messageText || 'Choose a study year below.';

  if (selection.level === 'root') {
    const years = [...new Set(Object.values(COURSE_MAP).map(course => course.year))].sort((a, b) => a - b);
    options = years.map(year => ({ text: `Year ${year}`, action: 'year', value: year }));
  } else if (selection.level === 'year') {
    const semesters = [...new Set(Object.values(COURSE_MAP)
      .filter(course => course.year === selection.year)
      .map(course => course.semester === 'Semester II' ? 2 : 1))].sort((a, b) => a - b);
    options = semesters.map(semester => ({ text: `Semester ${semester === 1 ? 'I' : 'II'} · Year ${selection.year}`, action: 'semester', year: selection.year, value: semester }));
  } else if (selection.level === 'semester') {
    const courses = Object.entries(COURSE_MAP)
      .filter(([, course]) => course.year === selection.year
        && (course.semester === 'Semester II' ? 2 : 1) === selection.semester)
      .sort((a, b) => a[1].title.localeCompare(b[1].title));
    options = courses.map(([code, course]) => ({
      text: course.title,
      action: 'course',
      value: course.title
    }));
  } else if (selection.level === 'course') {
    const course = COURSE_MAP[selection.code];
    if (course) {
      options = [{ text: `📦 Get all materials · ${course.title}`, action: 'send_course', value: course.title }];
      text = messageText || `${course.title}: send all materials together.`;
    }
  }

  const menuOptions = [...options];
  const selectedCourse = selection.level === 'course' ? COURSE_MAP[selection.code] : null;
  const backText = selection.level === 'year' ? '‹ Years'
    : selection.level === 'semester' ? `‹ Year ${selection.year}`
      : selectedCourse ? `‹ Semester ${selectedCourse.semester === 'Semester II' ? 'II' : 'I'} · Year ${selectedCourse.year}` : '';
  const backOption = backText ? { text: backText, action: 'back' } : null;
  const homeOption = { text: '🏠 Main Menu', action: 'home' };
  const helpOption = { text: '❓ Help', action: 'help' };
  if (backOption) menuOptions.push(backOption);
  menuOptions.push(homeOption, helpOption);

  const buttonsPerRow = selection.level === 'root' || selection.level === 'year' ? 3 : 1;
  const keyboard = [];
  for (let index = 0; index < options.length; index += buttonsPerRow) {
    keyboard.push(options.slice(index, index + buttonsPerRow).map(option => ({ text: option.text })));
  }
  if (backOption) keyboard.push([{ text: backOption.text }]);
  keyboard.push([{ text: homeOption.text }, { text: helpOption.text }]);
  try {
    await env.FILES?.put(`${MENU_STATE_PREFIX}${chatId}`, JSON.stringify({ selection, options: menuOptions }));
  } catch (error) {
    console.error('Could not save menu state:', error instanceof Error ? error.message : 'unknown error');
  }
  const replyMarkup = {
    keyboard,
    is_persistent: false,
    resize_keyboard: true,
    one_time_keyboard: false,
    input_field_placeholder: 'Browse ECE course materials'
  };
  if (!send) return replyMarkup;
  await sendMessage(env, chatId, text, { reply_markup: replyMarkup });
}

async function handleCallbackQuery(query, env) {
  await telegramCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
  const data = String(query.data || '');
  const message = query.message;
  if (!message?.chat?.id || !message.message_id) return;

  const fileMatch = data.match(/^file:(\d{1,20})$/);
  if (fileMatch) {
    const file = await env.FILES?.get(`${FILE_PREFIX}${fileMatch[1]}`, 'json');
    if (!file || String(file.messageId) !== fileMatch[1]) {
      await sendMessage(env, message.chat.id, 'That material is no longer in the catalog. Use /start to browse the current list.');
      return;
    }
    await sendCourseHeading(message.chat.id, COURSE_MAP[normalizeCode(file.courseCode)], [file], env);
    const result = await telegramCall(env, 'copyMessage', {
      chat_id: message.chat.id,
      from_chat_id: file.sourceChatId || env.CHANNEL_ID,
      message_id: file.messageId
    });
    if (!result.ok) await sendMessage(env, message.chat.id, 'I could not send that material right now. Please try again later.');
    await clearInlineKeyboard(message, env);
    return;
  }

  let selection = { level: 'root' };
  if (data === 'browse') {
    selection = { level: 'root' };
  } else if (/^year:[1-5]$/.test(data)) {
    selection = { level: 'year', year: Number(data.split(':')[1]) };
  } else if (/^semester:[1-5]:[12]$/.test(data)) {
    const [, year, semester] = data.split(':');
    selection = { level: 'semester', year: Number(year), semester: Number(semester) };
  } else if (/^course:[a-z0-9]+$/.test(data)) {
    const course = COURSE_MAP[data.split(':')[1]];
    if (!course) return;
    await sendCourseFiles(message.chat.id, data.split(':')[1], env);
    await clearInlineKeyboard(message, env);
    return;
  } else if (/^coursefiles:[a-z0-9]+$/.test(data)) {
    const course = COURSE_MAP[data.split(':')[1]];
    if (!course) return;
    await sendCourseFiles(message.chat.id, data.split(':')[1], env);
    await clearInlineKeyboard(message, env);
    return;
  } else {
    return;
  }

  await showBottomMenu(message.chat.id, env, selection);
  await clearInlineKeyboard(message, env);
}

async function clearInlineKeyboard(message, env) {
  await telegramCall(env, 'editMessageReplyMarkup', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    reply_markup: { inline_keyboard: [] }
  });
}

async function sendCourseFiles(chatId, nameOrCode, env, kind = 'book') {
  const course = courseFor(nameOrCode);
  if (!course) {
    await sendMessage(env, chatId, 'That course is not in the curriculum map.');
    return;
  }
  const files = kind === 'ppt' ? await pptFilesFor(course, env) : booksFor(course);
  if (!files.length) {
    await sendMessage(env, chatId, `No ${kind === 'ppt' ? 'PPT files' : 'books'} are indexed for ${course.title} yet.`);
    return;
  }
  if (!env.BOOK_DELIVERY) {
    await sendMessage(env, chatId, 'Book delivery is temporarily unavailable. Please try again later.');
    return;
  }
  try {
    const queue = env.BOOK_DELIVERY.get(env.BOOK_DELIVERY.idFromName(String(chatId)));
    const response = await queue.fetch('https://delivery.internal/enqueue', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Delivery-Kind': kind }, body: JSON.stringify({ chatId, courseName: course.title })
    });
    if (response.ok && (await response.json()).status !== 'full') return;
  } catch (error) {
    console.error('Could not queue book delivery:', error instanceof Error ? error.message : 'unknown error');
  }
  await sendMessage(env, chatId, 'Your book queue is full or temporarily unavailable. Please try again later.');
}

function materialKind(file) {
  const type = String(file.type || '').toLowerCase().replace(/[_-]/g, ' ');
  const name = `${file.fileName || ''} ${file.title || ''}`.toLowerCase().replace(/[_-]/g, ' ');
  if (/text ?book|\bbook\b/.test(type)) return 'Textbook';
  if (/pptx?|powerpoint|slides?|presentation/.test(type)) return 'PPT';
  if (/lecture notes?|handouts?|notes?/.test(type)) return 'Notes';
  if (/reference/.test(type)) return 'Reference';
  if (/\.pptx?\b|\.odp\b|\bslides?\b|\bpowerpoint\b/.test(name)) return 'PPT';
  if (/\btext ?book\b|\bbook\b/.test(name)) return 'Textbook';
  if (/\blecture notes?\b|\bhandouts?\b/.test(name)) return 'Notes';
  if (/\bpdf\b/.test(type) || /\.pdf\b/.test(name)) return 'PDF';
  if (/\.djvu\b/.test(name)) return 'DJVU';
  if (/\.docx?\b/.test(name)) return 'Word';
  return 'Material';
}

async function sendCourseHeading(chatId, course, files, env) {
  if (!course) return;
  const types = [...new Set(files.map(materialKind))];
  const order = ['Textbook', 'PPT', 'Notes', 'Reference', 'PDF', 'DJVU', 'Word', 'Material'];
  types.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const menuState = await env.FILES?.get(`${MENU_STATE_PREFIX}${chatId}`, 'json');
  const replyMarkup = menuState ? await showBottomMenu(chatId, env, menuState.selection, undefined, false)
    : await showBottomMenu(chatId, env, { level: 'root' }, undefined, false);
  return sendMessage(env, chatId, `${course.title} - ${types.join(' / ')}`, {
    entities: [{ type: 'bold', offset: 0, length: course.title.length }],
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });
}

const MEDIA_SEND_METHODS = {
  document: 'sendDocument', photo: 'sendPhoto', video: 'sendVideo',
  audio: 'sendAudio', animation: 'sendAnimation', voice: 'sendVoice', video_note: 'sendVideoNote'
};

function isTransientTelegramError(result) {
  return result?.error_code === 429 || result?.error_code >= 500;
}

async function bookReference(env, file) {
  if (file.fileId && file.mediaType) return file;
  try {
    return await env.FILES?.get(`${file.sourceChatId ? 'ppt' : 'book'}-ref:${file.messageId}`, 'json') || null;
  } catch {
    return null;
  }
}

// Telegram albums require file IDs and contain at most ten documents.
async function deliverBookBatch(env, chatId, files, cursor) {
  const candidates = files.slice(cursor, cursor + 10);
  const refs = await Promise.all(candidates.map(file => bookReference(env, file)));
  const documents = [];
  for (const ref of refs) {
    if (!ref?.fileId || ref.mediaType !== 'document') break;
    documents.push(ref.fileId);
  }
  if (documents.length >= 2) {
    const result = await telegramCall(env, 'sendMediaGroup', {
      chat_id: chatId, media: documents.map(fileId => ({ type: 'document', media: fileId }))
    });
    if (result.ok || isTransientTelegramError(result)) return { result, count: documents.length };
  }
  const ref = refs[0];
  if (ref?.fileId && MEDIA_SEND_METHODS[ref.mediaType]) {
    const result = await telegramCall(env, MEDIA_SEND_METHODS[ref.mediaType], {
      chat_id: chatId, [ref.mediaType]: ref.fileId
    });
    if (result.ok || isTransientTelegramError(result)) return { result, count: 1 };
  }
  // A copy returns only a message ID. A caption edit returns the full
  // message, including its reusable file ID, without forwarding attribution.
  const result = await telegramCall(env, 'copyMessage', {
    chat_id: chatId, from_chat_id: files[cursor].sourceChatId || env.CHANNEL_ID, message_id: files[cursor].messageId, caption: '·'
  });
  return { result, count: 1, copied: result.ok };
}

async function captureBookReference(env, chatId, messageId, file, kind = 'book') {
  const result = await telegramCall(env, 'editMessageCaption', {
    chat_id: chatId, message_id: messageId, caption: ''
  });
  if (result.ok && result.result && typeof result.result === 'object') {
    const media = getMediaDetails(result.result);
    if (media.fileId && media.mediaType) {
      try {
        await env.FILES?.put(`${kind}-ref:${file.messageId}`, JSON.stringify({
          fileId: media.fileId, mediaType: media.mediaType
        }));
      } catch { /* The file has already been delivered. */ }
    }
  }
  return result;
}


function deduplicateCourseFiles(files) {
  const unique = new Map();
  // Different files can share a caption. Only merge posts with the same Telegram file ID.
  for (const file of [...files].sort((a, b) => Number(b.messageId) - Number(a.messageId))) {
    const identity = file.fileUniqueId || `post:${file.messageId}`;
    const key = `${normalizeCode(file.courseCode)}:${identity}`;
    if (!unique.has(key)) unique.set(key, file);
  }
  return [...unique.values()];
}

async function sendMessage(env, chatId, text, options = {}) {
  return telegramCall(env, 'sendMessage', { chat_id: chatId, text, ...options });
}

async function telegramCall(env, method, payload) {
  const token = botToken(env);
  if (!token) return { ok: false };
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return response.json();
}

function botToken(env) {
  return env.BOT_TOKEN || env.ECEFileBot_TOKEN || '';
}

function normalizeCode(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Telegram-Bot-Api-Secret-Token',
    'Access-Control-Max-Age': '86400'
  };
}
