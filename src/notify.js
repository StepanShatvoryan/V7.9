'use strict';
// Необязательные уведомления в Telegram. Включаются только если в .env заданы TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID.
class Notifier {
  constructor(log) {
    this.token = process.env.TELEGRAM_BOT_TOKEN || '';
    this.chatId = process.env.TELEGRAM_CHAT_ID || '';
    this.log = log || (() => {});
    this.lastSent = new Map();
  }

  get enabled() { return Boolean(this.token && this.chatId); }

  async send(key, text, cooldownMs = 15 * 60 * 1000) {
    if (!this.enabled) return false;
    const now = Date.now();
    if (now - (this.lastSent.get(key) || 0) < cooldownMs) return false;
    this.lastSent.set(key, now);
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true })
      });
      if (!res.ok) this.log(`Telegram: HTTP ${res.status}`, 'warn');
      return res.ok;
    } catch (e) {
      this.log(`Telegram: ${e.message}`, 'warn');
      return false;
    }
  }
}
module.exports = { Notifier };
