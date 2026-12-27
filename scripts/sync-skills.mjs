/** Install this checkout's playbook. Keep local modifications recoverable. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const root = fileURLToPath(new URL('../', import.meta.url));
const source = fs.readFileSync(path.join(root, 'skills/local-montage/SKILL.md'));
const check = process.argv.includes('--check');
for (const base of ['.codex/skills', '.claude/skills', '.gemini/config/skills']) {
  const dir = path.join(os.homedir(), base, 'local-montage');
  const target = path.join(dir, 'SKILL.md');
  const matches = () => fs.existsSync(target) && fs.readFileSync(target).equals(source);
  if (!matches() && !check) {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink() || fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('Linked skill, inspect ' + target);
    if (fs.existsSync(target)) fs.copyFileSync(target, target + '.' + randomUUID() + '.bak');
    const temp = target + '.' + randomUUID();
    fs.writeFileSync(temp, source, { flag: 'wx' });
    fs.renameSync(temp, target);
  }
  if (!matches()) throw Error('Missing or stale ' + target);
  console.log('Verified', target);
}
