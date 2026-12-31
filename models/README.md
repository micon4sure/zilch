# Selected CPU inference weights

These versioned JSON files contain the exact selected policy/value weights and inference provenance. They have no optimizer, RNG, experience, training logs or credentials. `manifest.json` checks each file's SHA256 and routes targets500→tiny,1000/3000→medium,10000→large; the protected mixed allrounder remains separately selectable with `DUMMKOPF_PROFILE=allrounder`.

| File | Parameters | Training games at export | Updates | Bytes | Status |
| --- | ---: | ---: | ---: | ---: | --- |
| `tiny-500.json` |930|2,458,016|307,252|19,338|Final snapshot after the requested training stop |
| `medium-1000-3000.json` |1,858|144,080|18,010|38,307|Frozen selected specialist |
| `large-10000.json` |12,034|80,080|10,010|246,330|Frozen selected specialist |
| `allrounder.json` |12,034|72,704|9,088|246,423|Frozen mixed-target reference |

Weights total **550,398 bytes**. The medium/large lifetime game counters include inherited pre-specialist training. Each artifact records its source full-checkpoint SHA256, supported targets, rules/encoder version, engine hash and exact architecture. Its source path is provenance only; a clone does not need the original full checkpoint to run inference. JSON decimal numbers preserve the shared runtime's float64 CPU weights.

These are deliberately selected versions, not continuously committed training output. Tiny is the exact final export supplied after training stopped: artifact SHA256 `5c528182d3c1d5fac37925066681ec43c43aa3189c34b2a628b797b69d5eea43`, source full-state SHA256 `8b8c4852c8c6caeb563d10998d774a90f26d34b56131236510b44b79d2b26f70`. This records the final training counters and makes no claim about evaluation strength. Inference is read-only; upgrades and legality remain governed by the authoritative server state. Deploying these weights does not start training.

The active game rules are now `zilch-local-upgrade-final-bank-v3`. All four artifact files and their recorded training provenance remain unchanged under v2 rules and encoder version2. The manifest explicitly records frozen-weight compatibility with the v3 authoritative legal mask; no training or weight update is claimed. Inference rejects all other unknown rule/engine combinations.
