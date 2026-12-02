#!/bin/bash
# Test: `code-evolve init --agent <X> --with-ci` templates the bundled GitHub
# Actions workflow (evolve.yml) for the configured backend — installing the right
# CLI, wiring the right secret, and setting AGENT/MODEL so evolve.sh sources the
# matching adapter (not always Claude).
# Regression test for issue #37 (P2.7).
#
# Drives the REAL compiled CLI, non-TTY (piped stdin) so no interactive prompt
# fires. Stub agent binaries on PATH satisfy the dependency check.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="$ROOT/dist/cli.js"

[ -f "$CLI" ] || ( cd "$ROOT" && npm run build >/dev/null 2>&1 )

pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  ok: $1"; pass=$((pass+1)); else echo "  FAIL: $1 (got '$2', want '$3')"; fail=$((fail+1)); fi }
has()   { if echo "$2" | grep -qF -- "$3"; then echo "  ok: $1"; pass=$((pass+1)); else echo "  FAIL: $1 (missing '$3')"; fail=$((fail+1)); fi }
hasnt() { if echo "$2" | grep -qF -- "$3"; then echo "  FAIL: $1 (unexpected '$3')"; fail=$((fail+1)); else echo "  ok: $1"; pass=$((pass+1)); fi }

# Stub all four agent binaries so checkDependencies passes for any --agent.
STUB=$(mktemp -d)
for b in claude codex opencode ollama; do
  printf '#!/bin/bash\necho "%s 0.0.0-stub"\n' "$b" > "$STUB/$b"
  chmod +x "$STUB/$b"
done
export PATH="$STUB:$PATH"
unset ANTHROPIC_API_KEY OPENAI_API_KEY

run_init() {  # $1 = agent
  local dir; dir=$(mktemp -d)
  ( cd "$dir" && git init -q && node "$CLI" init --agent "$1" --with-ci </dev/null >/dev/null 2>&1 )
  echo "$dir"
}

# ── codex: workflow installs Codex CLI, uses OPENAI_API_KEY, runs codex adapter ──
D=$(run_init codex)
WF="$D/.github/workflows/evolve.yml"
check "codex: workflow installed" "$([ -f "$WF" ] && echo yes || echo no)" "yes"
YML=$(cat "$WF" 2>/dev/null || echo "")
has   "codex: installs Codex CLI"     "$YML" "npm install -g @openai/codex"
has   "codex: uses OPENAI_API_KEY"    "$YML" "OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}"
has   "codex: sets AGENT=codex"       "$YML" "AGENT: codex"
# (#187) No model by default: the job sets MODEL to an empty string and Codex picks its own model.
has   "codex: sets an empty MODEL"    "$YML" "MODEL: ''"
hasnt "codex: no o4-mini default"    "$YML" "o4-mini"
hasnt "codex: no claude CLI install"  "$YML" "@anthropic-ai/claude-code"
hasnt "codex: no ANTHROPIC secret"    "$YML" "ANTHROPIC_API_KEY"
rm -rf "$D"

# ── claude: default backend still produces a valid Claude workflow ──
D=$(run_init claude)
YML=$(cat "$D/.github/workflows/evolve.yml" 2>/dev/null || echo "")
has   "claude: installs claude-code"  "$YML" "npm install -g @anthropic-ai/claude-code"
has   "claude: uses ANTHROPIC_API_KEY" "$YML" "ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}"
has   "claude: sets AGENT=claude"     "$YML" "AGENT: claude"
# (#137) A cycle that could not be pushed (engine status 4) is not retried with a new session; the run fails instead.
# (#150) Nor is a cycle whose protected files could not be checked (status 5).
has   "claude: first retry skips an unpushed or unchecked cycle"  "$YML" "if: steps.attempt1.outcome == 'failure' && steps.attempt1.outputs.status != '4' && steps.attempt1.outputs.status != '5'"
has   "claude: second retry skips an unpushed or unchecked cycle" "$YML" "steps.attempt2.outcome == 'failure' && steps.attempt2.outputs.status != '4' && steps.attempt2.outputs.status != '5'"
has   "claude: the run fails when protected files were not checked" "$YML" "if: steps.attempt1.outputs.status == '5' || steps.attempt2.outputs.status == '5'"
has   "claude: the run fails when a cycle was not pushed"      "$YML" "if: steps.attempt1.outputs.status == '4' || steps.attempt2.outputs.status == '4'"
check "claude: both retried attempts record the engine's status" "$(grep -c 'echo "status=$status" >> "$GITHUB_OUTPUT"' <<<"$YML")" "2"
rm -rf "$D"

# ── opencode: installs opencode CLI, provider keys present ──
D=$(run_init opencode)
YML=$(cat "$D/.github/workflows/evolve.yml" 2>/dev/null || echo "")
has   "opencode: installs opencode"   "$YML" "npm install -g opencode-ai"
has   "opencode: sets AGENT=opencode" "$YML" "AGENT: opencode"
# opencode needs a provider-qualified model — a bare name won't resolve (agents/opencode.sh).
has   "opencode: provider-qualified MODEL" "$YML" "MODEL: anthropic/claude-sonnet-4-6"
rm -rf "$D"

# ── ollama: local-only — CI install is skipped (no workflow) ──
D=$(mktemp -d)
OUT=$( cd "$D" && git init -q && node "$CLI" init --agent ollama --with-ci </dev/null 2>&1 )
check "ollama: CI workflow skipped"   "$([ -f "$D/.github/workflows/evolve.yml" ] && echo yes || echo no)" "no"
has   "ollama: skip explained"        "$OUT" "local"
# Don't persist a CI mode that was refused — normalize to local (issue #37 review).
check "ollama: mode normalized off ci" "$(node -e "console.log(require('$D/.evolve/config.json').mode)")" "local"
rm -rf "$D"

# ── (#195) the model chosen for the agent reaches CI and survives a refresh ──
model_of() { grep -m1 -E '^ *MODEL: ' "$1/.github/workflows/evolve.yml" | sed -E 's/^ *MODEL: //'; }
saved_model() { node -e "console.log(require('$1/.evolve/config.json').model ?? '(none)')"; }
# Runs the CLI quietly; a failing command is a test failure, not an abort (so later checks still report).
quiet() { ( cd "$1" && shift && node "$CLI" "$@" </dev/null >/dev/null 2>&1 ) || { echo "  FAIL: code-evolve ${*:2} exited non-zero"; fail=$((fail+1)); }; }

# A model saved before this fix (start --model wrote config.json only) reaches CI on a refresh.
D=$(run_init claude)
node -e "const f='$D/.evolve/config.json', c=require(f); c.model='claude-opus-4-6'; require('fs').writeFileSync(f, JSON.stringify(c))"
quiet "$D" setup --with-ci
check "saved model: setup templates it into CI" "$(model_of "$D")" "claude-opus-4-6"
# Another refresh with no new model keeps it.
quiet "$D" init --yes
check "saved model: a refresh keeps it" "$(model_of "$D")" "claude-opus-4-6"
# A switch of agent drops the model saved for the old agent, in CI and config.json.
quiet "$D" setup --agent codex
check "agent switch: CI drops the old agent's model" "$(model_of "$D")" "''"
check "agent switch: config.json drops it too"       "$(saved_model "$D")" "(none)"
rm -rf "$D"

# A MODEL edited into our workflow by hand is kept on a refresh.
D=$(run_init claude)
sed -i -E 's/^( *MODEL: ).*/\1claude-haiku-4-5/' "$D/.github/workflows/evolve.yml"
quiet "$D" init --yes
check "hand edit: a refresh keeps the workflow's MODEL" "$(model_of "$D")" "claude-haiku-4-5"
# --model replaces it, and a model YAML would misread is quoted.
quiet "$D" setup --model 'my model'
check "hand edit: --model replaces it, quoted" "$(model_of "$D")" '"my model"'
check "quoted model: saved as given" "$(saved_model "$D")" "my model"
quiet "$D" init --yes
check "quoted model: a refresh keeps it" "$(model_of "$D")" '"my model"'
rm -rf "$D"

# A default an older version wrote is not a choice: a refresh replaces Codex's old o4-mini with '' (#187).
D=$(run_init codex)
sed -i -E 's/^( *MODEL: ).*/\1o4-mini/' "$D/.github/workflows/evolve.yml"
quiet "$D" init --yes
check "stale default: a refresh replaces o4-mini" "$(model_of "$D")" "''"
# ...however it is written: quoted, or with a comment.
sed -i -E 's/^( *MODEL: ).*/\1"o4-mini"  # old/' "$D/.github/workflows/evolve.yml"
quiet "$D" init --yes
check "stale default: a refresh replaces a quoted, commented o4-mini" "$(model_of "$D")" "''"
rm -rf "$D"
# opencode's bare default from before it was provider-qualified.
D=$(run_init opencode)
sed -i -E 's/^( *MODEL: ).*/\1claude-sonnet-4-6/' "$D/.github/workflows/evolve.yml"
quiet "$D" init --yes
check "stale default: a refresh replaces opencode's bare model" "$(model_of "$D")" "anthropic/claude-sonnet-4-6"
rm -rf "$D"

# init --model / setup --model save the model the way start --model does, and template it.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --agent claude --with-ci --model claude-opus-4-6
check "init --model: templated into CI" "$(model_of "$D")" "claude-opus-4-6"
check "init --model: saved to config.json" "$(saved_model "$D")" "claude-opus-4-6"
quiet "$D" setup --model claude-haiku-4-5
check "setup --model: replaces the installed MODEL" "$(model_of "$D")" "claude-haiku-4-5"
check "setup --model: saved to config.json"        "$(saved_model "$D")" "claude-haiku-4-5"
rm -rf "$D"

# start --model also updates an installed workflow for the same agent.
printf '#!/bin/bash\n[ "$1" = "-l" ] && exit 0\ncat >/dev/null\n' > "$STUB/crontab"; chmod +x "$STUB/crontab"
D=$(run_init claude)
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-opus-4-6 </dev/null 2>&1 ) || true
check "start --model: updates CI's MODEL" "$(model_of "$D")" "claude-opus-4-6"
has   "start --model: says to commit the workflow" "$OUT" "commit and push"
# ...but not a workflow templated for another agent.
OUT=$( cd "$D" && OPENAI_API_KEY=test node "$CLI" start --agent opencode --model openai/gpt-5 </dev/null 2>&1 ) || true
check "start --model: leaves another agent's workflow alone" "$(model_of "$D")" "claude-opus-4-6"
has   "start --model: says why it was left alone" "$OUT" "runs claude, so its MODEL was left alone"
check "start --model: the other agent's model is saved" "$(saved_model "$D")" "openai/gpt-5"
rm -rf "$D"
# A read-only workflow is reported, not a crash: the cron job is still installed.
D=$(run_init claude)
chmod a-w "$D/.github/workflows/evolve.yml"
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-opus-4-6 </dev/null 2>&1 ) && status=0 || status=$?
check "start --model: an unwritable workflow does not fail start" "$status" "0"
has   "start --model: says it could not set MODEL" "$OUT" "Could not set MODEL"
has   "start --model: the cron job is still installed" "$OUT" "Cron job installed"
chmod a-r "$D/.github/workflows/evolve.yml"
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-opus-4-6 </dev/null 2>&1 ) && status=0 || status=$?
check "start --model: an unreadable workflow does not fail start" "$status" "0"
has   "start --model: says it could not read it" "$OUT" "Could not set MODEL"
chmod u+rw "$D/.github/workflows/evolve.yml"
# A block-scalar MODEL is left alone rather than half-replaced.
sed -i -E 's/^( *)MODEL: .*/\1MODEL: >-\n\1  claude-haiku-4-5/' "$D/.github/workflows/evolve.yml"
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-sonnet-4-6 </dev/null 2>&1 ) || true
has   "start --model: a block-scalar MODEL is left alone" "$OUT" "has no one-line MODEL"
check "start --model: the block scalar is unchanged" "$(grep -A1 -E '^ *MODEL:' "$D/.github/workflows/evolve.yml" | tr -s ' ' | tr '\n' '|')" " MODEL: >-| claude-haiku-4-5|"
rm -rf "$D"

# ── (#197) an empty --model clears the saved model and goes back to the agent's default ──
env_model() { grep -E '^export MODEL=' "$1/.evolve/.env" || echo '(none)'; }
# Codex: setup --model '' drops the saved model and a hand edit, so Codex picks its own model again.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --yes --agent codex --with-ci --model gpt-5
check "codex --model '': the model starts saved" "$(saved_model "$D")" "gpt-5"
sed -i -E 's/^( *MODEL: ).*/\1gpt-4.1/' "$D/.github/workflows/evolve.yml"
quiet "$D" setup --model ''
check "codex setup --model '': config.json saves no model" "$(saved_model "$D")" "(none)"
check "codex setup --model '': CI gets an empty MODEL, not the hand edit" "$(model_of "$D")" "''"
# Omitting --model afterwards keeps the default.
quiet "$D" init --yes
check "codex: a later refresh keeps the default" "$(model_of "$D")" "''"
# start --model '' clears it too, in config.json, CI and the cron .env.
( cd "$D" && OPENAI_API_KEY=test node "$CLI" start --model gpt-5 </dev/null >/dev/null 2>&1 ) || true
check "codex start --model gpt-5: in the cron .env" "$(env_model "$D")" "export MODEL='gpt-5'"
( cd "$D" && OPENAI_API_KEY=test node "$CLI" start --model '' </dev/null >/dev/null 2>&1 ) || true
check "codex start --model '': config.json saves no model" "$(saved_model "$D")" "(none)"
check "codex start --model '': CI gets an empty MODEL" "$(model_of "$D")" "''"
check "codex start --model '': the cron .env has no MODEL" "$(env_model "$D")" "(none)"
# setup --model '' rewrites an installed schedule's .env too.
( cd "$D" && OPENAI_API_KEY=test node "$CLI" setup --model gpt-5 </dev/null >/dev/null 2>&1 ) || true
check "codex setup --model gpt-5: in the cron .env" "$(env_model "$D")" "export MODEL='gpt-5'"
( cd "$D" && OPENAI_API_KEY=test node "$CLI" setup --model '' </dev/null >/dev/null 2>&1 ) || true
check "codex setup --model '': the cron .env has no MODEL" "$(env_model "$D")" "(none)"
rm -rf "$D"
# Claude: the same, back to Claude's default model.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --yes --agent claude --with-ci --model claude-opus-4-6
quiet "$D" setup --model ''
check "claude setup --model '': config.json saves no model" "$(saved_model "$D")" "(none)"
check "claude setup --model '': CI gets the default" "$(model_of "$D")" "claude-sonnet-4-6"
( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-opus-4-6 </dev/null >/dev/null 2>&1 ) || true
check "claude start --model: saved" "$(saved_model "$D")" "claude-opus-4-6"
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model '' </dev/null 2>&1 ) || true
check "claude start --model '': config.json saves no model" "$(saved_model "$D")" "(none)"
check "claude start --model '': CI gets the default" "$(model_of "$D")" "claude-sonnet-4-6"
check "claude start --model '': the cron .env gets the default" "$(env_model "$D")" "export MODEL='claude-sonnet-4-6'"
has   "claude start --model '': says to commit the workflow" "$OUT" "commit and push"
# init --model '' clears it the same way.
( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-opus-4-6 </dev/null >/dev/null 2>&1 ) || true
quiet "$D" init --yes --model ''
check "claude init --model '': config.json saves no model" "$(saved_model "$D")" "(none)"
check "claude init --model '': CI gets the default" "$(model_of "$D")" "claude-sonnet-4-6"
# run --model '' uses the default for that run and saves nothing (a stub engine reports the MODEL it got).
( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" start --model claude-opus-4-6 </dev/null >/dev/null 2>&1 ) || true
printf '#!/bin/bash\necho "MODEL=[$MODEL]"\n' > "$D/.evolve/scripts/evolve.sh"
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" run --model '' </dev/null 2>&1 ) || true
has   "claude run --model '': the cycle gets the default" "$OUT" "MODEL=[claude-sonnet-4-6]"
check "claude run --model '': the saved model is untouched" "$(saved_model "$D")" "claude-opus-4-6"
OUT=$( cd "$D" && ANTHROPIC_API_KEY=test node "$CLI" run </dev/null 2>&1 ) || true
has   "claude run: without --model the saved model is used" "$OUT" "MODEL=[claude-opus-4-6]"
rm -rf "$D"

# ── (#199) setup from a shell without the API key reuses the key in the cron .env and reinstalls ──
env_line() { grep -E "^export $2=" "$1/.evolve/.env" || echo '(none)'; }
schedule_every() { node -e "console.log(require('$1/.evolve/schedule.json').every)"; }
# Runs the CLI with the API keys unset, as from a new shell; prints its output.
no_key() { ( cd "$1" && shift && env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY node "$CLI" "$@" </dev/null 2>&1 ) || true; }
# A crontab stub that keeps the table, so the installed cron expression can be checked.
printf '#!/bin/bash\nif [ "$1" = "-l" ]; then cat "%s/crontab.table" 2>/dev/null; exit 0; fi\ncat > "%s/crontab.table"\n' "$STUB" "$STUB" > "$STUB/crontab"
cron_every_2h() { grep -c '^0 \*/2 \* \* \* ' "$STUB/crontab.table" || true; }
# Codex reconfigures with setup, Claude with init (the same code path, both entry points covered).
for case in "codex OPENAI_API_KEY gpt-5 gpt-4.1 setup" "claude ANTHROPIC_API_KEY claude-opus-4-6 claude-haiku-4-5 init --yes"; do
  read -r agent key first second cmd <<<"$case"
  rm -f "$STUB/crontab.table"
  D=$(mktemp -d)
  ( cd "$D" && git init -q )
  quiet "$D" init --yes --agent "$agent"
  ( cd "$D" && env "$key=fake-key-from-start" node "$CLI" start --model "$first" </dev/null >/dev/null 2>&1 ) || true
  check "$agent: start saves the key in the cron .env" "$(env_line "$D" "$key")" "export $key='fake-key-from-start'"
  OUT=$(no_key "$D" $cmd --model "$second" --every 2)
  has   "$agent setup without the key: reinstalls the schedule" "$OUT" "Local schedule installed: every 2h"
  hasnt "$agent setup without the key: no missing-key warning" "$OUT" "is not set. Set it"
  hasnt "$agent setup without the key: the key is not printed" "$OUT" "fake-key-from-start"
  check "$agent setup without the key: the cron .env gets the new model" "$(env_line "$D" MODEL)" "export MODEL='$second'"
  check "$agent setup without the key: the cron .env keeps the key" "$(env_line "$D" "$key")" "export $key='fake-key-from-start'"
  check "$agent setup without the key: the new cadence is installed" "$(schedule_every "$D")" "2"
  check "$agent setup without the key: the cron job runs every 2 hours" "$(cron_every_2h)" "1"
  check "$agent setup without the key: the .env stays private" "$(stat -c %a "$D/.evolve/.env")" "600"
  # A key in the shell wins over the saved one.
  ( cd "$D" && env "$key=fake-key-from-shell" node "$CLI" setup --model "$first" </dev/null >/dev/null 2>&1 ) || true
  check "$agent setup with the key in the shell: the shell's key wins" "$(env_line "$D" "$key")" "export $key='fake-key-from-shell'"
  # A key set to an empty string in the shell is no key: the saved one is still used.
  OUT=$( cd "$D" && env "$key=" node "$CLI" setup --model "$second" </dev/null 2>&1 ) || true
  has   "$agent setup with an empty key in the shell: reinstalls the schedule" "$OUT" "Local schedule installed"
  check "$agent setup with an empty key in the shell: the saved key stays" "$(env_line "$D" "$key")" "export $key='fake-key-from-shell'"
  # With no key in the shell or the .env, the warning stays and the old schedule is left alone.
  sed -i "/^export $key=/d" "$D/.evolve/.env"
  cp "$D/.evolve/.env" "$D/env.before"; cp "$D/.evolve/schedule.json" "$D/schedule.before"
  OUT=$(no_key "$D" setup --model "$second" --every 3)
  has   "$agent setup with no key anywhere: warns" "$OUT" "$key is not set. Set it, then run"
  has   "$agent setup with no key anywhere: says the old schedule stays" "$OUT" "keeps its old settings"
  check "$agent setup with no key anywhere: the cron .env is unchanged" "$(cmp -s "$D/env.before" "$D/.evolve/.env" && echo same || echo changed)" "same"
  check "$agent setup with no key anywhere: the schedule is unchanged" "$(cmp -s "$D/schedule.before" "$D/.evolve/schedule.json" && echo same || echo changed)" "same"
  # A stopped engine is not started again just because the .env holds a key.
  ( cd "$D" && env "$key=fake-key-from-shell" node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
  quiet "$D" stop
  OUT=$(no_key "$D" setup --mode local)
  has   "$agent setup after stop, key only in the .env: warns" "$OUT" "$key is not set. Set it, then run"
  check "$agent setup after stop, key only in the .env: no schedule is created" "$([ -f "$D/.evolve/schedule.json" ] && echo yes || echo no)" "no"
  rm -rf "$D"
done
# Every provider key start saved survives a reinstall from a shell with none, so a later switch of agent can use it.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --yes --agent claude
( cd "$D" && ANTHROPIC_API_KEY=fake-anthropic OPENAI_API_KEY=fake-openai node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
no_key "$D" setup --every 2 >/dev/null
check "claude setup without either key: the saved OpenAI key stays too" "$(env_line "$D" OPENAI_API_KEY)" "export OPENAI_API_KEY='fake-openai'"
OUT=$(no_key "$D" setup --agent codex)
has   "switch to codex without either key: reinstalls with the saved OpenAI key" "$OUT" "Local schedule installed"
check "switch to codex without either key: the cron .env runs codex" "$(env_line "$D" AGENT)" "export AGENT='codex'"
check "switch to codex without either key: the Anthropic key stays" "$(env_line "$D" ANTHROPIC_API_KEY)" "export ANTHROPIC_API_KEY='fake-anthropic'"
# A login mode saves no key, even when the .env still holds them.
no_key "$D" setup --auth-mode chatgpt >/dev/null
check "codex chatgpt login: the cron .env runs in that mode" "$(env_line "$D" CLAUDE_AUTH_MODE)" "export CLAUDE_AUTH_MODE='chatgpt'"
check "codex chatgpt login: no saved key is written" "$(grep -c '_API_KEY=' "$D/.evolve/.env" || true)" "0"
rm -rf "$D"
# OpenCode names no single key, and keeps the provider key start saved the same way.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --yes --agent opencode
( cd "$D" && ANTHROPIC_API_KEY=fake-anthropic node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
no_key "$D" setup --every 2 >/dev/null
check "opencode setup without the key: the saved provider key stays" "$(env_line "$D" ANTHROPIC_API_KEY)" "export ANTHROPIC_API_KEY='fake-anthropic'"
# (#201) start rewrites the cron .env too, and keeps the saved provider key the shell lacks, saying so.
OUT=$(no_key "$D" start --every 2)
has   "opencode start without the key: says it keeps the saved key" "$OUT" "ANTHROPIC_API_KEY is not set in this shell; keeping the value saved in .evolve/.env"
hasnt "opencode start without the key: the key is not printed" "$OUT" "fake-anthropic"
check "opencode start without the key: the saved provider key stays" "$(env_line "$D" ANTHROPIC_API_KEY)" "export ANTHROPIC_API_KEY='fake-anthropic'"
check "opencode start without the key: the new cadence is installed" "$(grep -cF "0 */2 * * * cd \"$D\"" "$STUB/crontab.table" || true)" "1"
# An empty value in the shell does not clear it; a value in the shell replaces it.
( cd "$D" && env ANTHROPIC_API_KEY= node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
check "opencode start with an empty key in the shell: the saved key stays" "$(env_line "$D" ANTHROPIC_API_KEY)" "export ANTHROPIC_API_KEY='fake-anthropic'"
( cd "$D" && env ANTHROPIC_API_KEY=fake-anthropic-new node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
check "opencode start with the key in the shell: the shell's key wins" "$(env_line "$D" ANTHROPIC_API_KEY)" "export ANTHROPIC_API_KEY='fake-anthropic-new'"
# With no provider key in the shell or the .env, start and setup say scheduled cycles have none.
sed -i '/^export ANTHROPIC_API_KEY=/d' "$D/.evolve/.env"
OUT=$(no_key "$D" start)
has   "opencode start with no key anywhere: warns" "$OUT" "No provider API key (ANTHROPIC_API_KEY or OPENAI_API_KEY)"
OUT=$(no_key "$D" setup --every 3)
has   "opencode setup with no key anywhere: warns" "$OUT" "No provider API key (ANTHROPIC_API_KEY or OPENAI_API_KEY)"
rm -rf "$D"
# Claude's start keeps the other provider's saved key, which the shell does not set.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --yes --agent claude
( cd "$D" && ANTHROPIC_API_KEY=fake-anthropic OPENAI_API_KEY=fake-openai node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
OUT=$( cd "$D" && env -u OPENAI_API_KEY ANTHROPIC_API_KEY=fake-anthropic node "$CLI" start </dev/null 2>&1 ) || true
has   "claude start without the OpenAI key: says it keeps the saved key" "$OUT" "OPENAI_API_KEY is not set in this shell; keeping the value saved"
check "claude start without the OpenAI key: the saved OpenAI key stays" "$(env_line "$D" OPENAI_API_KEY)" "export OPENAI_API_KEY='fake-openai'"
hasnt "claude start: no missing-provider-key warning" "$OUT" "No provider API key"
rm -rf "$D"
# A custom agent that names a provider key in --agent-env keeps its own rule: an empty value clears it.
D=$(mktemp -d)
( cd "$D" && git init -q )
quiet "$D" init --yes --agent custom --agent-command 'claude -p' --agent-env OPENAI_API_KEY
( cd "$D" && OPENAI_API_KEY=fake-openai node "$CLI" start </dev/null >/dev/null 2>&1 ) || true
check "custom start: saves the named provider key" "$(env_line "$D" OPENAI_API_KEY)" "export OPENAI_API_KEY='fake-openai'"
OUT=$( cd "$D" && env OPENAI_API_KEY= node "$CLI" start </dev/null 2>&1 ) || true
hasnt "custom start with the named key empty: does not claim to keep it" "$OUT" "OPENAI_API_KEY is not set in this shell; keeping"
check "custom start with the named key empty: the saved key is cleared" "$(env_line "$D" OPENAI_API_KEY)" "(none)"
rm -rf "$D"

rm -rf "$STUB"
echo "---"
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
