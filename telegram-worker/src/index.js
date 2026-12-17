import { COURSE_MAP } from './course-map.js';

const FILE_PREFIX = 'file:';
const ACTIVE_COURSE_KEY = 'state:active-course';
const MENU_STATE_PREFIX = 'state:menu:';
const COURSE_CODE_PATTERN = /^[a-z][a-z0-9-]*\s*\d{3,4}$/i;
const MEDIA_FIELDS = ['document', 'photo', 'video', 'audio', 'animation', 'voice', 'video_note'];
let cachedBotUsername = '';
let botUsernameExpiresAt = 0;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (url.pathname === '/api/files' && request.method === 'GET') {
      return getFiles(url, env);
    }
    if (url.pathname === '/api/config' && request.method === 'GET') {
      return json({ botUsername: await getBotUsername(env) });
    }
    if (url.pathname === '/api/diagnostics' && request.method === 'GET') {
      return getDiagnostics(url, env);
    }
    if (url.pathname === '/api/ensure-webhook' && request.method === 'POST') {
      return ensureWebhook(request, url, env);
    }
    if (url.pathname === '/webhook' && request.method === 'POST') {
      return handleWebhook(request, env);
    }
    return json({ error: 'Not found' }, 404);
  }
};

async function getFiles(url, env) {
  if (!env.FILES) return json({ error: 'Catalog is not configured' }, 503);
  const requestedCode = normalizeCode(url.searchParams.get('code') || '');
  const entries = [];
  let cursor;

  do {
    const page = await env.FILES.list({ prefix: FILE_PREFIX, cursor, limit: 1000 });
    const values = await Promise.all(page.keys.map(key => env.FILES.get(key.name, 'json')));
    for (const value of values) {
      if (!value) continue;
      if (!requestedCode || normalizeCode(value.courseCode) === requestedCode) entries.push(value);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  entries.sort((a, b) => Number(b.messageId) - Number(a.messageId));
  return json(entries);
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
    && current.result?.max_connections === 1
    && Array.isArray(allowedUpdates)
    && ['message', 'channel_post', 'edited_channel_post', 'callback_query'].every(update => allowedUpdates.includes(update));
  if (isReady) return json({ ok: true, alreadyConfigured: true });

  const result = await telegramCall(env, 'setWebhook', {
    url: expectedUrl,
    secret_token: env.WEBHOOK_SECRET,
    max_connections: 1,
    allowed_updates: ['message', 'channel_post', 'edited_channel_post', 'callback_query']
  });
  return result.ok
    ? json({ ok: true, alreadyConfigured: false })
    : json({ ok: false, errorCode: result.error_code ?? null, error: String(result.description || '').slice(0, 180) }, 502);
}

async function handleWebhook(request, env) {
  const suppliedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!env.WEBHOOK_SECRET || suppliedSecret !== env.WEBHOOK_SECRET) {
    return json({ error: 'Unauthorized' }, 401);
  }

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
  if (!env.FILES || !isConfiguredChannel(message.chat, env.CHANNEL_ID)) return;
  const key = `${FILE_PREFIX}${message.message_id}`;
  const caption = message.caption || '';
  const hasMedia = MEDIA_FIELDS.some(field => message[field]);

  if (!hasMedia) {
    const heading = parseCourseHeading(message.text || caption);
    if (heading && !isEdited) await env.FILES.put(ACTIVE_COURSE_KEY, JSON.stringify(heading));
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
      const active = await env.FILES.get(ACTIVE_COURSE_KEY, 'json');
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
    messageId: message.message_id
  };
  await env.FILES.put(key, JSON.stringify(record));
}

function parseCourseHeading(text) {
  const match = String(text || '').trim().match(/^([a-z][a-z0-9-]*\s*\d{3,4})\s*(?:(?:\||:|[-–—])\s*)?([\s\S]+)?$/i);
  if (!match || !COURSE_CODE_PATTERN.test(match[1])) return null;
  const course = COURSE_MAP[normalizeCode(match[1])];
  if (!course) return null;
  return { courseCode: course.code, courseTitle: match[2]?.trim() || course.title };
}

function getMediaDetails(message) {
  for (const field of MEDIA_FIELDS) {
    const item = message[field];
    if (!item) continue;
    const fileName = item.file_name || '';
    const type = field === 'document' ? 'File'
      : field === 'photo' ? 'Photo'
        : field === 'video' || field === 'video_note' ? 'Video'
          : field === 'audio' || field === 'voice' ? 'Audio'
            : 'Animation';
    return { type, fileName };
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
    const courseFilesMatch = payload.match(/^coursefiles_([a-z0-9]+)$/i);
    if (courseFilesMatch) {
      const code = normalizeCode(courseFilesMatch[1]);
      if (!COURSE_MAP[code]) {
        await showBottomMenu(chatId, env, { level: 'root' }, 'I could not find that course. Choose a year below to browse.');
        return;
      }
      await showBottomMenu(chatId, env, { level: 'root' }, 'Course files are on the way. The menu below stays available for browsing.');
      await sendCourseFiles(chatId, code, env);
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
      await showBottomMenu(chatId, env, { level: 'root' }, 'Use the menu below to browse complete course sets.');
      if (!file || String(file.messageId) !== payload) {
        await sendMessage(env, chatId, 'That material is no longer in the catalog.');
        return;
      }
      const result = await telegramCall(env, 'copyMessage', {
        chat_id: chatId,
        from_chat_id: env.CHANNEL_ID,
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

async function showBottomMenu(chatId, env, selection, messageText) {
  const files = (await getCatalogFiles(env)).filter(file => COURSE_MAP[normalizeCode(file.courseCode)]);
  const available = new Set(files.map(file => normalizeCode(file.courseCode)));
  let options = [];
  let text = messageText || 'Choose a study year below.';

  if (selection.level === 'root') {
    const years = [...new Set(Object.entries(COURSE_MAP)
      .filter(([code]) => available.has(code))
      .map(([, course]) => course.year))].sort((a, b) => a - b);
    options = years.map(year => ({ text: `Year ${year}`, action: 'year', value: year }));
  } else if (selection.level === 'year') {
    const semesters = [...new Set(Object.entries(COURSE_MAP)
      .filter(([code, course]) => available.has(code) && course.year === selection.year)
      .map(([, course]) => course.semester === 'Semester II' ? 2 : 1))].sort((a, b) => a - b);
    options = semesters.map(semester => ({ text: `Semester ${semester === 1 ? 'I' : 'II'}`, action: 'semester', year: selection.year, value: semester }));
  } else if (selection.level === 'semester') {
    const courses = Object.entries(COURSE_MAP)
      .filter(([code, course]) => available.has(code)
        && course.year === selection.year
        && (course.semester === 'Semester II' ? 2 : 1) === selection.semester)
      .sort((a, b) => a[1].title.localeCompare(b[1].title));
    options = courses.map(([code, course]) => ({
      text: `${course.code} · ${course.title}`.slice(0, 64),
      action: 'course',
      value: code
    }));
  } else if (selection.level === 'course') {
    const course = COURSE_MAP[selection.code];
    const count = files.filter(file => normalizeCode(file.courseCode) === selection.code).length;
    if (course) {
      options = [{ text: `📦 Get All ${count} Materials`, action: 'send_course', value: selection.code }];
      text = messageText || `${course.code} · ${course.title}: send all materials together.`;
    }
  }

  const menuOptions = [...options];
  const backOption = selection.level !== 'root' ? { text: '‹ Back', action: 'back' } : null;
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
  await env.FILES?.put(`${MENU_STATE_PREFIX}${chatId}`, JSON.stringify({ selection, options: menuOptions }));
  await sendMessage(env, chatId, text, {
    reply_markup: {
      keyboard,
      is_persistent: true,
      resize_keyboard: true,
      one_time_keyboard: false,
      input_field_placeholder: 'Browse ECE course materials'
    }
  });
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
    await showBottomMenu(message.chat.id, env, { level: 'root' }, 'Use the persistent menu below to browse complete course sets.');
    const result = await telegramCall(env, 'copyMessage', {
      chat_id: message.chat.id,
      from_chat_id: env.CHANNEL_ID,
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
    selection = { level: 'semester', year: course.year, semester: course.semester === 'Semester II' ? 2 : 1 };
    await showBottomMenu(message.chat.id, env, selection, 'Course materials are on the way. The menu below stays available.');
    await sendCourseFiles(message.chat.id, data.split(':')[1], env);
    await clearInlineKeyboard(message, env);
    return;
  } else if (/^coursefiles:[a-z0-9]+$/.test(data)) {
    const course = COURSE_MAP[data.split(':')[1]];
    if (!course) return;
    selection = { level: 'semester', year: course.year, semester: course.semester === 'Semester II' ? 2 : 1 };
    await showBottomMenu(message.chat.id, env, selection, 'Course materials are on the way. The menu below stays available.');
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

async function sendCourseFiles(chatId, code, env) {
  const course = COURSE_MAP[normalizeCode(code)];
  if (!course) {
    await sendMessage(env, chatId, 'That course is not in the curriculum map.');
    return;
  }
  const files = (await getCatalogFiles(env))
    .filter(file => normalizeCode(file.courseCode) === normalizeCode(code))
    .sort((a, b) => Number(a.messageId) - Number(b.messageId));
  if (!files.length) {
    await sendMessage(env, chatId, `No materials are cataloged for ${course.code} yet.`);
    return;
  }

  let copiedCount = 0;
  let failed = false;
  for (let index = 0; index < files.length; index += 100) {
    const batch = files.slice(index, index + 100);
    const result = await telegramCall(env, 'copyMessages', {
      chat_id: chatId,
      from_chat_id: env.CHANNEL_ID,
      message_ids: batch.map(file => Number(file.messageId))
    });
    if (!result.ok) {
      failed = true;
      break;
    }
    copiedCount += Array.isArray(result.result) ? result.result.length : 0;
  }

  if (failed) {
    await sendMessage(env, chatId, copiedCount
      ? `I sent ${copiedCount} of ${files.length} materials for ${course.code}. Please try again for the rest.`
      : `I could not send the materials for ${course.code} right now. Please try again later.`);
  } else if (copiedCount < files.length) {
    await sendMessage(env, chatId, `I sent ${copiedCount} of ${files.length} materials for ${course.code}; some channel posts could not be copied.`);
  }
}

async function getCatalogFiles(env) {
  if (!env.FILES) return [];
  const files = [];
  let cursor;
  do {
    const page = await env.FILES.list({ prefix: FILE_PREFIX, cursor, limit: 1000 });
    const values = await Promise.all(page.keys.map(key => env.FILES.get(key.name, 'json')));
    files.push(...values.filter(Boolean));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return files;
}

async function sendMessage(env, chatId, text, options = {}) {
  await telegramCall(env, 'sendMessage', { chat_id: chatId, text, ...options });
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
