/* Copies static renderer assets into dist/ after tsc (tsc only emits .js)
   and FAILS THE BUILD if any renderer JS has a syntax error. */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const src = path.join(__dirname, '..', 'src', 'renderer');
const dst = path.join(__dirname, '..', 'dist', 'renderer');

fs.mkdirSync(dst, { recursive: true });
let n = 0;
for (const f of fs.readdirSync(src)) {
    if (!/\.(html|css|js)$/.test(f)) continue;
    const from = path.join(src, f);
    // syntax-gate every .js before it can reach the app
    if (f.endsWith('.js')) {
        try {
            execFileSync(process.execPath, ['--check', from], { stdio: 'pipe' });
        } catch (e) {
            console.error('\nSYNTAX ERROR in renderer/' + f + ':\n' + e.stderr.toString());
            process.exit(1);
        }
    }
    fs.copyFileSync(from, path.join(dst, f));
    n++;
}
console.log(`copied ${n} renderer asset(s) -> dist/renderer (syntax OK)`);
