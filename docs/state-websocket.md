# Public game state over WebSocket

The Discord host can publish its authoritative, player-visible game state to a local consumer such as Dummkopf. State comes from the existing `Game`, `Turn` and `Token` objects. Legal commands are enumerated using the real token validators and mutations on copies of the current turn; this backend adds no game engine or dice generator.

## Enable locally

The endpoint is opt-in. The existing bot startup opens it when `ZILCH_STATE_WS_PORT` is set:

```sh
ZILCH_STATE_WS_PORT=8766 bun run zilch
```

It binds exclusively to `127.0.0.1` and serves `ws://127.0.0.1:8766/state`. The same option works with `bot_host.ts`. Ordinary startup keeps the endpoint disabled. Development tests start ephemeral loopback servers with a mocked Discord client; they never launch a live bot.

An explicit `ZILCH_STATE_WS_HOST=0.0.0.0` setting supports Docker forwarding; use it only inside a container whose host port is published to loopback, after confirming the network change. Omitting this setting preserves loopback-only binding. No container/all-interface listener was started during development checks.

The transport streams state and retains read-only validation for legacy clients. The [learned Dummkopf adapter](dummkopf.md) sends ordinary plain Discord commands through its own identity, with a one-second reply delay and one move per distinct server revision.

## State messages

Every connection, reconnection and sync receives the last Discord-acknowledged snapshot. The host captures each changed state immediately but publishes it only after the corresponding Discord game send Promise resolves successfully. Publication is serialized, preserving join, game-end and new-game order even when HTTP responses arrive out of order. A rejected send leaves the previous published snapshot in place. Snapshots are immutable, so a delayed acknowledgement cannot expose a later mutation. `Game_Event.STATE` runs after input, turn transitions and joins; upgrade updates include the consumed upgrade flag. Timeout elimination, reset and game completion also produce updates. Repeated notifications with identical visible state preserve the revision and produce no duplicate update.

```json
{
  "type": "state",
  "version": 1,
  "rulesVersion": "zilch-local-upgrade-final-bank-v3",
  "gameId": "opaque-game-id",
  "channelId": "discord-channel-id",
  "revision": 8,
  "phase": "playing",
  "currentPlayer": { "id": "player-id", "seat": 0 },
  "players": [
    { "id": "player-id", "name": "Dummkopf", "seat": 0, "bot": true,
      "score": 1200, "zilches": 0, "eliminated": false }
  ],
  "dice": [1, 1, 5, 2, 3, 4],
  "diceCount": 6,
  "takenDice": [],
  "turnPoints": 400,
  "target": 3000,
  "upgrades": { "enabled": true, "unused": true, "legalFaces": [1] },
  "finalRound": { "active": false, "enderId": null },
  "legalActions": [
    { "id": "bank", "command": "bank", "kind": "bank", "points": 0,
      "resultingTurnPoints": 400, "selectedDice": [], "remainingDice": [1, 1, 5, 2, 3, 4], "free": false }
  ],
  "result": null
}
```

The example abbreviates the players and legal actions. Real snapshots include all players and all distinct legal scoring outcomes. `id` is the canonical existing game command. Aliases and interchangeable token ordering share an outcome. Partial token selections are supported: `takenDice` and `turnPoints` reflect the source turn, and bare `roll` is available after dice have already been selected. A selection without a Discord response remains internal until the next acknowledged game response; revisions can therefore skip unpublished partial states.

Phases are `idle`, `lobby`, `playing`, `final-round` and `ended`. A new game receives a new opaque `gameId` and begins at revision 1. Revisions rise with visible state changes. The initial idle state has null IDs and revision 0. Terminal state retains the final public scores and `result: {winnerId, reason}` until the next game; its legal actions are empty. The source's final-round tie handling remains authoritative.

Every snapshot identifies the active `rulesVersion`. Under `zilch-local-upgrade-final-bank-v3`, final-round bank actions that are certain to lose against already fixed scores are omitted, including losing ties with the ender. The authoritative input validator applies the same rule to humans, bots, aliases and `free bank`; selected points remain available to roll after rejection. Ordinary banks and the bank that starts the final round keep their existing rules.

The JSON includes current dice and publicly visible scores, flags and choices. RNG state, future dice, credentials, callbacks, timers, network models and private bot state are excluded.

Request the current snapshot explicitly with:

```json
{ "type": "sync", "version": 1 }
```

## Legacy decision validation

```json
{
  "type": "validate_action",
  "version": 1,
  "requestId": "decision-8",
  "gameId": "opaque-game-id",
  "channelId": "discord-channel-id",
  "revision": 8,
  "playerId": "player-id",
  "actionId": "bank"
}
```

The host checks the game, channel, exact revision, active phase, current player and membership in the current legal-action set. On success it returns:

```json
{
  "type": "action_validation", "version": 1, "requestId": "decision-8",
  "accepted": true, "code": "ok", "gameId": "opaque-game-id",
  "revision": 8, "command": "bank"
}
```

Rejected messages have `accepted: false` with a code such as `wrong_game`, `wrong_channel`, `stale_revision`, `game_not_active`, `wrong_player`, `illegal_action`, `invalid_request` or `unsupported_message`.

An identical successful request ID is idempotent while its game and revision remain current; a repeated reply adds `duplicate: true`. Reusing that ID for different contents yields `request_id_conflict`. Cached requests survive reconnects, expire after two minutes, are bounded to 1,000 entries and clear at a new game. A stale duplicate is rejected as stale.

Validation has no gameplay side effect and grants no Discord identity. The current Dummkopf player does not call this protocol or attach metadata. Older correlated clients may send a canonical command plus a `||zilch-action:v1:<base64url JSON request>||` stamp on the next line. At actual Discord arrival the host checks the real author/channel, current game/revision/player/legal command and duplicate consumption synchronously before invoking the source `Game.input`. No await occurs between this guard and mutation. Malformed or unsupported stamps are rejected rather than treated as ordinary human input. Applied duplicates return `duplicate_action`; changed duplicate payloads return `request_id_conflict`.

For joining, `validate_join` uses the same envelope with `actionId: "!join"`. It requires the current lobby and an identity not yet seated. Other players' joins may advance the lobby revision; an earlier positive nonfuture revision for that same game remains valid for this independent join. `validate_action` moves continue to require the exact current revision. The Discord host verifies each join stamp before calling its existing add-player path.

## Transport limits and checks

The loopback endpoint checks Host and rejects external browser Origins. Local HTTP Origins and clients without an Origin (such as a local CLI) are allowed. Incoming JSON text is limited to 16 KiB; binary frames are rejected. Connections are limited to 32, and readers buffering more than 1 MiB are closed. HTTP requests receive 404; the WebSocket exposes no configuration or filesystem access.

```sh
bun run test:state
bun x tsc --noEmit --incremental false
bun build --target=bun bots.ts --outfile /tmp/zilch-state-check.js
```

Tests cover real source legal commands over all 923 nonempty dice multisets, partial selections, consumed upgrades, final rounds/ties, timeout updates, channel binding, reset, validation guards, reconnect deduplication, protocol rejection and loopback transport. Host integration tests also delay and reject Discord sends, verify ordered publication, and reconnect while a newer snapshot is still waiting for its acknowledgement.
