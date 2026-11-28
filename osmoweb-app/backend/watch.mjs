import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backendDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(backendDir, 'src');

let building = false;
let pending = false;
let debounceTimer = null;

function runBuild() {
    if (building) {
        pending = true;
        return;
    }
    building = true;
    pending = false;
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: backendDir,
        stdio: 'inherit',
    });
    child.on('exit', (code) => {
        building = false;
        if (code !== 0) {
            console.error(`[backend watch] build exited with code ${code}`);
        } else {
            console.log('[backend watch] build succeeded');
        }
        if (pending) {
            runBuild();
        }
    });
}

runBuild();

watch(srcDir, { recursive: true }, (_eventType, filename) => {
    if (!filename || !filename.endsWith('.ts')) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        console.log(`[backend watch] change detected in ${filename}, rebuilding...`);
        runBuild();
    }, 200);
});
