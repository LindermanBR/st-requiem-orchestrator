// Requiem Orchestrator - core logic. No SillyTavern dependencies here, so it can be tested with plain Node.

export const SNAP_KEY = 'requiem_orch';
export const VOID_KEY = 'requiem_orch_void';                  // a message the player rejected: it never happened
export const VOID_REASON_KEY = 'requiem_orch_void_reason';   // why the player rejected it, in the player's words
export const LIMITS = { facts: 40, tried: 8, working: 5, timeline: 30, directives: 20, vetoes: 20, denied: 8 };

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function emptyState() {
    return {
        time: null, startDate: null,
        scene: { location: '', present: [], physics: '' },
        header: { weather: '', items: [] },   // what the header bar shows besides date and place: weather, and the card's own items (a mood, a meter)
        goals: { story: '', stage: '', next: '', npcs: [] },
        relationship: [],
        facts: [], nextFact: 1,
        tried: [], working: [],
        directives: [], vetoes: [], colors: {},
        timeline: [],
        plot: { blocking: '', if_true: '', approach: '', move: '', paths: [], suggested: [], reason: '', denied: [] },
    };
}

export function clone(o) { return JSON.parse(JSON.stringify(o)); }

export function hash(str) {
    let h = 5381;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
}

const str = (v, max = 600) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, max);
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);

// ---------- time (the code owns the calendar, the model only says how much time passed) ----------

export function parseTime(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(String(s ?? ''));
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
    return Number.isNaN(d.getTime()) ? null : d;
}

export function fmtIso(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export function dayNumber(state) {
    const now = parseTime(state.time); const start = parseTime(state.startDate);
    if (!now || !start) return null;
    const a = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const b = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
    return Math.round((a - b) / 86400000) + 1;
}

export function timeLabel(state) {
    const d = parseTime(state.time);
    if (!d) return '';
    let h = d.getUTCHours(); const ampm = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
    const day = dayNumber(state);
    return `${DAYS[d.getUTCDay()]}, ${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${h}:${String(d.getUTCMinutes()).padStart(2, '0')} ${ampm}` + (day ? ` (Day ${day})` : '');
}

export function dateLabel(state) {
    const d = parseTime(state.time);
    if (!d) return '';
    return `${DAYS[d.getUTCDay()]} ${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]}`;
}

/** The player set the story date by hand in the panel ("YYYY-MM-DD HH:MM"). It goes into the current state and into every
 *  earlier snapshot that had no date, so redoing a turn does not lose it. Returns false when the text is not a date. */
export function setStoryDate(chat, state, text) {
    const d = parseTime(text);
    if (!d) return false;
    const iso = fmtIso(d);
    for (const m of chat || []) {
        const st = m?.extra?.[SNAP_KEY]?.state;
        if (st && !st.time) { st.time = iso; st.startDate = iso; }
    }
    const start = parseTime(state.startDate);
    state.time = iso;
    if (!start || start > d) state.startDate = iso;
    return true;
}

function applyTime(state, t, log) {
    if (!t || typeof t !== 'object') return;
    if (t.set) {
        const d = parseTime(t.set);
        if (d) {
            const cur = parseTime(state.time);
            if (cur && d < cur && !t.allow_back) { log.push('time.set ignored: it would go back in time'); }
            else { state.time = fmtIso(d); if (!state.startDate) state.startDate = state.time; }
        } else log.push('time.set ignored: bad format');
    }
    const adv = Number(t.advance_minutes);
    if (Number.isFinite(adv) && adv > 0) {
        const cur = parseTime(state.time);
        if (cur) state.time = fmtIso(new Date(cur.getTime() + Math.min(adv, 60 * 24 * 365) * 60000));
        else log.push('time.advance ignored: no date set yet');
    }
}

// ---------- changes (the model proposes, the code validates and applies) ----------

/** playerRules: false when the player gave no rule this turn (no ((OOC)), no invalidation, no path decision). Then the model may not add or lift a directive or add a veto: those are the player's voice only. */
export function applyOutput(prev, out, turn, { playerRules = true } = {}) {
    const state = clone(prev);
    const log = [];
    const before = state.scene.location;

    applyTime(state, out.time, log);

    if (out.scene && typeof out.scene === 'object') {
        if (str(out.scene.location)) state.scene.location = str(out.scene.location, 200);
        if (Array.isArray(out.scene.present)) state.scene.present = out.scene.present.map((x) => str(x, 60)).filter(Boolean).slice(0, 12);
        if (out.scene.physics != null) state.scene.physics = str(out.scene.physics, 400);
    }
    applyHeader(state, out.header);
    assignColors(state, out.cast, { skip: [out.player], colors: out.palette });
    // a scene veto corrects one situation: it goes when the story leaves the place it was given in
    if (state.scene.location) state.vetoes = state.vetoes.filter((v) => v.scope !== 'scene' || !v.where || !leftPlace(v.where, state.scene.location));

    for (const raw of list(out.changes)) {
        if (!raw || typeof raw !== 'object') continue;
        const c = raw; const op = str(c.op, 40);
        switch (op) {
            case 'add_fact': {
                const text = str(c.text);
                if (!text) { log.push('add_fact without text'); break; }
                if (state.facts.some((f) => f.text.toLowerCase() === text.toLowerCase())) break;
                state.facts.push({ id: 'f' + String(state.nextFact++).padStart(3, '0'), text, kind: str(c.kind, 30) || 'fact', known_by: list(c.known_by).map((x) => str(x, 60)).filter(Boolean), turn });
                break;
            }
            case 'said_again': {
                // the player's character repeated a point already on file: the reply before it did not answer it
                const f = state.facts.find((x) => x.id === c.id && x.kind === 'stance');
                if (!f) { log.push('said_again: no stance with id ' + c.id); break; }
                if (f.againTurn !== turn) { f.times = (f.times || 1) + 1; f.againTurn = turn; }
                break;
            }
            case 'update_fact': {
                const f = state.facts.find((x) => x.id === c.id);
                if (!f) { log.push('update_fact: unknown id ' + c.id); break; }
                if (f.locked) { log.push('update_fact: ' + f.id + ' was edited by the player and is locked'); break; }
                if (str(c.text)) f.text = str(c.text);
                if (Array.isArray(c.known_by)) f.known_by = c.known_by.map((x) => str(x, 60)).filter(Boolean);
                break;
            }
            case 'add_known_by': {
                const f = state.facts.find((x) => x.id === c.id);
                if (!f) { log.push('add_known_by: unknown id ' + c.id); break; }
                for (const n of list(c.names)) { const s = str(n, 60); if (s && !f.known_by.includes(s)) f.known_by.push(s); }
                break;
            }
            case 'remove_fact': {
                const f = state.facts.find((x) => x.id === c.id);
                if (f && f.locked) { log.push('remove_fact: ' + f.id + ' is locked'); break; }
                state.facts = state.facts.filter((x) => x.id !== c.id);
                break;
            }
            case 'add_tried': {
                const approach = str(c.approach, 300);
                if (!approach) break;
                state.tried.push({ approach, result: str(c.result, 300), lesson: str(c.lesson, 300), turn });
                break;
            }
            case 'set_working': {
                state.working = list(c.items).map((w) => (typeof w === 'string' ? { text: str(w, 300), evidence: '' } : { text: str(w?.text, 300), evidence: str(w?.evidence, 300) })).filter((w) => w.text);
                break;
            }
            case 'add_directive': {
                const text = str(c.text, 300);
                if (!playerRules) { log.push('directive ignored (the player wrote no out-of-character note this turn; card notes are not directives): ' + text); break; }
                if (text && !state.directives.some((d) => d.text.toLowerCase() === text.toLowerCase())) state.directives.push({ text, turn });
                break;
            }
            case 'remove_directive': {
                const t = str(c.text, 300).toLowerCase();
                if (!playerRules) { log.push('directive kept (only the player lifts a directive): ' + t); break; }
                state.directives = state.directives.filter((d) => d.text.toLowerCase() !== t);
                break;
            }
            case 'add_veto': {
                const text = str(c.text, 300);
                if (!playerRules) { log.push('veto ignored (the player rejected nothing this turn): ' + text); break; }
                // scope "scene": a correction about the situation it came from, dropped when the story leaves it. "story": never, until the player lifts it.
                const scope = c.scope === 'story' ? 'story' : 'scene';
                if (text && !state.vetoes.some((d) => d.text.toLowerCase() === text.toLowerCase())) state.vetoes.push({ text, turn, scope, ...(scope === 'scene' ? { where: str(state.scene.location, 200) } : {}) });
                break;
            }
            case 'remove_veto': {
                const t = str(c.text, 300).toLowerCase();
                state.vetoes = state.vetoes.filter((d) => d.text.toLowerCase() !== t);
                break;
            }
            case 'set_goal': {
                // some models write {"op":"set_goal","story":"..."} instead of field + value: the meaning is the same
                const field = str(c.field, 20);
                const direct = ['story', 'stage', 'next'].filter((k) => typeof c[k] === 'string' && c[k].trim());
                if (['story', 'stage', 'next'].includes(field)) state.goals[field] = str(c.value, 300);
                else if (direct.length) for (const k of direct) state.goals[k] = str(c[k], 300);
                else log.push('set_goal: unknown field ' + field);
                break;
            }
            case 'set_npc_goal': {
                const npc = str(c.npc, 60);
                if (!npc) break;
                const cur = state.goals.npcs.find((n) => n.npc === npc);
                const val = { npc, goal: str(c.goal, 300), stance: str(c.stance, 30) };
                if (cur) Object.assign(cur, { goal: val.goal || cur.goal, stance: val.stance || cur.stance }); else state.goals.npcs.push(val);
                break;
            }
            case 'set_relationship': {
                const npc = str(c.npc, 60);
                if (!npc) break;
                const cur = state.relationship.find((n) => n.npc === npc);
                if (cur) cur.value = str(c.value, 120); else state.relationship.push({ npc, value: str(c.value, 120) });
                break;
            }
            case 'add_timeline': {
                const text = str(c.text, 300);
                if (text) state.timeline.push({ day: dayNumber(state), date: dateLabel(state), text, turn });
                break;
            }
            default: log.push('unknown op: ' + op);
        }
    }

    if (out.plot && typeof out.plot === 'object') {
        const p = out.plot;
        if (p.blocking != null) state.plot.blocking = str(p.blocking, 300);
        if (p.if_true != null || p.move != null) state.plot.if_true = str(p.if_true, 500);   // answered anew each planned move, never carried over
        if (p.approach != null) state.plot.approach = str(p.approach, 300);
        if (p.move != null) state.plot.move = str(p.move, 600);
        if (Array.isArray(p.next_paths)) {
            state.plot.paths = p.next_paths.filter((x) => x && typeof x === 'object').slice(0, 4).map((x, i) => ({
                id: str(x.id, 2).toUpperCase() || 'ABCD'[i], title: str(x.title, 80), text: str(x.text, 400), verdict: str(x.verdict, 300),
            }));
        }
        const ids = state.plot.paths.map((x) => x.id);
        state.plot.suggested = list(p.suggested).map((x) => str(x, 2).toUpperCase()).filter((x) => ids.includes(x));
        if (!state.plot.suggested.length && ids.length) state.plot.suggested = [ids[0]];   // there is always a pick for the player to review
        if (p.reason != null) state.plot.reason = str(p.reason, 300);
    }

    // caps: oldest unlocked entries go first
    while (state.facts.length > LIMITS.facts) { const i = state.facts.findIndex((f) => !f.locked); state.facts.splice(i < 0 ? 0 : i, 1); }
    for (const k of ['tried', 'working', 'timeline', 'directives', 'vetoes']) while (state[k].length > LIMITS[k]) state[k].shift();
    return { state, log };
}

/** True when `now` names another place than `was`. Models reword the same place every turn ("hallway" -> "hallway, corridor mouth"),
 *  so the places are compared by their words: the story left when under half of the old place's words are still there. */
/** Header data the model may send: {"weather":"...","items":[{"label":"","value":""}]}. A label already on file keeps its place
 *  and takes the new value; a new label is added (six at most). Nothing sent, nothing changes. */
export function applyHeader(state, h) {
    if (!state.header || typeof state.header !== 'object') state.header = { weather: '', items: [] };
    if (!Array.isArray(state.header.items)) state.header.items = [];
    if (!h || typeof h !== 'object') return;
    if (str(h.weather)) state.header.weather = str(h.weather, 60);
    for (const it of list(h.items)) {
        const label = str(it?.label, 30).replace(/[:|\]\[]/g, '').trim(), value = str(it?.value, 60).replace(/[|\]\[]/g, '').trim();
        if (!label) continue;
        const k = state.header.items.findIndex((x) => x.label.toLowerCase() === label.toLowerCase());
        if (k >= 0) { if (value) state.header.items[k].value = value; }
        else if (value && state.header.items.length < 6) state.header.items.push({ label, value });
    }
}

/** The header bar of one reply, as text: time | date | place | weather | the card's own items. Empty parts are left out. */
export function headerText(state) {
    const parts = [];
    const d = parseTime(state?.time);
    if (d) {
        let h = d.getUTCHours(); const ampm = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
        parts.push(`🕰️ ${h}:${String(d.getUTCMinutes()).padStart(2, '0')} ${ampm}`);
        parts.push(`🗓️ ${DAYS[d.getUTCDay()]}, ${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`);
    }
    if (state?.scene?.location) parts.push('📍 ' + state.scene.location);
    if (state?.header?.weather) parts.push(state.header.weather);
    for (const it of state?.header?.items || []) if (it?.label && it?.value) parts.push(it.label + ': ' + it.value);
    return parts.join(' | ');
}

/** A header line the storyteller wrote on its own at the top of a reply ("### [ ... | ... ]"). The bar replaces it. */
export function stripWrittenHeader(text) {
    return String(text ?? '').replace(/^\s*(?:#{1,6}[ \t]*)?\[[^\n\]]*\|[^\n\]]*\][ \t]*\n+/, '');
}

export function leftPlace(was, now) {
    const words = (t) => new Set(String(t || '').toLowerCase().split(/[^a-z0-9\u00c0-\u024f]+/).filter((w) => w.length > 2));
    const a = words(was); const b = words(now);
    if (!a.size || !b.size) return false;
    let kept = 0; for (const w of a) if (b.has(w)) kept++;
    return kept / a.size < 0.5;
}

// Dialogue colours. The code hands them out, so a character keeps one colour for the whole chat.
// The player picks the lists in the settings; these are the defaults. No blue (the player's own), no grey (narration), no yellow (thoughts).
/** The version of the extension, written into every turn's log. A test keeps it equal to manifest.json. */
export const VERSION = '1.3.0';

export const COLORS = {
    f: ['#9F7BFF', '#FFA3C4', '#E070E8', '#DCC6FF', '#F0469B'],
    m: ['#E5484D', '#D98245', '#A9C23F', '#3DBE6C', '#1FA8A0'],
};
const genderOf = (g) => { const t = String(g || '').trim().toLowerCase(); return /^(f|w|female|woman|girl)/.test(t) ? 'f' : /^(m|male|man|boy)/.test(t) ? 'm' : ''; };
const hexOk = (h) => /^#[0-9a-f]{6}$/i.test(String(h || ''));
/** The lists in use: the player's own where valid, the default in each empty or broken slot. */
export function palette(custom) {
    const out = {};
    for (const g of ['f', 'm']) out[g] = COLORS[g].map((d, i) => (hexOk(custom?.[g]?.[i]) ? String(custom[g][i]).toUpperCase() : d));
    return out;
}

/** Gives a colour to every speaker of `cast` that has none yet: the first one of their gender list that nobody has,
 *  in the order of the list. Colour 1 goes to the first woman who speaks, colour 2 to the second, and so on.
 *  `state.colorSlots` remembers which slot a character holds (f0, m2...), so a change of the list reaches the chat. */
export function assignColors(state, cast, { skip = [], colors = null } = {}) {
    if (!state.colors || typeof state.colors !== 'object') state.colors = {};
    if (!state.colorSlots || typeof state.colorSlots !== 'object') state.colorSlots = {};
    syncColors(state, colors);
    const lists = palette(colors);
    const skipped = new Set(skip.map((x) => String(x || '').toLowerCase()));
    for (const who of list(cast)) {
        const name = str(typeof who === 'string' ? who : who?.name, 60);
        const g = genderOf(typeof who === 'string' ? '' : who?.gender);
        if (!name || !g || skipped.has(name.toLowerCase())) continue;
        if (Object.keys(state.colors).some((k) => k.toLowerCase() === name.toLowerCase())) continue;
        const taken = new Set(Object.values(state.colors).map((h) => String(h).toUpperCase()));
        const slots = new Set(Object.values(state.colorSlots));
        let k = lists[g].findIndex((h, i) => !taken.has(h) && !slots.has(g + i));
        if (k < 0) k = Object.keys(state.colors).length % lists[g].length;
        state.colors[name] = lists[g][k];
        state.colorSlots[name] = g + k;
    }
    return state;
}

/** Brings the colours of a chat in line with the player's lists: a character that holds slot f0 gets whatever f0 is now.
 *  A colour the player picked for one character of one chat has no slot and stays. Returns [{name, from, to}]. */
export function syncColors(state, colors) {
    const lists = palette(colors);
    const changed = [];
    for (const [name, slot] of Object.entries(state.colorSlots || {})) {
        const hex = lists[slot[0]]?.[Number(slot.slice(1))];
        const cur = state.colors?.[name];
        if (!hex || !cur) continue;
        if (String(cur).toUpperCase() !== hex) { changed.push({ name, from: cur, to: hex }); state.colors[name] = hex; }
    }
    return changed;
}

// The player's decisions on the forecast become data the code keeps, whatever the model does.
// A denied path is "not now": it holds for the next reply only. Marked "never", it becomes a story veto.
export function applyChoices(state, choices) {
    const s = clone(state);
    s.plot.denied = [];
    if (!choices) return s;
    for (const id of Object.keys(choices.never || {})) {
        if (!choices.never[id] || !Object.hasOwn(choices.neg || {}, id)) continue;
        const p = s.plot.paths.find((x) => x.id === id);
        const text = p ? str((p.title ? p.title + ': ' : '') + p.text + (choices.neg[id] ? ' (' + choices.neg[id] + ')' : ''), 300) : '';
        if (text && !s.vetoes.some((v) => v.text.toLowerCase() === text.toLowerCase())) s.vetoes.push({ text, turn: -1, scope: 'story' });
    }
    for (const [id, reason] of Object.entries(choices.neg || {})) {
        if (choices.never?.[id]) continue;
        const p = s.plot.paths.find((x) => x.id === id);
        if (p) s.plot.denied.push({ text: (p.title ? p.title + ': ' : '') + p.text, reason: str(reason, 300) });
    }
    while (s.plot.denied.length > LIMITS.denied) s.plot.denied.shift();
    return s;
}

// ---------- snapshots: every message carries the state that produced it ----------

/** The player deleted a directive or a veto in the panel. A plan can be rebuilt from any earlier snapshot, so it goes out of
 *  every snapshot of the chat. Nothing stops the model from writing it again: to silence a rule for good, switch it off. */
export function removeRule(chat, key, text) {
    const t = String(text ?? '').toLowerCase();
    for (const m of chat || []) {
        const st = m?.extra?.[SNAP_KEY]?.state;
        if (st && Array.isArray(st[key])) st[key] = st[key].filter((d) => String(d.text).toLowerCase() !== t);
    }
}

/** The player switched a directive or a veto off (or on again) in the panel, in every snapshot of the chat.
 *  An inactive rule stays on file, so the model adding the same text changes nothing, but neither model receives it. */
export function setRuleOff(chat, key, text, off) {
    const t = String(text ?? '').toLowerCase();
    for (const m of chat || []) {
        const st = m?.extra?.[SNAP_KEY]?.state;
        if (!st || !Array.isArray(st[key])) continue;
        for (const d of st[key]) if (String(d.text).toLowerCase() === t) { if (off) d.off = true; else delete d.off; }
    }
}

export function findSnapshot(chat, beforeIndex) {
    for (let i = Math.min(beforeIndex, chat.length) - 1; i >= 0; i--) {
        const s = chat[i]?.extra?.[SNAP_KEY];
        if (s && s.state) return { index: i, snap: s };
    }
    return null;
}

export function lastUserIndex(chat) {
    for (let i = chat.length - 1; i >= 0; i--) if (chat[i]?.is_user && !chat[i]?.is_system) return i;
    return -1;
}

// ---------- model output ----------

// Tolerant JSON reader for model output. Accepts what models get wrong: double quotes inside strings,
// raw line breaks inside strings, missing or trailing commas, and an answer cut off before the end.
export function repairJson(src) {
    const t = String(src); let i = 0; let repaired = false;
    const ws = () => { while (i < t.length && /\s/.test(t[i])) i++; };
    const peekAfter = (j) => { while (j < t.length && /\s/.test(t[j])) j++; return j; };
    const keyAhead = (j) => { j = peekAfter(j); if (t[j] !== '"') return false; const m = /^"[^"\n]{0,80}"\s*:/.exec(t.slice(j, j + 120)); return !!m; };
    const valueAhead = (j) => { j = peekAfter(j); return j < t.length && /["{[\-0-9tfn]/.test(t[j]); };

    function closesString(j, ctx) {         // is the quote at j the real end of the string?
        const k = peekAfter(j + 1);
        if (k >= t.length) return true;
        const c = t[k];
        if (ctx === 'key') return c === ':';
        if (c === '}' || c === ']') { const n = peekAfter(k + 1); return n >= t.length || /[,}\]{]/.test(t[n]) || keyAhead(k + 1) || valueAhead(k + 1) && ctx === 'array'; }
        if (c === ',') return ctx === 'array' ? valueAhead(k + 1) || /[\]}]/.test(t[peekAfter(k + 1)] ?? ']') : keyAhead(k + 1) || /[}\]]/.test(t[peekAfter(k + 1)] ?? '}');
        if (c === '"') return ctx === 'array' ? true : keyAhead(k);   // missing comma
        return false;
    }
    function string(ctx) {
        i++; let out = '';
        while (i < t.length) {
            const c = t[i];
            if (c === '\\') {
                const n = t[i + 1];
                if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(t.slice(i + 2, i + 6))) { out += String.fromCharCode(parseInt(t.slice(i + 2, i + 6), 16)); i += 6; continue; }
                const map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
                out += n in map ? map[n] : (n ?? ''); i += 2; continue;
            }
            if (c === '"') { if (closesString(i, ctx)) { i++; return out; } repaired = true; out += '"'; i++; continue; }
            if (c === '\n' || c === '\r' || c === '\t') repaired = true;
            out += c; i++;
        }
        repaired = true; return out;        // cut off inside a string
    }
    function value(ctx) {
        ws();
        const c = t[i];
        if (c === '{') {
            i++; const obj = {};
            for (;;) {
                ws();
                if (i >= t.length) { repaired = true; return obj; }
                if (t[i] === '}') { i++; return obj; }
                if (t[i] === ',') { i++; continue; }
                if (t[i] !== '"') { repaired = true; i++; continue; }
                const key = string('key'); ws();
                if (t[i] === ':') i++; else repaired = true;
                ws();
                if (i >= t.length) { repaired = true; return obj; }
                obj[key] = value('object');
            }
        }
        if (c === '[') {
            i++; const arr = [];
            for (;;) {
                ws();
                if (i >= t.length) { repaired = true; return arr; }
                if (t[i] === ']') { i++; return arr; }
                if (t[i] === ',') { i++; continue; }
                if (t[i] === '}') { repaired = true; i++; continue; }
                arr.push(value('array'));
            }
        }
        if (c === '"') return string(ctx);
        const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(t.slice(i, i + 40));
        if (m) { i += m[0].length; return m[0] === 'true' ? true : m[0] === 'false' ? false : m[0] === 'null' ? null : Number(m[0]); }
        repaired = true;
        while (i < t.length && !/[,}\]]/.test(t[i])) i++;   // unknown bare token: skip it
        return null;
    }
    const result = value('object');
    // A brace too many closed the object early (seen: `"plot":{...}},"briefing":"..."}`): the keys that follow still belong to it.
    while (result && typeof result === 'object' && !Array.isArray(result)) {
        ws();
        if (t[i] !== ',' || !keyAhead(i + 1)) break;
        repaired = true; i++; ws();
        const key = string('key'); ws();
        if (t[i] === ':') i++;
        result[key] = value('object');
        ws(); if (t[i] === '}') i++;
    }
    return { value: result, repaired };
}

export function parseModelJson(text) {
    let t = String(text ?? '').trim();
    t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const a = t.indexOf('{');
    if (a < 0) throw new Error('The orchestrator returned no JSON.');
    const b = t.lastIndexOf('}');
    if (b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through to the tolerant reader */ } }
    const { value } = repairJson(t.slice(a));
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error('Invalid JSON from the orchestrator, could not be repaired.');
    value.__repaired = true;
    return value;
}

// ---------- prompt for the orchestrator ----------

const PLOT_BLOCK = /<details>\s*<summary>\s*Plot Momentum[\s\S]*?<\/details>/gi;
export function stripPlot(text) { return String(text ?? '').replace(PLOT_BLOCK, '').trim(); }

const OOC = /\(\([\s\S]*?\)\)/g;
export function hasOoc(text) { return /\(\([\s\S]*?\)\)/.test(String(text ?? '')); }
export function isPureOoc(text) { const t = String(text ?? ''); return hasOoc(t) && t.replace(OOC, '').trim() === ''; }

/** The scene and clock as they were before the plan of the snapshot at `prev`: the last thing the player accepted. */
export function anchorOf(chat, prev) {
    if (!prev) return null;
    if (prev.snap.pre) return clone(prev.snap.pre);
    for (let i = prev.index - 1; i >= 0; i--) {             // snapshots saved before 0.5.1 carry no anchor
        const s = chat[i]?.extra?.[SNAP_KEY];
        if (s && s.state && s.id !== prev.snap.id) return { scene: clone(s.state.scene), time: s.state.time };
    }
    return null;
}

/** Newest player message before `before` that is part of the story (not void, not a bare OOC note). */
export function lastSceneUser(chat, before) {
    for (let i = Math.min(before, chat.length) - 1; i >= 0; i--) {
        const m = chat[i];
        if (m?.is_user && !m.is_system && !m.extra?.[VOID_KEY] && !isPureOoc(m.mes)) return i;
    }
    return -1;
}

// step > 0: the window starts on a multiple of `step` messages, so it holds count to count+step-1 of them and its first line
// stays the same for `step` messages in a row. A prompt whose beginning does not move every turn is one a provider can cache.
export function buildTranscript(chat, uptoIndex, count, keepPlotOf = -1, step = 0) {
    const rows = [];
    let take = count;
    if (step > 0) {
        let n = 0;
        for (let i = uptoIndex; i >= 0; i--) if (chat[i] && !chat[i].is_system) n++;
        if (n > count) take = n - Math.floor((n - count) / step) * step;
    }
    for (let i = uptoIndex; i >= 0 && rows.length < take; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const body = i === keepPlotOf ? String(m.mes ?? '') : stripPlot(m.mes);
        const who = m.is_user ? 'PLAYER (' + (m.name || 'user') + ')' : (m.name || 'NPC');
        const why = str(m.extra?.[VOID_REASON_KEY], 300);
        const tag = m.extra?.[VOID_KEY] ? (m.is_user ? 'VOID (out-of-character note that rejected a reply, not part of the story) '
            : 'VOID (rejected by the player, never happened' + (why ? '; refused in it: ' + why + '; nothing else in it was refused' : '') + ') ') : '';
        rows.push(`[#${i}] ${tag}${who}:\n${body}`);
    }
    return rows.reverse().join('\n\n');
}

export function stateForModel(state) {
    const s = clone(state);
    delete s.nextFact;
    delete s.colors; delete s.colorSlots;   // the code's business: the model never needs them
    delete s.removed;   // 0.8.12 kept deletions here
    s.directives = s.directives.filter((d) => !d.off); s.vetoes = s.vetoes.filter((d) => !d.off);   // switched off by the player: on file, never sent
    s.now = timeLabel(state) || 'not set yet';
    s.facts = s.facts.map((f) => ({ id: f.id, text: f.text, kind: f.kind, known_by: f.known_by, ...(f.times > 1 ? { said_times: f.times } : {}), ...(f.locked ? { locked_by_player: true } : {}) }));
    return s;
}

// How the orchestrator is asked to think. A preset that carries a <reasoning_form> (an engine) gets pointed at it;
// a preset without one keeps the free one-line-per-step instruction.
export const REASONING_FREE = 'Reasoning: one line per decision step (what the player did, what the NPC knows and feels, what blocks, the lesson, what the scene offers, the move). The first move that passes the rules is the move: no second option, no draft of the briefing or the JSON in your reasoning. Then write the object once.';
export const REASONING_FORM = 'Reasoning: your thinking is the <reasoning_form> of your instructions and nothing else: each T once, in order, telegraphic, its first line "T1". No free thinking around it, no draft of the briefing or the JSON. Your visible answer is only the JSON object: it starts with { and never contains the T lines.';
export function withReasoningForm(payload, system) {
    return String(system || '').includes('<reasoning_form>') ? String(payload).replace(REASONING_FREE, REASONING_FORM) : payload;
}

const cardNote = (t) => String(t ?? '').replace(/\{\{original\}\}/gi, '').trim().slice(0, 1500);
export function buildUserPayload({ lorebook = '', card, state, isFirst, transcript, lastReplyIndex, userIndex, choices, rejected, anchor, mode, pathsLater = false, afterCall = false, afterDone = false, headerBar = false }) {
    const parts = [];
    parts.push('<card>\n' + ['Character: ' + (card.charName || ''), card.description, card.personality && 'Personality: ' + card.personality, card.scenario && 'Scenario: ' + card.scenario, cardNote(card.postHistory) && "Card's own instructions to the narrator: " + cardNote(card.postHistory)].filter(Boolean).join('\n\n') + '\n</card>');
    parts.push('<persona>\nPlayer character: ' + (card.userName || '') + '\n' + (card.persona || '(no persona text)') + '\n</persona>');
    // order matters for the provider's prompt cache: what repeats from turn to turn comes first (card, persona, transcript),
    // what changes every turn comes after it (lorebook entries, state, the player's decisions, the task)
    parts.push('<transcript>\n' + transcript + '\n</transcript>');
    if (lorebook) parts.push('<lorebook>\nWorld and character entries active for this scene. Same authority as the card.\n' + String(lorebook).slice(0, 24000) + '\n</lorebook>');
    parts.push('<state' + (isFirst ? ' first_turn="true"' : '') + '>\n' + JSON.stringify(stateForModel(state), null, 1) + '\n</state>');
    if (choices && (choices.sel?.length || Object.keys(choices.neg || {}).length || choices.custom)) {
        const path = (id) => state.plot.paths.find((p) => p.id === id);
        const lines = [];
        for (const id of choices.sel || []) { const p = path(id); if (p) lines.push(`CHOSEN ${id}: ${p.title}. ${p.text}`); }
        for (const [id, reason] of Object.entries(choices.neg || {})) { const p = path(id); if (p) lines.push(`${choices.never?.[id] ? 'NEVER' : 'DENIED'} ${id}: ${p.title}. ${p.text}` + (reason ? ` | reason: ${reason}` : '')); }
        if (choices.custom) lines.push('CUSTOM PATH written by the player: ' + choices.custom);
        parts.push('<player_path_decisions>\n' + lines.join('\n') + '\n</player_path_decisions>');
    }
    if (rejected) {
        // the invalidate button: no rejected attempt is in the chat any more, so say exactly where the story stands.
        // Every attempt the player rejected for this same message is listed: a new plan repeating any of them is the worst outcome.
        const list = Array.isArray(rejected) ? rejected : [rejected];
        const n = list.length;
        const lines = [n > 1
            ? `The player has rejected, with the invalidate button, ${n} attempts at the reply to [#${userIndex}]. None of them is in the transcript and none ever happened: nothing in them is a fact.`
            : `The player rejected, with the invalidate button, the reply that was written in answer to [#${userIndex}]. That attempt is NOT in the transcript and never happened: nothing in it is a fact.`];
        if (lastReplyIndex >= 0) lines.push(`Last valid reply: [#${lastReplyIndex}]. The player answered it with [#${userIndex}], so [#${lastReplyIndex}] is accepted: record its facts as usual. <state> describes the scene after [#${lastReplyIndex}].`);
        lines.push(`Last valid player message: [#${userIndex}]. Your job: plan the reply to [#${userIndex}] again, differently.`);
        lines.push('Set evaluation.last_reply to "rejected": it refers to the newest rejected attempt.');
        if (n > 1) {
            lines.push(`ALL ${n} rejections are in force at once, the oldest as much as the newest. <state> was rebuilt from before these attempts, so it holds none of their vetoes: add one veto for EACH reason below, and a tried entry for each move whose approach was the problem.`);
            lines.push('Each reason says what the player refused in that attempt: that, and any variant of it, is off the table. What an attempt tried that no reason points at was not refused and stays available. An attempt with no reason given: its move is what was refused. Going back to a refused thing because the newest attempt was refused is the same failure again.');
        } else {
            lines.push('The reason becomes a veto and, when the approach was the problem, a tried entry. Only what the reason points at is refused: the rest of what the attempt tried stays available. No reason given: its move is what was refused.');
        }
        list.forEach((r, i) => {
            const newest = i === n - 1;
            lines.push('', n > 1 ? `REJECTED ATTEMPT ${i + 1} of ${n}${newest ? ' (the newest)' : ''}` : 'REJECTED ATTEMPT');
            lines.push('Reason given by the player: ' + (r.reason || '(none given)'));
            if (r.move) lines.push('Its planned move was: ' + r.move);
            lines.push('Its text:\n' + stripPlot(r.text || '').slice(0, newest ? 6000 : 1500));
        });
        parts.push('<rejected_reply>\n' + lines.join('\n') + '\n</rejected_reply>');
    }
    const stances = (state.facts || []).filter((f) => f.kind === 'stance');
    if (stances.length) {
        parts.push('<said_by_player_character>\nWhat ' + (card.userName || 'the player character') + ' has already said OUT LOUD about what they want, refuse or mean. Every NPC who was there heard it and remembers it. A point marked "said N times" was repeated because a reply did not answer it.\n'
            + stances.map((f) => `${f.id}: ${f.text}` + (f.times > 1 ? ` (said ${f.times} times)` : '')).join('\n') + '\n</said_by_player_character>');
    }
    if (anchor) {
        const a = anchor;
        const lines = [`Read this only if the out-of-character note in [#${userIndex}] rejects reply [#${lastReplyIndex}]. Otherwise ignore it.`,
            `Reply [#${lastReplyIndex}] never happened, so the scene in <state> is wrong: it describes that reply. The real scene is the one the player last accepted:`];
        const when = timeLabel({ time: a.time, startDate: state.startDate });
        if (when) lines.push('TIME: ' + when + ' (use {"advance_minutes":0}: no story time passed)');
        if (a.scene?.location) lines.push('PLACE: ' + a.scene.location);
        if (a.scene?.present?.length) lines.push('PRESENT: ' + a.scene.present.join(', '));
        if (a.scene?.physics) lines.push('POSITIONS: ' + a.scene.physics);
        lines.push(a.answerIndex >= 0 && a.answerIndex !== userIndex
            ? `Plan the moment again from exactly there: the new reply answers [#${a.answerIndex}], the player's last in-scene message, as if [#${lastReplyIndex}] had never been written.`
            : `Plan the moment again from exactly there: the new reply answers the in-scene part of [#${userIndex}].`);
        lines.push('Everything accepted before that stays as it happened: do not undo it, do not restage it, do not go back to an earlier beat. Messages marked VOID in the transcript never happened: never continue from them, and nothing they contain is a fact.');
        parts.push('<if_rejected>\n' + lines.join('\n') + '\n</if_rejected>');
    }
    if (mode === 'after') {
        parts.push('TASK: AFTER THE REPLY. The newest reply in the transcript is already written; <state> was saved before it, and nothing happened after it. Return only {"scene":{"location":"","present":[],"physics":""},"cast":[{"name":"","gender":"f|m"}],"changes":[...],"plot":{"next_paths":[...],"suggested":[...],"reason":""}' + (headerBar ? ',"header":{"weather":"","items":[{"label":"","value":""}]}' : '') + '}. '
            + (headerBar ? 'header: the code draws the header of each reply from <state>; send only the weather or the items whose value that reply changed, as your instructions define them, and leave the rest out. ' : '')
            + 'scene: where everyone is and what they hold at the END of that reply. '
            + 'changes: only what that reply itself established and <state> does not hold yet (a fact, who learned what, a timeline line, a relationship, an NPC goal), with the same ops as always. No directive, veto or tried entry, and no time: those are not decided here. '
            + 'plot: this is the later call that makes the paths. Make them now, as the Paths step and the state rules of your instructions define them, each one starting from where that reply left the scene. '
            + 'Inside JSON strings never use the double quote character.');
    } else if (mode === 'replan') {
        parts.push('TASK: PATHS. The newest reply in the transcript is already written and nothing happened after it. Return only {"plot":{"next_paths":[...],"suggested":[...],"reason":"..."}}: the paths for the next beat, each one starting from where that reply left the scene' + (state.plot?.paths?.length ? ', different from the ones in <state>' : '') + ', as the Paths step and the state rules of your instructions define them. Inside JSON strings never use the double quote character.');
    } else {
        parts.push((rejected ? `TASK: plan again the reply to player message [#${userIndex}]; the earlier attempt is in <rejected_reply>` + (lastReplyIndex >= 0 ? `; the last valid reply is [#${lastReplyIndex}]` : '') : `TASK: the newest player message is [#${userIndex}]` + (lastReplyIndex >= 0 ? `; the reply it answers is [#${lastReplyIndex}]` : '')) + '. Return the JSON object described in your instructions and nothing else. Inside JSON strings never use the double quote character: write quoted words with single quotes. ' + (!state?.time ? 'The story has no date yet: "time" must be {"set":"YYYY-MM-DDTHH:MM"} with the date and hour the chat shows, never advance_minutes. ' : '') + (headerBar ? 'The code draws the header of each reply from <state> (date, place, header.weather, header.items): add "header":{"weather":"","items":[{"label":"","value":""}]} with what is missing or changed, as your instructions define it; nothing to change -> leave it out. ' : '') + (pathsLater ? 'The paths are made in a separate call after the reply: leave plot.next_paths, plot.suggested and plot.reason out. ' : '')
            + (afterCall ? 'That later call also records what this reply establishes once it is written: changes carry nothing the reply is yet to make happen. ' + (afterDone ? 'What the last reply established is already in <state>, recorded after it was written: do not record it again. ' : 'The last reply was NOT recorded yet: record what it established now, as usual. ') : '') + REASONING_FREE);
    }
    return parts.join('\n\n');
}

export function presetSystemText(preset) {
    if (!preset || !Array.isArray(preset.prompts)) return '';
    const order = (preset.prompt_order || []).slice(-1)[0]?.order;
    const byId = new Map(preset.prompts.map((p) => [p.identifier, p]));
    const picked = Array.isArray(order) ? order.filter((o) => o.enabled).map((o) => byId.get(o.identifier)) : preset.prompts.filter((p) => p.enabled !== false);
    return picked.filter((p) => p && !p.marker && str(p.content, 1e6)).map((p) => p.content.trim()).join('\n\n');
}

// ---------- briefing for the storyteller (the code adds what must never be lost) ----------

// A title the model left with nothing under it (a line in capitals followed by another title or by the end) is dropped:
// left in, the lines the code adds after the briefing would read as belonging to it.
export function dropEmptyTitles(text) {
    const isTitle = (l) => /^[A-Z][A-Z0-9 /'&().:-]{2,59}$/.test(l.trim()) && !/[a-z]/.test(l);
    const src = String(text || '').split('\n'), out = [];
    for (let i = 0; i < src.length; i++) {
        if (isTitle(src[i])) {
            let j = i + 1;
            while (j < src.length && !src[j].trim()) j++;
            if (j >= src.length || isTitle(src[j])) continue;
        }
        out.push(src[i]);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function buildBriefing(state, out) {
    if (out.mode === 'ooc_reply') {
        return '<briefing>\nMODE: OOC REPLY. Write no scene. Reply with exactly this, as plain out-of-character text:\n' + str(out.ooc_reply, 3000) + '\n</briefing>';
    }
    const lines = [];
    if (state.time) lines.push('DATE AND TIME: ' + timeLabel(state));
    if (state.scene.location) lines.push('PLACE: ' + state.scene.location);
    if (state.header?.weather) lines.push('WEATHER: ' + state.header.weather);
    { const its = (state.header?.items || []).filter((x) => x?.label && x?.value); if (its.length) lines.push('STATUS (true right now in the scene): ' + its.map((x) => x.label + ': ' + x.value).join(' | ')); }
    if (state.scene.present.length) lines.push('PRESENT: ' + state.scene.present.join(', '));
    if (state.scene.physics) lines.push('POSITIONS: ' + state.scene.physics);
    lines.push('');
    lines.push(dropEmptyTitles(str(out.briefing, 8000)));
    const said = state.facts.filter((f) => f.kind === 'stance');
    if (said.length) {
        lines.push(''); lines.push('ALREADY SAID OUT LOUD BY THE PLAYER CHARACTER (the NPCs heard it and remember it; no NPC speaks or acts as if it had not been said)');
        for (const f of said) lines.push('- ' + f.text + (f.times > 1 ? ` (said ${f.times} times)` : ''));
    }
    const dirs = state.directives.filter((d) => !d.off), vets = state.vetoes.filter((d) => !d.off);
    if (dirs.length) { lines.push(''); lines.push('STANDING PLAYER DIRECTIVES'); for (const d of dirs) lines.push('- ' + d.text); }
    if (vets.length) { lines.push(''); lines.push('NEVER IN THIS REPLY (for the NPCs and the narration; what the player wrote for their own character still happens)'); for (const v of vets) lines.push('- ' + v.text); }
    if (state.plot.denied.length) { lines.push(''); lines.push('NOT IN THIS REPLY (the player set it aside for now; it may come later)'); for (const d of state.plot.denied) lines.push('- ' + d.text + (d.reason ? ' (' + d.reason + ')' : '')); }
    const colors = Object.entries(state.colors || {});
    if (colors.length) { lines.push(''); lines.push('DIALOGUE COLORS (every line a character speaks in this reply is written in that character\'s color, with no line left plain; one color per character for the whole chat: copy the hex exactly)'); for (const [n, h] of colors) lines.push('- ' + n + ': ' + h); }
    return '<briefing>\n' + lines.join('\n').trim() + '\n</briefing>';
}

export function validateOutput(out, mode) {
    if (!out || typeof out !== 'object') throw new Error('Empty answer from the orchestrator.');
    if (mode === 'replan') { if (!out.plot || !Array.isArray(out.plot.next_paths)) throw new Error('The orchestrator returned no paths.'); return; }
    if (out.mode === 'ooc_reply') { if (!str(out.ooc_reply)) throw new Error('OOC with no reply text.'); return; }
    if (!str(out.briefing, 99999)) throw new Error('The orchestrator returned no briefing.');
}

export const DEFAULT_SYSTEM = `You are the Orchestrator of a fictional roleplay. You do not write prose. You read the card, the saved state and the transcript, decide what the NPCs do in the next reply, keep the state, and write a briefing for a separate storyteller model.
Never decide anything for the player character. Return one JSON object only:
{"mode":"scene","evaluation":{"last_reply":"accepted|rejected|none","reason":""},"time":{"set":"YYYY-MM-DDTHH:MM","advance_minutes":0},"scene":{"location":"","present":[],"physics":""},"cast":[{"name":"","gender":"f|m"}],"changes":[],"plot":{"blocking":"","approach":"","move":"","next_paths":[{"id":"A","title":"","text":"","verdict":""}],"suggested":["A"],"reason":""},"briefing":""}`;
