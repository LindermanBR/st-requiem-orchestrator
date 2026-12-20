// Requiem Orchestrator - SillyTavern extension (beta).
// An orchestrator model reads the scene, keeps the state and writes a briefing.
// The storyteller (your normal chat model and preset) only writes the prose.

import {
    SNAP_KEY, VOID_KEY, hasOoc, isPureOoc, anchorOf, lastSceneUser, emptyState, clone, hash, applyOutput, applyChoices, findSnapshot, lastUserIndex,
    parseModelJson, buildTranscript, buildUserPayload, presetSystemText, buildBriefing, validateOutput,
    timeLabel, DEFAULT_SYSTEM,
} from './core.js';

const EXT = 'requiem_orchestrator';
const INJECT_KEY = 'REQUIEM_ORCH_BRIEFING';
const CHOICES_KEY = 'requiem_orch_choices';
const DEFAULTS = { autoOpen: true, stream: true, enabled: true, profileId: '', presetName: 'Requiem Orchestrator', historyMessages: 30, maxTokens: 16000, onFail: 'stop', reuseOnSwipe: true };

const ctx = () => globalThis.SillyTavern.getContext();
let pendingSnap = null;      // snapshot to attach to the reply being generated
let pendingReject = null;    // { reason, text } set by "Invalidar a última resposta"
let forceRerun = false;      // set by "Refazer o briefing"
let skipOnce = false;        // set by "Pular o orquestrador neste turno"
let running = null;          // AbortController of the orchestrator call in flight
let userAborted = false;     // the player stopped the orchestrator call
let live = null;             // { start, phase, reasoning, text, info } while a call is in flight
let liveTimer = null;
let livePaint = null;        // pending throttled repaint of the live view
let activeTab = 'estado';
let lastStatus = { kind: 'idle', text: 'Sem briefing ainda' };

function settings() {
    const all = ctx().extensionSettings;
    if (!all[EXT]) all[EXT] = {};
    for (const [k, v] of Object.entries(DEFAULTS)) if (all[EXT][k] === undefined) all[EXT][k] = v;
    if (all[EXT].maxTokens === 6000 && !all[EXT].tokensMigrated) { all[EXT].maxTokens = 16000; }   // 0.1/0.2 default was too low for reasoning models
    all[EXT].tokensMigrated = true;
    return all[EXT];
}
const saveSettings = () => ctx().saveSettingsDebounced();

function notify(kind, text, opts) { try { return globalThis.toastr?.[kind]?.(text, 'Requiem Orchestrator', opts); } catch { return null; } }

// ---------------------------------------------------------------- orchestrator call

function profiles() { return ctx().extensionSettings?.connectionManager?.profiles ?? []; }

function systemText() {
    const c = ctx();
    let preset = null;
    try { preset = c.getPresetManager('openai')?.getCompletionPresetByName(settings().presetName); } catch { /* preset manager not ready */ }
    const text = presetSystemText(preset);
    if (!text) notify('warning', `Preset "${settings().presetName}" não encontrado ou vazio. Usando as instruções mínimas embutidas.`);
    return c.substituteParams(text || DEFAULT_SYSTEM);
}

function cardData() {
    const c = ctx();
    let f = {};
    try { f = c.getCharacterCardFields() ?? {}; } catch { /* no character */ }
    return { charName: c.name2, userName: c.name1, description: f.description, personality: f.personality, scenario: f.scenario, persona: f.persona };
}

/** Lorebook entries that the last messages activate, read with a dry run so nothing in the lorebook state changes. */
async function lorebookText(chat, upto, contextSize) {
    const c = ctx();
    if (typeof c.getWorldInfoPrompt !== 'function') return '';
    try {
        const lines = [];
        for (let i = upto; i >= 0; i--) { const m = chat[i]; if (m && !m.is_system) lines.push(`${m.name}: ${m.mes}`); }
        const card = cardData();
        const wi = await withTimeout(c.getWorldInfoPrompt(lines, Number(contextSize) || 8000, true, { personaDescription: card.persona || '', characterDescription: card.description || '', characterPersonality: card.personality || '', characterDepthPrompt: '', scenario: card.scenario || '', creatorNotes: '', trigger: 'normal' }), 8000, 'o lorebook demorou mais de 8s');
        const parts = [wi?.worldInfoString || ''];
        for (const d of wi?.worldInfoDepth ?? []) parts.push(...(d?.entries ?? []));
        return parts.map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    } catch (err) {
        console.warn('[Requiem Orchestrator] lorebook not read:', err);
        return '';
    }
}

const STALL_MS = 90000;       // no chunk for this long = the provider went silent

function withTimeout(promise, ms, why) {
    let timer;
    return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(why)), ms); })]).finally(() => clearTimeout(timer));
}

/** Reads a stream chunk by chunk; gives up when the user cancels or the provider stops sending. */
async function nextChunk(it, signal, waitingFor) {
    let timer; let onAbort;
    const stall = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`o modelo ficou ${STALL_MS / 1000}s sem mandar nada (${waitingFor})`)), STALL_MS); });
    const cancelled = new Promise((_, no) => {
        onAbort = () => no(Object.assign(new Error('cancelado'), { name: 'AbortError' }));
        if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([it.next(), stall, cancelled]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

async function callModel(messages, signal) {
    const c = ctx();
    const s = settings();
    if (!s.profileId) throw new Error('Escolha o Connection Profile do orquestrador em Extensões.');
    if (!c.ConnectionManagerRequestService) throw new Error('Esta versão do SillyTavern não tem o Connection Manager para extensões. Atualize o ST.');
    const send = (stream) => c.ConnectionManagerRequestService.sendRequest(s.profileId, messages, Number(s.maxTokens) || 16000, { stream, signal, extractData: true, includePreset: true, includeInstruct: false });
    const plain = (res) => ({ content: typeof res === 'string' ? res : (res?.content ?? ''), reasoning: typeof res === 'string' ? '' : (res?.reasoning ?? '') });
    if (!s.stream) { liveUpdate({ phase: 'Esperando a resposta inteira (streaming desligado)…' }); return plain(await send(false)); }

    let got = false;
    try {
        liveUpdate({ phase: 'Request enviado. Esperando o primeiro pedaço…' });
        const res = await withTimeout(send(true), STALL_MS, `a API ficou ${STALL_MS / 1000}s sem aceitar o request`);
        if (typeof res !== 'function') return plain(res);
        let content = ''; let reasoning = '';
        const it = res()[Symbol.asyncIterator]();
        try {
            for (;;) {
                const step = await nextChunk(it, signal, got ? 'no meio da resposta' : 'antes do primeiro pedaço');
                if (step.done) break;
                got = true;
                content = step.value?.text ?? content;
                reasoning = step.value?.state?.reasoning ?? reasoning;
                liveUpdate({ phase: content ? 'Escrevendo o JSON…' : 'Pensando…', reasoning, text: content });
            }
        } catch (err) {
            if (live) Object.assign(live, { reasoning, text: content });     // keep what arrived, for the log
            try { it.return?.(); } catch { /* the stream is already dead */ }
            throw err;
        }
        return { content, reasoning };
    } catch (err) {
        if (got || userAborted || signal?.aborted) throw err;
        console.warn('[Requiem Orchestrator] streaming failed, trying without streaming:', err);
        liveUpdate({ phase: 'Streaming falhou (' + (err?.message || err) + '). Tentando sem streaming…' });
        return plain(await send(false));
    }
}

function readAnswer(res, mode) {
    if (!String(res.content || '').trim()) {
        throw new Error(res.reasoning ? 'o modelo gastou o limite de tokens pensando e não escreveu a resposta' : 'o modelo devolveu uma resposta vazia');
    }
    const out = parseModelJson(res.content);
    if (out.__repaired) { delete out.__repaired; live?.events.push({ t: Date.now(), msg: 'O JSON veio malformado e foi consertado automaticamente' }); }
    validateOutput(out, mode);
    return out;
}

async function askOrchestrator(payload, mode, signal) {
    const messages = [{ role: 'system', content: systemText() }, { role: 'user', content: payload }];
    let res = await callModel(messages, signal);
    if (live) Object.assign(live, { reasoning: res.reasoning, text: res.content });
    try {
        return { out: readAnswer(res, mode), reasoning: res.reasoning, raw: res.content };
    } catch (first) {
        console.warn('[Requiem Orchestrator] first answer rejected:', first, res);
        if (live) live.attempts.push({ why: first.message, reasoning: res.reasoning, text: res.content });
        liveUpdate({ phase: 'Resposta descartada (' + first.message + '). Pedindo de novo…', reasoning: '', text: '' });
        if (String(res.content || '').trim()) {
            messages.push({ role: 'assistant', content: res.content });
            messages.push({ role: 'user', content: 'That was not usable: ' + first.message + ' Return the complete JSON object only, with no text before or after it.' });
        } else {
            messages[1] = { role: 'user', content: payload + '\n\nIMPORTANT: your last attempt spent the whole token budget on reasoning and wrote no answer. Reason in under 300 words, then write the JSON object.' };
        }
        res = await callModel(messages, signal);
        if (live) Object.assign(live, { reasoning: res.reasoning, text: res.content });
        return { out: readAnswer(res, mode), reasoning: res.reasoning, raw: res.content };
    }
}

function readChoices(snapId) {
    const ch = ctx().chatMetadata?.[CHOICES_KEY];
    return ch && ch.snapId === snapId ? ch : null;
}

function prevReplyIndex(chat, before) {
    for (let i = before - 1; i >= 0; i--) if (!chat[i].is_user && !chat[i].is_system) return i;
    return -1;
}

/** Runs the orchestrator for the player message at `u` (or with no new player message when u < 0). */
async function orchestrate(u, { reject = null, contextSize = 0 } = {}) {
    const c = ctx();
    const chat = c.chat;
    const upto = u >= 0 ? u : chat.length - 1;
    const prev = findSnapshot(chat, u >= 0 ? u : chat.length);
    const choices = prev ? readChoices(prev.snap.id) : null;
    const base = prev ? prev.snap.state : emptyState();
    const transcript = buildTranscript(chat, upto, Number(settings().historyMessages) || 30, prev ? -1 : prevReplyIndex(chat, upto + 1));
    setStatus('busy', 'Lendo o lorebook…');
    const lorebook = await lorebookText(chat, upto, contextSize);
    // An OOC note may reject the last reply. Then the state on file describes a reply that never happened,
    // so the model also gets the scene the player last accepted, and the code rebuilds from it.
    const replyIndex = u >= 0 ? prevReplyIndex(chat, u) : upto;
    let anchor = null;
    if (prev && u >= 0 && !reject && replyIndex >= 0 && hasOoc(chat[u].mes)) {
        const a = anchorOf(chat, prev);
        if (a) anchor = { ...a, answerIndex: isPureOoc(chat[u].mes) ? lastSceneUser(chat, u) : u };
    }
    let payload = buildUserPayload({ lorebook, card: cardData(), state: base, isFirst: !prev, transcript, lastReplyIndex: replyIndex, userIndex: u, choices, rejected: reject, anchor, mode: 'scene' });
    if (u < 0) payload += '\n\nNOTE: the player sent no new message. The NPCs and the world continue from the last reply.';

    running = new AbortController(); userAborted = false;
    const toast = notify('info', 'Orquestrador lendo a cena…', { timeOut: 0, extendedTimeOut: 0 });
    setStatus('busy', 'Orquestrando…');
    liveStart(payload);
    try {
        const { out, reasoning, raw } = await askOrchestrator(payload, 'scene', running.signal);
        const withChoices = clone(applyChoices(base, choices));
        const rejected = !!anchor && out?.evaluation?.last_reply === 'rejected';
        if (rejected) { withChoices.scene = clone(anchor.scene); withChoices.time = anchor.time; }
        const { state, log } = applyOutput(withChoices, out, upto);
        const snap = {
            v: 1, id: c.uuidv4 ? c.uuidv4() : String(Date.now()) + Math.random(), at: Date.now(), turn: upto,
            src: u >= 0 ? hash(chat[u].mes) + ':' + (prev ? prev.snap.id : '0') : '',
            state, briefing: buildBriefing(state, out), evaluation: out.evaluation ?? null, reasoning, raw, log,
            // what the player had accepted before this plan; a later rejection rebuilds the scene from here
            pre: rejected ? { scene: clone(anchor.scene), time: anchor.time } : { scene: clone(base.scene), time: base.time },
        };
        if (rejected) {
            const marked = [replyIndex];
            chat[replyIndex].extra = chat[replyIndex].extra || {}; chat[replyIndex].extra[VOID_KEY] = true;
            if (isPureOoc(chat[u].mes)) { chat[u].extra = chat[u].extra || {}; chat[u].extra[VOID_KEY] = true; marked.push(u); }
            live?.events.push({ t: Date.now(), msg: 'Resposta rejeitada por OOC: mensagens ' + marked.map((i) => '#' + i).join(' e ') + ' anuladas. A cena voltou para a última resposta aceita.' });
        }
        if (choices) { delete c.chatMetadata[CHOICES_KEY]; c.saveMetadata?.(); }
        if (live) live.snap = { briefing: snap.briefing, state: snap.state };
        liveStop('');
        setStatus('ok', live ? `Briefing ok | ${Math.round((live.end - live.start) / 1000)}s | ${outTokens(live).toLocaleString('pt-BR')}t` : 'Briefing ok');
        return snap;
    } catch (err) {
        liveStop(userAborted ? 'Cancelado por você.' : (err?.message || String(err)));
        throw err;
    } finally {
        running = null;
        if (toast) globalThis.toastr?.clear?.(toast);
    }
}

function inject(text) { ctx().setExtensionPrompt(INJECT_KEY, text || '', 1, 0, false, 0); }

// ---------------------------------------------------------------- generation hook

globalThis.requiemOrchestratorInterceptor = async function (_coreChat, _contextSize, abort, type) {
    const c = ctx();
    const s = settings();
    pendingSnap = null;
    if (!s.enabled || c.groupId || type === 'quiet' || type === 'impersonate') { inject(''); return; }
    if (skipOnce) { skipOnce = false; inject(''); setStatus('idle', 'Orquestrador pulado neste turno'); return; }

    const chat = c.chat;
    if (!chat?.length) { inject(''); return; }
    const last = chat.length - 1;

    try {
        if (type === 'continue') {
            const own = chat[last]?.extra?.[SNAP_KEY];
            inject(own?.briefing || '');
            pendingSnap = own ? clone(own) : null;
            return;
        }

        let u;
        if (type === 'swipe') {
            u = lastUserIndex(chat.slice(0, last));
            if (u < 0) { inject(''); return; }          // swiping the greeting: nothing to orchestrate
        } else {
            u = chat[last].is_user ? last : -1;
        }

        const reject = pendingReject; pendingReject = null;
        const force = forceRerun || !!reject; forceRerun = false;

        if (u >= 0 && !force && s.reuseOnSwipe) {
            const cached = chat[u].extra?.[SNAP_KEY];
            const prev = findSnapshot(chat, u);
            if (cached?.briefing && cached.src === hash(chat[u].mes) + ':' + (prev ? prev.snap.id : '0')) {
                inject(cached.briefing);
                pendingSnap = clone(cached);
                setStatus('ok', 'Briefing reaproveitado');
                return;
            }
        }

        const snap = await orchestrate(u, { reject, contextSize: _contextSize });
        if (u >= 0) { chat[u].extra = chat[u].extra || {}; chat[u].extra[SNAP_KEY] = snap; }
        pendingSnap = clone(snap);
        inject(snap.briefing);
        renderPanel();
    } catch (err) {
        console.error('[Requiem Orchestrator]', err);
        const aborted = userAborted || err?.name === 'AbortError';
        setStatus('error', aborted ? 'Cancelado' : 'Falhou: ' + (err?.message || err));
        const fallback = findSnapshot(chat, chat.length);
        if (!aborted && s.onFail === 'last' && fallback?.snap?.briefing) {
            notify('warning', 'O orquestrador falhou. Seguindo com o último briefing. ' + (err?.message || ''));
            inject(fallback.snap.briefing);
            return;
        }
        inject('');
        if (!aborted) notify('error', 'O orquestrador falhou e a geração foi parada: ' + (err?.message || err), { timeOut: 12000 });
        abort(true);
    } finally {
        // rejected replies and the OOC notes that rejected them never reach the storyteller
        // (coreChat holds copies; a copy made before the mark is matched by its content)
        const key = (m) => [m?.is_user ? 1 : 0, m?.send_date ?? '', m?.mes ?? ''].join('|');
        const voided = new Set((c.chat || []).filter((m) => m?.extra?.[VOID_KEY]).map(key));
        if (Array.isArray(_coreChat)) for (let i = _coreChat.length - 1; i >= 0; i--) if (_coreChat[i]?.extra?.[VOID_KEY] || voided.has(key(_coreChat[i]))) _coreChat.splice(i, 1);
    }
};

function onMessageReceived(messageId) {
    if (!pendingSnap) return;
    const c = ctx();
    const m = c.chat[messageId];
    if (!m || m.is_user) return;
    m.extra = m.extra || {};
    m.extra[SNAP_KEY] = clone(pendingSnap);
    c.saveChat?.();
    renderPanel();
}

// ---------------------------------------------------------------- state edits made by the player

function current() { const c = ctx(); return c.chat ? findSnapshot(c.chat, c.chat.length) : null; }

async function mutate(fn) {
    const cur = current();
    if (!cur) return;
    fn(cur.snap.state);
    await ctx().saveChat?.();
    renderPanel();
}

async function ask(title, value = '') {
    const c = ctx();
    const r = await c.callGenericPopup(title, c.POPUP_TYPE.INPUT, value, { rows: 4 });
    return typeof r === 'string' ? r.trim() : null;
}

function choices() {
    const cur = current();
    if (!cur) return null;
    const meta = ctx().chatMetadata;
    if (!meta[CHOICES_KEY] || meta[CHOICES_KEY].snapId !== cur.snap.id) meta[CHOICES_KEY] = { snapId: cur.snap.id, sel: [], neg: {}, custom: '' };
    return meta[CHOICES_KEY];
}
const saveChoices = () => ctx().saveMetadata?.();

// ---------------------------------------------------------------- commands

async function cmdInvalidate() {
    const c = ctx();
    const chat = c.chat;
    const last = chat[chat.length - 1];
    if (!last || last.is_user) { notify('warning', 'A última mensagem não é uma resposta da IA.'); return; }
    const reason = await ask('<h3>Invalidar a última resposta</h3>O que saiu errado? O motivo vira veto, nada dessa resposta vira fato, e ela é gerada de novo.');
    if (reason === null) return;
    pendingReject = { reason, text: last.mes };
    await c.executeSlashCommandsWithOptions('/regenerate');
}

async function cmdRedoBriefing() {
    forceRerun = true;
    const chat = ctx().chat;
    const last = chat[chat.length - 1];
    if (last && !last.is_user) await ctx().executeSlashCommandsWithOptions('/regenerate');
    else notify('info', 'O briefing será refeito na próxima geração.');
}

function cmdSkip() { skipOnce = true; notify('info', 'O orquestrador não roda na próxima geração.'); }

async function cmdReplan() {
    const c = ctx();
    const cur = current();
    if (!cur) { notify('warning', 'Ainda não há estado neste chat.'); return; }
    if (running) return;
    running = new AbortController(); userAborted = false;
    const toast = notify('info', 'Refazendo os paths…', { timeOut: 0, extendedTimeOut: 0 });
    try {
        const transcript = buildTranscript(c.chat, c.chat.length - 1, Number(settings().historyMessages) || 30);
        const lorebook = await lorebookText(c.chat, c.chat.length - 1, 0);
        const payload = buildUserPayload({ lorebook, card: cardData(), state: cur.snap.state, isFirst: false, transcript, lastReplyIndex: -1, userIndex: -1, choices: null, rejected: null, mode: 'replan' });
        liveStart(payload, 'Refazer paths');
        const { out } = await askOrchestrator(payload, 'replan', running.signal);
        const { state } = applyOutput(cur.snap.state, { plot: out.plot }, cur.snap.turn);
        cur.snap.state.plot = state.plot;
        delete c.chatMetadata[CHOICES_KEY];
        await c.saveChat?.(); c.saveMetadata?.();
        liveStop('');
    } catch (err) {
        console.error('[Requiem Orchestrator]', err);
        liveStop(userAborted ? 'Cancelado por você.' : (err?.message || String(err)));
        if (!userAborted) notify('error', 'Não deu pra refazer os paths: ' + (err?.message || err));
    } finally {
        running = null;
        if (toast) globalThis.toastr?.clear?.(toast);
        renderPanel();
    }
}

// ---------------------------------------------------------------- UI helpers

function el(tag, props = {}, kids = []) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of [].concat(kids)) if (kid) n.append(kid);
    return n;
}
const card = (kids, cls = '') => el('div', { class: 'rqo-card ' + cls }, kids);
const label = (t) => el('div', { class: 'rqo-label', text: t });
const row = (b, t) => el('div', {}, [el('b', { text: b + ' ' }), document.createTextNode(t || '—')]);
const btn = (t, fn, cls = '') => el('button', { class: 'menu_button rqo-btn ' + cls, type: 'button', text: t, onclick: fn });

function setStatus(kind, text) {
    lastStatus = { kind, text };
    const b = document.getElementById('rqo_status');
    if (b) { b.textContent = text; b.dataset.kind = kind; }
}

// ---------------------------------------------------------------- live view of the orchestrator call

function cancelRun(source) { if (running) { userAborted = true; live?.events.push({ t: Date.now(), msg: typeof source === 'string' ? source : 'Cancelado pelo botão do painel' }); running.abort(); } }

const runs = [];              // finished runs of this session, newest first (the log)
const clock = (t) => new Date(t).toLocaleTimeString();

function liveStart(payload, kind = 'Turno') {
    const prof = profiles().find((x) => x.id === settings().profileId);
    const system = systemText();
    live = { kind, start: Date.now(), end: 0, done: false, error: '', phase: '', reasoning: '', text: '', attempts: [], events: [], system, payload: String(payload),
        backTo: activeTab === 'live' ? 'estado' : activeTab,
        info: `${prof?.name || 'sem profile'} · preset ${settings().presetName} · prompt com ~${Math.round((system.length + String(payload).length) / 4)} tokens · limite de resposta ${settings().maxTokens} tokens · streaming ${settings().stream ? 'ligado' : 'desligado'}` };
    runs.unshift(live); runs.length = Math.min(runs.length, 10);
    liveUpdate({ phase: 'Montando o request…' });
    clearInterval(liveTimer);
    liveTimer = setInterval(liveTick, 1000);
    if (settings().autoOpen) { document.getElementById('rqo_panel')?.classList.remove('rqo-hidden'); activeTab = 'live'; }
    renderPanel();
}

/** Ends the run but keeps its record: the log tab always shows what was sent, what came back and why it failed. */
function liveStop(error) {
    clearInterval(liveTimer); liveTimer = null;
    if (!live || live.done) return;
    liveUpdate({ phase: error ? 'Falhou: ' + error : 'Terminou com sucesso' });
    clearTimeout(livePaint); livePaint = null;
    live.done = true; live.end = Date.now(); live.error = error || '';
    live.usage = usageText(live);
    if (!error && activeTab === 'live') activeTab = live.backTo;
    renderPanel();
}

function liveUpdate(patch) {
    if (!live || live.done) return;
    const phaseChanged = !!patch.phase && patch.phase !== live.phase;
    if (phaseChanged) live.events.push({ t: Date.now(), msg: patch.phase });
    Object.assign(live, patch);
    // a stream sends dozens of chunks per second: repaint at most ~3 times per second so the page stays smooth
    if (phaseChanged) { clearTimeout(livePaint); livePaint = null; liveTick(); return; }
    if (!livePaint) livePaint = setTimeout(() => { livePaint = null; liveTick(); }, 350);
}

function liveTick() {
    if (!live) return;
    const secs = Math.round(((live.done ? live.end : Date.now()) - live.start) / 1000);
    if (!live.done) setStatus('busy', `Orquestrando… ${secs}s`);
    if (activeTab !== 'live' || document.getElementById('rqo_panel')?.classList.contains('rqo-hidden')) return;
    const set = (id, text) => { const n = document.getElementById(id); if (n && n.textContent !== text) { const stick = n.scrollHeight - n.scrollTop - n.clientHeight < 40; n.textContent = text; if (stick) n.scrollTop = n.scrollHeight; } };
    set('rqo_live_phase', `${live.phase} (${secs}s)`);
    set('rqo_live_events', eventsText(live));
    set('rqo_live_reasoning', live.reasoning || '(o modelo não mandou reasoning)');
    set('rqo_live_text', live.text || '(nada)');
}

/** The ST request service returns only text, not the provider's usage numbers: this is a character-based estimate. */
/** Tokens the model produced in a run (reasoning + answer, every attempt). Estimated from text length. */
function outTokens(r) {
    const tk = (x) => Math.round(String(x || '').length / 4);
    return tk(r.reasoning) + tk(r.text) + r.attempts.reduce((n, a) => n + tk(a.reasoning) + tk(a.text), 0);
}

function usageText(r) {
    const tk = (x) => Math.round(String(x || '').length / 4);
    const calls = r.attempts.length + 1;
    const input = tk(r.system) + tk(r.payload);
    const think = tk(r.reasoning) + r.attempts.reduce((n, a) => n + tk(a.reasoning), 0);
    const answer = tk(r.text) + r.attempts.reduce((n, a) => n + tk(a.text), 0);
    return `Consumo estimado: entrada ~${input * calls} · reasoning ~${think} · resposta ~${answer} · total ~${input * calls + think + answer} tokens` + (calls > 1 ? ` (${calls} chamadas)` : '') + '. Estimativa por tamanho do texto: o ST não devolve o número real nesta chamada.';
}

const eventsText = (r) => r.events.map((e) => `${clock(e.t)}  ${e.msg}`).join('\n');

function runText(r) {
    const secs = Math.round(((r.done ? r.end : Date.now()) - r.start) / 1000);
    return [`=== Requiem Orchestrator · ${r.kind} · ${new Date(r.start).toLocaleString()} · ${secs}s ===`, r.info, r.usage || '', r.error ? 'ERRO: ' + r.error : 'OK', '', '--- EVENTOS ---', eventsText(r),
        ...r.attempts.flatMap((a, i) => ['', `--- TENTATIVA ${i + 1} DESCARTADA: ${a.why} ---`, 'REASONING:', a.reasoning || '(vazio)', 'RESPOSTA:', a.text || '(vazia)']),
        '', '--- REASONING (última chamada) ---', r.reasoning || '(vazio)', '', '--- RESPOSTA (última chamada) ---', r.text || '(vazia)', ...(r.snap ? ['', '--- BRIEFING FINAL (o que o storyteller recebeu) ---', r.snap.briefing || '(vazio)', '', '--- ESTADO DEPOIS DO TURNO (abas Estado, Fatos, Plot, Tentativas, Diretivas) ---', JSON.stringify(r.snap.state, null, 1)] : []),
        '', '--- DADOS ENVIADOS ---', r.payload].join('\n');
}

async function copyText(text) {
    try { await navigator.clipboard.writeText(text); notify('success', 'Log copiado.'); }
    catch { ctx().callGenericPopup(el('textarea', { class: 'text_pole rqo-ta', rows: '20', text }), ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true }); }
}

function liveView() {
    if (!runs.length) return [el('div', { class: 'rqo-muted', text: 'Nenhuma chamada ao orquestrador nesta sessão ainda. Quando ele rodar, o reasoning aparece aqui ao vivo, e o registro de cada chamada fica guardado (até recarregar a página).' })];
    const r = runs[0];
    const pre = (text, cls = '') => el('pre', { class: 'rqo-pre rqo-live ' + cls, text });
    const older = runs.slice(1).map((o) => el('details', { class: 'rqo-card' }, [
        el('summary', { text: `${clock(o.start)} · ${o.kind} · ${o.error ? 'falhou: ' + o.error : 'ok'}` }),
        btn('Copiar este log', () => copyText(runText(o)), 'rqo-small'), pre(runText(o)),
    ]));
    return [
        el('div', { class: 'rqo-between' }, [el('b', { id: 'rqo_live_phase', class: r.error ? 'rqo-bad' : 'rqo-accent', text: r.phase }), r.done ? btn('Copiar o log', () => copyText(runText(r)), 'rqo-small') : btn('Cancelar', () => cancelRun(), 'rqo-small')]),
        el('div', { class: 'rqo-muted', text: `${r.kind} · ${r.info}` }),
        r.usage ? el('div', { class: 'rqo-muted', text: r.usage }) : null,
        el('b', { text: 'Eventos' }),
        el('pre', { id: 'rqo_live_events', class: 'rqo-pre rqo-live rqo-live-small', text: '' }),
        ...r.attempts.map((a, i) => el('details', { class: 'rqo-card' }, [el('summary', { text: `Tentativa ${i + 1} descartada: ${a.why}` }), pre('REASONING\n' + (a.reasoning || '(vazio)') + '\n\nRESPOSTA\n' + (a.text || '(vazia)'))])),
        el('b', { text: r.done ? 'Reasoning da última chamada' : 'Reasoning ao vivo' }),
        el('pre', { id: 'rqo_live_reasoning', class: 'rqo-pre rqo-live', text: '' }),
        el('b', { text: r.done ? 'Resposta do modelo' : 'Resposta (JSON) chegando' }),
        el('pre', { id: 'rqo_live_text', class: 'rqo-pre rqo-live rqo-live-small', text: '' }),
        el('details', { class: 'rqo-card' }, [el('summary', { text: 'Dados enviados ao orquestrador (card, estado, mensagens)' }), pre(r.payload)]),
        el('details', { class: 'rqo-card' }, [el('summary', { text: 'Instruções enviadas (preset do orquestrador)' }), pre(r.system)]),
        older.length ? el('b', { text: 'Chamadas anteriores' }) : null,
        ...older,
    ];
}

// ---------------------------------------------------------------- panel

const TABS = [['estado', 'Estado'], ['fatos', 'Fatos'], ['plot', 'Plot'], ['tent', 'Tentativas'], ['regras', 'Diretivas'], ['brief', 'Briefing'], ['live', 'Log']];

function buildPanel() {
    if (document.getElementById('rqo_panel')) return;
    const panel = el('div', { id: 'rqo_panel', class: 'rqo-hidden' }, [
        el('div', { class: 'rqo-head' }, [
            el('div', {}, [el('div', { class: 'rqo-title', text: 'Orchestrator' }), el('div', { id: 'rqo_sub', class: 'rqo-muted' })]),
            el('span', { id: 'rqo_status', class: 'rqo-status' }),
            el('button', { class: 'rqo-x', type: 'button', 'aria-label': 'Fechar painel', text: '×', onclick: togglePanel }),
        ]),
        el('div', { id: 'rqo_tabs', class: 'rqo-tabs', role: 'tablist' }),
        el('div', { id: 'rqo_body', class: 'rqo-body' }),
    ]);
    document.body.append(panel);
}

function togglePanel() {
    const p = document.getElementById('rqo_panel');
    if (!p) return;
    p.classList.toggle('rqo-hidden');
    if (!p.classList.contains('rqo-hidden')) renderPanel();
}

function renderPanel() {
    const p = document.getElementById('rqo_panel');
    if (!p || p.classList.contains('rqo-hidden')) return;
    const c = ctx();
    const cur = current();
    const prof = profiles().find((x) => x.id === settings().profileId);
    document.getElementById('rqo_sub').textContent = `Chat: ${c.name2 || '—'}` + (cur ? ` · turno ${cur.snap.turn}` : '') + ` · ${prof?.name || 'sem profile'}`;
    setStatus(lastStatus.kind, lastStatus.text);

    const tabs = document.getElementById('rqo_tabs');
    tabs.replaceChildren(...TABS.map(([id, name]) => el('button', { class: 'rqo-tab' + (id === activeTab ? ' rqo-on' : ''), type: 'button', role: 'tab', 'aria-selected': String(id === activeTab), text: name, onclick: () => { activeTab = id; renderPanel(); } })));

    const body = document.getElementById('rqo_body');
    if (activeTab === 'live') {
        body.replaceChildren(...liveView().filter(Boolean));
        liveTick();
        return;
    }
    if (!cur) {
        body.replaceChildren(el('div', { class: 'rqo-muted', text: 'Este chat ainda não tem estado. Ele é criado quando você mandar a próxima mensagem com o orquestrador ligado.' }));
        return;
    }
    const st = cur.snap.state;
    const view = { estado: tabEstado, fatos: tabFatos, plot: tabPlot, tent: tabTent, regras: tabRegras, brief: tabBrief }[activeTab];
    body.replaceChildren(...view(st, cur.snap).filter(Boolean));
}

function tabEstado(st) {
    return [
        el('div', { class: 'rqo-grid2' }, [
            card([label('Data da história'), el('b', { text: timeLabel(st) || 'não definida' }), el('div', { class: 'rqo-muted', text: 'calculada pelo código' })]),
            card([label('Cena'), el('b', { text: st.scene.location || '—' }), el('div', { class: 'rqo-muted', text: 'Presentes: ' + (st.scene.present.join(', ') || '—') })]),
        ]),
        st.scene.physics && card([label('Posições'), el('div', { text: st.scene.physics })]),
        card([label('Goals'), row('História:', st.goals.story), ...st.goals.npcs.map((n) => row(n.npc + ':', n.goal + (n.stance ? ' · ' + n.stance : ''))), row('Etapa atual:', st.goals.stage), row('Próxima:', st.goals.next)]),
        st.relationship.length ? card([label('Relação'), ...st.relationship.map((r) => row(r.npc + ':', r.value))]) : null,
        card([label('Linha do tempo'), ...(st.timeline.length ? st.timeline.map((t) => el('div', { class: 'rqo-tl' }, [el('b', { class: 'rqo-accent', text: (t.day ? 'Dia ' + t.day + ' · ' : '') + (t.date || '') }), el('span', { text: t.text })])) : [el('div', { class: 'rqo-muted', text: 'vazia' })])]),
    ];
}

function tabFatos(st) {
    const items = st.facts.map((f) => card([
        el('div', { class: 'rqo-between' }, [el('span', { class: 'rqo-muted', text: `${f.id} · ${f.kind} · turno ${f.turn}` + (f.locked ? ' · editado por você' : '') }), el('span', {}, [
            btn('Editar', async () => { const t = await ask('Editar o fato', f.text); if (t) mutate((s) => { const x = s.facts.find((y) => y.id === f.id); x.text = t; x.locked = true; }); }, 'rqo-small'),
            btn('Apagar', () => mutate((s) => { s.facts = s.facts.filter((y) => y.id !== f.id); }), 'rqo-small'),
        ])]),
        el('div', { text: f.text }),
        el('div', { class: 'rqo-muted', text: 'Sabem: ' + (f.known_by.join(', ') || 'ninguém listado') }),
    ]));
    return [
        el('div', { class: 'rqo-muted', text: 'Fatos que o orquestrador registrou. Editar trava o fato: a IA não muda mais.' }),
        ...items,
        btn('Adicionar fato', async () => { const t = await ask('Novo fato (como aconteceu na cena)'); if (t) mutate((s) => { s.facts.push({ id: 'f' + String(s.nextFact++).padStart(3, '0'), text: t, kind: 'player', known_by: [], turn: -1, locked: true }); }); }),
    ];
}

function tabPlot(st) {
    const ch = choices();
    const paths = st.plot.paths.map((p) => {
        const sel = ch.sel.includes(p.id); const neg = Object.hasOwn(ch.neg, p.id);
        const sug = st.plot.suggested.includes(p.id);
        const overridden = ch.sel.length > 0 || (!!ch.custom.trim());
        const kids = [
            el('div', { class: 'rqo-between' }, [el('b', { text: `Path ${p.id} · ${p.title}` }), el('span', { class: 'rqo-tag ' + (sel ? 'rqo-tag-sel' : neg ? 'rqo-tag-den' : sug && !overridden ? 'rqo-tag-sug' : ''), text: sel ? '✔ ESCOLHIDO POR VOCÊ' : neg ? '✖ NEGADO' : sug ? (overridden ? 'era a escolha do orquestrador' : '★ ESCOLHA DO ORQUESTRADOR') : '' })]),
            el('div', { text: p.text }),
            el('div', { class: 'rqo-muted', text: p.verdict }),
            el('div', { class: 'rqo-row' }, [
                btn('Escolher', () => { if (sel) ch.sel = ch.sel.filter((x) => x !== p.id); else { ch.sel.push(p.id); delete ch.neg[p.id]; } saveChoices(); renderPanel(); }, sel ? 'rqo-on' : ''),
                btn('Negar', () => { if (neg) delete ch.neg[p.id]; else { ch.neg[p.id] = ''; ch.sel = ch.sel.filter((x) => x !== p.id); } saveChoices(); renderPanel(); }, neg ? 'rqo-neg' : ''),
            ]),
        ];
        if (neg) {
            const ta = el('textarea', { class: 'text_pole rqo-ta', 'aria-label': 'Motivo de negar o path', placeholder: 'Motivo (opcional). Ex.: ela nunca faria isso na frente dos amigos.', oninput: (e) => { ch.neg[p.id] = e.target.value; saveChoices(); } });
            ta.value = ch.neg[p.id] || '';
            kids.push(ta, el('div', { class: 'rqo-muted', text: 'O motivo vai pro orquestrador: pode virar fato, diretiva ou lição em Tentativas.' }));
        }
        return card(kids, sel ? 'rqo-sel' : neg ? 'rqo-den' : sug && !overridden ? 'rqo-sug' : '');
    });
    const custom = el('textarea', { id: 'rqo_custom', class: 'text_pole rqo-ta', placeholder: 'Escreva o que você quer que aconteça.', oninput: (e) => { ch.custom = e.target.value; saveChoices(); const s = document.getElementById('rqo_plan'); if (s) s.textContent = planSummary(ch); } });
    custom.value = ch.custom || '';
    return [
        el('div', { class: 'rqo-muted', text: 'Plano pro próximo beat. Fica só aqui, não vai pro texto do chat. Ajuste se quiser e mande sua mensagem normal.' }),
        card([row('Etapa:', st.goals.stage), row('O que trava:', st.plot.blocking), row('Abordagem atual:', st.plot.approach), row('Movimento deste turno:', st.plot.move)]),
        el('b', { text: 'Paths' }),
        ...(paths.length ? paths : [el('div', { class: 'rqo-muted', text: 'Nenhum path sugerido.' })]),
        st.plot.reason && el('div', { class: 'rqo-muted', text: 'Motivo da sugestão: ' + st.plot.reason }),
        card([el('label', { for: 'rqo_custom' }, [el('b', { text: 'Path custom (seu)' })]), custom, el('div', { class: 'rqo-muted', text: 'Sem nenhum path escolhido: o custom substitui todos. Com path escolhido: o custom complementa.' })], 'rqo-dash'),
        card([el('b', { text: 'O que vai valer: ' }), el('span', { id: 'rqo_plan', text: planSummary(ch) })]),
        el('div', { class: 'rqo-row' }, [el('span', { class: 'rqo-ok', text: 'Salvo sozinho. Vale quando você mandar a próxima mensagem.' }), btn('Refazer os paths', cmdReplan)]),
        st.plot.denied.length ? card([label('Negados nesta cena'), ...st.plot.denied.map((d) => el('div', { text: '• ' + d.text + (d.reason ? ' (' + d.reason + ')' : '') }))]) : null,
    ];
}

function planSummary(ch) {
    const neg = Object.keys(ch.neg);
    let t = ch.sel.length ? 'seguir ' + ch.sel.join(' + ') + (ch.custom.trim() ? ', complementado pelo seu custom' : '') : (ch.custom.trim() ? 'só o seu path custom, os da IA são ignorados' : 'nada escolhido por você: vale a escolha do orquestrador (marcada com ★), fora os negados');
    if (neg.length) t += '. Negado: ' + neg.join(', ') + ' (não volta a ser sugerido nesta cena)';
    return t + '.';
}

function tabTent(st) {
    return [
        el('b', { class: 'rqo-ok', text: 'Funcionando' }),
        ...(st.working.length ? st.working.map((w) => card([el('div', { text: w.text }), w.evidence && el('div', { class: 'rqo-muted', text: 'Evidência: ' + w.evidence })])) : [el('div', { class: 'rqo-muted', text: 'nada registrado' })]),
        el('b', { class: 'rqo-bad', text: 'Já tentado, não repetir' }),
        ...(st.tried.length ? st.tried.map((x, i) => card([
            el('div', { class: 'rqo-between' }, [el('span', { text: x.approach }), btn('Apagar', () => mutate((s) => { s.tried.splice(i, 1); }), 'rqo-small')]),
            el('div', { class: 'rqo-muted', text: 'Resultado: ' + (x.result || '—') }),
            el('div', { class: 'rqo-accent', text: 'Lição: ' + (x.lesson || '—') }),
        ])) : [el('div', { class: 'rqo-muted', text: 'nada registrado' })]),
    ];
}

function tabRegras(st) {
    const block = (title, key, hint) => [
        el('b', { text: title }),
        ...(st[key].length ? st[key].map((d, i) => card([el('div', { class: 'rqo-between' }, [el('span', { text: d.text + (key === 'vetoes' ? (d.scope === 'scene' ? ' · só nesta cena' + (d.where ? ' (' + d.where + ')' : '') : ' · sempre') : '') }), btn('Apagar', () => mutate((s) => { s[key].splice(i, 1); }), 'rqo-small')])])) : [el('div', { class: 'rqo-muted', text: 'nenhum' })]),
        btn('Adicionar', async () => { const t = await ask(hint); if (t) mutate((s) => { s[key].push(key === 'vetoes' ? { text: t, turn: -1, scope: 'story' } : { text: t, turn: -1 }); }); }),
    ];
    return [
        el('div', { class: 'rqo-muted', text: 'Vêm dos seus OOCs e das respostas que você invalidou. Veto "só nesta cena" sai sozinho quando a história deixa aquela situação; veto "sempre" fica até você apagar.' }),
        ...block('Diretivas (o que você quer)', 'directives', 'Nova diretiva'),
        ...block('Vetos (o que não pode aparecer)', 'vetoes', 'Novo veto'),
    ];
}

function tabBrief(st, snap) {
    return [
        el('div', { class: 'rqo-muted', text: 'O que o storyteller recebeu neste turno.' }),
        el('pre', { class: 'rqo-pre', text: snap.briefing || '(vazio)' }),
        el('div', { class: 'rqo-row' }, [
            btn('Refazer o briefing', cmdRedoBriefing),
            btn('Ver o reasoning', () => ctx().callGenericPopup(el('pre', { class: 'rqo-pre', text: (snap.reasoning || '(o modelo não devolveu reasoning)') + '\n\n----- resposta bruta -----\n' + (snap.raw || '') }), ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true })),
        ]),
        snap.log?.length ? card([label('Avisos do validador'), ...snap.log.map((l) => el('div', { class: 'rqo-muted', text: l }))]) : null,
    ];
}

// ---------------------------------------------------------------- entry points in the ST interface

function addSendButton() {
    if (document.getElementById('rqo_button')) return;
    const host = document.getElementById('rightSendForm');
    if (!host) return;
    host.prepend(el('div', { id: 'rqo_button', class: 'fa-solid fa-compass interactable', title: 'Requiem Orchestrator', tabindex: '0', role: 'button', 'aria-label': 'Abrir o painel do Orchestrator', onclick: togglePanel, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePanel(); } } }));
}

function addWandItems() {
    if (document.getElementById('rqo_wand')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    const item = (icon, text, fn) => el('div', { class: 'list-group-item flex-container flexGap5 interactable', tabindex: '0', onclick: fn }, [el('div', { class: 'fa-fw fa-solid ' + icon + ' extensionsMenuExtensionButton' }), el('span', { text })]);
    menu.append(el('div', { id: 'rqo_wand', class: 'extension_container' }, [
        item('fa-ban', 'Orchestrator: invalidar a última resposta', cmdInvalidate),
        item('fa-rotate', 'Orchestrator: refazer o briefing', cmdRedoBriefing),
        item('fa-forward', 'Orchestrator: pular neste turno', cmdSkip),
    ]));
}

function addSettings() {
    if (document.getElementById('rqo_settings')) return;
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;
    const s = settings();
    const field = (id, text, input) => el('div', { class: 'rqo-field' }, [el('label', { for: id, text }), input]);
    const select = (id, options, value, onchange) => { const n = el('select', { id, class: 'text_pole', onchange: (e) => { onchange(e.target.value); saveSettings(); } }, options.map(([v, t]) => el('option', { value: v, text: t }))); n.value = value; return n; };
    const number = (id, key) => { const n = el('input', { id, type: 'number', class: 'text_pole', min: '1', onchange: (e) => { s[key] = Number(e.target.value) || DEFAULTS[key]; saveSettings(); } }); n.value = s[key]; return n; };
    const check = (id, key, text) => { const i = el('input', { id, type: 'checkbox', onchange: (e) => { s[key] = e.target.checked; saveSettings(); } }); i.checked = !!s[key]; return el('label', { class: 'checkbox_label', for: id }, [i, el('span', { text })]); };

    let presets = [];
    try { presets = ctx().getPresetManager('openai')?.getAllPresets() ?? []; } catch { /* not ready */ }
    if (!presets.includes(s.presetName)) presets = [s.presetName, ...presets];

    const content = el('div', { class: 'inline-drawer-content' }, [
        check('rqo_enabled', 'enabled', 'Ligado'),
        field('rqo_profile', 'Modelo do orquestrador (Connection Profile)', select('rqo_profile', [['', '— escolha —'], ...profiles().map((p) => [p.id, p.name])], s.profileId, (v) => { s.profileId = v; })),
        field('rqo_preset', 'Preset do orquestrador (Chat Completion Preset)', select('rqo_preset', presets.map((p) => [p, p]), s.presetName, (v) => { s.presetName = v; })),
        el('div', { class: 'rqo-muted', text: 'O storyteller é o modelo e o preset normais do chat (ex.: GLM + Requiem Storyteller).' }),
        field('rqo_hist', 'Mensagens que ele lê', number('rqo_hist', 'historyMessages')),
        field('rqo_max', 'Limite de tokens da resposta do orquestrador (o reasoning conta)', number('rqo_max', 'maxTokens')),
        field('rqo_fail', 'Se o orquestrador falhar', select('rqo_fail', [['stop', 'Parar e me avisar'], ['last', 'Seguir com o último briefing']], s.onFail, (v) => { s.onFail = v; })),
        check('rqo_stream', 'stream', 'Mostrar o reasoning ao vivo no painel (streaming)'),
        check('rqo_auto', 'autoOpen', 'Abrir o painel sozinho enquanto o orquestrador pensa'),
        check('rqo_reuse', 'reuseOnSwipe', 'No swipe, reaproveitar o briefing (não paga o orquestrador de novo)'),
        btn('Recarregar listas de profiles e presets', () => { document.getElementById('rqo_settings')?.remove(); addSettings(); }),
    ]);
    host.append(el('div', { id: 'rqo_settings' }, [el('div', { class: 'inline-drawer' }, [
        el('div', { class: 'inline-drawer-toggle inline-drawer-header' }, [el('b', { text: 'Requiem Orchestrator' }), el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })]),
        content,
    ])]));
}

// ---------------------------------------------------------------- init

function init() {
    const c = ctx();
    settings();
    buildPanel(); addSendButton(); addWandItems(); addSettings();
    const ev = c.eventTypes ?? c.event_types;
    c.eventSource.on(ev.MESSAGE_RECEIVED, onMessageReceived);
    c.eventSource.on(ev.CHAT_CHANGED, () => { pendingSnap = null; pendingReject = null; inject(''); setStatus('idle', current() ? 'Estado carregado' : 'Sem briefing ainda'); renderPanel(); });
    for (const name of ['MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED']) if (ev[name]) c.eventSource.on(ev[name], () => renderPanel());
    if (ev.GENERATION_STOPPED) c.eventSource.on(ev.GENERATION_STOPPED, () => cancelRun('O SillyTavern parou a geração (botão de stop ou Esc)'));
    if (ev.GENERATION_ENDED) c.eventSource.on(ev.GENERATION_ENDED, () => inject(''));
    if (ev.APP_READY) c.eventSource.on(ev.APP_READY, () => { document.getElementById('rqo_settings')?.remove(); addSettings(); addSendButton(); addWandItems(); });
    console.log('[Requiem Orchestrator] loaded');
}

globalThis.jQuery(() => {
    const c = ctx();
    const ev = c.eventTypes ?? c.event_types;
    void c; void ev;
    init();
});
