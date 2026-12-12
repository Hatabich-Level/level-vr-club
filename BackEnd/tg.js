'use strict';
// Мінімальний клієнт Telegram Bot API без сторонніх бібліотек (замість node-telegram-bot-api,
// у якого застарілі залежності з відомими вразливостями). Методи й сигнатури — як у старої бібліотеки,
// тому решта коду сервера не змінюється.
const { EventEmitter } = require('events');

class TelegramError extends Error {
  constructor(method, status, body) {
    const desc = (body && body.description) || `HTTP ${status}`;
    super(`ETELEGRAM: ${desc}`);
    this.code = 'ETELEGRAM';
    this.method = method;
    this.response = { statusCode: status, body };
  }
}

class TelegramBot extends EventEmitter {
  constructor(token, options = {}) {
    super();
    this.token = String(token || '');
    this.base = `https://api.telegram.org/bot${this.token}/`;
    this._textRegexps = [];
    this._offset = 0;
    this._stopped = true;
    if (options.polling) setImmediate(() => this.startPolling());
  }

  async _call(method, params = {}, timeoutMs = 30000) {
    const body = {};
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) continue;
      body[k] = v !== null && typeof v === 'object' && (k === 'reply_markup' || k === 'allowed_updates') ? JSON.stringify(v) : v;
    }
    const res = await fetch(this.base + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* не JSON */ }
    if (!data || !data.ok) throw new TelegramError(method, res.status, data);
    return data.result;
  }

  async _upload(method, field, file, params = {}, fileOptions = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    const name = fileOptions.filename || 'file';
    const type = fileOptions.contentType || 'application/octet-stream';
    form.append(field, new Blob([file], { type }), name);
    const res = await fetch(this.base + method, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
    let data = null;
    try { data = await res.json(); } catch (e) { /* не JSON */ }
    if (!data || !data.ok) throw new TelegramError(method, res.status, data);
    return data.result;
  }

  // ---------- методи, якими користується сервер ----------
  getMe() { return this._call('getMe'); }
  getMyCommands(params = {}) { return this._call('getMyCommands', params); }
  setMyCommands(commands, params = {}) { return this._call('setMyCommands', { ...params, commands }); }
  sendMessage(chatId, text, options = {}) { return this._call('sendMessage', { ...options, chat_id: chatId, text }); }
  editMessageText(text, options = {}) { return this._call('editMessageText', { ...options, text }); }
  editMessageCaption(caption, options = {}) { return this._call('editMessageCaption', { ...options, caption }); }
  answerCallbackQuery(callbackQueryId, options = {}) {
    if (callbackQueryId && typeof callbackQueryId === 'object') return this._call('answerCallbackQuery', callbackQueryId);
    return this._call('answerCallbackQuery', { ...(options || {}), callback_query_id: callbackQueryId });
  }
  sendPhoto(chatId, photo, options = {}, fileOptions = {}) {
    if (typeof photo === 'string') return this._call('sendPhoto', { ...options, chat_id: chatId, photo });
    return this._upload('sendPhoto', 'photo', photo, { ...options, chat_id: chatId }, { filename: 'photo.jpg', contentType: 'image/jpeg', ...fileOptions });
  }
  sendDocument(chatId, doc, options = {}, fileOptions = {}) {
    if (typeof doc === 'string') return this._call('sendDocument', { ...options, chat_id: chatId, document: doc });
    return this._upload('sendDocument', 'document', doc, { ...options, chat_id: chatId }, fileOptions);
  }

  onText(regexp, callback) { this._textRegexps.push({ regexp, callback }); }

  // ---------- отримання оновлень (long polling) ----------
  startPolling() {
    if (!this._stopped) return;
    this._stopped = false;
    this._loop();
  }
  stopPolling() { this._stopped = true; return Promise.resolve(); }
  isPolling() { return !this._stopped; }

  async _loop() {
    let wait = 1000;
    // старий вебхук заважає polling — прибираємо (як і стара бібліотека не дозволяла обидва режими)
    try { await this._call('deleteWebhook', {}); } catch (e) { /* не критично */ }
    while (!this._stopped) {
      try {
        const updates = await this._call('getUpdates', { offset: this._offset, timeout: 25, allowed_updates: ['message', 'edited_message', 'callback_query'] }, 40000);
        wait = 1000;
        for (const u of updates) {
          this._offset = u.update_id + 1;
          try { this._process(u); } catch (e) { this.emit('error', e); }
        }
      } catch (e) {
        if (this.listenerCount('polling_error')) this.emit('polling_error', e);
        else console.error('Telegram polling:', e.message);
        // 409 — інший екземпляр бота вже читає оновлення (наприклад, під час перезапуску на Render)
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 30000);
      }
    }
  }

  _process(update) {
    if (update.message) {
      const msg = update.message;
      this.emit('message', msg);
      if (typeof msg.text === 'string') {
        for (const { regexp, callback } of this._textRegexps) {
          regexp.lastIndex = 0;
          const match = regexp.exec(msg.text);
          if (!match) continue;
          Promise.resolve().then(() => callback(msg, match)).catch((e) => console.error('onText:', e.message));
        }
      }
    } else if (update.edited_message) {
      this.emit('edited_message', update.edited_message);
    } else if (update.callback_query) {
      this.emit('callback_query', update.callback_query);
    }
  }
}

module.exports = TelegramBot;
module.exports.TelegramError = TelegramError;
