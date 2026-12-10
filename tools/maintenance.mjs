// Sirali bakim kapisi: her adimin ham ciktisi ve cikis kodu saklanir.
import { spawn } from 'node:child_process';
import { mkdirSync, createWriteStream, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = join(root, '.cache', 'maintenance', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(dir, { recursive: true });
const steps = [
  ['lint', ['node_modules/eslint/bin/eslint.js', '.']],
  ['unit', ['--test', 'test/**/*.test.js']],
  ['purge', ['test/e2e/features-purge.e2e.mjs']],
  ['cleanup-regressions', ['test/e2e/cleanup-regressions.e2e.mjs']],
  ['worker-interruption', ['test/e2e/worker-interruption.e2e.mjs']],
  ['cookie-identity', ['test/e2e/cookie-identity.e2e.mjs']],
  ['startup-diagnostics', ['test/e2e/startup-diagnostics.e2e.mjs']],
  ['spa-url', ['test/e2e/spa-url.e2e.mjs']],
  ['site-access', ['test/e2e/site-erisimi.e2e.mjs']],
  ['rules', ['test/e2e/features-rules.e2e.mjs']],
  ['options', ['test/e2e/features-options.e2e.mjs']],
  ['system', ['test/e2e/features-system.e2e.mjs']],
  ['incognito', ['test/e2e/features-incognito.e2e.mjs']]
];
const report = { node: process.version, platform: process.platform, started: new Date().toISOString(), steps: [] };
console.log(`Bakim kayitlari: ${dir}`);
for (const [name, args] of steps) {
  console.log(`Calisiyor: ${name}`);
  const started = Date.now();
  const log = createWriteStream(join(dir, `${name}.log`));
  // Kritik takimlar daima kendi gecici profillerini kullanir.
  const env = { ...process.env };
  delete env.GT_PROFILE;
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let error;
    child.stdout.on('data', data => log.write(data));
    child.stderr.on('data', data => log.write(data));
    child.on('error', err => { error = err.message; });
    child.on('close', (code, signal) => log.end(() => resolve({ code, signal, error })));
  });
  const entry = { name, ...result, status: result.code === 0 && !result.error ? 'passed' : 'failed', durationMs: Date.now() - started };
  report.steps.push(entry);
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(`${entry.status.toUpperCase()}: ${name} (${Math.round(entry.durationMs / 1000)} sn)`);
}
report.finished = new Date().toISOString();
report.passed = report.steps.every(step => step.status === 'passed');
writeFileSync(join(dir, 'summary.json'), JSON.stringify(report, null, 2));
console.log(`Sonuc: ${report.steps.filter(step => step.status === 'passed').length}/${steps.length} adim gecti`);
if (!report.passed) process.exitCode = 1;
