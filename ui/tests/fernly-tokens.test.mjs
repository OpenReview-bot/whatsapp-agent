import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

void test('legacy component aliases consume the product-owned palette and fonts', () => {
  const css = read('src/fernly-tokens.css');
  for (const [token, role] of Object.entries({
    '--fy-a':'--brand-primary','--fy-800':'--brand-primary-hover','--fy-readable-muted':'--text-muted',
    '--fy-font':'--font-product-sans','--fy-font-heading':'--font-product-sans','--fy-mark-bg':'--agent-bubble-border',
    '--fy-warning-text':'--mode-copilot-text'
  })) assert.ok(css.includes(token + ': var(' + role + ');'), token);
  assert.match(css, /--fy-card-radius: var\(--product-radius\)/);
  assert.match(css, /--fy-line-height: 1\.5/);
});

void test('dashboard, settings and public authentication use the shared visual identity', () => {
  const css = read('src/index.css');
  assert.match(css, /@import ["']\.\/fernly-tokens\.css["']/);
  assert.match(css, /@import ["']@fontsource\/inter/);
  assert.match(css, /@import ["']@fontsource\/jetbrains-mono/);
  assert.match(css, /@import ["']@fontsource\/noto-sans-arabic/);
  assert.match(css, /--wa-green:\s*var\(--fy-700\)/);
  assert.match(css, /--wa-shell:\s*var\(--background\)/);
  assert.match(css, /--wa-surface:\s*var\(--card\)/);
  assert.match(css, /font-family:\s*var\(--fy-font\)/);
  assert.match(read('src/components/persona-settings.css'), /--ps-background:\s*var\(--background\)/);
  assert.match(read('src/components/persona-settings.css'), /--ps-green:\s*var\(--fy-700\)/);
  assert.match(read('src/components/owner-access.css'), /background:\s*var\(--background\)/);
  for (const path of ['src/index.css', 'src/components/persona-settings.css', 'src/components/owner-access.css', 'src/components/funnel-page.css', 'src/components/broadcast-studio.css', 'src/brand-brain.css']) {
    assert.doesNotMatch(read(path), /#(?:008069|006b57|00a884|111b21|54656f)\b/i, path);
  }
});

const luminance = (hex) => {
  const channels = hex.slice(1).match(/../g).map(x => parseInt(x, 16) / 255)
    .map(x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
};

void test('settings helper copy has readable line measures and AA contrast on Warm Paper surfaces', () => {
  const css = read('src/components/persona-settings.css');
  const tokens = read('src/components/layout/product-tokens.css');
  const muted = /--text-muted:\s*(#[\da-f]{6});/i.exec(tokens)?.[1];
  assert.ok(muted, 'missing accessible secondary text token');
  for (const background of ['#ecfdf5', '#f7f7f5', '#ffffff', '#efece6']) {
    assert.ok((luminance(background) + .05) / (luminance(muted) + .05) >= 4.5, background);
  }
  assert.match(css, /--ps-muted:\s*var\(--fy-readable-muted\)/);
  assert.match(css, /\.wa-ps-card h2 \+ p,\.wa-ps-card-head p\s*\{[^}]*max-inline-size:\s*58ch/);
  assert.match(css, /\.wa-ps-context-note\s*\{[^}]*max-inline-size:\s*58ch/);
  assert.match(css, /\.wa-voice-design > p\.wa-ps-context-note\s*\{[^}]*max-inline-size:\s*44ch/);
  assert.match(css, /\.wa-voice-list small\s*\{[^}]*color:\s*var\(--ps-muted\)/);
});

void test('Brand Brain uses accessible muted text and bounds prose measures without narrowing forms', () => {
  const css = read('src/brand-brain.css');
  assert.match(css, /\.bb-page\s*\{[^}]*--wa-muted:\s*var\(--fy-readable-muted\)/);
  assert.match(css, /\.bb-heading p,\.bb-section-head p\s*\{[^}]*max-inline-size:\s*48ch/);
  assert.match(css, /p\.bb-muted\s*\{[^}]*max-inline-size:\s*38ch/);
});

void test('selected conversations and inspector body copy preserve readability', () => {
  const css = read('src/index.css');
  assert.match(css, /\.wa-chat-item\.is-selected \.wa-chat-primary time\s*\{[^}]*color:\s*var\(--fy-readable-muted\)/);
  assert.match(css, /\.wa-chat-item\.is-selected \.wa-chat-preview\s*\{[^}]*color:\s*var\(--fy-readable-muted\)/);
  for (const selector of [/\.wa-agent-empty p/, /\.wa-agent-hint/, /\.wa-memory-item/, /\.wa-incoming-context p/, /\.wa-reason-details p/]) {
    const rule = new RegExp(selector.source + '\\s*\\{([^}]*)\\}').exec(css)?.[1];
    assert.ok(rule, selector.source);
    assert.match(rule, /font-size:\s*13px/);
  }
});

void test('Campaign Studio uses a readable role scale, bounded brief fields and distinct preset controls', () => {
  const css=read('src/components/broadcast-studio.css');
  const tokens=read('src/fernly-tokens.css');
  assert.match(tokens,/--fy-font-heading: var\(--font-product-sans\)/);
  assert.match(tokens,/--fy-line-height-ar:\s*1\.6/);
  assert.match(css,/\.bs-brief \.wa-broadcast-fields\s*\{[^}]*max-inline-size:\s*600px/);
  assert.match(css,/\.bs-page \.wa-tool-note\s*\{[^}]*font-size:\s*14px/);
  assert.match(css,/\.bs-preset-chip\s*\{[^}]*background:\s*var\(--muted\)/);
  assert.match(css,/background:\s*var\(--fy-field-surface\)/);
});

void test('the access gate headline reads as light text on the brand panel', () => {
  const css = read('src/components/owner-access.css');
  const tokens = read('src/components/layout/product-tokens.css');
  // A global :where(h1) rule paints headings in the dark foreground; on the green panel that is about 3:1.
  assert.match(css, /\.wa-owner-brand-content h1\s*\{[^}]*color:\s*var\(--fy-on-primary\)/);
  const brand = /--brand-primary:\s*(#[\da-f]{6});/i.exec(tokens)?.[1];
  const surface = /--bg-surface:\s*(#[\da-f]{6});/i.exec(tokens)?.[1];
  assert.ok(brand && surface, 'missing brand or surface token');
  assert.ok((luminance(surface) + .05) / (luminance(brand) + .05) >= 4.5, 'on-primary text on the brand fill');
});
