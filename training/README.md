# Zilch offline neural training

CPU training and CPU inference are the defaults, following the measured comparison on this machine. The simulator, trainer and localhost dashboard are isolated from Discord: they do not load the bot or credentials or send messages. Live Discord gameplay stays stopped.

From this `training` directory, run `bun serve.mjs --out runs --run cpu-specialists-20261003 --port 8765` and open http://127.0.0.1:8765. The server binds to localhost. Start continuous runs until Pause or Stop; both finish the current game, save a checkpoint and stop learning. Resume latest continues the run; resuming an earlier checkpoint creates a branch. New starts also create separate directories. Ctrl+C shuts down the server and requests its child to save and stop.

The dashboard shows measured losses, evaluated win rates, confidence intervals, neural weight heatmaps, checkpoint controls and live intensity controls. The sampled-game inspection card was removed as requested. A weight picture does not establish playing strength.

## Commands

Run these commands from `training`:

```sh
# Continuous CPU training until SIGINT/SIGTERM.
bun cli.mjs train --backend cpu --continuous --intensity .5 --out runs/cpu-capacity-mixed-20261003 --seed 1337 --hidden-sizes 64,64 --targets 500,1000,3000,10000 --checkpoint-every 512 --eval-games 400 --keep-checkpoints 20

# Finite run: --games always means additional games.
bun cli.mjs train --backend cpu --out runs/demo --games 100 --checkpoint-every 25 --eval-games 40

# Resume preserves the saved backend.
bun cli.mjs train --continuous --out runs/demo --resume runs/demo/checkpoint-00000100.json

# Branch an earlier version without overwriting newer files.
bun cli.mjs train --out runs/early-branch --resume runs/demo/checkpoint-00000025.json --games 1000

# Final evaluation on separate seeds, with balanced seats and CPU inference.
bun cli.mjs evaluate --checkpoint runs/demo/checkpoint-00000100.json --games 1000 --seed 7819301
bun cli.mjs evaluate --checkpoint runs/demo/checkpoint-00000100.json --opponent runs/demo/checkpoint-00000025.json --games 1000 --seed 612389

# Legal command from a saved model; sends nothing to Discord.
bun cli.mjs infer --checkpoint runs/demo/checkpoint-00000100.json --state example-state.json --temperature 0 --epsilon 0

# Optional multiplayer; opponent state remains compressed.
bun cli.mjs train --backend cpu --out runs/three-player --players 3 --games 100 --seed 43
```

`bun cli.mjs --help` lists model width, batch size, learning rate, entropy, target, evaluation and checkpoint settings. More training does not guarantee monotonically stronger play. Inference exploration (`--epsilon` random legal actions or `--temperature` softer probabilities) can adjust play; measure its effect before using it.

The intensity slider applies a live work duty cycle from 5% through 100%. At 50%, the trainer alternates short work chunks with approximately equal rest time, including checkpoint evaluation and telemetry in its work budget. This limits this trainer's consumption relative to full speed; it does not reserve half of the whole multicore host. Pause/Stop interrupts rest within 50 ms and still saves at a game boundary. Intensity is saved in checkpoints and can also be set with `--intensity .5`.

## State, rules and learning

Policy: **36 → 64 → 64 → 1** tanh MLP scoring each legal action. Value: **18 → 64 → 64 → 1**, predicting terminal outcome. Default total: **12,034 parameters**. The earlier 36 → 32 → 1 / 18 → 32 → 1 models (1,858 parameters) still load with unchanged inference. New CPU runs sample targets **500, 1000, 3000, 10000** independently with equal 25% probability before each game, using the saved training RNG; per-target game counters are saved. `--hidden 32 --target 3000` selects the legacy architecture and single-target distribution. CPU learning uses JavaScript number arithmetic. Both/all current-policy seats learn; 25% of games put the historical champion in one seat. Terminal rewards are +1 win, -1 loss and 0 draw. Monte Carlo actor-critic gradients, entropy regularization and clipped Adam use batches of eight games.

The 18 state inputs encode six face counts, turn points, own banked score, strongest opponent's banked score, target, own/opponent zilch streaks, final round, ender flags, that opponent's eliminated flag, player count and unused upgrade flag. This implements the requested **own score + strongest opponent** choice. It loses other opponents' identity/order in multiplayer. Dice count derives exactly from face counts. Each action has 18 inputs describing remaining dice, gained/resulting points, bank/free flags and upgrade face. The policy only sees legal actions and cannot see a random upgrade result beforehand.

The simulator mirrors `src/Token.ts`, `src/Turn.ts` and `src/Game.ts`: scoring, minimum bank 300, hot dice, zilch penalties at 3/5, elimination at 6 and final rounds. **Upgrades are enabled**: select an existing face when the unused flag and a possible substitution could produce source `free`; reroll uniformly 1–6 including unchanged; preserve points and consume the flag. New turns/hot dice restore it. Source scoring precedence and unusual pair combinations are preserved. The existing greedy baseline never upgrades.

Transport, lobby timers and timeout elimination are outside offline simulation. The source can fail to finish a final round when its ender is eliminated. A decision cap reports a draw; evaluations expose `cappedGames`.

## Checkpoints and strength

Checkpoints contain weights, Adam, RNG, counters, configuration, pending **experience records**, champion and evaluations. Partial batches resume exactly. Schema 3 stores architecture, target counts and immutable baseline identities/weights; schema 2 remains supported for the earlier one-hidden-layer checkpoints. Feature 2/rules `zilch-local-upgrade-v2` reject the old no-upgrade prototype. Resume preserves backend, architecture, RNG, target distribution, player count, upgrades, batch size and learning settings. Intensity, checkpoint/evaluation cadence and retention can be adjusted.

Retention keeps the latest 20 generated checkpoints plus the champion, selected checkpoint and explicit Keep pins. It only removes generated checkpoint filenames. Runs are separate and checkpoints are never overwritten. The first champion is provisional and retained until a challenger meets the promotion rule.

Two immutable opponents measure progress: the original scripted greedy `Bot_Player.decide` behavior (no upgrades, bank at 750 or at 300 after two zilches), and the **protected frozen old best network** from `runs/cpu-continuous/snapshots/pre-capacity-experiment-20261003T003937241215Z/champion-full-state.json` (136,704 games / 17,088 updates, trained only at target 3000). Baseline source/weight identities and hashes are saved with each run. The frozen network never learns, is never replaced by promotion, and stays distinct from this run's moving champion. The protected snapshot is read only by the runtime and excluded from top-level retention.

At every checkpoint, fresh deterministic validation seeds are independent of training RNG. Both immutable baselines face the candidate on **identical per-target seeds and every swapped seat**. Each target receives equal game counts, rounded up to full seat groups; `--eval-games 400` means 400 games **per baseline**, 100 at each of four targets for two players. Aggregate and target-specific W/D/L counts, win rates, confidence intervals, capped games and seeds are recorded and displayed. The old frozen model was trained at 3000; **capacity and training distribution both change**, so observed gains cannot be attributed solely to model size.

The moving champion stays a separate adaptive training opponent. Candidate and prior champion face the scripted bot on matching fresh seeds; the candidate also faces the champion over the same target distribution. Promotion requires a non-decreasing scripted-baseline mean and a 95% lower confidence bound greater than `1/players` against the prior moving champion. The first champion is provisional. Selection is adaptive; final evaluations on separate seeds remain useful. Earlier checkpoints can be stronger than later ones.

Evaluation runs every seat per seed, rounding samples to a multiple of players. Draws contribute `1/players`; `winRate=(wins+draws/players)/games`. The conservative 95% Hoeffding interval uses independent seed-group means: radius `sqrt(log(40)/(2*(games/players)))`. With 400 two-player games the radius is 9.60 percentage points. Champion status is evidence against these opponents/settings, not proof of optimal play. Multiplayer 2–6 works, but the compressed encoder limits information.

## CPU/GPU comparison and optional GPU

The completed sequential 1,024-game comparison used identical seeds, initial float32 weights, rules, 1,858 parameters, batch 8 and checkpoint/evaluation schedule. CPU finished in **1.533 s / 667.8 games/s**; native HIP GPU in **3.038 s / 337.0 games/s**, including startup, evaluation and I/O. CPU was 1.98× faster for this small workload. Self-play plus learning: CPU 1.324 s, GPU 2.364 s. Reports are in `benchmark-results/`. These are local observations, not a general hardware ranking. That comparison used fixed validation seeds; current continuous training rotates fresh seeds.

The deeper model is CPU only. The optional legacy single-hidden-layer GPU backend performs learning forward passes, softmax/loss, backpropagation, clipping and Adam in native HIP kernels. Rules, self-play inference and evaluation remain CPU. Existing Python 3 standard library and HIP/HIPRTC libraries are used; no framework, driver or system changes were installed. Real kernels were verified on AMD Radeon 8060S / gfx1151. A GPU error never silently changes backend.

```sh
python3 gpu-probe.py
bun cli.mjs train --backend gpu --hidden 32 --target 3000 --out runs/optional-gpu --games 100
```

GPU float32 updates and exported CPU inference were checked against a numerical reference. GPU training is optional and does not block the selected CPU workflow.

## Verification

```sh
bun capacity-test.mjs    # Deep gradients, old inference parity, uniform targets, exact deep resume, immutable baselines, 64-game throughput
bun dashboard-test.mjs   # Local HTTP lifecycle, intensity, pause/resume, selection and both baselines
bun model-test.mjs       # CPU gradients and exact weights/Adam/RNG/pending-batch resume
bun controls-test.mjs    # Continuous safe stop and retention/pins
bun oracle-test.ts       # Differential checks against actual unchanged repository source
bun gpu-test.mjs         # Optional actual hardware update and CPU export parity
bun model-test.mjs --gpu # Optional GPU exact resume
```

The oracle replaces Config before evaluating source; no credentials, Bot or Discord are loaded. Its isolated lodash dependency lives in `test-deps`; reinstall with `bun install --frozen-lockfile` there if needed. It covers 923 dice multisets, 7,384 legal masks, 11,076 upgrade eligibility cases, 15,660 transitions and 256 complete seeded games (all four requested targets). Generated runs, bytecode and test dependencies are ignored locally.

## Preserving and returning to the old run

The original protected current and champion full states and runtime under `pre-capacity-experiment-20261003T003937241215Z` stay unchanged. A separate `latest-old-before-capacity-*` snapshot preserves the latest old run at the safe switch. Its manifest records the exact old resume command and SHA256 hashes. Pause the new run before using that command so only one continuous trainer runs. The old run remains selectable in the dashboard under `cpu-continuous`.

Experiment verification evidence is in `benchmark-results/capacity-experiment/`, including measured 64-game CPU throughput and source-oracle/control/dashboard checks. These short smoke results establish functionality; early model win rates are measurements, not evidence that the larger model is already stronger.

`benchmark.mjs` remains restricted to the original 1,858-parameter, single-hidden-32, target-3000 CPU/HIP comparison. Unsupported architecture/target flags fail before creating a run or initializing hardware. It does not benchmark the deeper model on GPU. The saved historical 1,024-game numbers are unchanged; the new 64-game CPU smoke is a separate functionality/throughput measurement with different architecture, targets and seed.

## Independent local service

The active dashboard is owned by the **transient systemd user service** `zilch-specialists-dashboard-20261003.service`. Its trainer is a child of that service and survives Codex task/tool completion and browser closure. It binds only localhost. No boot enablement or linger changes were made. Pause/Stop in the dashboard still checkpoint-stop only the trainer; the dashboard stays available for Resume latest.

```sh
systemctl --user status zilch-specialists-dashboard-20261003.service
journalctl --user -u zilch-specialists-dashboard-20261003.service
# Stop the dashboard as well, requesting its trainer to checkpoint-stop.
systemctl --user stop zilch-specialists-dashboard-20261003.service
```

An earlier mixed-run recovery on 2026-10-03 resumed `checkpoint-00020480.json` at 20,480 games / 2,560 updates with preserved live intensity 0.5. The previous tool-owned launcher disappeared without a completed Pause/Stop; its exact termination signal was not established. The latest volatile telemetry had 20,625 games, so 145 games beyond the durable checkpoint were replayed. Source/rules, optimizer, RNG, configuration, frozen baseline identities and protected snapshots were preserved. The independent service and subsequent advancing checkpoints are verified in `benchmark-results/capacity-experiment/service-recovery-verification.json`.

Continuous comparison starts with a **1,000 completed games per target per fixed baseline threshold**. It alternates exactly one completed self-play game and one completed test game until every target/baseline bucket qualifies. Thereafter it runs **100 completed self-play games, then eight completed test games**, one for each target/baseline bucket, indefinitely. The threshold does not stop or cap comparisons. Existing counts above the threshold remain intact.

The evaluated candidate stays frozen at its named checkpoint; training weights continue separately. Requested candidate changes get distinct versioned statistics. Seat swaps span evaluation slots and cycles, and their pending outcomes/seed are saved durably. Actual completed-game counts include pending seats; winrate and uncertainty use completed independent seat groups. Live Hoeffding intervals remain valid while viewing repeatedly. The dashboard shows actual n/1,000, candidate checkpoint/time and the active cadence; raw outcome counts stay in JSON and are omitted from comparison cards/tables.

Training and comparisons share the same intensity throttle and trainer process. Evaluation progress, pending seats and cadence counters persist in `evaluation-state.json` and full checkpoints; pause/resume keeps optimizer, training RNG, counters and all comparison samples. There is at most one coalesced pending candidate request. Current/pending evaluated snapshots remain protected from checkpoint retention; older version results are bounded to20.

Targeted checks: `bun cadence-test.mjs`, `bun evaluation-round-test.mjs`, `bun dashboard-test.mjs`.

Specialist mode uses one CPU coordinator for three profiles: `tiny-500` (36→16→1 policy /18→16→1 value;930 parameters), `medium-1000-3000` (original32-wide model;1,858 parameters; equally sampled1,000/3,000 targets), and `large-10000` (64/64 model;12,034 parameters;10,000 only). The medium and large branches retain their source weights, Adam and RNG at an optimizer batch boundary. The original small evaluation baseline is immutable; its fine-tuned medium branch is a separate model. The mixed allrounder is a protected full-state reference and remains selectable for every target.

`profiles.json` records source paths/hashes, profile folders and the target routing map. Each profile has independent full schema3 checkpoints, optimizer/RNG/experience, target counts, history, moving champion and immutable evaluation-candidate version. The encoder and inference API remain unchanged. Select a profile in the dashboard to view its weights, checkpoints and measured results; selecting the allrounder reads the protected reference. Pause/resume controls act on the shared coordinator. A candidate evaluation request is coalesced per profile, switches only at a paired-seat boundary, and keeps prior version results separate.

The shared global cadence carries over from the qualified mixed run:100 completed self-play games across the three profiles, then8 completed tests, one for each target/baseline bucket. The1,000 initial threshold is not restarted when creating specialists. A fresh unqualified coordinator instead uses1 self-play game followed by1 test game until all buckets qualify. All training, checkpointing and evaluation use one aggregate intensity throttle, normally.5. The atomic `coordinator-state.json` contains all three full training states plus scheduler and pending evaluation-seat state; profile snapshots are written afterward so a crash cannot mix their resume RNGs. Retention is bounded per profile and preserves selected, champion and evaluated models.

```sh
bun profiles.mjs --out runs/cpu-specialists-20261003
bun profiles-test.mjs
bun profiles-dashboard-test.mjs
```

The live run currently trains only `tiny-500`. `control.json` selects `trainingProfiles: ["tiny-500"]`; this selection persists in the coordinator state. Medium and large remain available for inference and paired evaluation, with their weights, Adam, RNG, counters and pending experience frozen in protected full snapshots. The shared100-self-play/8-test cadence still covers every target/baseline bucket. The dashboard starts on tiny, marks frozen profiles explicitly, and separates inherited lifetime games from new specialist games.

For profiles that are learning, the coordinator automatically queues a new durable trained checkpoint after the current candidate reaches 1,000 completed games per target and immutable baseline. Explicit pending requests take precedence. The candidate switches only after every pending seat pair finishes; each version has separate weights, hashes, seeds, counts and confidence intervals. The global 100-self-play/8-test cadence continues throughout, including while a fresh version is below its threshold. Frozen medium and large profiles are not automatically refreshed. Restart preserves the exact active and queued versions.

The dashboard headline identifies the latest qualified trained checkpoint and its training counter; a newer partial candidate appears separately with actual counts. Until a trained candidate qualifies, it shows a trained partial measurement or the actual smaller checkpoint check. The game-zero model remains in an explicit historical untrained note and never supplies the automatic trained-model headline. Moving-champion results carry their own tested counter. No individual games or raw outcome tables are shown. Retention protects the initial checkpoint and the bounded 20-version evaluation history in addition to the latest 20, champion, selection and explicit pins.

`bun evaluation-refresh-test.mjs` checks automatic durable refresh, manual request precedence, paired boundary switching, unchanged global cadence, exact restart including pending seats, frozen medium/large state, retention and the actual dashboard selector/metric renderer.

Selected inference exports use schemaVersion1 / `format: "zilch-neural-inference"`, with `network` directly accepted by `NeuralPolicy.load`, architecture, feature/rules identifiers, engine hash, targets, upgrades and source checkpoint SHA metadata. They contain JSON decimal weights used asfloat64 on CPU, without Adam, RNG, pending experience or logs. Repository integration is owned by the adapter task; exports are taken deliberately rather than committed after training steps.

## Final-round bank rule v3

`zilch-local-upgrade-final-bank-v3` shares its final-round bank predicate with the authoritative host through `src/FinalRoundRule.mjs`. It excludes banks that certainly lose against the ender or completed final turns, retaining the existing ender and seat-order tie policy. Remaining players may lose points or be eliminated, so their mutable scores alone do not forbid a bank. The offline legal mask, heuristic legality fallback and simulator follow the same predicate; the oracle verifies transitions against the real game.

Training remains stopped. Protected v2 full checkpoints and inference weights are unchanged. The inference adapter explicitly accepts the known v2 engine/encoder combination with the current v3 legal mask and reports this compatibility mode; it does not relabel these weights as trained under v3. Normal training checkpoint loading continues to require the current rule/engine identity, so restarting old training requires a separate migration decision.
