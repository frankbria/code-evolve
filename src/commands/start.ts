import { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { getEvolveDir, isInitialized, EVOLVE_DIR_NAME } from '../utils/paths';
import { cronEntryMarker, getCrontab, setCrontab, withoutProjectEntry } from '../utils/crontab';
import { readConfig, writeConfig, getAgentEnvKey, getAgentEnvHint, getSupportedAgents, isLoginAuth, isValidAgent, resolveModel, modelToSave, customAgentEnv, customCommandBinary, environmentValue, isEnvVarName, AuthMode, NATIVE_REPLACED_WARNING } from '../utils/config';
import { codexLoginMissing, isExecutableFile, isOnPath } from '../utils/checks';
import { WORKFLOW_MARKER, workflowValue, withWorkflowValue, workflowModelValue, writesInside } from '../utils/projectIntegration';


/** Build the "every N hours" cron expression (top of the hour). */
export function hourlyCron(hours: number): string {
  return hours === 1 ? '0 * * * *' : `0 */${hours} * * *`;
}

/** Parse/validate an `--every` hours value. Returns null unless it's a whole
 *  number in 1–24 — a bare integer string only, so "1.5"/"6abc" are rejected
 *  rather than silently truncated by parseInt. */
export function parseInterval(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const h = parseInt(raw, 10);
  return h >= 1 && h <= 24 ? h : null;
}

export interface ScheduleOptions {
  agent: string;
  authMode?: AuthMode;
  model: string;
  hours: number;
  projectDir: string;
  /** Engine variables for a custom agent (AGENT_COMMAND, AGENT_ERROR_PATTERN, its credentials); see customAgentEnv. */
  agentEnv?: Record<string, string>;
}

/**
 * Install (or replace) the local cron job for this project and persist
 * schedule.json (display-only metadata read by `status`/`stop` — the cron
 * expression is the only thing that gates run cadence; schedule.json never
 * does). Writes .evolve/.env capturing the current API key (if any), only
 * once the crontab update worked, so a failure leaves the old pair in place (#202).
 * Shared by `code-evolve start` and `code-evolve init --mode local|both`.
 * Throws if the crontab update fails. Does NOT validate env keys — callers
 * decide whether a missing key is fatal.
 */
export function installLocalSchedule(opts: ScheduleOptions): void {
  const { agent, authMode, model, hours, projectDir } = opts;
  const evolveDir = getEvolveDir();
  const envFile = path.join(evolveDir, '.env');
  const logFile = path.join(evolveDir, 'evolve.log');
  const scriptPath = path.join(evolveDir, 'scripts', 'evolve.sh');

  // Ignore .env (and its temporary rewrite file) before any key is written
  ensureEnvGitignored(projectDir);

  // Build cron expression
  const cronSchedule = hourlyCron(hours);

  // The cron command: source .env, run evolve.sh, log output
  const cronCommand = [
    cronSchedule,
    `cd "${projectDir}"`,
    `&& . "${envFile}"`,
    `&& EVOLVE_DIR="${EVOLVE_DIR_NAME}" PROJECT_DIR="." AGENT="${agent}"`,
    `bash "${scriptPath}"`,
    `>> "${logFile}" 2>&1`,
    cronEntryMarker(projectDir),
  ].join(' ');

  // Write the .env for cron (cron doesn't inherit shell env) to a fresh 0600 file, so the key is never
  // written into an existing file with looser permissions, and rename it over .env once the crontab is updated.
  const temporaryEnvFile = `${envFile}.${process.pid}.tmp`;
  fs.rmSync(temporaryEnvFile, { force: true });
  try {
    writeEnvFile(temporaryEnvFile, model, agent, authMode, opts.agentEnv ?? {});
    // One read and one write: replace this project's entry (if any) and append the new one.
    const existingTable = getCrontab();
    const { table: existing } = withoutProjectEntry(existingTable, projectDir);
    const base = existing && !existing.endsWith('\n') ? `${existing}\n` : existing;
    setCrontab(`${base}${cronCommand}\n`);
    try {
      fs.renameSync(temporaryEnvFile, envFile);
    } catch (err) {
      // The old cron entry belongs with the old .env. Put back only this project's entry, so an entry
      // another install added meanwhile stays.
      const marker = cronEntryMarker(projectDir);
      const { table: current } = withoutProjectEntry(getCrontab(), projectDir);
      const oldEntries = existingTable.split('\n').filter((line) => line.endsWith(marker));
      setCrontab([current.replace(/\n+$/, ''), ...oldEntries].filter(Boolean).join('\n'));
      throw err;
    }
  } finally {
    fs.rmSync(temporaryEnvFile, { force: true });
  }

  // Save schedule config for `status` display / `stop` cleanup (not a run gate)
  const scheduleConfig = { every: hours, model, agent, authMode: authMode || 'api-key', started: new Date().toISOString() };
  fs.writeFileSync(path.join(evolveDir, 'schedule.json'), JSON.stringify(scheduleConfig, null, 2) + '\n');
}

export const startCommand = new Command('start')
  .description('Start the evolution engine (sets up a recurring local cron job)')
  .option('--every <hours>', 'Run every N hours', '4')
  .option('--model <model>', "LLM model to use, saved to .evolve/config.json (default depends on agent; '' clears it)")
  .option('--run-now', 'Also run the first evolution cycle immediately')
  .option('--agent <name>', 'Agent backend to use (overrides config)')
  .action(async (options: { every: string; model?: string; runNow?: boolean; agent?: string }) => {
    if (!isInitialized()) {
      console.error('Not initialized. Run `code-evolve init` first.');
      process.exit(1);
    }

    if (process.platform === 'win32') {
      console.error('Local scheduling on native Windows is not supported.');
      console.error('Use WSL, or set up GitHub Actions with: code-evolve init --with-ci');
      process.exit(1);
    }

    // Validate interval
    const hours = parseInterval(options.every);
    if (hours === null) {
      console.error('--every must be an integer between 1 and 24 hours.');
      process.exit(2);
    }

    // Resolve agent
    const config = readConfig();
    const agent = options.agent || config.agent || 'claude';

    if (!isValidAgent(agent)) {
      console.error(`Unknown agent "${agent}". Supported: ${getSupportedAgents().join(', ')}`);
      process.exit(1);
    }

    const authMode = config.authMode;
    const envKey = getAgentEnvKey(agent, authMode);

    if (envKey && !process.env[envKey]) {
      console.error(`${envKey} is not set in your environment.`);
      console.error(getAgentEnvHint(agent, authMode));
      process.exit(3);
    }
    if (agent === 'custom' && !isOnPath(customCommandBinary(config.agentCommand))) {
      console.error(config.agentCommand
        ? `The custom agent command's binary (${customCommandBinary(config.agentCommand)}) is not on PATH.`
        : 'AGENT=custom needs agentCommand in .evolve/config.json (code-evolve init --agent custom --agent-command "...").');
      process.exit(3);
    }
    if (await codexLoginMissing(agent, authMode)) {
      console.error('Codex is not logged in.');
      console.error(getAgentEnvHint(agent, authMode));
      process.exit(3);
    }

    const model = resolveModel(agent, options.model, config);

    const projectDir = process.cwd();
    const evolveDir = getEvolveDir();
    const scriptPath = path.join(evolveDir, 'scripts', 'evolve.sh');

    // Persist agent choice + mode. `start` always sets up a local schedule, so
    // the mode is at least 'local' (keep 'both' if CI was also chosen).
    // A saved model belongs to the agent it was chosen for, so a switch of agent drops it.
    const savedModel = modelToSave(config, agent, options.model);
    if (config.mode === 'native') {
      console.warn(NATIVE_REPLACED_WARNING);
    }
    writeConfig({ ...config, agent, authMode, mode: config.mode === 'both' ? 'both' : 'local', model: savedModel });
    // GitHub Actions cycles read MODEL from our workflow only, so a new model goes there too (#195).
    // A workflow it cannot read or write is reported; the local schedule is still installed.
    if (options.model !== undefined) {
      try {
        updateWorkflowModel(projectDir, agent, model);
      } catch (err) {
        console.warn(`⚠ Could not set MODEL in .github/workflows/evolve.yml (${(err as Error).message}); set it there yourself`);
      }
    }

    const envFile = path.join(evolveDir, '.env');
    const customNames = agent === 'custom' ? config.agentEnvVars ?? [] : [];
    const savedKeys = providerKeysKeptFromEnvFile(agent, authMode, readEnvFile(envFile), customNames);
    const savedCredentials = credentialsKeptFromEnvFile(customNames, envFile);
    for (const warning of [...savedKeys.warnings, ...savedCredentials.warnings]) console.warn(`⚠ ${warning}`);
    const agentEnv = { ...savedKeys.kept, ...savedCredentials.kept, ...customAgentEnv(agent, config) };

    // Install cron entry + write .env + schedule.json
    try {
      installLocalSchedule({ agent, authMode, model, hours, projectDir, agentEnv });
    } catch (err) {
      console.error('Failed to install cron job:', err);
      process.exit(1);
    }

    console.log('Saved environment config to .evolve/.env');
    console.log(`Cron job installed: every ${hours} hour${hours > 1 ? 's' : ''}`);
    console.log(`Logs: .evolve/evolve.log`);

    if (options.runNow) {
      console.log('');
      console.log('Running first evolution cycle...');
      console.log('');
      const { spawn } = require('child_process');
      const child = spawn('bash', [scriptPath], {
        stdio: 'inherit',
        cwd: projectDir,
        env: {
          ...process.env,
          EVOLVE_DIR: EVOLVE_DIR_NAME,
          PROJECT_DIR: '.',
          MODEL: model,
          AGENT: agent,
          ...agentEnv,
          ...(authMode === 'oauth' ? { CLAUDE_AUTH_MODE: 'oauth' } : {}),
        },
      });
      child.on('close', (code: number | null) => {
        process.exit(code ?? 1);
      });
    } else {
      console.log('');
      console.log('Evolution engine started. The first cycle will run at the next cron interval.');
      console.log('To run immediately: code-evolve run');
    }
  });

/** Set MODEL in our installed evolve workflow when it is templated for `agent`. */
function updateWorkflowModel(projectDir: string, agent: string, model: string): void {
  const file = path.join(projectDir, '.github', 'workflows', 'evolve.yml');
  const workflow = fs.existsSync(file) && writesInside(file, projectDir) ? fs.readFileSync(file, 'utf8') : '';
  if (!workflow.includes(WORKFLOW_MARKER)) return;
  const workflowAgent = workflowValue(workflow, 'AGENT');
  if (workflowAgent !== agent) {
    console.log(`.github/workflows/evolve.yml runs ${workflowAgent ?? 'another agent'}, so its MODEL was left alone`);
    return;
  }
  if (workflowValue(workflow, 'MODEL') === undefined) {
    console.log('.github/workflows/evolve.yml has no one-line MODEL, so it was left alone (code-evolve upgrade restores it)');
    return;
  }
  const updated = withWorkflowValue(workflow, 'MODEL', workflowModelValue(model));
  if (updated === workflow) return;
  fs.writeFileSync(file, updated);
  console.log('Set MODEL in .github/workflows/evolve.yml; commit and push it so GitHub Actions cycles use it');
}

/** The provider API keys the cron .env carries (outside a login mode). */
export const PROVIDER_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];

function writeEnvFile(envFile: string, model: string, agent: string, authMode: AuthMode | undefined, agentEnv: Record<string, string>): void {
  const entries: Array<[string, string | undefined]> = [];

  // Include the relevant API key, except in a login mode (Claude oauth, Codex chatgpt), where the CLI's login is used
  if (!isLoginAuth(agent, authMode)) {
    // A custom agent's credential of the same name (agentEnv) takes its place.
    for (const name of PROVIDER_KEYS) if (!Object.hasOwn(agentEnv, name)) entries.push([name, process.env[name]]);
  }

  entries.push(['MODEL', model]);
  entries.push(['AGENT', agent]);
  for (const [name, value] of Object.entries(agentEnv)) entries.push([name, value]);
  entries.push(['CLAUDE_AUTH_MODE', authMode || 'api-key']);

  // Preserve PATH so cron can find claude, git, python3
  const agentBinary = agent === 'custom' ? customCommandBinary(agentEnv.AGENT_COMMAND) : agent;
  const shellPath = process.env.PATH ?? '';
  entries.push(['PATH', process.env.npm_lifecycle_event ? pathWithoutNpmScriptEntries(shellPath, process.cwd(), agentBinary) : shellPath]);

  // Cron sources this file with `.`, so each value must be exported (or the engine's
  // child bash never sees it) and single-quoted (so `$`, backticks and `"` stay literal).
  const lines = entries
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([name, value]) => `export ${name}='${value.replace(/'/g, `'\\''`)}'`);

  // `wx` creates the file, so `mode` applies.
  fs.writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
}

/**
 * PATH without the entries npm puts in front of it for a script run (`npx code-evolve start`): the
 * npx cache's node_modules/.bin, the node_modules/.bin of the working directory and each parent, and
 * npm's node-gyp-bin. The npx cache entry stops existing when the cache is cleaned. An entry that
 * holds the agent's binary stays, so an agent CLI installed in the project still runs from cron.
 */
export function pathWithoutNpmScriptEntries(pathValue: string, workingDirectory: string, agentBinary: string): string {
  const addedByNpm = (entry: string): boolean => {
    const parts = entry.split(path.sep);
    if (parts.at(-1) === 'node-gyp-bin') return parts.includes('@npmcli');
    if (!path.isAbsolute(entry) || parts.at(-1) !== '.bin' || parts.at(-2) !== 'node_modules') return false;
    const fromOwner = path.relative(path.resolve(entry, '..', '..'), workingDirectory);
    return parts.includes('_npx') || !(fromOwner === '..' || fromOwner.startsWith(`..${path.sep}`));
  };
  return pathValue
    .split(path.delimiter)
    .filter((entry) => !addedByNpm(entry) || isExecutableFile(path.join(entry, agentBinary)))
    .join(path.delimiter);
}

/** The values in a cron .env, read back from the `export NAME='…'` lines writeEnvFile writes. */
export function readEnvFile(envFile: string): Map<string, string> {
  let text: string;
  try {
    text = fs.readFileSync(envFile, 'utf8');
  } catch {
    return new Map();
  }
  const values = new Map<string, string>();
  for (const [, name, quoted] of text.matchAll(/^export ([A-Za-z_][A-Za-z0-9_]*)='((?:[^']|'\\'')*)'$/gm)) {
    values.set(name, quoted.replace(/'\\''/g, "'"));
  }
  return values;
}

/**
 * The provider API keys (PROVIDER_KEYS) the cron .env already holds that this shell does not set, so
 * rewriting that file keeps them (#199, #201), and a notice for each, never the value. An empty value
 * in the shell counts as not set. A login mode keeps none. Names a custom agent lists (customNames)
 * follow its own rule (credentialsKeptFromEnvFile: an empty value clears). OpenCode names no single
 * key, so it gets a warning when neither the shell nor the .env has one.
 */
export function providerKeysKeptFromEnvFile(agent: string, authMode: AuthMode | undefined, saved: Map<string, string>, customNames: string[] = []): { kept: Record<string, string>; warnings: string[] } {
  if (isLoginAuth(agent, authMode)) return { kept: {}, warnings: [] };
  const kept: Record<string, string> = Object.fromEntries(PROVIDER_KEYS.filter((name) => !customNames.includes(name)).flatMap((name) => {
    const value = saved.get(name);
    return !process.env[name] && value ? [[name, value]] : [];
  }));
  const savedFile = `${EVOLVE_DIR_NAME}/.env`;
  const warnings = Object.keys(kept).map((name) => `${name} is not set in this shell; keeping the value saved in ${savedFile}`);
  if (agent === 'opencode' && !PROVIDER_KEYS.some((name) => process.env[name] || kept[name])) {
    warnings.push(`No provider API key (${PROVIDER_KEYS.join(' or ')}) is set in this shell or saved in ${savedFile}; scheduled OpenCode cycles get none until you set one and run code-evolve start`);
  }
  return { kept, warnings };
}

/**
 * For the credentials a custom agent names (agentEnvVars) that this shell does not set: the values
 * the cron .env already holds, so rewriting that file does not drop them, and a warning for each name.
 */
export function credentialsKeptFromEnvFile(names: string[], envFile: string): { kept: Record<string, string>; warnings: string[] } {
  const unsetNames = names.filter((name) => isEnvVarName(name) && environmentValue(name) === undefined);
  const saved = unsetNames.length > 0 ? readEnvFile(envFile) : new Map<string, string>();
  const savedFile = `${EVOLVE_DIR_NAME}/.env`;
  const warnings = unsetNames.map((name) => saved.get(name)
    ? `${name} is not set in this shell; keeping the value saved in ${savedFile}`
    : `${name} is not set in this shell and no value is saved in ${savedFile}; scheduled cycles won't get it until you set it and run code-evolve start`);
  // Object.fromEntries, because assigning kept['__proto__'] would set no key.
  const kept = Object.fromEntries(unsetNames.flatMap((name) => {
    const savedValue = saved.get(name);
    return savedValue ? [[name, savedValue]] : [];
  }));
  return { kept, warnings };
}

function ensureEnvGitignored(projectDir: string): void {
  const gitignorePath = path.join(projectDir, '.gitignore');
  // The wildcard also covers the temporary file writeEnvFile renames into place.
  const entry = `${EVOLVE_DIR_NAME}/.env*`;

  let content = '';
  if (fs.existsSync(gitignorePath)) {
    content = fs.readFileSync(gitignorePath, 'utf8');
  }

  if (!content.includes(entry)) {
    fs.appendFileSync(gitignorePath, `\n${entry}\n`);
  }
}

