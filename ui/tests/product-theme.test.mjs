import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL('../'+path, import.meta.url),'utf8');
const tokens = {
  '--bg-canvas':'#f7f7f5','--bg-surface':'#ffffff','--bg-subtle':'#efece6','--border-subtle':'#e4e4e0',
  '--text-primary':'#18181b','--text-muted':'#52525b','--brand-primary':'#047857','--brand-primary-hover':'#065f46',
  '--agent-bubble-bg':'#ecfdf5','--agent-bubble-border':'#d1fae5','--agent-bubble-text':'#064e3b',
  '--mode-autopilot-text':'#047857','--mode-autopilot-bg':'#ecfdf5','--mode-autopilot-border':'#a7f3d0',
  '--mode-copilot-text':'#b45309','--mode-copilot-bg':'#fffbeb','--mode-copilot-border':'#fde68a',
  '--mode-human-text':'#6d28d9','--mode-human-bg':'#f5f3ff','--mode-human-border':'#ddd6fe'
};
void test('Warm Paper & Forest Slate defines all exact semantic roles and Tailwind bindings', () => {
  const css = read('src/components/layout/product-tokens.css').toLowerCase();
  for (const [token,value] of Object.entries(tokens)) {
    assert.ok(css.includes(token+': '+value+';'),token);
    assert.ok(css.includes('--color-'+token.slice(2)+': var('+token+');'), 'Tailwind '+token);
  }
  assert.match(css,/--background:\s*var\(--bg-canvas\)/);
  assert.match(css,/--primary:\s*var\(--brand-primary\)/);
  assert.match(read('src/index.css'),/@import ["']\.\/components\/layout\/product-tokens\.css/);
});
void test('all three chat modes have explicit styles and outgoing and incoming bubbles use separate roles', () => {
  const css=read('src/components/layout/inbox-saas.css');
  for (const mode of ['autopilot','copilot','human']) {
    assert.match(css,new RegExp('wa-mode-trigger\\.is-'+mode+'[\\s\\S]*?var\\(--mode-'+mode+'-bg\\)'));
    assert.match(css,new RegExp('wa-mode-'+mode));
  }
  assert.match(css,/\.wa-message\.is-outbound \.wa-bubble[^}]*var\(--agent-bubble-bg\)/);
  assert.match(css,/\.wa-message\.is-inbound \.wa-bubble[^}]*var\(--bg-subtle\)/);
});
void test('fonts and initial locale match the product contract', () => {
  const css=read('src/index.css');
  for(const family of ['inter','jetbrains-mono','noto-sans-arabic']) assert.ok(css.includes('@fontsource/'+family+'/'));
  assert.doesNotMatch(css+read('src/fernly-tokens.css')+read('src/components/layout/product-tokens.css')+read('package.json'),/ibm[ -]plex/i);
  assert.match(read('index.html'),/<html lang="en" dir="ltr">/);
});
void test('the chat filters wrap onto a second line instead of clipping behind a hidden scrollbar', () => {
  const css=read('src/components/layout/inbox-saas.css');
  assert.match(css,/\.wa-app \.saas-shell \.wa-filters\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css,/\.wa-app \.saas-shell \.wa-filters\s*\{[^}]*overflow:\s*visible/);
});
