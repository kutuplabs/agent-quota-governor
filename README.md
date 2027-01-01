# agent-quota-governor

<img src="https://github.com/kutuplabs.png?size=96" width="48" alt="Kutup Labs"> **By Kutup Labs** · free and open source

A brake for scheduled AI coding agents. Before a job starts, `aqg` reads the real subscription quota from the official Claude Code and Codex CLIs and decides one of three things:

- **run** it on the provider with the most room left,
- **run it on a cheaper model** because the week is nearly spent,
- **defer** it, and tell you when quota opens again.

## Sample output

![aqg status: one provider deferred for burning ahead of pace, the other picked](assets/status.svg)

It is for people who run agents unattended (Task Scheduler, cron, a loop) on flat-rate subscriptions and keep finding the weekly limit gone by Wednesday. No dependencies. Node 18+. Used daily on Windows 11; the tests also run on Linux and macOS.

```
> aqg status
claude     session 34%   week 28%   RUN  - week at 28%
codex      session 1%    week 0%    RUN  - week at 0%
pick: codex

> aqg run -- "Fix the failing test in src/parser"
[aqg] codex: week at 0%
...
```

## Install

```
npm install -g github:kutuplabs/agent-quota-governor
```

or clone it and run `node bin/aqg.mjs`. One of the two CLIs is enough: a provider that is not installed is skipped.

The npm package `agent-quota-governor` is still 0.1.1. On Linux that version crashes when Codex is not installed, so install from GitHub as above.

## Commands

| Command | What it does | Exit code |
| --- | --- | --- |
| `aqg status [--json]` | Reads the quota and prints the decision for each provider | 0 |
| `aqg pick [--json]` | Prints the provider (and model) to use right now | 0, 75 when every provider is deferred, 127 when no CLI is installed |
| `aqg run [--provider id] -- <prompt>` | Picks a provider, starts its CLI with the prompt on stdin, then measures what the run burned | the CLI's exit code, 75 when deferred, 2 for an unknown provider, 127 when the CLI is not installed |

Options: `--config <file>`, `--fresh` (ignore the 10 minute reading cache). With no `--`, `run` reads the prompt from stdin.

Exit code 75 means "try again later", so a scheduler can tell a deferred run from a failed one:

```powershell
aqg run -- (Get-Content task.md -Raw); if ($LASTEXITCODE -eq 75) { "deferred" }
```

`pick` is for when you start the agent yourself:

```sh
provider=$(aqg pick) || exit 0   # nothing has quota to spare
```

## The rules

For each provider, in this order:

1. Session (5 hour) window at `sessionLimit` or above: defer until that window resets.
2. Week at `weeklyLimit` or above: defer until the weekly reset. The limit is yours to set; leaving it at 80 keeps a fifth of the week for your own interactive use.
3. Week running more than `paceSlack` points ahead of an even burn: defer until the even pace catches up. This is what stops Monday from eating the whole week.
4. Week at `weeklyLimit * downgradeAt` or above and a `fallbackModel` is set: run on the fallback model.
5. Otherwise run.

Among the providers allowed to run, the one still on its full model wins, then the one with the most weekly headroom.

After a run, the quota is read again. If that single run burned `burnAlertPoints` or more of the week, the provider rests for `cooldownHours`. One runaway job then costs you one run, not the week. This also holds for a run that was stopped halfway (a time limit, Ctrl+C, a reboot): the next `aqg` command measures it, and it is in the history with `"exit": null`.

## Configuration

`governor.json` in the working directory, or `~/.agent-quota-governor/config.json`, or `--config`. Without a file, Claude Code and Codex are used with their default models. See `governor.example.json`.

```json
{
  "defaults": { "weeklyLimit": 80 },
  "providers": {
    "claude": { "model": "opus", "fallbackModel": "sonnet" },
    "codex": { "weeklyLimit": 60 }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `weeklyLimit` | 80 | Weekly % at which the provider is no longer used |
| `sessionLimit` | 90 | Same for the 5 hour window |
| `paceSlack` | 10 | Points the week may run ahead of an even burn |
| `downgradeAt` | 0.75 | Fraction of `weeklyLimit` where `fallbackModel` takes over |
| `model`, `fallbackModel` | none | Passed to the CLI in place of `{model}` |
| `command` | see below | The CLI to start; the prompt arrives on stdin |
| `burnAlertPoints` | 8 | Weekly points in one run that count as abnormal |
| `cooldownHours` | 5 | Rest after an abnormal burn |
| `measureBurn` | true | Read the quota again after each run |
| `onUnknown` | `run` | `run` or `defer` when the quota cannot be read |
| `enabled` | true | Set false to take a provider out |

Default commands are `claude -p --model {model}` and `codex exec -m {model} -`. When no model is set, `{model}` and the flag before it are dropped. Add your own flags (permission mode, working directory, output format) in `command`.

## How the quota is read

- **Claude Code:** the `/usage` command in print mode (`claude -p`). It calls no model and takes 10 to 40 seconds.
- **Codex:** `account/rateLimits/read` on `codex app-server`. About one second.

Both are account-level numbers, so usage from your other machines is included. Readings are cached for 10 minutes in `~/.agent-quota-governor/state.json`, next to the last 200 runs.

`aqg` only asks the official CLIs for what they already report, and only starts the unmodified official CLIs. It does not read, store or switch credentials, tokens or session files, and it does not rotate accounts. Its whole effect is to make you use less.

## Limits

- Providers without a quota command that works headlessly are not supported yet. A provider entry needs a reader; only `claude` and `codex` exist.
- The CLIs report whole percentages, so the burn of a small run shows as 0.
- Burn is the change of the account's weekly number, so anything else you ran at the same time is counted too. For a run that was stopped, that includes the time until the next `aqg` command; after `cooldownHours` it is no longer measured.
- The parsers follow the current output of the CLIs. When a CLI changes its wording, the reading comes back unknown and `onUnknown` decides; set it to `defer` if you would rather stop than run blind.
- There is no scheduler in here. Use the one you already have.

## Use as a library

```js
import { decide, pick } from 'agent-quota-governor/decide';
const d = decide({ weeklyLimit: 80, fallbackModel: 'sonnet' }, reading); // { action, model, reason, resumeAt, ... }
```

`decide`, `pick`, `nextResume`, `burnPoints` and the parsers are pure functions.

## Test

```
npm test
```

## Price

| Edition | Price |
|---|---|
| This repository (MIT) | Free |
| [Agent Quota Ops Pack](https://buy.polar.sh/polar_cl_iQQhDgLQRxI7i8aa26BuN8honwiNaevstzqYg0xJ6KG): ready-made schedules that never overlap, alerts before the week is gone, a weekly usage report | $19, one time |

## More from Kutup Labs

Other tools: [github.com/kutuplabs](https://github.com/kutuplabs). Turkish finance and regulation data APIs: [apify.com/kutuplabs](https://apify.com/kutuplabs).

## License

MIT
