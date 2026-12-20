# Requiem Orchestrator (beta)

Extensão do SillyTavern que divide o turno em duas IAs:

- **Orquestrador** (um modelo com reasoning, escolhido por Connection Profile): lê a cena, guarda fatos, goals, tentativas, diretivas e datas, decide o que os NPCs fazem e escreve um briefing.
- **Storyteller** (o modelo e o preset normais do chat): só escreve a prosa a partir do briefing.

O Plot Momentum sai do texto do chat e passa a morar no painel da extensão.

## Instalação

1. No SillyTavern: **Extensões > Install extension** e cole a URL deste repositório.
2. Importe os dois presets de Chat Completion: `Requiem Orchestrator.json` e `Requiem Storyteller.json`. Eles não ficam neste repositório.
3. Crie (ou use) um **Connection Profile** para o modelo do orquestrador, por exemplo DeepSeek V4 Pro, com reasoning ligado.
4. Em **Extensões > Requiem Orchestrator**: escolha o profile e confira se o preset é `Requiem Orchestrator`.
5. No chat, selecione o preset **Requiem Storyteller** com o seu modelo de prosa (por exemplo GLM), de preferência com reasoning desligado ou baixo.

## Uso

- **Ícone de bússola ao lado do enviar**: abre o painel do chat (Estado, Fatos, Plot, Tentativas, Diretivas, Briefing).
- **Aba Plot**: os paths são o plano para o próximo beat. Dá para escolher (mais de um), negar (com motivo) e escrever um path custom. Salva sozinho e vale quando você manda a próxima mensagem.
- **Varinha**: invalidar a última resposta (com motivo), refazer o briefing, pular o orquestrador neste turno.
- O orquestrador só roda quando você manda uma mensagem. No swipe o briefing é reaproveitado.
- O estado fica salvo dentro de cada mensagem. Apagar mensagens volta o estado para o daquele ponto, sem lixo.

## Limites da beta

- Não funciona em group chat (a extensão se desliga sozinha neles).
- O orquestrador lê o card, a persona, o lorebook ativado pelas últimas mensagens, o estado e as últimas mensagens.
- O preset Storyteller não tem os model patches (eles falavam do reasoning form e do Plot block).
- Para ligar ou desligar módulos do orquestrador (pacing, bias, NPC), selecione o preset `Requiem Orchestrator`, mude os toggles, salve e volte para o Storyteller.

## Desenvolvimento

`core.js` não depende do SillyTavern. Testes: `cd test && npm i && node core.test.mjs && node ext.test.mjs`.
Os testes leem o preset do orquestrador do caminho em `REQUIEM_ORCH_PRESET`, ou de `../../../requiem/Requiem Orchestrator.json`.
