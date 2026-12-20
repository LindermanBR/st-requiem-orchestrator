# Requiem Orchestrator

SillyTavern extension that splits each turn between two AIs:

- **Orchestrator** (a reasoning model, picked by Connection Profile): reads the scene, keeps facts, goals, tried approaches, directives and dates, decides what the NPCs do and writes a briefing.
- **Storyteller** (the normal chat model and preset): only writes the prose from the briefing.

Plot Momentum leaves the chat text and lives in the extension panel.

## Install

1. In SillyTavern: **Extensions > Install extension** and paste this repository's URL.
2. Import the two Chat Completion presets: `Requiem Orchestrator.json` and `Requiem Storyteller.json`. They are not kept in this repository.
3. Create a Connection Profile for the orchestrator model.
4. In **Extensions > Requiem Orchestrator**: pick the profile and check that the preset is `Requiem Orchestrator`.
5. In the chat, select the **Requiem Storyteller** preset with your prose model (GLM, for example), preferably with reasoning off or low.

## Use

- **Compass icon next to send**: opens the chat panel (State, Facts, Plot, Tried, Directives, Briefing, Log).
- **Plot tab**: the paths are the plan for the next beat. You can choose (more than one), deny (with a reason) and write a custom path. It saves automatically and applies when you send your next message.
- **Wand menu**: invalidate the last reply (with a reason), redo the briefing, skip the orchestrator this turn.
- The orchestrator only runs when you send a message. On swipe the briefing is reused.
- A reply rejected with an `((OOC))` note is voided together with the note: the storyteller no longer sees them and the scene goes back to the last accepted reply.
- Vetoes are either "this scene only" (dropped when the story leaves that situation) or "always".

## Limits

- Does not work in group chats (the extension turns itself off there).
- The orchestrator reads the card, the persona, the lorebook entries activated by the latest messages, the state and the latest messages.
- The Storyteller preset has no model patches (they were about the reasoning form and the Plot block).
- To turn orchestrator modules on or off (pacing, bias, NPC), select the `Requiem Orchestrator` preset, change the toggles, save and go back to the Storyteller.

## Development

`core.js` does not depend on SillyTavern. Tests: `cd test && npm i && node core.test.mjs && node ext.test.mjs`.
