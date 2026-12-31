import assert from 'node:assert/strict';
import * as C from '../core.js';

// time
let st = C.emptyState();
let r = C.applyOutput(st, { time: { set: '2025-10-24T08:00' }, scene: { location: 'Campus - Parking', present: ['Ashley', 'Alec'] },
  changes: [{ op: 'add_fact', text: 'Ashley defended Alec in front of the three.', kind: 'event', known_by: ['Ashley', 'Alec'] }, { op: 'set_goal', field: 'story', value: 'secret romance' }, { op: 'add_timeline', text: 'Parking lot.' }, { op: 'bogus' }],
  plot: { next_paths: [{ id: 'a', title: 'Dance', text: 'Ashley pulls him.' }, { id: 'B', title: 'Admit', text: 'Ashley admits.' }], suggested: ['b', 'Z'] }, briefing: 'x' }, 3);
st = r.state;
assert.equal(C.timeLabel(st), 'Fri, 24 Oct 2025, 8:00 AM (Day 1)');
assert.equal(st.facts[0].id, 'f001'); assert.deepEqual(st.plot.suggested, ['B']); assert.equal(st.plot.paths[0].id, 'A');
assert.ok(r.log.some((l) => l.includes('bogus')));
r = C.applyOutput(st, { time: { advance_minutes: 60 * 24 * 8 + 891 } }, 4); st = r.state;
assert.equal(C.timeLabel(st), 'Sat, 01 Nov 2025, 10:51 PM (Day 9)');
r = C.applyOutput(st, { time: { set: '2025-10-01T10:00' } }, 5);
assert.equal(r.state.time, st.time, 'time never goes back'); 
// duplicate fact ignored, locked fact protected
st.facts[0].locked = true;
r = C.applyOutput(st, { changes: [{ op: 'add_fact', text: 'ashley defended alec in front of the three.' }, { op: 'update_fact', id: 'f001', text: 'changed' }, { op: 'remove_fact', id: 'f001' }] }, 6);
assert.equal(r.state.facts.length, 1); assert.equal(r.state.facts[0].text, 'Ashley defended Alec in front of the three.');
// choices: denied paths are kept by code and reach the briefing; they hold for one reply
let s2 = C.applyChoices(st, { sel: ['B'], neg: { A: 'she would never do it in front of friends' }, custom: '' });
assert.equal(s2.plot.denied.length, 1);
let b = C.buildBriefing(C.applyOutput(s2, { changes: [{ op: 'add_veto', text: 'no sofa in this room' }, { op: 'add_directive', text: 'no third-party interruptions' }], briefing: 'WHAT HAPPENS NOW\nAshley admits.' }, 7).state, { briefing: 'WHAT HAPPENS NOW\nAshley admits.' });
assert.ok(b.includes('DATE AND TIME: Sat, 01 Nov 2025') && b.includes('NEVER IN THIS REPLY') && b.includes('Dance: Ashley pulls him. (she would never') && b.includes('STANDING PLAYER DIRECTIVES'));
assert.equal(C.applyChoices(s2, null).plot.denied.length, 0);
// snapshots: deleting messages leaves no garbage
const snap = (id, facts) => ({ [C.SNAP_KEY]: { id, state: { ...C.emptyState(), facts } } });
let chat = [];
for (let i = 0; i <= 54; i++) chat.push({ is_user: i % 2 === 0, mes: 'm' + i, extra: i >= 40 ? snap('s' + i, [{ id: 'f' + i }]) : {} });
assert.equal(C.findSnapshot(chat, chat.length).snap.id, 's54');
let cut = chat.slice(0, 41);                       // back to #40
assert.equal(C.findSnapshot(cut, cut.length).snap.id, 's40');
let mid = [...chat.slice(0, 50), chat[54]];        // delete 50..53, keep 54
assert.equal(C.findSnapshot(mid, mid.length).snap.id, 's54');
assert.equal(C.findSnapshot(mid, mid.length - 1).snap.id, 's49');
assert.equal(C.lastUserIndex(chat), 54);
// parsing
{ const r = C.parseModelJson('```json\n{"a":[1,2,],}\n```'); assert.deepEqual(r.a, [1, 2]); }
assert.throws(() => C.parseModelJson('no json'));
{ // a brace too many before the briefing: the briefing still belongs to the object
    const r = C.parseModelJson('{"mode":"scene","plot":{"move":"m","next_paths":[{"id":"A","text":"x"}],"reason":"r"}},"briefing":"PLAYER TURN\\nline","cast":[{"name":"A"}]}');
    assert.equal(r.briefing, 'PLAYER TURN\nline'); assert.equal(r.plot.move, 'm'); assert.equal(r.cast[0].name, 'A');
}
// broken JSON from a model is repaired instead of thrown away
const broken = `{
 "mode": "scene",
 "changes": [
  { "op": "add_tried", "approach": "asking Alec to dance", "result": "Alec said "no, I came for the beer", then sat down", "lesson": "not in public" }
  { "op": "add_fact", "text": "Jace said "hey", loudly", "known_by": ["Ashley", "Alec"], }
 ],
 "plot": { "move": "Ashley admits the bet" "blocking": "he refused" },
 "briefing": "WHAT Alec DID
1. Said "I came for the beer".
2. Sat down.",
 "scene": { "location": "Alpha House", "present": ["Ashley", "Al`;
const fixed = C.parseModelJson(broken);
assert.equal(fixed.__repaired, true);
assert.equal(fixed.changes.length, 2);
assert.equal(fixed.changes[0].result, 'Alec said "no, I came for the beer", then sat down');
assert.equal(fixed.changes[0].lesson, 'not in public');
assert.equal(fixed.changes[1].text, 'Jace said "hey", loudly'); assert.deepEqual(fixed.changes[1].known_by, ['Ashley', 'Alec']);
assert.equal(fixed.plot.blocking, 'he refused');
assert.ok(fixed.briefing.includes('1. Said "I came for the beer".\n2. Sat down.'));
assert.deepEqual(fixed.scene.present, ['Ashley', 'Al']);
assert.deepEqual(C.parseModelJson('{"a":"x","b":[1,2,{"c":"d \\" e"}],"e":null}'), { a: 'x', b: [1, 2, { c: 'd " e' }], e: null });
assert.throws(() => C.validateOutput({ mode: 'scene' }, 'scene'));
C.validateOutput({ mode: 'ooc_reply', ooc_reply: 'ok' }, 'scene');
assert.ok(C.buildBriefing(st, { mode: 'ooc_reply', ooc_reply: 'Paused.' }).includes('MODE: OOC REPLY'));
// transcript strips old plot blocks; payload carries decisions and rejection
{   // plot.if_true: saved with the move, cleared when the next planned move does not answer it, untouched by a replan
    let q = C.applyOutput(C.emptyState(), { plot: { if_true: 'label sticks to my name -> cover up now', move: 'Ashley covers up' } }, 1).state;
    assert.equal(q.plot.if_true, 'label sticks to my name -> cover up now');
    q = C.applyOutput(q, { plot: { next_paths: [] } }, 1).state;
    assert.equal(q.plot.if_true, 'label sticks to my name -> cover up now');
    q = C.applyOutput(q, { plot: { move: 'Ashley waits' } }, 2).state;
    assert.equal(q.plot.if_true, '');
    const vt = C.buildTranscript([{ name: 'Ashley', mes: 'x', extra: { [C.VOID_KEY]: true, [C.VOID_REASON_KEY]: 'Alec never said it out loud' } }], 0, 30);
    assert.ok(vt.includes('refused in it: Alec never said it out loud; nothing else in it was refused'));
}
{   // delete takes a rule out of every snapshot; "inactive" keeps it on file but neither model receives it, and the model cannot duplicate it
    const mk = () => ({ extra: { [C.SNAP_KEY]: { state: Object.assign(C.emptyState(), { vetoes: [{ text: 'covering herself as the answer', turn: 4, scope: 'story' }, { text: 'no sofa', turn: 1, scope: 'story' }] }) } } });
    const chat = [mk(), { mes: 'x' }, mk()];
    C.removeRule(chat, 'vetoes', 'No Sofa');
    assert.equal(chat[0].extra[C.SNAP_KEY].state.vetoes.length, 1);
    assert.equal(chat[2].extra[C.SNAP_KEY].state.vetoes.length, 1);
    C.setRuleOff(chat, 'vetoes', 'covering herself as the answer', true);
    const st0 = chat[0].extra[C.SNAP_KEY].state;
    assert.equal(C.stateForModel(st0).vetoes.length, 0);
    assert.ok(!C.buildBriefing(st0, { briefing: 'x' }).includes('covering herself'));
    const again = C.applyOutput(st0, { changes: [{ op: 'add_veto', text: 'covering herself as the answer', scope: 'story' }] }, 5, { playerRules: true }).state;
    assert.equal(again.vetoes.length, 1); assert.equal(again.vetoes[0].off, true);
    C.setRuleOff(chat, 'vetoes', 'covering herself as the answer', false);
    assert.equal(C.stateForModel(chat[2].extra[C.SNAP_KEY].state).vetoes.length, 1);
}
const t = C.buildTranscript([{ name: 'Ashley', mes: 'Hi <details><summary>Plot Momentum</summary>x</details>' }, { is_user: true, name: 'Alec', mes: 'yo' }], 1, 30);
assert.ok(!t.includes('Plot Momentum') && t.includes('[#1] PLAYER (Alec)'));
const pay = C.buildUserPayload({ card: { charName: 'Ashley', userName: 'Alec', description: 'd' }, state: st, isFirst: false, transcript: t, lastReplyIndex: 0, userIndex: 1, choices: { sel: ['B'], neg: { A: 'no' }, custom: 'she leaves' }, rejected: { reason: 'sofa', text: 'bad' }, mode: 'scene' });
for (const k of ['CHOSEN B: Admit', 'DENIED A: Dance', 'reason: no', 'CUSTOM PATH', '<rejected_reply>', '"now": "Sat, 01 Nov 2025']) assert.ok(pay.includes(k), k);
// preset -> system text respects toggles and skips markers
import { readFileSync } from 'node:fs';
const preset = JSON.parse(readFileSync(process.env.REQUIEM_ORCH_PRESET || '../../../requiem/Requiem Orchestrator.json', 'utf8'));
const sys = C.presetSystemText(preset);
assert.ok(sys.includes('<orchestrator>') && sys.includes('<output_format>') && sys.includes('Speed: Steady') && !sys.includes('Slow Burn.') );

// what the player character said out loud is kept as "stance" facts, counted when repeated, and shown to both models
{
  let s2 = C.emptyState();
  s2 = C.applyOutput(s2, { changes: [{ op: 'add_fact', kind: 'stance', text: 'Will not date a woman who shows her body to a crowd', known_by: ['Ashley'] }] }, 3).state;
  const id = s2.facts[0].id;
  s2 = C.applyOutput(s2, { changes: [{ op: 'said_again', id }, { op: 'said_again', id }] }, 5).state;
  assert.equal(s2.facts[0].times, 2);
  const p2 = C.buildUserPayload({ card: { charName: 'Ashley', userName: 'Alec', description: 'd' }, state: s2, isFirst: false, transcript: 't', lastReplyIndex: 0, userIndex: 1, mode: 'scene' });
  assert.ok(p2.includes('<said_by_player_character>') && p2.includes('(said 2 times)') && p2.indexOf('<transcript>') < p2.indexOf('<state') && p2.indexOf('<state') < p2.indexOf('<said_by_player_character>'));
  assert.ok(C.buildBriefing(s2, { mode: 'scene', briefing: 'x' }).includes('ALREADY SAID OUT LOUD BY THE PLAYER CHARACTER'));
}
console.log('core tests ok; system prompt chars:', sys.length);
// vetoes carry a scope; the model drops a scene veto when the story leaves that situation
{
  const a = C.applyOutput(C.emptyState(), { scene: { location: 'Party - corner' }, changes: [{ op: 'add_veto', text: 'no coat the scene has not shown' }, { op: 'add_veto', text: 'no third-party interruptions', scope: 'story' }] }, 1).state;
  assert.deepEqual(a.vetoes.map((v) => [v.scope, v.where]), [['scene', 'Party - corner'], ['story', undefined]]);
  const b = C.applyOutput(a, { scene: { location: 'Street' }, changes: [{ op: 'remove_veto', text: 'No coat the scene has not shown' }] }, 2).state;
  assert.deepEqual(b.vetoes.map((v) => v.text), ['no third-party interruptions']);
}

// a preset with an engine form gets pointed at it; one without keeps the free instruction
{
    const core = await import('../core.js');
    const p = 'x ' + core.REASONING_FREE;
    if (core.withReasoningForm(p, 'no form here') !== p) throw new Error('free instruction changed without a form');
    const f = core.withReasoningForm(p, 'a <reasoning_form> b');
    if (f.includes(core.REASONING_FREE) || !f.includes('<reasoning_form>')) throw new Error('form instruction missing');
    console.log('reasoning form switch ok');
}

// the manifest is what SillyTavern loads the extension by: it must parse and name files that exist
{
    const fs = await import('node:fs');
    const m = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    for (const k of ['display_name', 'js', 'version']) if (!m[k]) throw new Error('manifest.json: missing ' + k);
    for (const k of ['js', 'css']) if (m[k] && !fs.existsSync(new URL('../' + m[k], import.meta.url))) throw new Error('manifest.json: file not found: ' + m[k]);
    if (!/^\d+\.\d+\.\d+$/.test(m.version)) throw new Error('manifest.json: bad version');
    assert.equal(C.VERSION, m.version, 'core.js VERSION must equal manifest.json version');
    console.log('manifest ok', m.version);
}

// 0.7.0: a scene veto leaves with the place; a reworded place is the same place
{
    assert.equal(C.leftPlace('Alpha house - hallway past the stairs', 'Alpha house - hallway past the stairs, corridor mouth'), false);
    assert.equal(C.leftPlace('Alpha house - hallway past the stairs, corridor mouth', 'Alpha house - front porch'), true);
    let st = C.emptyState(); st.scene.location = 'Alpha house - hallway past the stairs';
    st = C.applyOutput(st, { scene: { location: 'Alpha house - hallway past the stairs' }, changes: [{ op: 'add_veto', text: 'no easy win', scope: 'scene' }, { op: 'add_veto', text: 'never X', scope: 'story' }] }, 1, { playerRules: true }).state;
    assert.equal(st.vetoes.length, 2);
    st = C.applyOutput(st, { scene: { location: 'Alpha house - hallway past the stairs, corridor mouth' }, changes: [] }, 2, { playerRules: false }).state;
    assert.equal(st.vetoes.length, 2);
    st = C.applyOutput(st, { scene: { location: 'Alpha house - grey car, dark parking row' }, changes: [] }, 3, { playerRules: false }).state;
    assert.deepEqual(st.vetoes.map((v) => v.text), ['never X']);
    console.log('ok scene veto leaves with the place');
}

// 0.8.1: colours go out in the order of the player's list, per gender, never to the player, and stay
{
    let st = C.emptyState();
    C.assignColors(st, [{ name: 'Ashley', gender: 'female' }, { name: 'Brad', gender: 'm' }, { name: 'Alec', gender: 'm' }, { name: 'Fog', gender: '' }], { skip: ['Alec'] });
    assert.equal(st.colors.Ashley, C.COLORS.f[0]); assert.equal(st.colors.Brad, C.COLORS.m[0]);
    assert.ok(!('Alec' in st.colors) && !('Fog' in st.colors));
    C.assignColors(st, [{ name: 'ashley', gender: 'f' }, { name: 'Maddie', gender: 'f' }]);
    assert.ok(!('ashley' in st.colors)); assert.equal(st.colors.Maddie, C.COLORS.f[1], 'the second woman gets colour 2');
    const own = C.assignColors(C.emptyState(), [{ name: 'A', gender: 'f' }, { name: 'B', gender: 'f' }], { colors: { f: ['#112233', 'oops'] } });
    assert.equal(own.colors.A, '#112233'); assert.equal(own.colors.B, C.COLORS.f[1], 'a broken slot falls back to the default');
    const b = C.buildBriefing(st, { briefing: 'x' });
    assert.ok(b.includes('DIALOGUE COLORS') && b.includes('- Ashley: ' + C.COLORS.f[0]));
    for (const h of [...C.COLORS.f, ...C.COLORS.m]) assert.ok(!['#56B4E9', '#B0BEC5', '#F0E442', '#E69F00'].includes(h));
    assert.ok(!('colors' in C.stateForModel(st)));
    console.log('ok colours');
}
// 0.8.2: a change of the list reaches the characters that hold a slot; a colour picked for one character stays
{
    const st = C.assignColors(C.emptyState(), [{ name: 'Ashley', gender: 'f' }, { name: 'Maddie', gender: 'f' }]);
    assert.deepEqual(st.colorSlots, { Ashley: 'f0', Maddie: 'f1' });
    delete st.colorSlots.Maddie; st.colors.Maddie = '#123456';
    const ch = C.syncColors(st, { f: ['#A78FFF'] });
    assert.deepEqual(ch, [{ name: 'Ashley', from: C.COLORS.f[0], to: '#A78FFF' }]);
    assert.equal(st.colors.Maddie, '#123456');
    C.assignColors(st, [{ name: 'Kayla', gender: 'f' }], { colors: { f: ['#A78FFF'] } });
    assert.equal(st.colorSlots.Kayla, 'f1', 'slot f0 is held, f1 is free again');
    assert.ok(!('colorSlots' in C.stateForModel(st)));
    console.log('ok colour slots');
}
// 0.8.1: set_goal written as {"op":"set_goal","story":"..."} still lands
{
    const st = C.applyOutput(C.emptyState(), { changes: [{ op: 'set_goal', story: 'S' }, { op: 'set_goal', stage: 'T' }, { op: 'set_goal', field: 'next', value: 'N' }] }, 1).state;
    assert.deepEqual([st.goals.story, st.goals.stage, st.goals.next], ['S', 'T', 'N']);
    console.log('ok set_goal shapes');
}
// 0.8.0: a denied path holds for one reply; "never" makes it a story veto
{
    let st = C.emptyState();
    st.plot.paths = [{ id: 'A', title: 'Dance', text: 'she pulls him to dance', verdict: '' }, { id: 'B', title: 'Kiss', text: 'she kisses him', verdict: '' }];
    let s1 = C.applyChoices(st, { sel: [], neg: { A: 'not now', B: '' }, never: { B: true }, custom: '' });
    assert.equal(s1.plot.denied.length, 1); assert.ok(s1.plot.denied[0].text.startsWith('Dance'));
    assert.deepEqual(s1.vetoes.map((v) => v.scope), ['story']);
    const b = C.buildBriefing(s1, { briefing: 'x' });
    assert.ok(b.includes('NOT IN THIS REPLY') && b.includes('NEVER IN THIS REPLY'));
    const s2 = C.applyChoices(s1, null);
    assert.equal(s2.plot.denied.length, 0, 'next turn the denied path is free again'); assert.equal(s2.vetoes.length, 1);
    console.log('ok denied is one reply');
}
{
    const st = C.applyOutput(C.emptyState(), { scene: { location: 'Hall' }, cast: [{ name: 'Ashley', gender: 'f' }, { name: 'Alec', gender: 'm' }], player: 'Alec', changes: [] }, 1).state;
    assert.ok(C.COLORS.f.includes(st.colors.Ashley) && !('Alec' in st.colors), 'the cast of the answer gets its colours, the player none');
    console.log('ok cast -> colours');
}

{
    // the player sets the story date by hand: it reaches the dateless snapshots and the clock then advances
    const a = C.emptyState(); const b = C.emptyState();
    const chat = [{ extra: { [C.SNAP_KEY]: { state: a } } }, { extra: { [C.SNAP_KEY]: { state: b } } }];
    assert.equal(C.setStoryDate(chat, b, 'tomorrow'), false, 'free text is not a date');
    assert.equal(C.setStoryDate(chat, b, '2024-11-03 07:47'), true);
    assert.equal(a.time, '2024-11-03T07:47'); assert.equal(b.startDate, '2024-11-03T07:47');
    assert.ok(C.timeLabel(b).startsWith('Sun, 03 Nov 2024, 7:47 AM'), C.timeLabel(b));
    const next = C.applyOutput(b, { time: { advance_minutes: 5 }, changes: [] }, 2).state;
    assert.equal(next.time, '2024-11-03T07:52');
    console.log('ok story date set by hand');
}

// the transcript window moves in steps, so the start of the prompt stays put for several turns (prompt cache)
{
  const chat = Array.from({ length: 47 }, (_, i) => ({ mes: 'm' + i, is_user: i % 2 === 1, name: i % 2 ? 'Alec' : 'Ashley' }));
  const first = (t) => Number(t.match(/^\[#(\d+)\]/)[1]);
  const a = first(C.buildTranscript(chat, 40, 30, -1, 10)), b = first(C.buildTranscript(chat, 42, 30, -1, 10)), c2 = first(C.buildTranscript(chat, 46, 30, -1, 10));
  assert.equal(a, b); assert.equal(b, c2);
  assert.ok(first(C.buildTranscript(chat, 20, 30, -1, 10)) === 0);
  assert.equal(first(C.buildTranscript(chat, 46, 30)), 17);   // no step: exactly 30
  const n = C.buildTranscript(chat, 46, 30, -1, 10).split('\n\n').length; assert.ok(n >= 30 && n < 40);
}

// a title left empty by the model never swallows the lines the code adds after the briefing
{
  assert.equal(C.dropEmptyTitles('STORY\nx\n\nCONTINUITY\nShe is dressed.\n\nALREADY TRIED'), 'STORY\nx\n\nCONTINUITY\nShe is dressed.');
  assert.equal(C.dropEmptyTitles('DO NOT\n\nNPCS\nA: b'), 'NPCS\nA: b');
  assert.equal(C.dropEmptyTitles('PLAYER TURN\nAlec sits.\nOK then'), 'PLAYER TURN\nAlec sits.\nOK then');
  const st = C.emptyState(); st.colors = { Cassie: '#AD94FF' };
  const b = C.buildBriefing(st, { mode: 'scene', briefing: 'DIRECTION\nShe answers.\n\nALREADY TRIED' });
  assert.ok(!b.includes('ALREADY TRIED') && b.includes('DIALOGUE COLORS'));
}

// a chat with no date yet: the task asks for time.set, and stops asking once the date exists
{
  const base = { card: { charName: 'A', userName: 'B' }, transcript: 'x', lastReplyIndex: 0, userIndex: 1 };
  const s0 = C.emptyState();
  assert.ok(C.buildUserPayload({ ...base, state: s0, isFirst: true }).includes('The story has no date yet'));
  const s1 = C.emptyState(); s1.time = '2026-09-26T20:30';
  assert.ok(!C.buildUserPayload({ ...base, state: s1 }).includes('The story has no date yet'));
}

// 1.3.0: the header bar. Weather and the card's own items live in the state, the code writes the line
{
  let s = C.emptyState(); s.time = '2026-09-26T20:32'; s.scene.location = 'Suite 4B - Coffee Table';
  s = C.applyOutput(s, { header: { weather: '🌙 Clear, 18°C', items: [{ label: 'Cassie', value: 'Cozy 🍪' }] } }, 1).state;
  assert.equal(C.headerText(s), '🕰️ 8:32 PM | 🗓️ Sat, 26 Sep 2026 | 📍 Suite 4B - Coffee Table | 🌙 Clear, 18°C | Cassie: Cozy 🍪');
  // same label: the value changes, nothing is added; nothing sent: nothing changes
  s = C.applyOutput(s, { header: { items: [{ label: 'cassie', value: 'Flustered 😳' }] } }, 2).state;
  assert.deepEqual(s.header.items, [{ label: 'Cassie', value: 'Flustered 😳' }]);
  assert.equal(C.applyOutput(s, {}, 3).state.header.weather, '🌙 Clear, 18°C');
  const b = C.buildBriefing(s, { mode: 'scene', briefing: 'DIRECTION\nx' });
  assert.ok(b.includes('WEATHER: 🌙 Clear, 18°C') && b.includes('STATUS (true right now in the scene): Cassie: Flustered 😳'));
  // a snapshot saved before 1.3.0 has no header: nothing breaks
  const old = C.emptyState(); delete old.header; old.time = '2026-09-26T20:32';
  assert.equal(C.headerText(old), '🕰️ 8:32 PM | 🗓️ Sat, 26 Sep 2026');
  assert.ok(C.applyOutput(old, { header: { weather: 'Rain' } }, 1).state.header.weather === 'Rain');
  // a header line the storyteller wrote anyway is taken off; ordinary text is not touched
  assert.equal(C.stripWrittenHeader('### [ 🕰️ 8:32 PM | 🗓️ Sat | 📍 X ]\n\nCassie grins.'), 'Cassie grins.');
  assert.equal(C.stripWrittenHeader('Cassie grins. [a | b]\nmore'), 'Cassie grins. [a | b]\nmore');
  // the task mentions the header only when the bar is on
  const base = { card: { charName: 'A', userName: 'B', postHistory: '{{original}} Add "Udder: state" as the last item.' }, transcript: 'x', lastReplyIndex: 0, userIndex: 1, state: s };
  assert.ok(C.buildUserPayload({ ...base, headerBar: true }).includes('"header":{"weather"'));
  assert.ok(!C.buildUserPayload({ ...base }).includes('"header":{"weather"'));
  assert.ok(C.buildUserPayload({ ...base }).includes("Card's own instructions to the narrator: Add \"Udder: state\""));
  assert.ok(C.buildUserPayload({ ...base, mode: 'after', headerBar: true }).includes('"header":{"weather"'));
}
