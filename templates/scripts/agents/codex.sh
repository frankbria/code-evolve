#!/bin/bash
# Agent adapter: Codex CLI (OpenAI)
# Verified against codex-cli 0.141.0 (2026-06). The non-interactive entrypoint is
# `codex exec` (NOT the old `codex --quiet`, which no longer exists). `exec` reads
# the prompt from stdin when no PROMPT arg is given, runs with approvals disabled,
# and exits non-zero on API/auth errors (so evolve.sh's exit-code check suffices).

check_agent() {
    command -v codex &>/dev/null
}

# run_agent <prompt_file> <model> <timeout_cmd> <timeout>
# An empty model passes no --model, so Codex uses the model its own config sets (#187): a ChatGPT
# login rejects models that only API keys can use.
run_agent() {
    local prompt_file="$1"
    local model="$2"
    local timeout_cmd="$3"
    local timeout="$4"

    # A draft (code-evolve migrate --ai) sets EVOLVE_AGENT_REPLY_FILE for the bare reply; cycles do not.
    # NOTE: --sandbox workspace-write lets the agent edit the repo + run most
    # build/test steps, but blocks network and out-of-workspace writes. Upgrade path:
    # swap for --dangerously-bypass-approvals-and-sandbox in externally-sandboxed CI.
    ${timeout_cmd:+$timeout_cmd "$timeout"} codex exec \
        ${model:+--model "$model"} \
        --sandbox workspace-write \
        --skip-git-repo-check \
        ${EVOLVE_AGENT_REPLY_FILE:+--output-last-message "$EVOLVE_AGENT_REPLY_FILE"} \
        < "$prompt_file" 2>&1
}
