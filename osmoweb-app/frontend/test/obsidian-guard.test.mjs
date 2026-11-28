import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const FRONTEND_ROOT = resolve(__dirname, '..');
const SRC_ROOT = join(FRONTEND_ROOT, 'src');

function walkFiles(dir, out = []) {
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walkFiles(full, out);
        else out.push(full);
    }
    return out;
}

describe('Obsidian Instrument Panel & RF UI Safety Guards', () => {
    it('self-hosts Inter Variable and JetBrains Mono Variable fonts with zero external CDNs', () => {
        const obsidianCss = readFileSync(join(SRC_ROOT, 'styles', 'obsidian.css'), 'utf8');
        assert.match(obsidianCss, /@fontsource-variable\/inter\/index\.css/);
        assert.match(obsidianCss, /@fontsource-variable\/jetbrains-mono\/index\.css/);

        const files = [join(FRONTEND_ROOT, 'index.html'), ...walkFiles(SRC_ROOT)];
        for (const f of files) {
            const text = readFileSync(f, 'utf8');
            assert.ok(!/fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr|unpkg\.com/i.test(text), `External CDN detected in ${f}`);
        }
    });

    it('avoids generic Tailwind slate/gray backgrounds and pure #ffffff in Vue components', () => {
        const vueFiles = walkFiles(join(SRC_ROOT, 'components')).filter((f) => f.endsWith('.vue'));
        assert.ok(vueFiles.length >= 6, 'Expected Obsidian Vue components');
        for (const f of vueFiles) {
            const text = readFileSync(f, 'utf8');
            assert.ok(!/\bbg-(?:slate|gray)-\d{2,3}\b/.test(text), `Forbidden slate/gray utility class in ${f}`);
            assert.ok(!/\b(?:bg|text)-\[#ffffff\]/i.test(text), `Forbidden pure #ffffff utility in ${f}`);
        }
    });

    it('preserves RF containment interlocks in BtsControlPanel, XmassControlDeck, and LteEnbDeck', () => {
        const btsPanel = readFileSync(join(SRC_ROOT, 'components', 'BtsControlPanel.vue'), 'utf8');
        assert.match(btsPanel, /rfSafetyConfirmed/, 'BtsControlPanel must retain RF containment interlock');

        const xmassDeck = readFileSync(join(SRC_ROOT, 'components', 'XmassControlDeck.vue'), 'utf8');
        assert.match(xmassDeck, /paShieldConfirmed/, 'XmassControlDeck must retain PA containment interlock');
        assert.match(xmassDeck, /rfContainmentConfirmed/, 'XmassControlDeck must send rfContainmentConfirmed when arming PA');

        const lteDeck = readFileSync(join(SRC_ROOT, 'components', 'LteEnbDeck.vue'), 'utf8');
        assert.match(lteDeck, /rfContainmentConfirmed/, 'LteEnbDeck must retain LTE RF containment interlock');
    });

    it('never stores Nemotron AI API keys in frontend source or localStorage', () => {
        const files = walkFiles(SRC_ROOT);
        for (const f of files) {
            const text = readFileSync(f, 'utf8');
            assert.ok(!/AI_API_KEY/i.test(text), `AI_API_KEY must stay strictly backend-only (${f})`);
            assert.ok(!/localStorage[^;\n]*api[_-]?key/i.test(text), `API key must never be stored in localStorage (${f})`);
        }
    });

    it('wires CoreOpsDeck, SignalingDeck, XmassControlDeck, LteEnbDeck, UsdrRficDeck, SpectrumWaterfall, and NemotronCopilot in OsmoMain', () => {
        const mainVue = readFileSync(join(SRC_ROOT, 'components', 'OsmoMain.vue'), 'utf8');
        for (const sym of ['CoreOpsDeck', 'SignalingDeck', 'XmassControlDeck', 'LteEnbDeck', 'UsdrRficDeck', 'SpectrumWaterfall', 'NemotronCopilot', 'log.logLevel']) {
            assert.ok(mainVue.includes(sym), `OsmoMain.vue missing expected integration symbol: ${sym}`);
        }
        assert.ok(!mainVue.includes('log.level'), 'OsmoMain.vue must use log.logLevel (not undefined log.level)');
    });

    it('contains zero fake/synthetic UI triggers or dead ThemeToggle/light-theme files', () => {
        assert.equal(existsSync(join(SRC_ROOT, 'components', 'ThemeToggle.vue')), false);
        assert.equal(existsSync(join(SRC_ROOT, 'styles', 'theme-toggle.scss')), false);
        assert.equal(existsSync(join(SRC_ROOT, 'styles', 'theme.scss')), false);

        const files = walkFiles(SRC_ROOT);
        for (const f of files) {
            const text = readFileSync(f, 'utf8');
            assert.ok(!/generateSyntheticFrame|injectSignalingDemo|CAL PREVIEW|Demo: Attach|Demo: Reject|['"]synthetic['"]|['"]dry-run['"]/.test(text), `Forbidden fake/demo UI artifact in ${f}`);
        }
    });
});
