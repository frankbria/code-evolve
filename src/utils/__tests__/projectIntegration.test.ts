import fs from 'fs';
import os from 'os';
import path from 'path';
import { MANAGED_SECTION_BEGIN, MANAGED_SECTION_END, installOperatorSkills, withManagedSection, withoutManagedSection, workflowValue, withWorkflowValue, workflowModelValue } from '../projectIntegration';
import { getOperatorSkillsDir } from '../paths';

const section = 'code-evolve is installed in .evolve/.';

describe('withManagedSection', () => {
  it('creates the marked section in an empty file', () => {
    expect(withManagedSection('', section)).toBe(`${MANAGED_SECTION_BEGIN}\n${section}\n${MANAGED_SECTION_END}\n`);
  });

  it('appends after existing content, separated by a blank line', () => {
    expect(withManagedSection('# Project\n\nRules.\n', section)).toBe(
      `# Project\n\nRules.\n\n${MANAGED_SECTION_BEGIN}\n${section}\n${MANAGED_SECTION_END}\n`
    );
  });

  it('replaces an existing section in place, so re-running is idempotent', () => {
    const once = withManagedSection('# Project\n', section);
    const replaced = withManagedSection(`${once}\nAfter.\n`, 'new text');
    expect(replaced).toBe(`# Project\n\n${MANAGED_SECTION_BEGIN}\nnew text\n${MANAGED_SECTION_END}\n\nAfter.\n`);
    expect(withManagedSection(once, section)).toBe(once);
  });
});

describe('workflowValue / withWorkflowValue / workflowModelValue', () => {
  const workflow = 'jobs:\n  evolve:\n    env:\n      AGENT: claude\n      MODEL: claude-sonnet-4-6\n    steps: []\n';
  const model = (line: string) => workflowValue(`env:\n  MODEL:${line}\n`, 'MODEL');

  it('reads the job-level value, or undefined when there is no such line', () => {
    expect(workflowValue(workflow, 'AGENT')).toBe('claude');
    expect(workflowValue(workflow, 'MODEL')).toBe('claude-sonnet-4-6');
    expect(workflowValue('jobs: {}\n', 'MODEL')).toBeUndefined();
    expect(workflowValue(workflow.replace(/\n/g, '\r\n'), 'AGENT')).toBe('claude');
  });

  it('unquotes the value and drops a trailing comment, the way YAML reads it', () => {
    expect(model(" ''")).toBe('');
    expect(model('')).toBe('');
    expect(model(' ""')).toBe('');
    expect(model(' "o4-mini"  # old')).toBe('o4-mini');
    expect(model(" 'it''s # not a comment'")).toBe("it's # not a comment");
    expect(model(' o4-mini # old')).toBe('o4-mini');
    expect(model(' >-')).toBeUndefined();
    expect(model(' |')).toBeUndefined();
  });

  it('sets one line and leaves the rest, writing the value as is ($ stays literal)', () => {
    expect(withWorkflowValue(workflow, 'MODEL', 'claude-opus-4-6')).toBe(workflow.replace('claude-sonnet-4-6', 'claude-opus-4-6'));
    expect(withWorkflowValue(workflow, 'MODEL', "'$&x'")).toBe(workflow.replace('claude-sonnet-4-6', () => "'$&x'"));
    expect(withWorkflowValue('env:\n  MODEL:\n', 'MODEL', 'x')).toBe('env:\n  MODEL: x\n');
  });

  it("writes an empty model as '' (#187) and quotes one YAML would misread as a JSON string", () => {
    expect(workflowModelValue('')).toBe("''");
    expect(workflowModelValue('anthropic/claude-sonnet-4-6')).toBe('anthropic/claude-sonnet-4-6');
    expect(workflowModelValue('openai/gpt-5@2026')).toBe('openai/gpt-5@2026');
    expect(workflowModelValue("a: b # it's")).toBe('"a: b # it\'s"');
    expect(workflowModelValue('@acme/model')).toBe('"@acme/model"');
    expect(workflowModelValue('foo\nbar')).toBe('"foo\\nbar"');
    expect(workflowModelValue('foo:')).toBe('"foo:"');
    expect(workflowModelValue('a:b')).toBe('a:b');
    for (const scalar of ['null', 'True', 'off', '1.10', '-', '.inf']) expect(workflowModelValue(scalar)).toBe(`"${scalar}"`);
  });

  it('round-trips: what workflowModelValue writes, workflowValue reads back', () => {
    for (const m of ['', 'claude-opus-4-6', "a: b # it's", 'null', '$&x', '@acme/model', 'foo\nbar', 'say "hi"\\']) {
      expect(workflowValue(withWorkflowValue(workflow, 'MODEL', workflowModelValue(m)), 'MODEL')).toBe(m);
    }
  });
});

describe('withoutManagedSection', () => {
  it('restores the original content exactly', () => {
    const original = '# Project\n\nRules.\n';
    expect(withoutManagedSection(withManagedSection(original, section))).toBe(original);
  });

  it('returns an empty string when the section was the whole file', () => {
    expect(withoutManagedSection(withManagedSection('', section))).toBe('');
  });

  it('leaves files without a section untouched', () => {
    expect(withoutManagedSection('# Project\n')).toBe('# Project\n');
  });
});

describe('installOperatorSkills', () => {
  it('skips a skill directory it cannot write (an agent sandbox) and reports only the ones it wrote', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'code-evolve-skills-'));
    fs.mkdirSync(path.join(project, '.agents'));
    fs.chmodSync(path.join(project, '.agents'), 0o555);
    try {
      const result = installOperatorSkills(project, getOperatorSkillsDir());
      expect(result.installedDirs).toEqual(['.claude/skills']);
      expect(result.skipped).toEqual([expect.stringMatching(/^\.agents\/skills \(not writable here: EACCES\)$/)]);
      expect(result.createdDirs).not.toContain('.agents/skills');
      expect(fs.existsSync(path.join(project, '.claude/skills/evolve-setup/SKILL.md'))).toBe(true);
    } finally {
      fs.chmodSync(path.join(project, '.agents'), 0o755);
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});
