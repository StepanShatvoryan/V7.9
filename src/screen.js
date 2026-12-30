'use strict';
const fs = require('fs');
const path = require('path');

// OCR-обёртка. Один постоянный worker (раньше он создавался заново на каждый кадр — это было очень медленно).
// Кадры обрабатываются только в памяти и никуда не записываются.
class ScreenObserver {
  constructor({ tessDir = path.join(__dirname, '..', 'tessdata'), createWorker } = {}) {
    this.tessDir = tessDir;
    this.createWorker = createWorker || null;
    this.worker = null;
    this.initPromise = null;
    this.busy = false;
    this.framesProcessed = 0;
    this.lastFrameAt = null;
    this.lastError = null;
    this.mode = null;
  }

  async init() {
    if (this.worker) return this.worker;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const create = this.createWorker || require('tesseract.js').createWorker;
        const local = fs.existsSync(path.join(this.tessDir, 'eng.traineddata'));
        const options = local
          ? { langPath: this.tessDir, gzip: false, cacheMethod: 'none' }
          : { cachePath: this.tessDir };
        this.mode = local ? 'локальный eng.traineddata' : 'загрузка языка из интернета';
        this.worker = await create('eng', 1, options);
        return this.worker;
      })().catch(e => { this.initPromise = null; this.lastError = `OCR init: ${e.message}`; throw e; });
    }
    return this.initPromise;
  }

  // image: Buffer (PNG/JPEG). psm: '11' — разреженный текст (шапка), '6' — блок (стакан).
  async recognize(image, { psm = '6', whitelist = '' } = {}) {
    const worker = await this.init();
    await worker.setParameters({ tessedit_pageseg_mode: String(psm), tessedit_char_whitelist: whitelist });
    const result = await worker.recognize(image);
    this.framesProcessed += 1;
    this.lastFrameAt = new Date().toISOString();
    return { text: String(result.data.text || '').slice(0, 8000), confidence: Math.round(result.data.confidence || 0) };
  }

  async terminate() {
    if (this.worker) { try { await this.worker.terminate(); } catch (_) { /* ignore */ } }
    this.worker = null; this.initPromise = null;
  }

  status() {
    return {
      ready: Boolean(this.worker), mode: this.mode, busy: this.busy,
      framesProcessed: this.framesProcessed, lastFrameAt: this.lastFrameAt, lastError: this.lastError,
      retention: 'Кадры не сохраняются; обрабатываются в памяти.'
    };
  }
}

module.exports = { ScreenObserver };
