import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
for (const dir of ['bin', 'lib'])
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.mjs')))
    execFileSync(process.execPath, ['--check', `${dir}/${file}`], { stdio: 'inherit' });
console.error('CLI syntax checks passed');
