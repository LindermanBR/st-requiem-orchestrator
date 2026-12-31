# Requiem Orchestrator

SillyTavern extension that splits each turn between two models:

- **Orchestrator** (a reasoning model, picked by Connection Profile): reads the scene, keeps the state (facts, goals, tried approaches, directives, vetoes, story date), decides what the NPCs do and writes a briefing.
- **Storyteller** (your normal chat model and preset): writes the prose from the briefing.

The plan for the next beat (the paths) lives in the extension panel, not in the chat text.

## Install

1. In SillyTavern: **Extensions > Install extension** and paste this repository's URL.
2. Create a Connection Profile for the orchestrator model.
3. In **Extensions > Requiem Orchestrator**: pick that profile and the Chat Completion preset the orchestrator uses.
4. In the chat, keep your own model and preset for the storyteller.

The extension holds no roleplay rules. How a move is decided belongs to the orchestrator preset; the extension only sends the data, reads the answer and keeps the state. Any preset works as long as its answer is the JSON object below. With no preset found, a minimal built-in instruction is used.

## Use

- **Compass icon next to send**: opens the panel of the chat.
  - **State**: story date (set it by hand with *Set the date*), place, who is present, positions, goals, relationship, timeline, dialogue colors. Every line can be edited.
  - **Facts**: what was recorded. Editing a fact locks it.
  - **Plot**: the paths for the next beat. Choose one or more, set one aside (*Not now*, for the next reply only, or *Never*), or write your own. It applies when you send your next message. *Redo the paths* asks for a new list without touching the reply.
  - **Tried**: approaches the player refused, and what is working.
  - **Directives**: directives and vetoes. Each one can be switched off (*Active / Inactive*) or deleted.
  - **Briefing**: what the storyteller received this turn, the reasoning, and *Redo the briefing*.
  - **Log**: the call in flight, live; the last calls; *Download the full chat log* (every turn in one text file).
- **Wand menu**: invalidate the last reply (with a reason), redo the briefing, skip the orchestrator for one turn.
- The orchestrator runs when you send a message. A swipe reuses the briefing and does not call it again.
- **Second call (beta):** by default a second call runs in the background after the reply is written. It reads the reply, records where it left the scene and what it established, and makes the paths for the next beat from there. The first call then only decides the move and writes the briefing. In the settings you can give the second call its own model, limit how many messages it reads, go back to one call, or make paths only on request. A swipe runs the second call again for the new reply; a reply you reject leaves nothing of it in the state.
- A reply rejected with an `((OOC))` note is voided together with the note: the storyteller no longer receives them and the scene goes back to the last accepted reply.
- Directives and vetoes are only added on a turn where the player gave one: an `((OOC))` note, an invalidated reply or a path decision.
- Dialogue colors are handed out by the extension, one per character for the whole chat. The lists are in the settings.
- Header bar (1.3.0, on by default): the extension draws time, date, place, weather and the card's own items (a mood, a meter) under the name on each reply. The orchestrator keeps weather and items in the state; the storyteller writes no header. Turn the header module of your storyteller preset off, or turn the bar off in the settings.

## The answer the orchestrator preset must return

One JSON object. Only `briefing` is required; everything else is optional.

```json
{
  "mode": "scene",
  "evaluation": { "last_reply": "accepted|rejected|none", "reason": "" },
  "time": { "set": "YYYY-MM-DDTHH:MM", "advance_minutes": 0 },
  "scene": { "location": "", "present": [], "physics": "" },
  "cast": [{ "name": "", "gender": "f|m" }],
  "changes": [],
  "plot": {
    "blocking": "", "if_true": "", "approach": "", "move": "",
    "next_paths": [{ "id": "A", "title": "", "text": "", "verdict": "" }],
    "suggested": ["A"], "reason": ""
  },
  "briefing": ""
}
```

- `time`: the extension owns the calendar. `set` gives the first date; after that the model only says how many minutes passed.
- `changes`: a list of operations, each `{"op": ...}`: `add_fact`, `update_fact`, `remove_fact`, `add_known_by`, `said_again`, `add_tried`, `set_working`, `add_directive`, `remove_directive`, `add_veto` (`scope`: `scene` or `story`), `remove_veto`, `set_goal`, `set_npc_goal`, `set_relationship`, `add_timeline`.
- `{"mode": "ooc_reply", "ooc_reply": "..."}` answers the player out of character and writes no scene.
- For *Redo the paths* the extension asks for `{"plot": {"next_paths": [...], "suggested": [...], "reason": ""}}` only.
- The extension adds to the briefing what must never be lost: date and time, place, who is present, positions, what the player character already said out loud, directives, vetoes and dialogue colors.

## Limits

- Group chats are not supported: the extension does nothing there.
- Token counts shown in the panel are estimated from text length. SillyTavern does not return the provider's numbers for this call.

## Development

`core.js` does not depend on SillyTavern. Tests: `cd test && npm i && node core.test.mjs && node ext.test.mjs` (set `REQUIEM_ORCH_PRESET` to the path of an orchestrator preset file).
