/* Gravação, fila de áudios pendentes, medidor do microfone, dicionário e formato do texto.
 * Usa os globais do index.html (els, $, STORAGE_KEYS, showToast, setStatus, insertAtCursor...) e o Motor. */
const APP_VERSION = '2.1.0';
const RATE = 16000;

const PREF = {
  MODE: 'ditado_text_mode', CUSTOM: 'ditado_custom_prompt', DICT: 'ditado_dictionary',
  FIELD_CTX: 'ditado_field_context', BEEPS: 'ditado_beeps', MIC: 'ditado_mic_device'
};
const prefBool = (key, def) => { const v = localStorage.getItem(key); return v === null ? def : v === 'true'; };

/* ====== Dicionário ====== */
function loadDictionary() {
  try {
    const raw = localStorage.getItem(PREF.DICT);
    if (raw === null) return [{ from: 'desartria', to: 'disartria' }];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}
const saveDictionary = list => localStorage.setItem(PREF.DICT, JSON.stringify(list));

function motorConfig() {
  return {
    apiKey: localStorage.getItem(STORAGE_KEYS.AI_KEY) || '',
    whisperModel: getWhisperModel(),
    vocabulary: Motor.vocabularyTerms(loadDictionary())
  };
}
const textMode = () => {
  const m = localStorage.getItem(PREF.MODE);
  if (m === 'custom' && !(localStorage.getItem(PREF.CUSTOM) || '').trim()) return 'paragraphs';
  return ['paragraphs', 'single', 'custom'].includes(m) ? m : 'paragraphs';
};
const MODE_NAMES = { paragraphs: 'Parágrafos', single: 'Linha única', custom: 'Personalizado' };
const correctionOptions = fieldContext => ({ mode: textMode(), customPrompt: localStorage.getItem(PREF.CUSTOM) || '', fieldContext });

/* ====== Sons ====== */
let beepCtx = null;
function beep(kind) {
  if (!prefBool(PREF.BEEPS, true)) return;
  try {
    beepCtx = beepCtx || new (window.AudioContext || window.webkitAudioContext)();
    beepCtx.resume();
    const tones = { start: [880], stop: [520], ok: [660, 990] }[kind];
    tones.forEach((f, i) => {
      const o = beepCtx.createOscillator(), g = beepCtx.createGain(), t = beepCtx.currentTime + i * 0.09;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.08, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
      o.connect(g).connect(beepCtx.destination);
      o.start(t); o.stop(t + 0.09);
    });
  } catch (e) {}
}

/* ====== Medidor de qualidade do microfone (mesmos limites do VoxIA) ====== */
const meterState = { count: 0, window: [], max: 0, clippedAt: 0 };
function resetMeter() { meterState.count = 0; meterState.window = []; meterState.max = 0; meterState.clippedAt = 0; }
function micQuality() {
  const m = meterState;
  if (m.count < 12) return ['wait', 'Gravando...'];
  if (m.max <= 4 && m.count >= 40) return ['bad', 'SEM SOM no microfone!'];
  if (Date.now() - m.clippedAt < 1500) return ['warn', 'Alto demais'];
  const recent = Math.max(...m.window);
  if (recent >= 600) return ['good', 'Captando bem'];
  if (recent >= 180) return ['warn', 'Fale mais alto'];
  if (m.max < 180 && m.count >= 60) return ['bad', 'SEM SOM no microfone!'];
  return ['wait', 'Silêncio'];
}
function meterSample(chunk) {
  let sum = 0, clipped = 0;
  for (let i = 0; i < chunk.length; i++) { sum += chunk[i] * chunk[i]; if (Math.abs(chunk[i]) >= 32000) clipped++; }
  const rms = Math.sqrt(sum / chunk.length);
  const m = meterState;
  m.window[m.count++ % 20] = rms; // ~2 s
  if (rms > m.max) m.max = rms;
  if (clipped > 8) m.clippedAt = Date.now();
  const level = rms <= 25 ? 0 : Math.min(1, Math.log10(rms / 25) / Math.log10(9000 / 25));
  els.micBtn.style.setProperty('--level', level.toFixed(2));
  const [cls, text] = micQuality();
  const bar = $('liveBufferBar');
  bar.dataset.quality = cls;
  const secs = Math.floor((rec ? rec.length : 0) / RATE);
  $('liveBadgeText').textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  els.bufferText.textContent = text + (rec && rec.liveText ? ' · ' + rec.liveText.slice(-90) : '');
  const wave = $('waveBar');
  wave.appendChild(wave.firstElementChild).style.height = (3 + level * 19).toFixed(0) + 'px';
}

/* ====== Captura em PCM 16 kHz ====== */
const WORKLET = `registerProcessor('pcm', class extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; this.len = 0; this.port.onmessage = () => { this.flush(); this.port.postMessage(null); }; }
  flush() { if (!this.len) return; const out = new Float32Array(this.len); let o = 0; for (const b of this.buf) { out.set(b, o); o += b.length; } this.buf = []; this.len = 0; this.port.postMessage(out, [out.buffer]); }
  process(inputs) { const c = inputs[0][0]; if (c) { this.buf.push(c.slice()); this.len += c.length; if (this.len >= sampleRate / 10) this.flush(); } return true; }
});`;

/* Converte para 16 kHz tirando a média das amostras de cada intervalo */
function makeResampler(from) {
  const step = from / RATE;
  let pos = 0, sum = 0, n = 0;
  return input => {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      sum += input[i]; n++; pos++;
      if (pos >= step) { out.push(sum / n); pos -= step; sum = 0; n = 0; }
    }
    return Int16Array.from(out, v => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
  };
}

let rec = null;          // gravação em andamento
let recStarting = false;

class Recording {
  constructor() { this.chunks = []; this.length = 0; this.committed = 0; this.liveText = ''; this.suspects = []; this.live = null; this.failed = false; this.cancelled = false; }
  read(from) {
    const out = new Int16Array(this.length - from);
    let pos = 0;
    for (const c of this.chunks) {
      const end = pos + c.length;
      if (end > from) out.set(c.subarray(Math.max(0, from - pos)), Math.max(0, pos - from));
      pos = end;
    }
    return out;
  }
  async open() {
    const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const device = localStorage.getItem(PREF.MIC);
    if (device) audio.deviceId = { ideal: device };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    try {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      await this.ctx.resume();
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      await this.ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const resample = makeResampler(this.ctx.sampleRate);
      this.node = new AudioWorkletNode(this.ctx, 'pcm');
      this.node.port.onmessage = e => {
        if (!e.data) return this.flushed && this.flushed();
        const chunk = resample(e.data);
        this.chunks.push(chunk);
        this.length += chunk.length;
        if (rec === this) { meterSample(chunk); this.maybeLive(); }
      };
      this.ctx.createMediaStreamSource(this.stream).connect(this.node);
      this.node.connect(this.ctx.destination);
    } catch (e) { this.close(); throw e; }
  }
  /* Blocos longos já vão sendo transcritos enquanto a pessoa fala */
  maybeLive() {
    if (this.live || this.failed || this.length - this.committed < Motor.LIVE_WINDOW_SECONDS * RATE) return;
    this.live = (async () => {
      const pcm = this.read(this.committed);
      const cut = Motor.findCuts(pcm, RATE)[0];
      if (!cut) return;
      const prep = Motor.preprocess(pcm.subarray(0, cut), RATE);
      if (!prep.mute) {
        const r = await Motor.transcribeBlock(motorConfig(), prep.pcm, RATE, this.liveText || this.fieldContext, prep.speechFrames);
        if (r.suspect) Motor.addSuspect(this.suspects, r.text, this.liveText);
        this.liveText = Motor.joinText(this.liveText, r.text);
      }
      this.committed += cut;
    })().catch(e => { console.warn('Transcrição ao vivo:', e); this.failed = true; })
      .finally(() => { this.live = null; });
  }
  async stop() {
    if (this.node) await new Promise(resolve => { this.flushed = resolve; this.node.port.postMessage('flush'); setTimeout(resolve, 500); });
    this.close();
    if (this.live) await Promise.race([this.live, new Promise(r => setTimeout(() => { this.failed = true; r(); }, 20000))]);
    if (this.failed) { this.committed = 0; this.liveText = ''; this.suspects = []; }
  }
  close() {
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close().catch(() => {});
  }
}

async function toggleWhisperRecording() {
  if (!localStorage.getItem(STORAGE_KEYS.AI_KEY)) {
    showToast('Configure a API Key da Groq');
    return openAiConfigModal();
  }
  if (rec) return finishRecording();
  if (recStarting) return;
  recStarting = true;
  const r = new Recording();
  r.fieldContext = prefBool(PREF.FIELD_CTX, false) ? els.output.value.slice(0, els.output.selectionStart).slice(-300).trim() : '';
  try {
    await r.open();
    rec = r;
    isWhisperRecording = true;
    resetMeter();
    setMicUI(true);
    beep('start');
    setStatus('Gravando...');
    $('liveBufferBar').dataset.quality = 'wait';
    showOverlay('Gravando...');
    $('cancelRecBtn').classList.remove('hidden');
    listMicrophones();
  } catch (err) {
    showToast('Erro no microfone: ' + err.message, 3000);
    setStatus('Erro no microfone', 3000);
  } finally { recStarting = false; }
}

function endRecordingUI() {
  isWhisperRecording = false;
  $('cancelRecBtn').classList.add('hidden');
  $('liveBadgeText').textContent = 'Ouvindo';
  delete $('liveBufferBar').dataset.quality;
  $('waveBar').querySelectorAll('i').forEach(i => i.style.height = '');
  hideOverlay();
}

function cancelRecording() {
  if (!rec) return;
  const r = rec; rec = null;
  r.cancelled = true;
  r.close();
  endRecordingUI();
  setMicUI(false);
  setStatus('Gravação cancelada', 1500);
}

async function finishRecording() {
  const r = rec; rec = null;
  endRecordingUI();
  setMicUI(false, true);
  beep('stop');
  setStatus('Transcrevendo...');
  await r.stop();

  const pcm = r.read(r.committed);
  // Sem fala nenhuma não vai ao Whisper (ele inventaria palavras)
  if (!r.liveText && Motor.preprocess(pcm, RATE).silent) {
    setMicUI(false);
    showToast('Nenhuma fala captada. Confira o microfone.', 3500);
    return setStatus('Sem fala no áudio', 2500);
  }
  const item = {
    id: newId(), t: Date.now(), pcm, prefix: r.liveText, suspects: r.suspects, fieldContext: r.fieldContext
  };
  // O áudio é guardado ANTES de qualquer envio: falha de rede não perde o ditado
  await queuePut(item);
  await processItem(item);
  if (!rec) setMicUI(false);
}

/* ====== Fila de áudios pendentes (IndexedDB) ====== */
const memoryQueue = new Map(); // usado se o IndexedDB não estiver disponível
let dbPromise = null;
function db() {
  dbPromise = dbPromise || new Promise((resolve, reject) => {
    const open = indexedDB.open('ditado', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('audios', { keyPath: 'id' });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return dbPromise;
}
async function dbRun(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('audios', mode), req = fn(tx.objectStore('audios'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
async function queuePut(item) {
  try { await dbRun('readwrite', s => s.put(item)); } catch (e) { memoryQueue.set(item.id, item); }
  renderPending();
}
async function queueDelete(id) {
  memoryQueue.delete(id);
  try { await dbRun('readwrite', s => s.delete(id)); } catch (e) {}
  renderPending();
}
async function queueAll() {
  let list = [];
  try { list = await dbRun('readonly', s => s.getAll()); } catch (e) {}
  return [...list, ...memoryQueue.values()].sort((a, b) => a.t - b.t);
}

let processing = new Set();
async function renderPending() {
  const list = (await queueAll()).filter(i => !processing.has(i.id));
  $('pendingBar').classList.toggle('hidden', !list.length);
  $('pendingText').textContent = list.length === 1 ? '1 áudio pendente de envio' : `${list.length} áudios pendentes de envio`;
}

async function processItem(item) {
  if (processing.has(item.id)) return false;
  processing.add(item.id);
  renderPending();
  const cfg = motorConfig();
  try {
    const suspects = [...(item.suspects || [])];
    const tail = await Motor.transcribe(cfg, item.pcm, RATE, { prefix: item.prefix, fieldContext: item.fieldContext, suspects });
    const raw = Motor.joinText(item.prefix, tail);
    if (!raw) {
      await queueDelete(item.id);
      setStatus('Nenhum texto identificado', 2000);
      return true;
    }
    let text = raw, issue = null;
    if (isAutoAi()) {
      setStatus('IA corrigindo...');
      ({ text, issue } = await Motor.correct(cfg, raw, correctionOptions(item.fieldContext)));
      text = text || raw;
    }
    insertTranscript(text);
    await queueDelete(item.id);
    beep('ok');
    setStatus(isAutoAi() && !issue ? 'Transcrito e corrigido' : 'Transcrito!', 2000);
    showWarnings(issue, suspects);
    return true;
  } catch (error) {
    const unusable = error.status === 400 && /too short|corrupt|valid media/i.test(error.message);
    if (unusable) await queueDelete(item.id);
    showToast('Erro: ' + error.message + (unusable ? '' : ' (o áudio ficou guardado)'), 4000);
    setStatus('Erro na transcrição', 3000);
    return false;
  } finally {
    processing.delete(item.id);
    renderPending();
  }
}

async function retryPending() {
  if (!localStorage.getItem(STORAGE_KEYS.AI_KEY) || !navigator.onLine) return;
  for (const item of await queueAll()) if (!await processItem(item)) break;
}

/* Dicionário, prontuário antigo e caixa alta; insere onde está o cursor */
function finishText(text) {
  const out = Motor.normalizeLegacy(Motor.applyDictionary(text, loadDictionary()));
  return els.allCaps.checked ? out.toUpperCase() : out;
}
function insertTranscript(text) {
  let out = finishText(text);
  const before = els.output.value.slice(0, els.output.selectionStart);
  if (!els.allCaps.checked && shouldCapitalizeFirst(before)) out = out.charAt(0).toUpperCase() + out.slice(1);
  insertAtCursor(out);
}

function showWarnings(issue, suspects) {
  const lines = [];
  if (suspects.length) lines.push('Pode ter faltado texto. Confira ' + suspects.join('; ') + '.');
  if (issue) lines.push('Texto inserido sem a correção completa da IA: ' + issue + '.');
  $('warnText').textContent = lines.join(' ');
  $('warnBar').classList.toggle('hidden', !lines.length);
}

/* ====== Formato do texto ====== */
function setTextMode(mode, notify = true) {
  if (mode === 'custom' && !(localStorage.getItem(PREF.CUSTOM) || '').trim()) {
    openSettings();
    $('customPrompt').focus();
    showToast('Escreva o prompt personalizado primeiro', 2500);
    $('textModeSelect').value = textMode();
    return;
  }
  localStorage.setItem(PREF.MODE, mode);
  $('textModeSelect').value = mode;
  updateModeInfo();
  if (notify) showToast('Formato: ' + MODE_NAMES[mode]);
}

/* ====== Janela do dicionário ====== */
function renderDictionary() {
  const list = loadDictionary();
  $('dictList').innerHTML = list.length ? list.map((e, i) => `
    <div class="dict-row">
      <span>${e.from && e.from !== e.to ? escapeHtml(e.from) + ' → ' : ''}<strong>${escapeHtml(e.to || e.from)}</strong></span>
      <button class="note-btn warn" data-i="${i}" title="Remover">&times;</button>
    </div>`).join('') : '<small class="pop-note">Nenhuma palavra ainda.</small>';
}
function openDictionary() {
  closeSettings();
  const selected = els.output.value.slice(els.output.selectionStart, els.output.selectionEnd).trim();
  $('dictFrom').value = selected.length <= 60 ? selected : '';
  $('dictTo').value = '';
  renderDictionary();
  toggleModal($('dictModal'), true);
  setTimeout(() => $(selected ? 'dictTo' : 'dictFrom').focus(), 50);
}
function addDictionaryEntry() {
  const from = $('dictFrom').value.trim(), to = $('dictTo').value.trim();
  if (!from && !to) return showToast('Digite a palavra');
  const entry = { from: from || to, to: to || from };
  const list = loadDictionary().filter(e => e.from.toLowerCase() !== entry.from.toLowerCase());
  list.unshift(entry);
  saveDictionary(list);
  $('dictFrom').value = $('dictTo').value = '';
  renderDictionary();
  showToast('Palavra salva no dicionário');
}

/* ====== Microfones ====== */
async function listMicrophones() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId && d.label);
  const select = $('micSelect');
  select.innerHTML = '<option value="">Padrão do sistema</option>' +
    mics.map(d => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label)}</option>`).join('');
  select.value = mics.some(d => d.deviceId === localStorage.getItem(PREF.MIC)) ? localStorage.getItem(PREF.MIC) : '';
}

function initDitadoIa() {
  $('textModeSelect').value = textMode();
  $('textModeSelect').addEventListener('change', e => setTextMode(e.target.value));
  $('customPrompt').value = localStorage.getItem(PREF.CUSTOM) || '';
  $('customPrompt').addEventListener('input', e => localStorage.setItem(PREF.CUSTOM, e.target.value));
  $('fieldContext').checked = prefBool(PREF.FIELD_CTX, false);
  $('fieldContext').addEventListener('change', e => localStorage.setItem(PREF.FIELD_CTX, e.target.checked));
  $('beeps').checked = prefBool(PREF.BEEPS, true);
  $('beeps').addEventListener('change', e => localStorage.setItem(PREF.BEEPS, e.target.checked));
  $('micSelect').addEventListener('change', e => localStorage.setItem(PREF.MIC, e.target.value));
  $('appVersion').textContent = 'Versão ' + APP_VERSION;
  $('dictBtn').addEventListener('click', openDictionary);
  $('closeDictBtn').addEventListener('click', () => toggleModal($('dictModal'), false));
  $('addDictBtn').addEventListener('click', addDictionaryEntry);
  [$('dictFrom'), $('dictTo')].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addDictionaryEntry(); } }));
  $('dictList').addEventListener('click', e => {
    const btn = e.target.closest('button[data-i]');
    if (!btn) return;
    const list = loadDictionary();
    list.splice(Number(btn.dataset.i), 1);
    saveDictionary(list);
    renderDictionary();
  });
  $('cancelRecBtn').addEventListener('click', cancelRecording);
  $('retryPendingBtn').addEventListener('click', retryPending);
  $('discardPendingBtn').addEventListener('click', async () => {
    if (!confirm('Descartar os áudios pendentes? Eles não poderão ser recuperados.')) return;
    for (const i of await queueAll()) await queueDelete(i.id);
  });
  $('closeWarnBtn').addEventListener('click', () => $('warnBar').classList.add('hidden'));
  window.addEventListener('keydown', e => {
    if (e.ctrlKey && e.altKey && e.shiftKey && /^Digit[123]$/.test(e.code)) {
      e.preventDefault();
      setTextMode(['paragraphs', 'single', 'custom'][Number(e.code.slice(5)) - 1]);
    } else if (e.altKey && e.shiftKey && !e.ctrlKey && e.code === 'KeyW') {
      e.preventDefault(); openDictionary();
    } else if (e.shiftKey && e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation(); cancelRecording();
    }
  }, true);
  window.addEventListener('online', retryPending);
  window.addEventListener('beforeunload', e => { if (rec) { e.preventDefault(); e.returnValue = ''; } });
  setInterval(() => { if (!rec && !processing.size) retryPending(); }, 30000);
  listMicrophones();
  renderPending().then(retryPending);
}
