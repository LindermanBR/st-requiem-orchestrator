// Requiem Orchestrator - SillyTavern extension.
// An orchestrator model reads the scene, keeps the state and writes a briefing.
// The storyteller (your normal chat model and preset) only writes the prose.

import {
    SNAP_KEY, VOID_KEY, VOID_REASON_KEY, removeRule, setRuleOff, setStoryDate, hasOoc, isPureOoc, anchorOf, lastSceneUser, emptyState, clone, hash, applyOutput, applyChoices, findSnapshot, lastUserIndex,
    parseModelJson, buildTranscript, buildUserPayload, withReasoningForm, presetSystemText, buildBriefing, validateOutput,
    timeLabel, DEFAULT_SYSTEM, palette, syncColors, VERSION, headerText, stripWrittenHeader, applyHeader,
} from './core.js';

const EXT = 'requiem_orchestrator';
const INJECT_KEY = 'REQUIEM_ORCH_BRIEFING';
const CHOICES_KEY = 'requiem_orch_choices';
const DEFAULTS = { autoOpen: true, stream: true, enabled: true, profileId: '', presetName: 'Requiem Orchestrator', historyMessages: 30, maxTokens: 16000, onFail: 'stop', reuseOnSwipe: true,
    pathsMode: 'after', pathsProfileId: '', pathsMessages: 8, headerBar: true };   // pathsMode: 'briefing' (one call) | 'after' (second call, after the reply) | 'manual'

const ctx = () => globalThis.SillyTavern.getContext();
let pendingSnap = null;      // snapshot to attach to the reply being generated
let pendingReject = null;    // { reason, text } set by "Invalidate the last reply"
let forceRerun = false;      // set by "Redo the briefing"
let skipOnce = false;        // set by "Skip the orchestrator this turn"
let running = null;          // AbortController of the orchestrator call in flight
let userAborted = false;     // the player stopped the orchestrator call
let replanning = null;       // promise of a "Redo the paths" call in flight
let live = null;             // { start, phase, reasoning, text, info } while a call is in flight
let liveTimer = null;
let livePaint = null;        // pending throttled repaint of the live view
let activeTab = 'estado';
let lastStatus = { kind: 'idle', text: 'No briefing yet' };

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
    if (!text) notify('warning', `Preset "${settings().presetName}" not found or empty. Using the built-in minimal instructions.`);
    return c.substituteParams(text || DEFAULT_SYSTEM);
}

function cardData() {
    const c = ctx();
    let f = {};
    try { f = c.getCharacterCardFields() ?? {}; } catch { /* no character */ }
    return { charName: c.name2, userName: c.name1, description: f.description, personality: f.personality, scenario: f.scenario, persona: f.persona, postHistory: f.jailbreak };
}

/** Lorebook entries that the last messages activate, read with a dry run so nothing in the lorebook state changes. */
async function lorebookText(chat, upto, contextSize) {
    const c = ctx();
    if (typeof c.getWorldInfoPrompt !== 'function') return '';
    try {
        const lines = [];
        for (let i = upto; i >= 0; i--) { const m = chat[i]; if (m && !m.is_system) lines.push(`${m.name}: ${m.mes}`); }
        const card = cardData();
        const wi = await withTimeout(c.getWorldInfoPrompt(lines, Number(contextSize) || 8000, true, { personaDescription: card.persona || '', characterDescription: card.description || '', characterPersonality: card.personality || '', characterDepthPrompt: '', scenario: card.scenario || '', creatorNotes: '', trigger: 'normal' }), 8000, 'the lorebook took more than 8s');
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
    const stall = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`the model went ${STALL_MS / 1000}s without sending anything (${waitingFor})`)), STALL_MS); });
    const cancelled = new Promise((_, no) => {
        onAbort = () => no(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([it.next(), stall, cancelled]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

async function callModel(messages, signal, profileId) {
    const c = ctx();
    const s = settings();
    profileId = profileId || s.profileId;
    if (!profileId) throw new Error('Pick the orchestrator Connection Profile in Extensions.');
    if (!c.ConnectionManagerRequestService) throw new Error('This SillyTavern version has no Connection Manager for extensions. Update ST.');
    const send = (stream) => c.ConnectionManagerRequestService.sendRequest(profileId, messages, Number(s.maxTokens) || 16000, { stream, signal, extractData: true, includePreset: true, includeInstruct: false });
    const plain = (res) => ({ content: typeof res === 'string' ? res : (res?.content ?? ''), reasoning: typeof res === 'string' ? '' : (res?.reasoning ?? '') });
    if (!s.stream) { liveUpdate({ phase: 'Waiting for the whole answer (streaming off)…' }); return plain(await send(false)); }

    let got = false;
    try {
        liveUpdate({ phase: 'Request sent. Waiting for the first chunk…' });
        const res = await withTimeout(send(true), STALL_MS, `the API went ${STALL_MS / 1000}s without accepting the request`);
        if (typeof res !== 'function') return plain(res);
        let content = ''; let reasoning = '';
        const it = res()[Symbol.asyncIterator]();
        try {
            for (;;) {
                const step = await nextChunk(it, signal, got ? 'in the middle of the answer' : 'before the first chunk');
                if (step.done) break;
                got = true;
                content = step.value?.text ?? content;
                reasoning = step.value?.state?.reasoning ?? reasoning;
                liveUpdate({ phase: content ? 'Writing the JSON…' : 'Thinking…', reasoning, text: content });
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
        liveUpdate({ phase: 'Streaming failed (' + (err?.message || err) + '). Trying without streaming…' });
        return plain(await send(false));
    }
}

function readAnswer(res, mode) {
    if (!String(res.content || '').trim()) {
        throw new Error(res.reasoning ? 'the model spent the token limit thinking and wrote no answer' : 'the model returned an empty answer');
    }
    const out = parseModelJson(res.content);
    if (out.__repaired) { delete out.__repaired; live?.events.push({ t: Date.now(), msg: 'The JSON came malformed and was repaired automatically' }); }
    validateOutput(out, mode);
    return out;
}

async function askOrchestrator(payload, mode, signal, profileId) {
    const system = systemText();
    payload = withReasoningForm(payload, system);
    const messages = [{ role: 'system', content: system }, { role: 'user', content: payload }];
    let res = await callModel(messages, signal, profileId);
    if (live) Object.assign(live, { reasoning: res.reasoning, text: res.content });
    try {
        return { out: readAnswer(res, mode), reasoning: res.reasoning, raw: res.content };
    } catch (first) {
        console.warn('[Requiem Orchestrator] first answer rejected:', first, res);
        if (live) live.attempts.push({ why: first.message, reasoning: res.reasoning, text: res.content });
        liveUpdate({ phase: 'Answer discarded (' + first.message + '). Asking again…', reasoning: '', text: '' });
        if (String(res.content || '').trim()) {
            messages.push({ role: 'assistant', content: res.content });
            messages.push({ role: 'user', content: 'That was not usable: ' + first.message + ' What you decided above stands: do not decide it again and do not think it over. Turn it into the complete JSON object now, with no text before or after it.' });
        } else {
            messages[1] = { role: 'user', content: payload + '\n\nIMPORTANT: your last attempt spent the whole token budget on reasoning and wrote no answer. This time write one line per decision step, take the first move that passes the rules, and write the JSON object at once.' };
        }
        res = await callModel(messages, signal, profileId);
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
    let choices = prev ? readChoices(prev.snap.id) : null;
    const base = prev ? prev.snap.state : emptyState();
    const transcript = buildTranscript(chat, upto, Number(settings().historyMessages) || 30, prev ? -1 : prevReplyIndex(chat, upto + 1), 10);
    setStatus('busy', 'Reading the lorebook…');
    const lorebook = await lorebookText(chat, upto, contextSize);
    // An OOC note may reject the last reply. Then the state on file describes a reply that never happened,
    // so the model also gets the scene the player last accepted, and the code rebuilds from it.
    const replyIndex = u >= 0 ? prevReplyIndex(chat, u) : upto;
    let anchor = null;
    if (prev && u >= 0 && !reject && replyIndex >= 0 && hasOoc(chat[u].mes)) {
        const a = anchorOf(chat, prev);
        if (a) anchor = { ...a, answerIndex: isPureOoc(chat[u].mes) ? lastSceneUser(chat, u) : u };
    }
    // Invalidating again the reply to the same player message: the plan is rebuilt from the state before that message,
    // so the earlier rejections would be lost. They are kept in the snapshot and all of them go to the model.
    const src = u >= 0 ? hash(chat[u].mes) + ':' + (prev ? prev.snap.id : '0') : '';
    let rejects = null;
    if (reject) {
        const before = u >= 0 ? chat[u].extra?.[SNAP_KEY] : null;
        const same = before && before.src === src;
        // the player's path decisions were used up by the attempt they now reject: they still stand for the new plan
        if (!choices && same && before.choices) choices = clone(before.choices);
        rejects = [...(same && Array.isArray(before.rejects) ? before.rejects : []), { reason: reject.reason || '', text: String(reject.text || '').slice(0, 6000), move: same ? (before.state?.plot?.move || '') : '' }];
    }
    let payload = buildUserPayload({ lorebook, card: cardData(), state: base, isFirst: !prev, transcript, lastReplyIndex: replyIndex, userIndex: u, choices, rejected: rejects, anchor, mode: 'scene', pathsLater: settings().pathsMode !== 'briefing', afterCall: settings().pathsMode === 'after', afterDone: !!prev?.snap?.after, headerBar: !!settings().headerBar });
    if (u < 0) payload += '\n\nNOTE: the player sent no new message. The NPCs and the world continue from the last reply.';

    running = new AbortController(); userAborted = false;
    setStatus('busy', 'Orchestrating…');
    liveStart(payload);
    try {
        const { out, reasoning, raw } = await askOrchestrator(payload, 'scene', running.signal);
        const rejected = !!anchor && out?.evaluation?.last_reply === 'rejected';
        // a reply the player rejects never becomes fact: what the second call recorded from it is left behind
        const withChoices = clone(applyChoices(rejected && prev.snap.base ? prev.snap.base : base, choices));
        if (rejected) { withChoices.scene = clone(anchor.scene); withChoices.time = anchor.time; }
        const playerRules = !!rejects || !!choices || (u >= 0 && hasOoc(chat[u].mes));
        if (out && typeof out === 'object') { out.player = c.name1 || ''; out.palette = settings().colors; }
        const { state, log } = applyOutput(withChoices, out, upto, { playerRules });
        // paths made after the reply (or on request): whatever the plan carried was written before the reply existed
        if (settings().pathsMode !== 'briefing') Object.assign(state.plot, { paths: [], suggested: [], reason: '' });
        const snap = {
            v: 1, id: c.uuidv4 ? c.uuidv4() : String(Date.now()) + Math.random(), at: Date.now(), turn: upto,
            src,
            state, briefing: buildBriefing(state, out), evaluation: out.evaluation ?? null, reasoning, raw, log,
            // what the player had accepted before this plan; a later rejection rebuilds the scene from here
            pre: rejected ? { scene: clone(anchor.scene), time: anchor.time } : { scene: clone(base.scene), time: base.time },
        };
        if (rejected) {
            const marked = [replyIndex];
            chat[replyIndex].extra = chat[replyIndex].extra || {}; chat[replyIndex].extra[VOID_KEY] = true;
            chat[replyIndex].extra[VOID_REASON_KEY] = String(out.evaluation?.reason || '').slice(0, 300);
            if (isPureOoc(chat[u].mes)) { chat[u].extra = chat[u].extra || {}; chat[u].extra[VOID_KEY] = true; marked.push(u); }
            live?.events.push({ t: Date.now(), msg: 'Reply rejected by OOC: messages ' + marked.map((i) => '#' + i).join(' and ') + ' voided. The scene went back to the last accepted reply.' });
        }
        if (choices) { snap.choices = { sel: [...(choices.sel || [])], neg: { ...(choices.neg || {}) }, never: { ...(choices.never || {}) }, custom: choices.custom || '' }; delete c.chatMetadata[CHOICES_KEY]; c.saveMetadata?.(); }
        if (live) live.snap = { briefing: snap.briefing, state: snap.state };
        liveStop('');
        if (rejects) snap.rejects = rejects.map((r, i) => ({ ...r, text: i === rejects.length - 1 ? r.text : r.text.slice(0, 1500) }));
        if (live) {
            const prof = profiles().find((x) => x.id === settings().profileId);
            const tk = (x) => Math.round(String(x || '').length / 4);
            snap.stats = { secs: Math.round((live.end - live.start) / 1000), out: outTokens(live), attempts: live.attempts.length + 1,
                profile: prof?.name || '', model: prof?.model || '', preset: settings().presetName || '', ext: VERSION,
                in: tk(live.system) + tk(live.payload), reasoning: tk(live.reasoning) + live.attempts.reduce((n, a) => n + tk(a.reasoning), 0) };
        }
        const head = snap.state?.time ? 'Briefing ok' : 'Story date not set';
        setStatus(snap.state?.time ? 'ok' : 'warn', live ? `${head} | ${Math.round((live.end - live.start) / 1000)}s | ${outTokens(live).toLocaleString('en-US')}t` : head);
        return snap;
    } catch (err) {
        liveStop(userAborted ? 'Cancelled by you.' : (err?.message || String(err)));
        throw err;
    } finally {
        running = null;
    }
}

function inject(text) { ctx().setExtensionPrompt(INJECT_KEY, text || '', 1, 0, false, 0); }

// ---------------------------------------------------------------- generation hook

globalThis.requiemOrchestratorInterceptor = async function (_coreChat, _contextSize, abort, type) {
    const c = ctx();
    const s = settings();
    pendingSnap = null;
    if (!s.enabled || c.groupId || type === 'quiet' || type === 'impersonate') { inject(''); return; }
    if (skipOnce) { skipOnce = false; inject(''); setStatus('idle', 'Orchestrator skipped this turn'); return; }

    const chat = c.chat;
    if (!chat?.length) { inject(''); return; }
    const last = chat.length - 1;
    // a "Redo the paths" still in flight belongs to the turn that is now over: it stops before this one starts
    if (replanning) { cancelRun('A new generation started'); await replanning; }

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
                // what the second call read out of the reply being replaced does not carry over to the new one
                if (pendingSnap.base) { pendingSnap.state = clone(pendingSnap.base); delete pendingSnap.after; delete pendingSnap.pathsCall; }
                setStatus('ok', 'Briefing reused');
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
        setStatus('error', aborted ? 'Cancelled' : 'Failed: ' + (err?.message || err));
        const fallback = findSnapshot(chat, chat.length);
        if (!aborted && s.onFail === 'last' && fallback?.snap?.briefing) {
            notify('warning', 'The orchestrator failed. Going on with the last briefing. ' + (err?.message || ''));
            inject(fallback.snap.briefing);
            return;
        }
        inject('');
        if (!aborted) notify('error', 'The orchestrator failed and the generation was stopped: ' + (err?.message || err), { timeOut: 12000 });
        abort(true);
    } finally {
        // rejected replies and the OOC notes that rejected them never reach the storyteller
        // (coreChat holds copies; a copy made before the mark is matched by its content)
        const key = (m) => [m?.is_user ? 1 : 0, m?.send_date ?? '', m?.mes ?? ''].join('|');
        const voided = new Set((c.chat || []).filter((m) => m?.extra?.[VOID_KEY]).map(key));
        if (Array.isArray(_coreChat)) for (let i = _coreChat.length - 1; i >= 0; i--) if (_coreChat[i]?.extra?.[VOID_KEY] || voided.has(key(_coreChat[i]))) _coreChat.splice(i, 1);
    }
};

// ---------------------------------------------------------------- header bar: one line under the name, drawn by the code

const HEADER_KEY = 'requiem_orch_header';

/** Draws (or removes) the header line of one message. The text was saved on the message when the reply arrived. */
function drawHeader(messageId) {
    const m = ctx().chat?.[messageId];
    const block = document.querySelector(`#chat .mes[mesid="${Number(messageId)}"] .mes_block`);
    if (!block) return;
    const text = settings().headerBar && m && !m.is_user ? String(m.extra?.[HEADER_KEY] || '') : '';
    let bar = block.querySelector(':scope > .rqo-header');
    if (!text) { bar?.remove(); return; }
    if (!bar) { bar = el('div', { class: 'rqo-header' }); const name = block.querySelector(':scope > .ch_name'); if (name) name.after(bar); else block.prepend(bar); }
    bar.textContent = text;
}
function drawHeaders() { const chat = ctx().chat || []; for (let i = 0; i < chat.length; i++) if (chat[i]?.extra?.[HEADER_KEY] || document.querySelector(`#chat .mes[mesid="${i}"] .rqo-header`)) drawHeader(i); }

/** The newest reply shows the state as it is now: after the second call, or after the player edits it in the panel. */
function refreshLastHeader() {
    const c = ctx(); const chat = c.chat || [];
    if (!settings().headerBar) return;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_user || m.is_system) continue;
        const snap = m.extra?.[SNAP_KEY];
        if (snap?.state) { m.extra[HEADER_KEY] = headerText(snap.state); drawHeader(i); }
        return;
    }
}

function onMessageReceived(messageId) {
    if (!pendingSnap) return;
    const c = ctx();
    const m = c.chat[messageId];
    if (!m || m.is_user) return;
    m.extra = m.extra || {};
    m.extra[SNAP_KEY] = clone(pendingSnap);
    // for the log only: which preset wrote this reply
    try { m.extra.requiem_orch_story_preset = String(c.getPresetManager('openai')?.getSelectedPresetName?.() || ''); } catch { /* preset manager not ready */ }
    if (settings().headerBar) {
        m.extra[HEADER_KEY] = headerText(pendingSnap.state);
        // the bar is the header now: a header line the storyteller wrote anyway would show twice
        const bare = stripWrittenHeader(m.mes);
        if (bare !== m.mes && bare.trim()) { m.mes = bare; if (Array.isArray(m.swipes) && m.swipes[m.swipe_id ?? 0] != null) m.swipes[m.swipe_id ?? 0] = bare; try { c.updateMessageBlock?.(messageId, m); } catch { /* not rendered yet */ } }
    }
    c.saveChat?.();
    renderPanel();
    drawHeader(messageId);
    // second call: now that the reply exists, the paths for the next beat are made from it, in the background
    if (settings().pathsMode === 'after' && messageId === c.chat.length - 1 && !running) cmdReplan({ auto: true });
}

// ---------------------------------------------------------------- state edits made by the player

function current() { const c = ctx(); return c.chat ? findSnapshot(c.chat, c.chat.length) : null; }

/** A turn's snapshot is saved on the player message and on the reply (same id). What the player changes in the panel goes
 *  to both copies, so a swipe, which starts again from the player message's copy, does not undo it. */
function syncTwins(snap) {
    for (const m of ctx().chat || []) {
        const s = m?.extra?.[SNAP_KEY];
        if (s && s !== snap && s.id === snap.id) { s.state = clone(snap.state); s.briefing = snap.briefing; if (snap.base) s.base = clone(snap.base); if (snap.after) s.after = true; if (snap.pathsCall) s.pathsCall = clone(snap.pathsCall); }
    }
}

async function mutate(fn) {
    const cur = current();
    if (!cur) return;
    fn(cur.snap.state);
    // the copy from before the reply was read gets the same edit, so reading the reply again does not undo it
    if (cur.snap.base) { try { fn(cur.snap.base); } catch { /* that line only exists after the reply */ } }
    syncTwins(cur.snap);
    refreshLastHeader();
    await ctx().saveChat?.();
    renderPanel();
}

/** Colours of the open chat changed ([{name, from, to}]): the briefing on file follows, so the next reply uses them.
 *  Lines already written are left alone. */
async function applyColorChanges(cur, changes) {
    for (const { name, from, to } of changes) {
        if (from && cur.snap.briefing) cur.snap.briefing = cur.snap.briefing.split('- ' + name + ': ' + from).join('- ' + name + ': ' + to);
    }
    if (pendingSnap?.id === cur.snap.id) pendingSnap = clone(cur.snap);
    syncTwins(cur.snap);
    await ctx().saveChat?.();
    renderPanel();
}

/** The player picked another color for one character of this chat: it leaves the list's slot and keeps this color. */
async function recolor(name, hex) {
    const cur = current();
    if (!cur) return;
    const st = cur.snap.state;
    const from = st.colors?.[name];
    st.colors = { ...(st.colors || {}), [name]: hex };
    if (st.colorSlots) delete st.colorSlots[name];
    await applyColorChanges(cur, [{ name, from, to: hex }]);
}

/** The lists of the settings changed, or a chat was opened: characters that hold a slot of the list take its color. */
async function syncOpenChatColors() {
    const cur = current();
    if (!cur) return;
    const changes = syncColors(cur.snap.state, settings().colors);
    if (changes.length) await applyColorChanges(cur, changes);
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
    if (!meta[CHOICES_KEY] || meta[CHOICES_KEY].snapId !== cur.snap.id) meta[CHOICES_KEY] = { snapId: cur.snap.id, sel: [], neg: {}, never: {}, custom: '' };
    return meta[CHOICES_KEY];
}
const saveChoices = () => ctx().saveMetadata?.();

// ---------------------------------------------------------------- commands

async function cmdInvalidate() {
    const c = ctx();
    const chat = c.chat;
    const last = chat[chat.length - 1];
    if (!last || last.is_user) { notify('warning', 'The last message is not an AI reply.'); return; }
    const reason = await ask('<h3>Invalidate the last reply</h3>What went wrong? The reason becomes a veto, nothing in that reply becomes a fact, and it is generated again.');
    if (reason === null) return;
    pendingReject = { reason, text: last.mes };
    await c.executeSlashCommandsWithOptions('/regenerate');
}

async function cmdRedoBriefing() {
    forceRerun = true;
    const chat = ctx().chat;
    const last = chat[chat.length - 1];
    if (last && !last.is_user) await ctx().executeSlashCommandsWithOptions('/regenerate');
    else notify('info', 'The briefing will be redone on the next generation.');
}

function cmdSkip() { skipOnce = true; notify('info', 'The orchestrator will not run on the next generation.'); }

function cmdReplan(opts = {}) {
    if (running) { if (!opts.auto) notify('info', 'The orchestrator is busy. Try again when it finishes.'); return replanning; }
    replanning = replan(opts).finally(() => { replanning = null; renderPanel(); });
    return replanning;
}

// What the call made after the reply may write: what a reply can establish. Rules and refusals come from the player only.
const AFTER_OPS = ['add_fact', 'update_fact', 'add_known_by', 'add_timeline', 'set_relationship', 'set_npc_goal', 'set_working'];

/** The call made after a reply. With "after the reply" picked in the settings it reads the reply and records where it left
 *  the scene and what it established, then makes the paths; otherwise it only makes the paths. It always starts from the
 *  state as it was before the reply was read (snap.base), so running it again (a swipe, "Redo the paths") never stacks.
 *  `auto`: started by the extension after a reply, so it stays quiet (no toast, the panel does not open). */
async function replan({ auto = false } = {}) {
    const c = ctx();
    const s = settings();
    const cur = current();
    if (!cur) { if (!auto) notify('warning', 'This chat has no state yet.'); return; }
    const full = s.pathsMode === 'after' && !c.chat[c.chat.length - 1]?.is_user;
    const profileId = s.pathsProfileId || s.profileId;
    running = new AbortController(); userAborted = false;
    const toast = auto ? null : notify('info', full ? 'Reading the reply…' : 'Making the paths…', { timeOut: 0, extendedTimeOut: 0 });
    try {
        if (full && !cur.snap.base) cur.snap.base = clone(cur.snap.state);
        const from = full ? cur.snap.base : cur.snap.state;
        const transcript = buildTranscript(c.chat, c.chat.length - 1, Number(s.pathsMessages) || 8, -1, 4);
        const lorebook = await lorebookText(c.chat, c.chat.length - 1, 0);
        const payload = buildUserPayload({ lorebook, card: cardData(), state: from, isFirst: false, transcript, lastReplyIndex: -1, userIndex: -1, choices: null, rejected: null, mode: full ? 'after' : 'replan', headerBar: !!s.headerBar });
        liveStart(payload, full ? 'After the reply' : 'Paths', { quiet: auto, profileId, busy: full ? 'Reading the reply…' : 'Making the paths…' });
        const { out } = await askOrchestrator(payload, 'replan', running.signal, profileId);
        const plot = { next_paths: out.plot.next_paths, suggested: out.plot.suggested, reason: out.plot.reason };
        if (full) {
            const changes = (Array.isArray(out.changes) ? out.changes : []).filter((x) => AFTER_OPS.includes(x?.op));
            const { state, log } = applyOutput(from, { scene: out.scene, cast: out.cast, header: s.headerBar ? out.header : null, changes, plot, player: c.name1 || '', palette: s.colors }, cur.snap.turn, { playerRules: false });
            cur.snap.state = state; cur.snap.after = true; cur.snap.afterLog = log;
        } else {
            cur.snap.state.plot = applyOutput(cur.snap.state, { plot }, cur.snap.turn).state.plot;
        }
        // the paths are new, so picks made on the old letters are void. A custom path names no letter: one the player typed while
        // this call was still running stays (it used to be wiped here, and the player's own path never reached the next turn).
        const kept = c.chatMetadata[CHOICES_KEY];
        if (kept?.custom && kept.snapId === cur.snap.id) c.chatMetadata[CHOICES_KEY] = { snapId: cur.snap.id, sel: [], neg: {}, never: {}, custom: kept.custom };
        else delete c.chatMetadata[CHOICES_KEY];
        liveStop('');
        if (live) {
            const prof = profiles().find((x) => x.id === profileId);
            const tk = (x) => Math.round(String(x || '').length / 4);
            cur.snap.pathsCall = { kind: live.kind, secs: Math.round((live.end - live.start) / 1000), profile: prof?.name || '', model: prof?.model || '', in: tk(live.system) + tk(live.payload), out: outTokens(live), reasoning: String(live.reasoning || '').slice(0, 20000), raw: String(live.text || '').slice(0, 20000) };
        }
        syncTwins(cur.snap);
        refreshLastHeader();
        await c.saveChat?.(); c.saveMetadata?.();
        const head = full ? 'State and paths ready' : 'Paths ready';
        setStatus('ok', live ? `${head} | ${Math.round((live.end - live.start) / 1000)}s` : head);
    } catch (err) {
        console.error('[Requiem Orchestrator]', err);
        liveStop(userAborted ? 'Cancelled.' : (err?.message || String(err)));
        setStatus(userAborted ? 'idle' : 'error', userAborted ? 'Second call cancelled' : 'Second call failed: ' + (err?.message || err));
        if (!userAborted) notify(auto ? 'warning' : 'error', 'The call after the reply failed: ' + (err?.message || err) + (auto ? ' Open the Plot tab to try again.' : ''));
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
    // the compass next to the send button shows the same status, so it can be read with the panel closed
    const icon = document.getElementById('rqo_button');
    if (icon) { icon.dataset.kind = kind; icon.title = 'Requiem Orchestrator: ' + text; }
}

// ---------------------------------------------------------------- live view of the orchestrator call

function cancelRun(source) { if (running) { userAborted = true; live?.events.push({ t: Date.now(), msg: typeof source === 'string' ? source : 'Cancelled with the panel button' }); running.abort(); } }

const runs = [];              // finished runs of this session, newest first (the log)
const clock = (t) => new Date(t).toLocaleTimeString();

function liveStart(payload, kind = 'Turn', { quiet = false, profileId = '', busy = 'Orchestrating…' } = {}) {
    const prof = profiles().find((x) => x.id === (profileId || settings().profileId));
    const system = systemText();
    live = { kind, busy, start: Date.now(), end: 0, done: false, error: '', phase: '', reasoning: '', text: '', attempts: [], events: [], system, payload: String(withReasoningForm(payload, system)),
        backTo: activeTab === 'live' ? 'estado' : activeTab,
        info: `${prof?.name || 'no profile'} · preset ${settings().presetName} · extension ${VERSION} · prompt ~${Math.round((system.length + String(payload).length) / 4)} tokens · response limit ${settings().maxTokens} tokens · streaming ${settings().stream ? 'on' : 'off'}` };
    runs.unshift(live); runs.length = Math.min(runs.length, 10);
    liveUpdate({ phase: 'Building the request…' });
    clearInterval(liveTimer);
    liveTimer = setInterval(liveTick, 1000);
    if (settings().autoOpen && !quiet) { document.getElementById('rqo_panel')?.classList.remove('rqo-hidden'); activeTab = 'live'; }
    renderPanel();
}

/** Ends the run but keeps its record: the log tab always shows what was sent, what came back and why it failed. */
function liveStop(error) {
    clearInterval(liveTimer); liveTimer = null;
    if (!live || live.done) return;
    liveUpdate({ phase: error ? 'Failed: ' + error : 'Finished successfully' });
    clearTimeout(livePaint); livePaint = null;
    live.done = true; live.end = Date.now(); live.error = error || '';
    live.usage = usageText(live);
    if (!error && activeTab === 'live' && live.kind === 'Turn') activeTab = live.backTo;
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
    if (!live.done) setStatus('busy', `${live.busy || 'Orchestrating…'} ${secs}s`);
    if (activeTab !== 'live' || document.getElementById('rqo_panel')?.classList.contains('rqo-hidden')) return;
    const set = (id, text) => { const n = document.getElementById(id); if (n && n.textContent !== text) { const stick = n.scrollHeight - n.scrollTop - n.clientHeight < 40; n.textContent = text; if (stick) n.scrollTop = n.scrollHeight; } };
    set('rqo_live_phase', `${live.phase} (${secs}s)`);
    set('rqo_live_events', eventsText(live));
    set('rqo_live_reasoning', live.reasoning || '(the model sent no reasoning)');
    set('rqo_live_text', live.text || '(nothing)');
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
    return `Estimated usage: input ~${input * calls} · reasoning ~${think} · answer ~${answer} · total ~${input * calls + think + answer} tokens` + (calls > 1 ? ` (${calls} calls)` : '') + '. Estimated from text length: ST does not return the real number for this call.';
}

const eventsText = (r) => r.events.map((e) => `${clock(e.t)}  ${e.msg}`).join('\n');

function runText(r) {
    const secs = Math.round(((r.done ? r.end : Date.now()) - r.start) / 1000);
    return [`=== Requiem Orchestrator · ${r.kind} · ${new Date(r.start).toLocaleString()} · ${secs}s ===`, r.info, r.usage || '', r.error ? 'ERROR: ' + r.error : 'OK', '', '--- EVENTS ---', eventsText(r),
        ...r.attempts.flatMap((a, i) => ['', `--- ATTEMPT ${i + 1} DISCARDED: ${a.why} ---`, 'REASONING:', a.reasoning || '(empty)', 'ANSWER:', a.text || '(empty)']),
        '', '--- REASONING (last call) ---', r.reasoning || '(empty)', '', '--- ANSWER (last call) ---', r.text || '(empty)', ...(r.snap ? ['', '--- FINAL BRIEFING (what the storyteller received) ---', r.snap.briefing || '(empty)', '', '--- STATE AFTER THE TURN (tabs State, Facts, Plot, Tried, Directives) ---', JSON.stringify(r.snap.state, null, 1)] : []),
        '', '--- DATA SENT ---', r.payload].join('\n');
}

async function copyText(text) {
    try { await navigator.clipboard.writeText(text); notify('success', 'Log copied.'); }
    catch { ctx().callGenericPopup(el('textarea', { class: 'text_pole rqo-ta', rows: '20', text }), ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true }); }
}

/** Every orchestrated turn of this chat in one text: read from the snapshots saved in the messages, so it survives a reload. */
function chatLogText() {
    const c = ctx(); const chat = c.chat || [];
    const out = [`=== Requiem Orchestrator · full chat log · ${c.name2 || ''} · exported ${new Date().toLocaleString()} · extension ${VERSION} now ===`];
    let last = null; let turns = 0;
    chat.forEach((m, i) => {
        const snap = m?.extra?.[SNAP_KEY];
        if (!m?.is_user || !snap) return;
        turns++; last = snap;
        let r = -1; for (let j = i + 1; j < chat.length; j++) { if (chat[j].is_user) break; if (!chat[j].is_system) { r = j; break; } }
        const st = snap.stats;
        const rm = r >= 0 ? chat[r] : null;
        const secs = (a, b) => { const d = (new Date(b) - new Date(a)) / 1000; return Number.isFinite(d) && d >= 0 ? Math.round(d) + 's' : '?'; };
        const orchLine = st ? `ORCHESTRATOR: ${st.profile || '(profile not saved)'}${st.model ? ' (' + st.model + ')' : ''}${st.preset ? ' · preset ' + st.preset : ''}${st.ext ? ' · extension ' + st.ext : ''} · ${st.secs}s · input ~${st.in ?? '?'}t · reasoning ~${st.reasoning ?? '?'}t · answer ~${st.in != null ? st.out - (st.reasoning || 0) : '?'}t · output total ~${st.out}t · ${st.attempts} call${st.attempts > 1 ? 's' : ''} (tokens estimated from text length)` : 'ORCHESTRATOR: (no stats saved)';
        const storyLine = rm ? `STORYTELLER: ${rm.extra?.model || '(model not saved)'}${rm.extra?.api ? ' via ' + rm.extra.api : ''}${rm.extra?.requiem_orch_story_preset ? ' · preset ' + rm.extra.requiem_orch_story_preset : ''} · whole turn ${secs(rm.gen_started, rm.gen_finished)} (orchestrator included) · reply ${rm.extra?.token_count ?? '?'}t` : 'STORYTELLER: (no reply in the chat)';
        out.push('', '', `################ TURN ${turns} · player message #${i}` + (m.extra?.[VOID_KEY] ? ' · VOID' : '') + (st ? ` · ${st.secs}s · ${st.out}t` + (st.attempts > 1 ? ` · ${st.attempts} calls` : '') : '') + ` · ${new Date(snap.at).toLocaleString()} ################`,
            orchLine, storyLine,
            ...(snap.choices && (snap.choices.sel?.length || Object.keys(snap.choices.neg || {}).length || snap.choices.custom) ? ['', '--- PLAYER PATH DECISIONS ---', `chosen: ${(snap.choices.sel || []).join(', ') || '(none)'} | denied: ${Object.entries(snap.choices.neg || {}).map(([k, v]) => k + (v ? ' (' + v + ')' : '')).join(', ') || '(none)'} | custom: ${snap.choices.custom || '(none)'}`] : []),
            '', '--- PLAYER MESSAGE ---', String(m.mes ?? ''),
            ...(snap.rejects?.length ? ['', `--- ATTEMPTS AT THIS REPLY THE PLAYER INVALIDATED (${snap.rejects.length}) ---`, ...snap.rejects.map((x, k) => `${k + 1}. reason: ${x.reason || '(none)'}\n   move: ${x.move || '(not saved)'}\n   text: ${String(x.text || '').replace(/\s+/g, ' ').slice(0, 600)}`)] : []),
            '', '--- EVALUATION OF THE PREVIOUS REPLY ---', JSON.stringify(snap.evaluation ?? null),
            '', '--- REASONING ---', snap.reasoning || '(none saved)',
            '', '--- ANSWER (JSON) ---', snap.raw || '(none saved)',
            '', '--- STATE CHANGE WARNINGS ---', (snap.log || []).join('\n') || '(none)',
            '', '--- FINAL BRIEFING ---', snap.briefing || '(none)',
            ...(((rm?.extra?.[SNAP_KEY] || snap).pathsCall) ? ((p) => ['', `--- SECOND CALL, AFTER THE REPLY (${p.kind || 'Paths'}) · ${p.profile || '(profile not saved)'}${p.model ? ' (' + p.model + ')' : ''} · ${p.secs}s · input ~${p.in}t · output ~${p.out}t ---`, 'REASONING:', p.reasoning || '(none)', 'ANSWER:', p.raw || '(none)'])((rm?.extra?.[SNAP_KEY] || snap).pathsCall) : []),
            '', `--- STORYTELLER REPLY${r >= 0 ? ' #' + r + (chat[r].extra?.[VOID_KEY] ? ' · VOID' : '') : ''} ---`, r >= 0 ? String(chat[r].mes ?? '') : '(no reply in the chat)');
    });
    if (!turns) return '';
    out.push('', '', '################ STATE AFTER THE LAST TURN ################', JSON.stringify(last.state, null, 1));
    const failed = runs.filter((x) => x.done && x.error);
    if (failed.length) { out.push('', '', '################ FAILED CALLS OF THIS SESSION ################'); for (const f of failed) out.push('', runText(f)); }
    return out.join('\n');
}

function downloadText(name, text) {
    const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' })), download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function exportChatLog() {
    const text = chatLogText();
    if (!text) { notify('info', 'This chat has no orchestrated turn to export yet.'); return; }
    const safe = String(ctx().name2 || 'chat').replace(/[^\w-]+/g, '_');
    downloadText(`requiem-orchestrator-${safe}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`, text);
}

function liveView() {
    const exportRow = el('div', { class: 'rqo-between' }, [el('span', { class: 'rqo-muted', text: 'Every turn of this chat in one file: player message, reasoning, answer, briefing and reply.' }), btn('Download the full chat log', exportChatLog, 'rqo-small')]);
    if (!runs.length) return [exportRow, el('div', { class: 'rqo-muted', text: 'No orchestrator call in this session yet. When it runs, the reasoning shows here live, and the record of each call is kept (until the page reloads).' })];
    const r = runs[0];
    const pre = (text, cls = '') => el('pre', { class: 'rqo-pre rqo-live ' + cls, text });
    const older = runs.slice(1).map((o) => el('details', { class: 'rqo-card' }, [
        el('summary', { text: `${clock(o.start)} · ${o.kind} · ${o.error ? 'failed: ' + o.error : 'ok'}` }),
        btn('Copy this log', () => copyText(runText(o)), 'rqo-small'), pre(runText(o)),
    ]));
    return [
        exportRow,
        el('div', { class: 'rqo-between' }, [el('b', { id: 'rqo_live_phase', class: r.error ? 'rqo-bad' : 'rqo-accent', text: r.phase }), r.done ? btn('Copy the log', () => copyText(runText(r)), 'rqo-small') : btn('Cancel', () => cancelRun(), 'rqo-small')]),
        el('div', { class: 'rqo-muted', text: `${r.kind} · ${r.info}` }),
        r.usage ? el('div', { class: 'rqo-muted', text: r.usage }) : null,
        el('b', { text: 'Events' }),
        el('pre', { id: 'rqo_live_events', class: 'rqo-pre rqo-live rqo-live-small', text: '' }),
        ...r.attempts.map((a, i) => el('details', { class: 'rqo-card' }, [el('summary', { text: `Attempt ${i + 1} discarded: ${a.why}` }), pre('REASONING\n' + (a.reasoning || '(empty)') + '\n\nANSWER\n' + (a.text || '(empty)'))])),
        el('b', { text: r.done ? 'Reasoning of the last call' : 'Live reasoning' }),
        el('pre', { id: 'rqo_live_reasoning', class: 'rqo-pre rqo-live', text: '' }),
        el('b', { text: r.done ? 'Model answer' : 'Answer (JSON) arriving' }),
        el('pre', { id: 'rqo_live_text', class: 'rqo-pre rqo-live rqo-live-small', text: '' }),
        el('details', { class: 'rqo-card' }, [el('summary', { text: 'Data sent to the orchestrator (card, state, messages)' }), pre(r.payload)]),
        el('details', { class: 'rqo-card' }, [el('summary', { text: 'Instructions sent (orchestrator preset)' }), pre(r.system)]),
        older.length ? el('b', { text: 'Earlier calls' }) : null,
        ...older,
    ];
}

// ---------------------------------------------------------------- panel

const TABS = [['estado', 'State'], ['fatos', 'Facts'], ['plot', 'Plot'], ['tent', 'Tried'], ['regras', 'Directives'], ['brief', 'Briefing'], ['live', 'Log']];

function buildPanel() {
    if (document.getElementById('rqo_panel')) return;
    const panel = el('div', { id: 'rqo_panel', class: 'rqo-hidden' }, [
        el('div', { class: 'rqo-head' }, [
            el('div', {}, [el('div', { class: 'rqo-title', text: 'Orchestrator' }), el('div', { id: 'rqo_sub', class: 'rqo-muted' })]),
            el('span', { id: 'rqo_status', class: 'rqo-status' }),
            el('button', { class: 'rqo-x', type: 'button', 'aria-label': 'Close panel', text: '×', onclick: togglePanel }),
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
    document.getElementById('rqo_sub').textContent = `Chat: ${c.name2 || '—'}` + (cur ? ` · turn ${cur.snap.turn}` : '') + ` · ${prof?.name || 'no profile'}`;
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
        body.replaceChildren(el('div', { class: 'rqo-muted', text: 'This chat has no state yet. It is created when you send your next message with the orchestrator on.' }));
        return;
    }
    const st = cur.snap.state;
    const view = { estado: tabEstado, fatos: tabFatos, plot: tabPlot, tent: tabTent, regras: tabRegras, brief: tabBrief }[activeTab];
    body.replaceChildren(...view(st, cur.snap).filter(Boolean));
}

function tabEstado(st) {
    // one editable line: the text, then Edit (and Delete where the line can go)
    const edit = (title, value, save) => btn('Edit', async () => { const t = await ask(title, value || ''); if (t !== null) mutate((s) => save(s, t)); }, 'rqo-small');
    const line = (head, value, title, save, del) => el('div', { class: 'rqo-between' }, [
        el('span', {}, [head ? el('b', { text: head + ' ' }) : null, document.createTextNode(value || '—')]),
        el('span', {}, [edit(title, value, save), del ? btn('Delete', () => mutate(del), 'rqo-small') : null]),
    ]);
    const names = (t) => t.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
    return [
        el('div', { class: 'rqo-grid2' }, [
            card([label('Story date'), el('b', { text: timeLabel(st) || 'not set' }),
                el('div', { class: 'rqo-muted', text: st.time ? 'the code advances it every turn' : 'no date yet: briefings go out without one' }),
                btn('Set the date', async () => {
                    const t = await ask('Story date and hour, as YYYY-MM-DD HH:MM (24h). The weekday is computed.', (st.time || '').replace('T', ' '));
                    if (t === null) return;
                    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}/.test(t)) { notify('warning', 'Not a date. Use YYYY-MM-DD HH:MM, for example 2024-11-03 07:47'); return; }
                    mutate((s) => setStoryDate(ctx().chat, s, t));
                }, 'rqo-small')]),
            card([label('Scene'),
                line('', st.scene.location, 'Place of the scene', (s, t) => { s.scene.location = t; }),
                line('Present:', st.scene.present.join(', '), 'Who is present (names separated by commas)', (s, t) => { s.scene.present = names(t); }),
            ]),
        ]),
        settings().headerBar ? card([label('Header: weather and custom items'),
            line('Weather:', st.header?.weather || '', 'Weather and temperature, as the header shows them (for example: 🌙 Clear, 18°C)', (s, t) => { applyHeader(s, null); s.header.weather = t; }),
            ...(st.header?.items || []).map((it, k) => line(it.label + ':', it.value, 'Value of ' + it.label, (s, t) => { s.header.items[k].value = t; }, (s) => { s.header.items.splice(k, 1); })),
            btn('Add a custom item', async () => {
                const t = await ask('Custom header item, as Label: value (for example Mood: Cozy 🍪). The orchestrator keeps its value up to date.', '');
                if (t === null) return;
                const k = t.indexOf(':');
                if (k < 1 || !t.slice(k + 1).trim()) { notify('warning', 'Write it as Label: value'); return; }
                mutate((s) => applyHeader(s, { items: [{ label: t.slice(0, k), value: t.slice(k + 1) }] }));
            }, 'rqo-small'),
            el('div', { class: 'rqo-muted', text: 'Shown under the name on each reply, with the date and the place. The newest reply follows what you change here.' })]) : null,
        card([label('Positions'), line('', st.scene.physics, 'Positions: where each one is and what they hold', (s, t) => { s.scene.physics = t; })]),
        card([label('Goals'),
            line('Story:', st.goals.story, 'Story goal', (s, t) => { s.goals.story = t; }),
            ...st.goals.npcs.map((n, k) => line(n.npc + ':', n.goal + (n.stance ? ' · ' + n.stance : ''), 'Goal of ' + n.npc + ' (the stance stays as it is)', (s, t) => { s.goals.npcs[k].goal = t; }, (s) => { s.goals.npcs.splice(k, 1); })),
            line('Current stage:', st.goals.stage, 'Current stage', (s, t) => { s.goals.stage = t; }),
            line('Next:', st.goals.next, 'Next goal', (s, t) => { s.goals.next = t; }),
        ]),
        Object.keys(st.colors || {}).length ? card([label('Dialogue colors in this chat'), ...Object.entries(st.colors).map(([name, hex]) => {
            const inp = el('input', { type: 'color', 'aria-label': 'Color of ' + name, onchange: (e) => recolor(name, String(e.target.value).toUpperCase()) }); inp.value = String(hex).toLowerCase();
            return el('div', { class: 'rqo-row' }, [inp, el('span', { text: ' ' + name + '  ' }), el('span', { class: 'rqo-muted', text: hex })]);
        }), el('div', { class: 'rqo-muted', text: 'Valid from the next reply on. A color picked here stays with this character in this chat, whatever the list in the settings says.' })]) : null,
        st.relationship.length ? card([label('Relationship'), ...st.relationship.map((r, k) => line(r.npc + ':', r.value, 'Relationship: ' + r.npc, (s, t) => { s.relationship[k].value = t; }, (s) => { s.relationship.splice(k, 1); }))]) : null,
        card([label('Timeline'), ...(st.timeline.length ? st.timeline.map((t, k) => el('div', { class: 'rqo-between' }, [
            el('div', { class: 'rqo-tl' }, [el('b', { class: 'rqo-accent', text: (t.day ? 'Day ' + t.day + ' · ' : '') + (t.date || '') }), el('span', { text: t.text })]),
            el('span', {}, [edit('Timeline line', t.text, (s, v) => { if (v) s.timeline[k].text = v; }), btn('Delete', () => mutate((s) => { s.timeline.splice(k, 1); }), 'rqo-small')]),
        ])) : [el('div', { class: 'rqo-muted', text: 'empty' })])]),
        el('div', { class: 'rqo-muted', text: 'What you change here is what the orchestrator reads on your next message.' }),
    ];
}

function tabFatos(st) {
    const items = st.facts.map((f) => card([
        el('div', { class: 'rqo-between' }, [el('span', { class: 'rqo-muted', text: `${f.id} · ${f.kind} · turn ${f.turn}` + (f.locked ? ' · edited by you' : '') }), el('span', {}, [
            btn('Edit', async () => { const t = await ask('Edit the fact', f.text); if (t) mutate((s) => { const x = s.facts.find((y) => y.id === f.id); x.text = t; x.locked = true; }); }, 'rqo-small'),
            btn('Delete', () => mutate((s) => { s.facts = s.facts.filter((y) => y.id !== f.id); }), 'rqo-small'),
        ])]),
        el('div', { text: f.text }),
        el('div', { class: 'rqo-muted', text: 'Known by: ' + (f.known_by.join(', ') || 'nobody listed') }),
    ]));
    return [
        el('div', { class: 'rqo-muted', text: 'Facts the orchestrator recorded. Editing locks the fact: the AI no longer changes it.' }),
        ...items,
        btn('Add fact', async () => { const t = await ask('New fact (as it happened in the scene)'); if (t) mutate((s) => { s.facts.push({ id: 'f' + String(s.nextFact++).padStart(3, '0'), text: t, kind: 'player', known_by: [], turn: -1, locked: true }); }); }),
    ];
}

function tabPlot(st) {
    const ch = choices();
    const paths = st.plot.paths.map((p) => {
        const sel = ch.sel.includes(p.id); const neg = Object.hasOwn(ch.neg, p.id);
        const sug = st.plot.suggested.includes(p.id);
        const overridden = ch.sel.length > 0 || (!!ch.custom.trim());
        const kids = [
            el('div', { class: 'rqo-between' }, [el('b', { text: `Path ${p.id} · ${p.title}` }), el('span', { class: 'rqo-tag ' + (sel ? 'rqo-tag-sel' : neg ? 'rqo-tag-den' : sug && !overridden ? 'rqo-tag-sug' : ''), text: sel ? '✔ CHOSEN BY YOU' : neg ? (ch.never?.[p.id] ? '✖ NEVER' : '✖ NOT NOW') : sug ? (overridden ? 'it was the orchestrator pick' : '★ ORCHESTRATOR PICK') : '' })]),
            el('div', { text: p.text }),
            el('div', { class: 'rqo-muted', text: p.verdict }),
            el('div', { class: 'rqo-row' }, [
                btn('Choose', () => { if (sel) ch.sel = ch.sel.filter((x) => x !== p.id); else { ch.sel.push(p.id); delete ch.neg[p.id]; } saveChoices(); renderPanel(); }, sel ? 'rqo-on' : ''),
                btn('Not now', () => { if (neg) { delete ch.neg[p.id]; if (ch.never) delete ch.never[p.id]; } else { ch.neg[p.id] = ''; ch.sel = ch.sel.filter((x) => x !== p.id); } saveChoices(); renderPanel(); }, neg ? 'rqo-neg' : ''),
            ]),
        ];
        if (neg) {
            const ta = el('textarea', { class: 'text_pole rqo-ta', 'aria-label': 'Reason for denying the path', placeholder: 'Reason (optional). E.g.: she would never do that in front of her friends.', oninput: (e) => { ch.neg[p.id] = e.target.value; saveChoices(); } });
            ta.value = ch.neg[p.id] || '';
            ch.never = ch.never || {};
            const never = el('input', { type: 'checkbox', id: 'rqo_never_' + p.id, onchange: (e) => { ch.never[p.id] = e.target.checked; saveChoices(); renderPanel(); } });
            never.checked = !!ch.never[p.id];
            kids.push(ta, el('label', { for: 'rqo_never_' + p.id, class: 'rqo-row' }, [never, el('span', { text: ' Never, in the whole story (becomes a veto)' })]),
                el('div', { class: 'rqo-muted', text: ch.never[p.id] ? 'This path is vetoed for the whole story.' : 'Set aside for the next reply only. It may come back later.' }));
        }
        return card(kids, sel ? 'rqo-sel' : neg ? 'rqo-den' : sug && !overridden ? 'rqo-sug' : '');
    });
    const custom = el('textarea', { id: 'rqo_custom', class: 'text_pole rqo-ta', placeholder: 'Write what you want to happen.', oninput: (e) => { ch.custom = e.target.value; saveChoices(); const s = document.getElementById('rqo_plan'); if (s) s.textContent = planSummary(ch); } });
    custom.value = ch.custom || '';
    return [
        el('div', { class: 'rqo-muted', text: 'Plan for the next beat. It stays here only, it does not go into the chat text. Adjust it if you want and send your normal message.' }),
        card([row('Stage:', st.goals.stage), row('What blocks:', st.plot.blocking), ...(st.plot.if_true ? [row('If the player is right:', st.plot.if_true)] : []), row('Current approach:', st.plot.approach), row('Move this turn:', st.plot.move)]),
        el('b', { text: 'Paths' }),
        ...(paths.length ? paths : [el('div', { class: 'rqo-muted', text: replanning ? 'Reading the last reply…' : settings().pathsMode === 'manual' ? 'No paths yet. They are made when you ask.' : 'No paths yet.' })]),
        st.plot.reason && el('div', { class: 'rqo-muted', text: 'Reason for the suggestion: ' + st.plot.reason }),
        card([el('label', { for: 'rqo_custom' }, [el('b', { text: 'Custom path (yours)' })]), custom, el('div', { class: 'rqo-muted', text: 'With no path chosen: the custom path replaces all. With a chosen path: the custom path complements it.' })], 'rqo-dash'),
        card([el('b', { text: 'What will apply: ' }), el('span', { id: 'rqo_plan', text: planSummary(ch) })]),
        el('div', { class: 'rqo-row' }, [el('span', { class: 'rqo-ok', text: 'Saved automatically. Applies when you send your next message.' }), btn(settings().pathsMode === 'after' ? 'Read the reply again' : paths.length ? 'Redo the paths' : 'Make the paths', () => cmdReplan())]),
        st.plot.denied.length ? card([label('Set aside for this reply'), ...st.plot.denied.map((d) => el('div', { text: '• ' + d.text + (d.reason ? ' (' + d.reason + ')' : '') }))]) : null,
    ];
}

function planSummary(ch) {
    const neg = Object.keys(ch.neg);
    let t = ch.sel.length ? 'follow ' + ch.sel.join(' + ') + (ch.custom.trim() ? ', complemented by your custom path' : '') : (ch.custom.trim() ? 'only your custom path, the AI paths are ignored' : 'nothing chosen by you: the orchestrator pick (marked ★) applies, minus the denied ones');
    if (neg.length) t += '. Denied: ' + neg.join(', ') + ' (set aside for the next reply; marked Never: vetoed for the whole story)';
    return t + '.';
}

function tabTent(st) {
    return [
        el('b', { class: 'rqo-ok', text: 'Working' }),
        ...(st.working.length ? st.working.map((w) => card([el('div', { text: w.text }), w.evidence && el('div', { class: 'rqo-muted', text: 'Evidence: ' + w.evidence })])) : [el('div', { class: 'rqo-muted', text: 'nothing recorded' })]),
        el('b', { class: 'rqo-bad', text: 'Already tried, do not repeat' }),
        ...(st.tried.length ? st.tried.map((x, i) => card([
            el('div', { class: 'rqo-between' }, [el('span', { text: x.approach }), btn('Delete', () => mutate((s) => { s.tried.splice(i, 1); }), 'rqo-small')]),
            el('div', { class: 'rqo-muted', text: 'Result: ' + (x.result || '—') }),
            el('div', { class: 'rqo-accent', text: 'Lesson: ' + (x.lesson || '—') }),
        ])) : [el('div', { class: 'rqo-muted', text: 'nothing recorded' })]),
    ];
}

function tabRegras(st) {
    const block = (title, key, hint) => [
        el('b', { text: title }),
        ...(st[key].length ? st[key].map((d, i) => card([el('div', { class: 'rqo-between' }, [el('span', { text: d.text + (key === 'vetoes' ? (d.scope === 'scene' ? ' · this scene only' + (d.where ? ' (' + d.where + ')' : '') : ' · always') : '') }), el('span', {}, [btn(d.off ? 'Inactive' : 'Active', () => mutate(() => setRuleOff(ctx().chat, key, d.text, !d.off)), 'rqo-small'), btn('Delete', () => mutate(() => removeRule(ctx().chat, key, d.text)), 'rqo-small')])])])) : [el('div', { class: 'rqo-muted', text: 'none' })]),
        btn('Add', async () => { const t = await ask(hint); if (t) mutate((s) => { s[key].push(key === 'vetoes' ? { text: t, turn: -1, scope: 'story' } : { text: t, turn: -1 }); }); }),
    ];
    return [
        el('div', { class: 'rqo-muted', text: 'They come from your OOCs and from the replies you invalidated. A "this scene only" veto goes away by itself when the story leaves that situation; an "always" veto stays until you delete it.' }),
        ...block('Directives (what you want)', 'directives', 'New directive'),
        ...block('Vetoes (what must not appear)', 'vetoes', 'New veto'),
    ];
}

function tabBrief(st, snap) {
    return [
        el('div', { class: 'rqo-muted', text: 'What the storyteller received this turn.' }),
        el('pre', { class: 'rqo-pre', text: snap.briefing || '(empty)' }),
        el('div', { class: 'rqo-row' }, [
            btn('Redo the briefing', cmdRedoBriefing),
            btn('See the reasoning', () => ctx().callGenericPopup(el('pre', { class: 'rqo-pre', text: (snap.reasoning || '(the model returned no reasoning)') + '\n\n----- raw answer -----\n' + (snap.raw || '') }), ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true })),
        ]),
        snap.log?.length ? card([label('Validator warnings'), ...snap.log.map((l) => el('div', { class: 'rqo-muted', text: l }))]) : null,
    ];
}

// ---------------------------------------------------------------- entry points in the ST interface

function addSendButton() {
    if (document.getElementById('rqo_button')) return;
    const host = document.getElementById('rightSendForm');
    if (!host) return;
    host.prepend(el('div', { id: 'rqo_button', 'data-kind': lastStatus.kind, class: 'fa-solid fa-compass interactable', title: 'Requiem Orchestrator', tabindex: '0', role: 'button', 'aria-label': 'Open the Orchestrator panel', onclick: togglePanel, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePanel(); } } }));
}

function addWandItems() {
    if (document.getElementById('rqo_wand')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    const item = (icon, text, fn) => el('div', { class: 'list-group-item flex-container flexGap5 interactable', tabindex: '0', role: 'button', onclick: fn, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } } }, [el('div', { class: 'fa-fw fa-solid ' + icon + ' extensionsMenuExtensionButton' }), el('span', { text })]);
    menu.append(el('div', { id: 'rqo_wand', class: 'extension_container' }, [
        item('fa-ban', 'Orchestrator: invalidate the last reply', cmdInvalidate),
        item('fa-rotate', 'Orchestrator: redo the briefing', cmdRedoBriefing),
        item('fa-forward', 'Orchestrator: skip this turn', cmdSkip),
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
        check('rqo_enabled', 'enabled', 'Enabled'),
        field('rqo_profile', 'Orchestrator model (Connection Profile)', select('rqo_profile', [['', '— choose —'], ...profiles().map((p) => [p.id, p.name])], s.profileId, (v) => { s.profileId = v; })),
        field('rqo_preset', 'Orchestrator preset (Chat Completion Preset)', select('rqo_preset', presets.map((p) => [p, p]), s.presetName, (v) => { s.presetName = v; })),
        el('div', { class: 'rqo-muted', text: 'The storyteller is the normal chat model and preset (e.g. GLM + Requiem Storyteller).' }),
        field('rqo_hist', 'Messages it reads', number('rqo_hist', 'historyMessages')),
        field('rqo_paths_mode', 'Paths for the next beat', select('rqo_paths_mode', [['after', 'After the reply: a second call reads it, updates the state and makes the paths'], ['briefing', 'With the briefing (one call, written before the reply)'], ['manual', 'Only when I ask in the Plot tab']], s.pathsMode, (v) => { s.pathsMode = v; })),
        field('rqo_paths_profile', 'Model of the second call (Connection Profile)', select('rqo_paths_profile', [['', 'Same as the orchestrator'], ...profiles().map((p) => [p.id, p.name])], s.pathsProfileId, (v) => { s.pathsProfileId = v; })),
        field('rqo_paths_hist', 'Messages the second call reads', number('rqo_paths_hist', 'pathsMessages')),
        field('rqo_max', 'Orchestrator response token limit (reasoning counts)', number('rqo_max', 'maxTokens')),
        field('rqo_fail', 'If the orchestrator fails', select('rqo_fail', [['stop', 'Stop and tell me'], ['last', 'Go on with the last briefing']], s.onFail, (v) => { s.onFail = v; })),
        check('rqo_stream', 'stream', 'Show the reasoning live in the panel (streaming)'),
        check('rqo_auto', 'autoOpen', 'Open the panel automatically while the orchestrator thinks'),
        check('rqo_reuse', 'reuseOnSwipe', 'On swipe, reuse the briefing (does not pay for the orchestrator again)'),
        check('rqo_header', 'headerBar', 'Draw the header (time, date, place, weather, custom items) under the name on each reply. Turn the header module of your storyteller preset off.'),
        el('div', { class: 'rqo-field' }, [
            el('b', { text: 'Dialogue colors' }),
            el('div', { class: 'rqo-muted', text: 'Color 1 goes to the first woman (or man) who speaks in a chat, color 2 to the second, and so on. A character keeps its color for the whole chat; change one already in use in the panel, tab State. Changing a color here also changes it in the open chat from the next reply on, for the character that holds that slot.' }),
            ...['f', 'm'].map((g) => el('div', { class: 'rqo-row' }, [
                el('span', { text: g === 'f' ? 'Women' : 'Men' }),
                ...palette(s.colors)[g].map((hex, k) => { const inp = el('input', { type: 'color', id: `rqo_color_${g}${k + 1}`, title: `${g === 'f' ? 'Female' : 'Male'} ${k + 1}`, 'aria-label': `${g === 'f' ? 'Female' : 'Male'} color ${k + 1}`, onchange: (e) => { const cur = palette(s.colors); cur[g][k] = String(e.target.value).toUpperCase(); s.colors = cur; saveSettings(); syncOpenChatColors(); } }); inp.value = hex.toLowerCase(); return inp; }),
            ])),
            btn('Reset the colors', () => { delete s.colors; saveSettings(); syncOpenChatColors(); document.getElementById('rqo_settings')?.remove(); addSettings(); }, 'rqo-small'),
        ]),
        btn('Reload the profile and preset lists', () => { document.getElementById('rqo_settings')?.remove(); addSettings(); }),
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
    c.eventSource.on(ev.CHAT_CHANGED, () => {
        // nothing of the chat that was open may show or act in the one being opened: the call in flight, the log, the one-shot commands
        cancelRun('The chat changed');
        runs.length = 0; live = null; clearInterval(liveTimer); forceRerun = false; skipOnce = false;
        pendingSnap = null; pendingReject = null; inject(''); setStatus('idle', current() ? 'State loaded' : 'No briefing yet'); renderPanel(); syncOpenChatColors(); });
    for (const name of ['MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED']) if (ev[name]) c.eventSource.on(ev[name], () => { renderPanel(); setTimeout(drawHeaders, 0); });
    for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_UPDATED']) if (ev[name]) c.eventSource.on(ev[name], (id) => drawHeader(id));
    for (const name of ['CHAT_CHANGED', 'MORE_MESSAGES_LOADED']) if (ev[name]) c.eventSource.on(ev[name], () => setTimeout(drawHeaders, 0));
    if (ev.GENERATION_STOPPED) c.eventSource.on(ev.GENERATION_STOPPED, () => cancelRun('SillyTavern stopped the generation (stop button or Esc)'));
    if (ev.GENERATION_ENDED) c.eventSource.on(ev.GENERATION_ENDED, () => inject(''));
    if (ev.APP_READY) c.eventSource.on(ev.APP_READY, () => { document.getElementById('rqo_settings')?.remove(); addSettings(); addSendButton(); addWandItems(); });
    console.log('[Requiem Orchestrator] loaded');
}

globalThis.jQuery(init);
