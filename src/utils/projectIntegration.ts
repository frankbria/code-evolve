import fs from 'fs';
import path from 'path';
import { EVOLVE_DIR_NAME } from './paths';

/** Agent skill directories that operator skills are installed into, relative to the project. */
export const AGENT_SKILL_DIRS = ['.claude/skills', '.agents/skills'];

/**
 * Embedded in templates/workflows/*.yml (keep in sync) so refresh and eject recognize the workflows
 * code-evolve installed, whichever version wrote them, and never touch a user's same-named file.
 */
export const WORKFLOW_MARKER = 'code-evolve:managed';

/**
 * The value of the evolve workflow's job-level `NAME:` line (AGENT, MODEL), unquoted and without a trailing
 * comment, or undefined when it has none or the value is a block scalar (`|`, `>`). An empty value is ''. A double-quoted value is read as JSON
 * (what workflowModelValue writes); YAML-only escapes in it are kept as written.
 */
export function workflowValue(workflow: string, name: string): string | undefined {
  const raw = workflow.match(new RegExp(`^ *${name}:(.*)$`, 'm'))?.[1].trim();
  if (raw === undefined || /^[|>]/.test(raw)) return undefined;
  const quoted = raw.match(/^'((?:[^']|'')*)'|^"((?:[^"\\]|\\.)*)"/);
  if (quoted?.[1] !== undefined) return quoted[1].replace(/''/g, "'");
  if (quoted) {
    try {
      return JSON.parse(`"${quoted[2]}"`);
    } catch {
      return quoted[2];
    }
  }
  return raw.replace(/(^|\s+)#.*$/, '');
}

/** The evolve workflow with its job-level `NAME:` line set to `value`, a YAML value written as is. */
export function withWorkflowValue(workflow: string, name: string, value: string): string {
  return workflow.replace(new RegExp(`^( *${name}:).*$`, 'm'), (_, prefix: string) => `${prefix} ${value}`);
}

/**
 * `model` as a workflow MODEL value: '' when empty (#187), plain when YAML reads it back as the same
 * string, else a JSON string (a valid YAML double-quoted scalar, with line breaks and control characters escaped).
 */
export function workflowModelValue(model: string): string {
  if (model === '') return "''";
  const plain = /^[\w./+-](?:[\w./:@+-]*[\w./@+-])?$/.test(model) && !/^(?:[-+.\d]|(?:null|true|false|yes|no|on|off|y|n)$)/i.test(model);
  return plain ? model : JSON.stringify(model);
}

/**
 * False when `file` is a symlink, or a symlinked directory below `root` would land the write outside
 * where `root` really lives: git could neither show nor restore what the refresh overwrote there.
 * `root` itself may be a symlink (a symlinked .evolve, which the engine supports).
 */
export function writesInside(file: string, root: string): boolean {
  // A symlinked managed file is left alone even inside the project: it may point at a user-owned file.
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  let existing = file;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const target = fs.realpathSync(existing);
  const realRoot = fs.realpathSync(root);
  return target === realRoot || target.startsWith(realRoot + path.sep);
}

export const MANAGED_SECTION_BEGIN = '<!-- code-evolve:begin -->';
export const MANAGED_SECTION_END = '<!-- code-evolve:end -->';

/** Lines init, start and eject manage in the project's .gitignore. */
export const MANAGED_GITIGNORE_LINES = [
  '# code-evolve ephemeral files',
  `${EVOLVE_DIR_NAME}/ISSUES_TODAY.md`,
  `${EVOLVE_DIR_NAME}/ISSUE_RESPONSE.md`,
  `${EVOLVE_DIR_NAME}/.env`,
  `${EVOLVE_DIR_NAME}/.env*`,
  `${EVOLVE_DIR_NAME}/evolve.log`,
  `${EVOLVE_DIR_NAME}/schedule.json`,
  `${EVOLVE_DIR_NAME}/evidence/`,
];

// Wrapped at 80 columns with blank lines around the markers, the way \`deno fmt\` writes
// Markdown: a Deno project's format check reads this file.
const AGENTS_SECTION = `
## code-evolve

This project evolves autonomously with code-evolve. Its engine and state live in
\`${EVOLVE_DIR_NAME}/\`.

- Run a cycle with the \`evolve-run\` skill from inside your session, or headless
  with \`npx code-evolve run\`.
- Don't edit the paths listed in \`${EVOLVE_DIR_NAME}/scripts/protected-paths.txt\`
  (IDENTITY.md, scripts/, skills/, the evolve workflows): the engine restores
  them after every agent call.
- \`${EVOLVE_DIR_NAME}/vision.md\` and \`${EVOLVE_DIR_NAME}/spec.md\` describe what is being built.
`;

const sectionPattern = new RegExp(
  `\\n?${escapeRegExp(MANAGED_SECTION_BEGIN)}[\\s\\S]*?${escapeRegExp(MANAGED_SECTION_END)}\\n?`
);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Returns `content` with the code-evolve section set to `section` (replaced if present, else appended). */
export function withManagedSection(content: string, section: string): string {
  const block = `${MANAGED_SECTION_BEGIN}\n${section}\n${MANAGED_SECTION_END}\n`;
  if (content.includes(MANAGED_SECTION_BEGIN)) {
    return content.replace(sectionPattern, (match) => (match.startsWith('\n') ? `\n${block}` : block));
  }
  if (content === '') return block;
  return `${content.endsWith('\n') ? content : `${content}\n`}\n${block}`;
}

/** Returns `content` without the code-evolve section and the blank line that separated it. */
export function withoutManagedSection(content: string): string {
  if (!content.includes(MANAGED_SECTION_BEGIN)) return content;
  return content.replace(sectionPattern, '').replace(/\n\n$/, '\n');
}

function operatorSkillNames(operatorSkillsDir: string): string[] {
  return fs
    .readdirSync(operatorSkillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(operatorSkillsDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name);
}

/** Frontmatter line that marks a skill directory as installed (and owned) by code-evolve. */
export const MANAGED_SKILL_MARKER = 'managed-by: code-evolve';

function frontmatter(skillFile: string): string {
  // Accepts CRLF too: a checkout with core.autocrlf must not make our skills look user-owned.
  const match = fs.readFileSync(skillFile, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  return match ? match[1] : '';
}

/** Owned only if the marker is in the frontmatter (a user's skill could mention it in its body). */
function isManagedSkill(skillPath: string): boolean {
  const skillFile = path.join(skillPath, 'SKILL.md');
  return fs.existsSync(skillFile) && frontmatter(skillFile).split(/\r?\n/).some((line) => line.trim() === MANAGED_SKILL_MARKER);
}

function isSymlink(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** True if <relativeDir> or any directory above it (inside the project) is a symlink. */
function crossesSymlink(projectDir: string, relativeDir: string): boolean {
  const parts = relativeDir.split('/');
  return parts.some((_, index) => {
    const candidate = path.join(projectDir, ...parts.slice(0, index + 1));
    return fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink();
  });
}

export interface SkillInstallResult {
  installed: string[];
  /** The agent skill directories the skills were actually written to. */
  installedDirs: string[];
  skipped: string[];
  /** Skill directories (and their parents) that did not exist before; eject may remove them. */
  createdDirs: string[];
}

/**
 * Copies each operator skill into every agent skill directory. Earlier code-evolve copies are
 * replaced; a same-named skill the user wrote is left alone, and a skill directory reached
 * through a symlink is skipped (writing through it would change files outside the project).
 */
export function installOperatorSkills(projectDir: string, operatorSkillsDir: string): SkillInstallResult {
  const names = operatorSkillNames(operatorSkillsDir);
  const result: SkillInstallResult = { installed: names, installedDirs: [], skipped: [], createdDirs: [] };
  for (const skillDir of AGENT_SKILL_DIRS) {
    if (crossesSymlink(projectDir, skillDir)) {
      result.skipped.push(`${skillDir} (symlinked directory)`);
      continue;
    }
    const createdDirs = [path.dirname(skillDir), skillDir].filter((dir) => !fs.existsSync(path.join(projectDir, dir)));
    try {
      for (const name of names) {
        const destination = path.join(projectDir, skillDir, name);
        if (fs.existsSync(destination) && !isManagedSkill(destination)) {
          result.skipped.push(`${skillDir}/${name} (not installed by code-evolve)`);
          continue;
        }
        fs.rmSync(destination, { recursive: true, force: true });
        fs.cpSync(path.join(operatorSkillsDir, name), destination, { recursive: true });
      }
    } catch (error) {
      // An agent sandbox can make a skill directory read-only (Codex does for .agents/): report it, don't crash.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EROFS' && code !== 'EACCES' && code !== 'EPERM') throw error;
      result.skipped.push(`${skillDir} (not writable here: ${code})`);
      // Directories created before the failure stay recorded, so eject can still remove them.
      result.createdDirs.push(...createdDirs.filter((dir) => fs.existsSync(path.join(projectDir, dir))));
      continue;
    }
    result.createdDirs.push(...createdDirs);
    result.installedDirs.push(skillDir);
  }
  return result;
}

/** Removes the operator skills code-evolve installed (never a user's own), and the skill dirs
 * init created once they are empty. */
export function removeOperatorSkills(projectDir: string, operatorSkillsDir: string, createdPaths: string[]): void {
  const names = operatorSkillNames(operatorSkillsDir);
  for (const skillDir of AGENT_SKILL_DIRS) {
    if (crossesSymlink(projectDir, skillDir)) continue;
    for (const name of names) {
      const skillPath = path.join(projectDir, skillDir, name);
      if (isManagedSkill(skillPath)) fs.rmSync(skillPath, { recursive: true, force: true });
    }
    for (const dir of [skillDir, path.dirname(skillDir)]) {
      if (createdPaths.includes(dir)) removeIfEmpty(path.join(projectDir, dir));
    }
  }
}

function removeIfEmpty(directory: string): void {
  if (fs.existsSync(directory) && fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
}

/**
 * Agent instruction files that should carry the code-evolve section: AGENTS.md always, and
 * CLAUDE.md when it exists without importing AGENTS.md (Claude Code then ignores AGENTS.md).
 */
function instructionFiles(projectDir: string): string[] {
  const files = [path.join(projectDir, 'AGENTS.md')];
  const claudeFile = path.join(projectDir, 'CLAUDE.md');
  if (fs.existsSync(claudeFile) && !fs.readFileSync(claudeFile, 'utf8').includes('@AGENTS.md')) files.push(claudeFile);
  return files;
}

/** Adds or refreshes the code-evolve section; returns the files it created. Symlinked
 * instruction files are skipped, since they usually point at instructions shared across projects. */
export function upsertAgentInstructions(projectDir: string): string[] {
  const created: string[] = [];
  for (const file of instructionFiles(projectDir)) {
    if (isSymlink(file)) continue;
    const existed = fs.existsSync(file);
    const content = existed ? fs.readFileSync(file, 'utf8') : '';
    fs.writeFileSync(file, withManagedSection(content, AGENTS_SECTION));
    if (!existed) created.push(path.basename(file));
  }
  return created;
}

/** Removes the code-evolve section; deletes the file only if init created it and nothing else remains. */
export function removeAgentInstructions(projectDir: string, createdPaths: string[]): void {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = path.join(projectDir, name);
    if (!fs.existsSync(file) || isSymlink(file)) continue;
    const remaining = withoutManagedSection(fs.readFileSync(file, 'utf8'));
    if (remaining.trim() === '' && createdPaths.includes(name)) fs.rmSync(file);
    else fs.writeFileSync(file, remaining);
  }
}
