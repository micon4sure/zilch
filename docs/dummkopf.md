# Learned Dummkopf Discord player

Dummkopf consumes the host's authoritative public WebSocket snapshots, scores their legal commands with the exact shared training encoder and neural network on CPU, and delivers the selected command through its own Discord identity. It opens and maintains both connections in live mode but stays passive until the configured owner requests participation in the current game.

## Configuration and startup

Use Bun and the repository dependencies. `training/engine.mjs` and `training/network.mjs` must be present beside `src/`; the adapter imports these shared modules. No GPU runtime is required for inference. Copy `.env.example` to a private ignored `.env`, or inject environment variables with your existing service setup. Bun loads `.env` at startup. The example contains placeholders only.

| Variable | Meaning |
| --- | --- |
| `DUMMKOPF_TOKEN` | Existing Discord token, required only for explicitly selected live mode |
| `DUMMKOPF_WS_URL` | Host's `/state` WebSocket address, supplied only through ENV |
| `DUMMKOPF_BOT_ID` | Expected identity; a logged-in mismatch remains passive |
| `DUMMKOPF_GUILD_ID`, `DUMMKOPF_CHANNEL_ID`, `DUMMKOPF_OWNER_ID` | Guild, channel and owner allowed to activate this instance |
| `DUMMKOPF_CHECKPOINT` | Explicit full trained allrounder checkpoint path |
| `DUMMKOPF_CHECKPOINT_500`, `_1000`, `_3000`, `_10000` | Optional full trained specialist checkpoint paths |
| `DUMMKOPF_ALLOW_FALLBACK=true` | Explicitly permit the configured allrounder when a configured specialist cannot load or lacks the target |
| `DUMMKOPF_PROFILE_MANIFEST` | Optional versioned model manifest or training coordinator `profiles.json`; defaults to repository `models/manifest.json` when no explicit checkpoint routes are set |
| `DUMMKOPF_PROFILE` | Optional manifest profile ID; `allrounder` pins the protected reference; omitting it routes by target |
| `DUMMKOPF_INSTANCES` | Comma-separated instance names; defaults to `dummkopf` |

Identity, guild, channel, owner, endpoint and token have no source-code default: set them in the private `.env` or the environment. The host uses the opt-in `ZILCH_STATE_WS_PORT` setting described in [the WS protocol](state-websocket.md). Its loopback binding can be reached through an existing private SSH tunnel when the player runs elsewhere.

```sh
# Development default: real local WS, fake owner input on stdin, no Discord login or send.
bun run dummkopf
# Type !bot, !bot all, or !bot stop into stdin to inspect development decisions.

# Offline CPU inference from an exported public snapshot; no sockets or Discord login.
bun run dummkopf --state snapshot.json

# Functional live entry point for a separately coordinated deployment.
bun run dummkopf --live
```

`--live` is explicit. Dry-run validates and reports planned joins/moves without sending them, so the game does not advance from these reports. Neither tokens nor WS addresses appear in adapter logs. Errors from Discord/WS are reported with generic event names rather than credential-bearing request details.

Full checkpoints are accepted only for supported schema 2/3, matching feature/engine versions, compatible architecture, positive completed games and positive learned policy updates. The current runtime uses `zilch-local-upgrade-final-bank-v3`. Its one explicit compatibility path accepts unchanged v2 weights with engine SHA256 `c39a152c2bcd23c4a6ecac02c06a41666ce5a06b2d9e761ef46508fd05f976c7` and encoder version2, then scores only the current authoritative legal actions. This is a new legal mask over frozen weights, not retraining; decision telemetry distinguishes training rules, runtime rules and this compatibility path. Other rule/engine combinations remain rejected. A requested target must be among the checkpoint's actual training targets; per-target training counts, when present, must be positive. Configured specialist capacities are 930 parameters for 500, 1858 for 1000/3000 and 12034 for 10000. Missing or incompatible models stop inference; no random model is constructed. The separate trained mixed allrounder remains an explicit route/fallback. Use immutable full-state checkpoint files rather than `champion.json` pointers. A manifest route picks the latest full checkpoint in the named profile directory on its first use. Loaded weights stay pinned for the process lifetime; restart to adopt newer checkpoints.

The repository includes deliberately selected [inference-only weights](../models/README.md), schema1 `zilch-neural-inference`, without optimizer/RNG state. Their versioned manifest verifies artifact sizes/hashes and routes the same target profiles. An ordinary clone uses these weights by default and does not need the original training run or source checkpoint paths. Compact provenance still requires positive recorded training games/updates, the exact architecture and matching rule/feature/engine identifiers. Tiny is the final stopped-training export at 2,458,016 games and 307,252 updates; medium, large and allrounder remain frozen selected exports. Set `DUMMKOPF_PROFILE=allrounder` to compare the protected reference. Additional instances can use these bundled defaults or explicitly select their own profile/checkpoint.

## Discord commands

The existing host command `!z` creates the standard game; `!turbo`, `!rapid` or `!custom <target>` select other targets. The owner then sends:

| Command | Result |
| --- | --- |
| `!bot` or `!bot dummkopf` | Activate the default identity in the current game |
| `!bot challenger` | Activate only the named configured instance |
| `!bot all` | Activate all configured distinct identities |
| `!bot stop` / `!bot off` | Deactivate the default identity |
| `!bot challenger stop` / `!bot all off` | Deactivate the selected identity/all identities |

In a lobby, activation sends the verified `!join` command once for that identity. The host still controls when play starts using `!goes`. An already seated bot may be activated during a game; a new identity waits for a lobby because the host's join command accepts lobby joins. Connecting alone never joins or plays. Bot-authored activation, other owners, other guilds/channels and replayed activation messages are ignored. Game end, reset/new game, elimination and opt-out clear activation. A connection interruption preserves activation for that game, then resyncs and rechecks its current turn before acting.

## Multiple bots and an existing Dummkopf process

Set `DUMMKOPF_INSTANCES=dummkopf,challenger`. The second instance uses `DUMMKOPF_CHALLENGER_TOKEN`, `_BOT_ID`, `_CHECKPOINT` and optionally `_CHECKPOINT_<target>`, `_WS_URL`, `_GUILD_ID`, `_CHANNEL_ID`, `_OWNER_ID`. Scope and WS address can inherit the default instance settings; token, identity and model selection must be explicit for each additional instance. Duplicate identity or token configuration is rejected. One connection pair is created per configured identity. `!bot all` joins each once, then the host's authoritative turn order determines which bot acts, so their commands and game results are visible in Discord.

The existing Dummkopf DM/Qbix process must be coordinated before deploying a standalone player with the same identity. `attachDummkopfToDiscord(existingClient, instance, report)` in `src/DummkopfDiscord.ts` adds the Zilch bridge to an existing ready Discord.js client, without logging in or creating another Discord client. This is the integration point for sharing the existing process and keeping its DM handlers. That client needs guild, guild-message and message-content intents. The returned `stop()` removes only this bridge and closes its WS; it does not destroy the shared client. The standalone entry point owns and destroys only clients it creates. The legacy heuristic `Bot_Player` must not run alongside the learned bridge for the same identity.

This implementation was tested with fake Discord clients and temporary local sockets. No live Discord client was launched, token read/reset, live message sent or production service deployed for these checks.

The persistent server entry point `dummkopf-server.ts` can use an existing server-local credential selected by `DUMMKOPF_TOKEN_FILE`. The installed Docker service mounts that private file read-only, keeps only its path in ENV, and uses guild-only Discord intents alongside the existing cloud DM service.

## Decision delivery and verification

The player sends only the ordinary canonical Discord command, for example `one roll`, `ones bank`, `upgrade two` or `!join`. There is no spoiler, metadata stamp, request ID, or separate intent registration. The host applies the same turn, channel allowlist and game input rules as for ordinary players. In the final round it rejects a bank that is certain to lose against the ender or already completed final turns. A tie with the ender loses; other equal-score ties retain the existing seat-order winner. Players still to act can lose points or be eliminated, so their current scores alone are not treated as fixed barriers. Rejection preserves selected dice and turn points, allowing continuation with `roll`, including hot dice. The legacy stamped command path remains supported for older clients but is not used by this player.

The host captures immutable public snapshots and publishes them in order only after the corresponding Discord game messages have been acknowledged by the Discord API. Initial connection, explicit sync and reconnect receive the last acknowledged snapshot. Failed sends leave that snapshot unchanged. A partial dice selection that sends no Discord game message remains internal until a subsequent acknowledged game response.

After receiving a distinct authoritative own-turn snapshot, the player waits about one second before choosing and sending one command. Activation also starts this delay. A newer revision cancels an unsent decision and recomputes it for the new state. The player rechecks its scope, turn, connection and revision after asynchronous channel lookup. It keeps one pending or in-flight delivery and waits for a distinct newer server revision before another command. Duplicate snapshots and reconnecting to an already attempted revision do not repeat that move; ambiguous delivery failures are not retried for the same revision.

WS reconnects use bounded backoff, heartbeat checks and a fresh snapshot; Discord.js maintains its gateway connection and bridge readiness follows shard disconnect/resume events.

```sh
bun run test:state
bun run test:dummkopf
bun x tsc --noEmit --incremental false
bun build --target=bun dummkopf.ts --outfile /tmp/zilch-dummkopf-check.js
```

Tests compare the exact encoder/action vectors and deterministic selection against the shared training runtime over all 923 dice multisets for tiny/medium/large networks, exercise legacy schema2 and reject incompatible/untrained checkpoints. Fake Discord/WS tests cover simultaneous two-identity joins and complete self-play, owner/scope filtering, passive startup, opt-out, end/reset, reconnect/resync, plain command contents, the actual one-second delay, stale pending cancellation, duplicate delivery prevention, delayed/rejected Discord acknowledgements, ordered join/end publication and reconnect to the last acknowledged state. Legacy stamped arrival guards retain their regression coverage.
