import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const dom = new JSDOM('<body><div id="rightSendForm"><div id="send_but"></div></div><div id="extensionsMenu"></div><div id="extensions_settings2"></div></body>');
globalThis.window = dom.window; globalThis.document = dom.window.document;
const toasts = [];
globalThis.toastr = { info: (t) => (toasts.push(['info', t]), {}), warning: (t) => toasts.push(['warn', t]), error: (t) => toasts.push(['error', t]), clear() {} };
globalThis.jQuery = (fn) => fn();

const preset = JSON.parse(readFileSync(process.env.REQUIEM_ORCH_PRESET || '../../../requiem/Requiem Orchestrator.json', 'utf8'));
const handlers = {};
const calls = [];
let failStream = false; const liveSeen = [];
let nextAnswer = null; let popupAnswer = null; const injected = {};
const chat = [{ name: 'Ashley', is_user: false, mes: 'Greeting.' }];
const meta = {};
const C = {
  chat, chatMetadata: meta, name1: 'Alec', name2: 'Ashley', groupId: null,
  extensionSettings: { connectionManager: { profiles: [{ id: 'p1', name: 'DeepSeek V4 Pro' }] } },
  saveSettingsDebounced() {}, saveMetadata() {}, saveChat: async () => {}, uuidv4: () => 'id' + Math.random(),
  substituteParams: (t) => t.replaceAll('{{user}}', 'Alec').replaceAll('{{char}}', 'Ashley'),
  getCharacterCardFields: () => ({ description: 'Ashley, cheerleader.', personality: '', scenario: 'College.', persona: 'Alec, nerd.' }),
  getPresetManager: () => ({ getSelectedPresetName: () => 'Requiem Storyteller', getCompletionPresetByName: (n) => (n === 'Requiem Orchestrator' ? preset : undefined), getAllPresets: () => ['Requiem Orchestrator', 'Requiem Storyteller'] }),
  ConnectionManagerRequestService: { sendRequest: async (id, messages, max, opts) => { if (opts.stream && failStream) throw new Error('no stream'); calls.push({ id, messages, max, stream: opts.stream }); const a = nextAnswer(calls.length); if (a instanceof Error) throw a; if (!opts.stream) return { content: a, reasoning: 'thought' }; return async function* () { yield { text: '', state: { reasoning: 'thinking' } }; liveSeen.push(document.getElementById('rqo_live_reasoning')?.textContent); yield { text: a, state: { reasoning: 'thinking done' } }; }; } },
  setExtensionPrompt: (k, v, pos, depth) => { injected.value = v; injected.pos = pos; injected.depth = depth; },
  eventSource: { on: (e, f) => { (handlers[e] ||= []).push(f); } },
  eventTypes: { MESSAGE_RECEIVED: 'mr', CHAT_CHANGED: 'cc', MESSAGE_DELETED: 'md', MESSAGE_SWIPED: 'ms', MESSAGE_EDITED: 'me', GENERATION_STOPPED: 'gs', GENERATION_ENDED: 'ge', APP_READY: 'ar' },
  getWorldInfoPrompt: async (lines, max, dry) => { assert.equal(dry, true); assert.ok(lines[0].startsWith('Alec: ')); return { worldInfoString: 'Alpha House: frat house on Greek Row.', worldInfoDepth: [{ depth: 4, entries: ['Jace: Ashley\'s ex.'] }] }; },
  POPUP_TYPE: { INPUT: 3, TEXT: 1 }, callGenericPopup: async () => popupAnswer,
  executeSlashCommandsWithOptions: async (cmd) => { assert.equal(cmd, '/regenerate'); chat.pop(); await run('regenerate'); },
};
globalThis.SillyTavern = { getContext: () => C };
await import('../index.js');
C.extensionSettings.requiem_orchestrator.profileId = 'p1';
C.extensionSettings.requiem_orchestrator.pathsMode = 'briefing';   // the 1.0 behaviour; the second call is tested at the end
handlers.ar.forEach((f) => f());

let aborted = false;
async function run(type) { aborted = false; await globalThis.requiemOrchestratorInterceptor([], 1000, (v) => { aborted = v; }, type); if (!aborted && injected.value) { if (type === 'swipe') chat[chat.length - 1].mes = 'reply swipe'; else if (type !== 'continue') chat.push({ name: 'Ashley', is_user: false, mes: 'reply ' + chat.length }); handlers.mr.forEach((f) => f(chat.length - 1)); } handlers.ge.forEach((f) => f()); }
const answer = (o) => JSON.stringify({ mode: 'scene', evaluation: { last_reply: 'accepted' }, scene: { location: 'Alpha House - Living room', present: ['Ashley', 'Alec'] }, changes: [], plot: { move: 'm', next_paths: [{ id: 'A', title: 'Dance', text: 'Ashley pulls him to dance.', verdict: 'weak' }, { id: 'B', title: 'Admit', text: 'Ashley admits the bet.', verdict: 'best' }], suggested: ['B'], reason: 'r' }, briefing: 'WHAT HAPPENS NOW\nAshley admits.', ...o });

// UI exists
assert.ok(document.getElementById('rqo_button') && document.getElementById('rqo_wand') && document.getElementById('rqo_settings') && document.getElementById('rqo_panel'));
// 0.8.1: the settings carry five colour pickers per gender
assert.equal(document.querySelectorAll('#rqo_settings input[type=color]').length, 10);
assert.equal(document.getElementById('rqo_color_f1').value, '#9f7bff');
assert.equal(document.querySelectorAll('#rqo_profile option').length, 2);

// turn 1: player message -> orchestrator -> briefing injected -> snapshot on both messages
chat.push({ name: 'Alec', is_user: true, mes: 'I sit down. ((no sofa in this room))' });
nextAnswer = () => answer({ time: { set: '2025-11-01T22:51' }, changes: [{ op: 'add_fact', text: 'Alec sat on the corner armchair.', known_by: ['Ashley', 'Alec'] }, { op: 'add_veto', text: 'no sofa in this room' }] });
await run('normal');
assert.equal(calls.length, 1); assert.equal(calls[0].id, 'p1');
assert.ok(calls[0].messages[0].content.includes('<orchestrator>') && !calls[0].messages[0].content.includes('{{user}}'));
assert.ok(calls[0].messages[1].content.includes('first_turn="true"') && calls[0].messages[1].content.includes('[#1] PLAYER (Alec)'));
assert.equal(chat.length, 3);
assert.equal(calls[0].stream, true); assert.deepEqual(liveSeen, ['thinking']); assert.equal(chat[1].extra.requiem_orch.reasoning, 'thinking done'); assert.equal(document.getElementById('rqo_live_reasoning'), null, 'log tab closes itself on success');
assert.ok(calls[0].messages[1].content.includes('<lorebook>') && calls[0].messages[1].content.includes('Greek Row') && calls[0].messages[1].content.includes("Jace: Ashley's ex."));
assert.ok(chat[1].extra.requiem_orch.briefing.includes('Sat, 01 Nov 2025, 10:51 PM (Day 1)'));
assert.ok(chat[1].extra.requiem_orch.briefing.includes('- no sofa in this room'));
assert.equal(chat[2].extra.requiem_orch.id, chat[1].extra.requiem_orch.id);
assert.equal(injected.value, '', 'briefing is cleared after the generation');

// swipe: no second orchestrator call
await run('swipe');
assert.equal(calls.length, 1, 'swipe reuses the briefing');

// panel: every tab renders; choose B, deny A with a reason, custom text
assert.ok(!document.getElementById('rqo_panel').classList.contains('rqo-hidden'), 'panel opens by itself while orchestrating');
for (let i = 0; i < 7; i++) { document.querySelectorAll('.rqo-tab')[i].click(); assert.ok(document.getElementById('rqo_body').children.length > 0, 'tab ' + i); }
// 0.8.4: the State tab edits the scene, the goals, the relationship and the timeline
{
    const live = () => [...chat].reverse().find((m) => m.extra?.requiem_orch).extra.requiem_orch;
    document.querySelectorAll('.rqo-tab')[0].click();
    const before = live().state.scene.location;
    popupAnswer = 'Edited place';
    [...document.querySelectorAll('#rqo_body button')].find((b) => b.textContent === 'Edit').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(live().state.scene.location, 'Edited place');
    popupAnswer = before;
    [...document.querySelectorAll('#rqo_body button')].find((b) => b.textContent === 'Edit').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(live().state.scene.location, before);
    // 1.0.0: the edit reaches both copies of the turn's snapshot (player message and reply), so a swipe keeps it
    popupAnswer = 'Twin place';
    [...document.querySelectorAll('#rqo_body button')].find((b) => b.textContent === 'Edit').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chat[1].extra.requiem_orch.state.scene.location, 'Twin place');
    assert.equal(chat[2].extra.requiem_orch.state.scene.location, 'Twin place');
    await run('swipe');
    assert.equal(live().state.scene.location, 'Twin place', 'a swipe does not undo an edit made in the panel');
    popupAnswer = before;
    [...document.querySelectorAll('#rqo_body button')].find((b) => b.textContent === 'Edit').click();
    await new Promise((r) => setTimeout(r, 20));
    popupAnswer = null;
}
[...document.querySelectorAll('.rqo-tab')].find((t) => t.textContent === 'Plot').click();
const click = (text, n = 0) => [...document.querySelectorAll('#rqo_body button')].filter((b) => b.textContent === text)[n].click();
click('Choose', 1); click('Not now', 0);
const ta = document.querySelector('#rqo_body textarea[aria-label]'); ta.value = 'never in front of friends'; ta.dispatchEvent(new dom.window.Event('input'));
assert.ok(document.getElementById('rqo_plan').textContent.startsWith('follow B. Denied: A'));
assert.deepEqual(meta.requiem_orch_choices.sel, ['B']);

// turn 2: decisions reach the orchestrator, denied path reaches the storyteller, choices are consumed
chat.push({ name: 'Alec', is_user: true, mes: 'I look at her.' });
nextAnswer = () => answer({ time: { advance_minutes: 3 }, changes: [{ op: 'add_tried', approach: 'ask to dance', result: 'refused', lesson: 'not in public' }] });
await run('normal');
assert.equal(calls.length, 2);
const p2 = calls[1].messages[1].content;
assert.ok(p2.includes('CHOSEN B: Admit') && p2.includes('DENIED A: Dance') && p2.includes('never in front of friends') && !p2.includes('first_turn'));
assert.ok(p2.includes('Alec sat on the corner armchair.'));
assert.ok(chat[3].extra.requiem_orch.briefing.includes('10:54 PM') && chat[3].extra.requiem_orch.briefing.includes('Dance: Ashley pulls him to dance. (never in front of friends)'));
assert.deepEqual(meta.requiem_orch_choices.sel, []); assert.equal(meta.requiem_orch_choices.snapId, chat[4].extra.requiem_orch.id);

// invalidate: reason + rejected text go to the orchestrator, reply is regenerated
popupAnswer = 'she invented a sofa';
nextAnswer = () => answer({ evaluation: { last_reply: 'rejected', reason: 'sofa' } });
[...document.querySelectorAll('#rqo_wand .list-group-item')][0].click();
await new Promise((r) => setTimeout(r, 20));
assert.equal(calls.length, 3);
assert.ok(calls[2].messages[1].content.includes('<rejected_reply>') && calls[2].messages[1].content.includes('she invented a sofa') && calls[2].messages[1].content.includes('reply 4'));
assert.ok(calls[2].messages[1].content.includes('CHOSEN B: Admit') && calls[2].messages[1].content.includes('DENIED A: Dance'), 'the path decisions of the invalidated attempt still reach the new plan');
assert.equal(chat.length, 5);

failStream = true;   // streaming unsupported -> falls back to a plain request
// bad JSON once -> one retry; failure twice -> generation stopped
chat.push({ name: 'Alec', is_user: true, mes: 'ok' });
nextAnswer = (n) => (n === 4 ? 'sorry, here it is' : answer({}));
await run('normal');
assert.equal(calls.length, 5); assert.equal(aborted, false); assert.equal(chat.length, 7); assert.equal(calls[4].stream, false);
chat.push({ name: 'Alec', is_user: true, mes: 'again' });
nextAnswer = () => new Error('HTTP 500');
await run('normal');
assert.equal(aborted, true); assert.ok(toasts.some((t) => t[0] === 'error')); assert.equal(chat.length, 8);
// the failure stays readable in the Log tab: events, error and what was sent
assert.equal(document.querySelector('.rqo-tab.rqo-on').textContent, 'Log');
const logText = document.getElementById('rqo_body').textContent;
for (const k of ['Failed: HTTP 500', 'Request sent', 'Streaming failed', '[#7] PLAYER (Alec)', '<orchestrator>']) assert.ok(logText.includes(k), 'log has ' + k);
// empty answer (all tokens spent on reasoning) -> clear message, attempt kept, retry asks for shorter reasoning
failStream = false;
nextAnswer = (n) => (n === 7 ? '' : answer({}));
await run('normal');
assert.equal(aborted, false); assert.equal(calls.length, 8);
assert.ok(calls[7].messages[1].content.includes('spent the whole token budget on reasoning'));
[...document.querySelectorAll('.rqo-tab')].find((t) => t.textContent === 'Log').click();
assert.ok(document.getElementById('rqo_body').textContent.includes('Attempt 1 discarded: the model spent the token limit thinking'));
chat.length = 8;

// delete back to message #2: state is the one from #2, nothing later survives
chat.length = 3;
handlers.md.forEach((f) => f());
[...document.querySelectorAll('.rqo-tab')].find((t) => t.textContent === 'Tried').click();
assert.ok(!document.getElementById('rqo_body').textContent.includes('ask to dance'));

// edit: delete a fact by hand
[...document.querySelectorAll('.rqo-tab')].find((t) => t.textContent === 'Facts').click();
click('Delete', 0); await new Promise((r) => setTimeout(r, 10));
assert.equal(chat[2].extra.requiem_orch.state.facts.length, 0);

// ---- OOC rejection chain: the rejected reply is void, the scene and the clock go back to what was accepted
async function runCore(type = 'normal') {
  const core = chat.map((m) => ({ ...m }));
  aborted = false; await globalThis.requiemOrchestratorInterceptor(core, 1000, (v) => { aborted = v; }, type);
  chat.push({ name: 'Ashley', is_user: false, mes: 'reply ' + chat.length }); handlers.mr.forEach((f) => f(chat.length - 1)); handlers.ge.forEach((f) => f());
  return core;
}
const snapOf = (i) => chat[i].extra.requiem_orch;
const accepted = { scene: JSON.parse(JSON.stringify(snapOf(2).state.scene)), time: snapOf(2).state.time };
chat.push({ name: 'Alec', is_user: true, mes: 'I pull her closer.' });                                  // #3
nextAnswer = () => answer({ time: { advance_minutes: 3 }, scene: { location: 'Alpha House - Floor', present: ['Ashley', 'Alec'], physics: 'Ashley sits on the floor.' } });
await runCore();                                                                                          // #4
assert.equal(snapOf(4).state.scene.location, 'Alpha House - Floor');
assert.deepEqual(snapOf(4).pre, accepted);
chat.push({ name: 'Alec', is_user: true, mes: '((she was on his lap, the floor is invalid))' });          // #5
let before = calls.length;
nextAnswer = () => answer({ evaluation: { last_reply: 'rejected', reason: 'floor' }, time: { advance_minutes: 0 }, scene: { present: ['Ashley', 'Alec'] }, changes: [{ op: 'add_veto', text: 'Ashley never moves to the floor' }] });
let core = await runCore();                                                                               // #6
let sent = calls[before].messages[1].content;
for (const k of ['<if_rejected>', 'the new reply answers [#3]', 'PLACE: ' + accepted.scene.location]) assert.ok(sent.includes(k), 'payload has ' + k);
assert.equal(chat[4].extra.requiem_orch_void, true); assert.equal(chat[5].extra.requiem_orch_void, true);
assert.deepEqual(core.map((m) => m.mes), ['Greeting.', chat[1].mes, chat[2].mes, 'I pull her closer.']);  // the storyteller answers #3 again
assert.equal(snapOf(5).state.scene.location, accepted.scene.location);
assert.equal(snapOf(5).state.time, accepted.time);
assert.deepEqual(snapOf(5).pre, accepted);
assert.ok(snapOf(5).state.vetoes.some((v) => v.text.includes('floor')));
// second rejection in a row: still anchored on the same accepted scene, earlier voids are labelled
chat.push({ name: 'Alec', is_user: true, mes: '((wrong again))' });                                       // #7
before = calls.length;
nextAnswer = () => answer({ evaluation: { last_reply: 'rejected' }, time: { advance_minutes: 0 }, scene: { present: ['Ashley', 'Alec'] } });
core = await runCore();                                                                                   // #8
sent = calls[before].messages[1].content;
assert.ok(/\[#4\] VOID \(rejected by the player, never happened(; refused in it: [^)]+; nothing else in it was refused)?\) Ashley:/.test(sent));
assert.ok(sent.includes('[#5] VOID (out-of-character note'));
assert.ok(sent.includes('the new reply answers [#3]'));
assert.equal(core.length, 4); assert.equal(snapOf(7).state.time, accepted.time); assert.deepEqual(snapOf(7).pre, accepted);
// an OOC that is not a rejection voids nothing; the next in-scene turn is anchored on the accepted reply #8
chat.push({ name: 'Alec', is_user: true, mes: 'I laugh. ((more dialogue please))' });                     // #9
nextAnswer = () => answer({ time: { advance_minutes: 2 } });
core = await runCore();                                                                                   // #10
assert.ok(!chat[8].extra.requiem_orch_void && !chat[9].extra.requiem_orch_void);
assert.deepEqual(core.map((m) => m.mes), ['Greeting.', chat[1].mes, chat[2].mes, 'I pull her closer.', 'reply 8', 'I laugh. ((more dialogue please))']);
assert.deepEqual(snapOf(9).pre, { scene: snapOf(7).state.scene, time: snapOf(7).state.time });

// invalidating the reply to the SAME player message again: every earlier rejection goes along, none is lost
popupAnswer = 'she fetched a coat';
nextAnswer = () => answer({ evaluation: { last_reply: 'rejected', reason: 'coat' }, plot: { move: 'Ashley walks home' } });
[...document.querySelectorAll('#rqo_wand .list-group-item')][0].click(); await new Promise((r) => setTimeout(r, 20));
popupAnswer = 'she left the party';
nextAnswer = () => answer({ evaluation: { last_reply: 'rejected', reason: 'left' }, plot: { move: 'Ashley fetches a coat again' } });
[...document.querySelectorAll('#rqo_wand .list-group-item')][0].click(); await new Promise((r) => setTimeout(r, 20));
popupAnswer = 'coat again';
nextAnswer = () => answer({});
[...document.querySelectorAll('#rqo_wand .list-group-item')][0].click(); await new Promise((r) => setTimeout(r, 20));
const third = calls[calls.length - 1].messages[1].content;
for (const k of ['3 attempts', 'REJECTED ATTEMPT 1 of 3', 'she fetched a coat', 'REJECTED ATTEMPT 2 of 3', 'she left the party', 'Its planned move was: Ashley walks home', 'REJECTED ATTEMPT 3 of 3 (the newest)', 'coat again', 'Its planned move was: Ashley fetches a coat again', 'add one veto for EACH reason']) assert.ok(third.includes(k), 'third invalidation carries: ' + k);
assert.equal(snapOf(9).rejects.length, 3);
// a new player message starts clean
chat.push({ name: 'Alec', is_user: true, mes: 'fine.' }); nextAnswer = () => answer({}); await run('normal');
assert.ok(!calls[calls.length - 1].messages[1].content.includes('<rejected_reply>')); assert.equal(snapOf(11).rejects, undefined);

// directives and vetoes are the player's voice: with no ((OOC)), no invalidation and no path decision, the model cannot add or lift one
chat.push({ name: 'Alec', is_user: true, mes: 'I nod.' });
const dirsBefore = JSON.stringify(snapOf(11).state.directives), vetoesBefore = snapOf(11).state.vetoes.length;
nextAnswer = () => answer({ changes: [{ op: 'add_directive', text: 'Masks stay on until midnight' }, { op: 'add_veto', text: 'no dancing' }] });
await run('normal');
assert.equal(JSON.stringify(snapOf(13).state.directives), dirsBefore); assert.equal(snapOf(13).state.vetoes.length, vetoesBefore);
assert.ok(snapOf(13).log.some((l) => l.startsWith('directive ignored')));

// full chat log: one file with every turn, built from the snapshots in the messages
let dl = null;
window.URL.createObjectURL = (b) => { dl = b; return 'blob:x'; }; window.URL.revokeObjectURL = () => {};
globalThis.URL.createObjectURL = window.URL.createObjectURL; globalThis.URL.revokeObjectURL = window.URL.revokeObjectURL;
[...document.querySelectorAll('.rqo-tab')].find((t) => t.textContent === 'Log').click();
[...document.querySelectorAll('#rqo_body .menu_button')].find((b) => b.textContent === 'Download the full chat log').click();
assert.ok(dl, 'a file was offered for download');
const full = await dl.text();
for (const k of ['TURN 1', '--- PLAYER MESSAGE ---', '--- REASONING ---', '--- ANSWER (JSON) ---', '--- FINAL BRIEFING ---', '--- STORYTELLER REPLY', 'STATE AFTER THE LAST TURN', 'I pull her closer.', ' · VOID']) assert.ok(full.includes(k), 'full log has ' + k);
assert.match(full, /TURN \d+ · player message #9 · \d+s · [\d.]+t/);
assert.ok(full.includes('ORCHESTRATOR: ') && full.includes('STORYTELLER: ') && full.includes('reasoning ~'), 'full log names the models and the tokens of each turn');
assert.ok(full.includes('· preset Requiem Storyteller'), 'full log names the preset that wrote the reply');
assert.ok(full.includes('INVALIDATED (3)') && full.includes('1. reason: she fetched a coat'), 'full log lists the invalidated attempts');

console.log('extension tests ok;', calls.length, 'orchestrator calls');
assert.match(document.getElementById('rqo_status').textContent, /^Briefing ok \| \d+s \| [\d.]+t$/);

// 1.1.0 beta: a second call, after the reply, reads it: state from the reply + paths
{
    const S = C.extensionSettings.requiem_orchestrator;
    S.pathsMode = 'after'; S.pathsProfileId = 'p2'; C.extensionSettings.connectionManager.profiles.push({ id: 'p2', name: 'DeepSeek Flash' });
    const wait = () => new Promise((r) => setTimeout(r, 60));   // the second call runs in the background
    const after = (fact, pos) => JSON.stringify({ scene: { location: 'Alpha House - Porch', present: ['Ashley', 'Alec'], physics: pos }, changes: [{ op: 'add_fact', text: fact, known_by: ['Ashley', 'Alec'] }, { op: 'add_veto', text: 'never a veto from here' }, { op: 'add_tried', approach: 'x' }], plot: { next_paths: [{ id: 'A', title: 'Porch', text: 'Ashley sits on the porch rail.', verdict: 'v' }], suggested: ['A'], reason: 'after the reply' } });
    const n = calls.length;
    chat.push({ name: 'Alec', is_user: true, mes: 'I follow her outside.' });
    nextAnswer = (k) => (k === n + 1 ? answer({}) : after('Ashley took his hand on the porch.', 'Ashley holds his hand'));
    await run('normal'); await wait();
    const snapOf = (i) => chat[i].extra.requiem_orch;
    const r = chat.length - 1;
    assert.equal(calls.length, n + 2, 'one call for the briefing, one after the reply');
    assert.ok(calls[n].messages[1].content.includes('The paths are made in a separate call after the reply') && calls[n].messages[1].content.includes('That later call also records'));
    assert.equal(calls[n].id, 'p1'); assert.equal(calls[n + 1].id, 'p2', 'the second call uses its own profile');
    assert.ok(calls[n + 1].messages[1].content.includes('TASK: AFTER THE REPLY') && calls[n + 1].messages[1].content.includes('reply ' + r), 'the second call reads the reply');
    assert.deepEqual(snapOf(r).state.plot.paths.map((p) => p.title), ['Porch'], 'the paths come from the second call');
    assert.equal(snapOf(r).state.scene.physics, 'Ashley holds his hand', 'positions come from the reply');
    assert.ok(snapOf(r).state.facts.some((f) => f.text === 'Ashley took his hand on the porch.'));
    assert.ok(!snapOf(r).state.vetoes.some((v) => v.text === 'never a veto from here') && !snapOf(r).state.tried.some((t) => t.approach === 'x'), 'the second call adds no veto and no tried entry');
    assert.equal(snapOf(r - 1).state.scene.physics, 'Ashley holds his hand', 'both copies of the snapshot carry it');
    assert.ok(snapOf(r).after && snapOf(r).pathsCall.profile === 'DeepSeek Flash');
    assert.match(document.getElementById('rqo_status').textContent, /^State and paths ready/);
    // a swipe replaces the reply: what was read from the old one is gone, the new one is read from the same starting point
    const m0 = calls.length;
    nextAnswer = () => after('Ashley kissed his cheek on the porch.', 'Ashley leans on him');
    // a custom path typed while the second call is still running survives it; picks on the old letters do not
    C.chatMetadata.requiem_orch_choices = { snapId: snapOf(r).id, sel: ['A'], neg: {}, never: {}, custom: 'A storm breaks near six' };
    await run('swipe'); await wait();
    assert.deepEqual(C.chatMetadata.requiem_orch_choices.sel, []); assert.equal(C.chatMetadata.requiem_orch_choices.custom, 'A storm breaks near six');
    assert.equal(calls.length, m0 + 1, 'a swipe reuses the briefing and runs only the second call');
    assert.ok(snapOf(r).state.facts.some((f) => f.text === 'Ashley kissed his cheek on the porch.') && !snapOf(r).state.facts.some((f) => f.text === 'Ashley took his hand on the porch.'), 'facts of the replaced reply do not stay');
    // next turn: the main call is told the last reply is already recorded
    const m1 = calls.length;
    chat.push({ name: 'Alec', is_user: true, mes: 'I squeeze her hand.' });
    nextAnswer = (k) => (k === m1 + 1 ? answer({}) : after('Ashley laughed.', 'side by side'));
    await run('normal'); await wait();
    assert.ok(calls[m1].messages[1].content.includes('already in <state>, recorded after it was written'));
    assert.ok(calls[m1].messages[1].content.includes('CUSTOM PATH written by the player: A storm breaks near six'), 'the custom path reaches the next turn');
    // an OOC that rejects that reply: what the second call read from it never becomes fact
    const m2 = calls.length;
    chat.push({ name: 'Alec', is_user: true, mes: '((she would not laugh here, redo))' });
    nextAnswer = (k) => (k === m2 + 1 ? answer({ evaluation: { last_reply: 'rejected', reason: 'no laugh' } }) : after('Ashley nodded.', 'side by side'));
    await run('normal'); await wait();
    assert.ok(!snapOf(chat.length - 1).state.facts.some((f) => f.text === 'Ashley laughed.'), 'a rejected reply leaves no fact behind');
    // manual: no second call until asked, and the main call records as in 1.0
    S.pathsMode = 'manual';
    const m = calls.length;
    chat.push({ name: 'Alec', is_user: true, mes: 'I sit next to her.' });
    nextAnswer = () => answer({});
    await run('normal'); await wait();
    assert.equal(calls.length, m + 1);
    assert.equal(snapOf(chat.length - 1).state.plot.paths.length, 0);
    assert.ok(!calls[m].messages[1].content.includes('That later call also records'));
    // 1.3.0: the header of the reply is saved on the message by the code, and the task tells the model the header is drawn
    assert.ok(typeof chat[chat.length - 1].extra.requiem_orch_header === 'string' && chat[chat.length - 1].extra.requiem_orch_header.includes('📍'), 'header text saved on the reply');
    assert.ok(calls[m].messages[1].content.includes('The code draws the header of each reply'));
    console.log('second-call tests ok');
}
