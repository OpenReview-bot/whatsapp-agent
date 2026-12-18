import html, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from content import LANGS

css = open(os.path.join(HERE, 'base.css'), encoding='utf-8').read()
VIS = 'html[data-lang=ar] main[data-l=en],html[data-lang=en] main[data-l=ar]{display:none}'
assert VIS in css, 'base.css language-visibility rule changed; update build.py'
css = css.replace(VIS,
                  'main{display:none}html[data-lang=eg] main[data-l=eg],html[data-lang=sa] main[data-l=sa],html[data-lang=en] main[data-l=en]{display:block}')
css = css.replace('main[data-l=ar]', 'main[dir=rtl]')
css += """
.sw{display:flex;border:1px solid var(--line);border-radius:10px;overflow:hidden;padding:0;min-height:0}
.sw button{background:none;border:0;min-height:42px;padding:0 12px;color:var(--mut);font:inherit;font-size:14px;cursor:pointer}
.sw button[aria-pressed=true]{background:var(--ink);color:var(--bg)}
@media(max-width:860px){.sw{margin-inline-start:auto}}
.pp{margin-top:36px;border-top:2px solid var(--ink)}
.pp .hd{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;padding:12px 0;font-size:14px;font-weight:600;color:var(--mut);border-bottom:1px solid var(--line)}
.pp .hd span:last-child{color:var(--pri)}
.pr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;padding:22px 0;border-bottom:1px solid var(--line);align-items:start}
.pr h3{font-size:19px;margin-bottom:6px}
.pr .p p{color:var(--mut)}
.pr .s{background:var(--gbg);border:1px solid var(--gline);color:var(--gink);border-radius:14px;padding:14px 16px}
@media(max-width:760px){.pp .hd{display:none}.pr{grid-template-columns:minmax(0,1fr);gap:12px}}
.dark .modes p{color:inherit}
.dark .tip{color:var(--fmut)}
.more{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:28px 36px;margin-top:36px}
.more div{border-top:2px solid var(--ink);padding-top:14px}
.more p{color:var(--mut);margin-top:6px;font-size:15px}
@media(max-width:900px){.more{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:600px){.more{grid-template-columns:minmax(0,1fr)}}
.flow.three{grid-template-columns:repeat(3,minmax(0,1fr))}
@media(max-width:980px){.flow.three{grid-template-columns:minmax(0,1fr)}}
.faq details>div .ph{margin-top:2px}
"""

E = html.escape
LOGO = '<svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><rect x="2" y="3" width="24" height="18" rx="7" fill="#047857"/><path d="M8 21 L8 26 L14 21Z" fill="#047857"/><rect x="8" y="10" width="12" height="2.4" rx="1.2" fill="#ECFDF5"/><rect x="8" y="14" width="7" height="2.4" rx="1.2" fill="#A7F3D0"/></svg>'
SW = [('eg', 'مصري', 'ar'), ('sa', 'سعودي', 'ar'), ('en', 'English', 'en')]

def ph(t):
    return f'<div class="ph"><b>{E(t[0])}</b>{E(t[1])}</div>' if t else ''

def bonus_html(b):
    if not b:
        return ''
    return f'<div class="launch-bonus"><strong>{E(b["title"])}</strong>{E(b["body"])}<small>{E(b["note"])}</small></div>'

def page(k, c):
    d = 'rtl' if k != 'en' else 'ltr'
    lang = 'ar' if k != 'en' else 'en'
    i = lambda s: f'{k}-{s}'
    o = []
    sw = ''.join(f'<button type="button" data-switch="{a}" lang="{l}" aria-pressed="{str(a==k).lower()}">{b}</button>' for a, b, l in SW)
    links = ''.join(f'<a href="#{i(a)}">{E(b)}</a>' for a, b in c['nav'])
    o.append(f'<main data-l="{k}" dir="{d}" lang="{lang}">')
    o.append(f'<nav><div class="in"><a class="logo" href="#{i("top")}">{LOGO}Fable</a><div class="links">{links}</div><div class="sw" role="group" aria-label="{E(c["swlabel"])}">{sw}</div><a class="btn p" href="#{i("demo")}">{E(c["navcta"])}</a></div></nav>')
    h = c['hero']; ch = h['chat']
    facts = ''.join(f'<li>{E(x)}</li>' for x in h['facts'])
    bub = lambda cls, t, tm: f'<div class="b {cls}">{E(t)}<time>{tm}</time></div>'
    o.append(f'''<header class="hero" id="{i("top")}"><div class="txt"><h1>{E(h["h1"])}</h1><p class="lead">{E(h["lead"])}</p>
<div class="cta"><a class="btn p" href="#{i("demo")}">{E(h["cta1"])}</a><a class="btn g" href="#{i("pain")}">{E(h["cta2"])}</a></div><ul class="facts">{facts}</ul></div>
<div class="pic" aria-label="{E(h["aria"])}"><div class="stage"><div class="phone"><div class="screen">
<div class="chead"><span class="av">{E(ch["av"])}</span><div><b>{E(ch["store"])}</b><small>{E(ch["status"])}</small></div></div>
<div class="msgs">{bub("in",ch["in1"],"1:12")}{bub("in",ch["in2"],"1:12")}{bub("in",ch["in3"],"1:12")}<div class="fuse">{E(ch["fuse"])}</div>{bub("out",ch["out1"],"1:12")}{bub("out",ch["out2"],"1:13")}{bub("in",ch["in4"],"1:14")}</div></div></div>
<div class="draft"><span class="tag">{E(ch["tag"])}</span><p>{E(ch["dp"])}</p><div class="q">{E(ch["dq"])}</div><div class="acts"><span>{E(ch["a1"])}</span><span>{E(ch["a2"])}</span></div></div></div>
<p class="note">{E(ch["note"])}</p></div></header>''')
    p = c['pains']
    rows = ''.join(f'<div class="pr"><div class="p"><h3>{E(t)}</h3><p>{E(a)}</p></div><div class="s">{E(b)}</div></div>' for t, a, b in p['rows'])
    o.append(f'<section class="band" id="{i("pain")}"><div class="in"><h2>{E(p["h2"])}</h2><p class="lead">{E(p["lead"])}</p><div class="pp"><div class="hd"><span>{E(p["l1"])}</span><span>{E(p["l2"])}</span></div>{rows}</div></div></section>')
    m = c['control']
    ms = ''.join(f'<div class="m{n+1}"><h3>{E(t)}</h3><p>{E(x)}</p></div>' for n, (t, x) in enumerate(m['modes']))
    o.append(f'<section class="band dark" id="{i("control")}"><div class="in"><h2>{E(m["h2"])}</h2><p class="lead">{E(m["lead"])}</p><div class="modes">{ms}</div><p class="tip">{E(m["tip"])}</p></div></section>')
    mo = c['more']
    it = ''.join(f'<div><h3>{E(x[0])}{(" <span class=wip>"+E(x[2])+"</span>") if len(x)>2 else ""}</h3><p>{E(x[1])}</p></div>' for x in mo['items'])
    o.append(f'<section class="band"><div class="in"><h2>{E(mo["h2"])}</h2><div class="more">{it}</div></div></section>')
    s = c['start']
    st = ''.join(f'<div><i></i><h3>{E(t)}</h3><p>{E(x)}</p></div>' for t, x in s['items'])
    o.append(f'<section class="band alt" id="{i("start")}"><div class="in"><h2>{E(s["h2"])}</h2><p class="lead">{E(s["lead"])}</p><div class="flow three">{st}</div></div></section>')
    of = c['offer']
    cards = ''
    for n, cd in enumerate(of['cards']):
        lis = ''.join(f'<li>{E(x)}</li>' for x in cd['items'])
        price = f'<p><strong>{E(cd["price"])}</strong></p>' if cd.get('price') else ''
        cards += f'<div{" class=main" if n==0 else ""}><h3>{E(cd["t"])}</h3>{price}{ph(cd.get("ph"))}{bonus_html(cd.get("bonus"))}<ul>{lis}</ul>{ph(cd.get("ph2"))}</div>'
    sm = of.get('summary')
    summary_html = f'<div class="launch-summary"><strong>{E(sm["title"])}</strong>{bonus_html(sm["bonus"])}<p>{E(sm["note"])}</p></div>' if sm else ''
    o.append(f'<section class="band" id="{i("offer")}"><div class="in"><h2>{E(of["h2"])}</h2><p class="lead">{E(of["lead"])}</p><div class="offer">{cards}</div>{summary_html}</div></section>')
    f = c['faq']; qs = f['items']; half = (len(qs) + 1) // 2
    def det(q):
        link = f'<p><a href="{E(q[3][0])}">{E(q[3][1])}</a></p>' if len(q) > 3 and q[3] else ''
        body = ''.join(f'<p>{E(x)}</p>' for x in q[1]) + link + ph(q[2] if len(q) > 2 else None)
        return f'<details><summary>{E(q[0])}</summary><div>{body}</div></details>'
    o.append(f'<section class="band alt" id="{i("faq")}"><div class="in"><h2>{E(f["h2"])}</h2><div class="faq"><div>{"".join(det(q) for q in qs[:half])}</div><div>{"".join(det(q) for q in qs[half:])}</div></div></div></section>')
    dm = c['demo']
    o.append(f'<section class="band dark" id="{i("demo")}"><div class="in end"><div><h2>{E(dm["h2"])}</h2><p class="lead">{E(dm["lead"])}</p></div><div class="cta"><a class="btn w" href="#{i("demo")}">{E(dm["cta"])}</a>{ph(dm["ph"])}</div></div></section>')
    o.append(f'<footer><div class="in"><span>{E(c["foot"][0])}</span><span>{E(c["foot"][1])}</span></div></footer></main>')
    return '\n'.join(o)

head = '''<!DOCTYPE html>
<html lang="ar" dir="rtl" data-lang="eg">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fable landing page</title>
<meta name="claude:search" content="A sales landing page in Egyptian Arabic, Saudi Arabic and English for an AI sales agent that answers business customers on WhatsApp, installed and run for the business owner. Visitors read the everyday problems it solves, how the owner stays in control, how setup works, the offer and a long FAQ. Warm paper background with deep forest bands and a chat mock-up as the hero picture.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+Arabic:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>''' + css + '''</style>
</head>
<body>
'''
script = '''<script>
{
  const root = document.documentElement;
  const keys = ['eg', 'sa', 'en'];
  const set = l => {
    root.dataset.lang = l; root.lang = l === 'en' ? 'en' : 'ar'; root.dir = l === 'en' ? 'ltr' : 'rtl';
    try { localStorage.setItem('fable-lp-lang', l); } catch (e) {}
  };
  let l = 'eg';
  try { const v = localStorage.getItem('fable-lp-lang'); if (keys.includes(v)) l = v; } catch (e) {}
  const h = location.hash.slice(1, 3);
  if (keys.includes(h)) l = h;
  set(l);
  document.querySelectorAll('[data-switch]').forEach(b => b.addEventListener('click', () => {
    const n = b.dataset.switch;
    set(n);
    const f = document.querySelector('main[data-l="' + n + '"] [data-switch="' + n + '"]');
    if (f) f.focus({ preventScroll: true });
    const m = location.hash.match(/^#(eg|sa|en)(-.*)?$/);
    if (m) { try { history.replaceState(null, '', '#' + n + (m[2] || '')); } catch (e) { location.hash = n; } }
    window.scrollTo(0, 0);
  }));
  window.addEventListener('hashchange', () => {
    const k = location.hash.slice(1, 3);
    if (keys.includes(k) && k !== root.dataset.lang) set(k);
  });
}
</script>
</body>
</html>
'''
out = head + '\n'.join(page(k, LANGS[k]) for k in ['eg', 'sa', 'en']) + '\n' + script
open(os.path.join(HERE, '..', 'index.html'), 'w', encoding='utf-8').write(out)
print('ok', len(out))
