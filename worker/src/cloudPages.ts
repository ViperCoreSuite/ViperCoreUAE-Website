/**
 * Server-rendered pages for the cloud add-ons. They wear the POS's own
 * language (creamCharcoal): cream paper, charcoal ink, hairlines, status colour
 * only where it means something. No frameworks, no web fonts (system stack),
 * every interpolated value escaped.
 */

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

const inr = (n: unknown) =>
  `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const BASE_CSS = `
:root{--bg:#EEE5DA;--ink:#262424;--muted:#6B6B6B;--rule:rgba(38,36,36,.14);--ok:#3F6B4A;--err:#9A3B2E;--warn:#A66A2D}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:44rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}
h1{font-size:1.75rem;line-height:1.2;letter-spacing:-.02em;margin:0}
h2{font-size:1rem;margin:2rem 0 .5rem}
p{margin:.25rem 0}.muted{color:var(--muted)}.small{font-size:.875rem}
.num{font-variant-numeric:tabular-nums}
.row{display:flex;justify-content:space-between;gap:1rem;align-items:baseline;padding:.6rem 0;border-top:1px solid var(--rule)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:.5rem;vertical-align:middle}
button,.btn{font:inherit;min-height:44px;padding:0 1.1rem;border-radius:.5rem;border:1px solid var(--ink);background:var(--ink);color:var(--bg);font-weight:600;cursor:pointer}
input,textarea{font:inherit;width:100%;min-height:44px;padding:.55rem .75rem;border:1px solid var(--ink);border-radius:.5rem;background:transparent;color:var(--ink)}
label{font-size:.875rem;font-weight:600;display:block;margin:1rem 0 .35rem}
a{color:inherit}
footer{margin-top:3rem;font-size:.8rem;color:var(--muted)}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;

function shell(title: string, body: string, extraCss = "", script = "") {
  return `<!doctype html><html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex"><style>${BASE_CSS}${extraCss}</style></head>
<body><main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

export function notFoundPage(message: string) {
  return shell("Not available", `<h1>Not available</h1><p class="muted">${esc(message)}</p>`);
}

export function menuPage(outlet: Record<string, any>, items: Array<Record<string, any>>) {
  const groups = new Map<string, Array<Record<string, any>>>();
  for (const it of items) {
    const k = it.category || "Menu";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(it);
  }
  const sections = [...groups.entries()].map(([cat, list]) => `
    <h2>${esc(cat)}</h2>
    ${list.map((it) => `
      <div class="row${it.available ? "" : " off"}">
        <span><span class="dot" style="background:${it.veg ? "var(--ok)" : "var(--err)"}" title="${it.veg ? "Veg" : "Non-veg"}" aria-label="${it.veg ? "Veg" : "Non-veg"}"></span>${esc(it.name)}</span>
        <span class="num">${it.available ? inr(it.price) : "Sold out"}</span>
      </div>`).join("")}`).join("");
  return shell(
    `${outlet.name || "Menu"} · Menu`,
    `<h1>${esc(outlet.name || "Menu")}</h1>
     ${outlet.address ? `<p class="muted small">${esc(outlet.address)}</p>` : ""}
     <p class="muted small">Live from the counter. ${esc(outlet.price_note || "Prices as charged at the counter.")}</p>
     ${sections || `<p class="muted" style="margin-top:2rem">The menu is being updated. Please ask at the counter.</p>`}
     <footer>Menu by ViperCore</footer>`,
    `.off{color:var(--muted)}`
  );
}

export function feedbackPage(outlet: Record<string, any>, till: string, billno: number, error = "") {
  const choices = [1, 2, 3, 4, 5]
    .map((n) => `<label class="r"><input type="radio" name="rating" value="${n}" required><span>${n}</span></label>`)
    .join("");
  return shell(
    `Rate your visit · ${outlet.name || ""}`,
    `<h1>How was your visit?</h1>
     <p class="muted">${esc(outlet.name || "")}${billno ? ` · bill ${billno}` : ""}</p>
     <form method="post">
       <input type="hidden" name="till" value="${esc(till)}"><input type="hidden" name="b" value="${billno}">
       <fieldset style="border:0;padding:0;margin:1.5rem 0 0">
         <legend class="small" style="font-weight:600">Your rating (1 is poor, 5 is great)</legend>
         <div class="rs">${choices}</div>
       </fieldset>
       <label for="c">Anything we should know? (optional)</label>
       <textarea id="c" name="comment" rows="4" maxlength="500"></textarea>
       ${error ? `<p class="small" role="alert" style="color:var(--err)">${esc(error)}</p>` : ""}
       <p style="margin-top:1.25rem"><button type="submit">Send</button></p>
     </form>
     <footer>Feedback goes straight to the owner.</footer>`,
    `.rs{display:flex;gap:.5rem;margin-top:.5rem}.r{margin:0;flex:1}.r input{position:absolute;opacity:0;width:1px;height:1px}
     .r span{display:flex;align-items:center;justify-content:center;min-height:52px;border:1px solid var(--rule);border-radius:.5rem;font-weight:600;font-size:1.1rem;cursor:pointer}
     .r input:checked+span{background:var(--ink);color:var(--bg);border-color:var(--ink)}.r input:focus-visible+span{outline:2px solid var(--ink);outline-offset:2px}`
  );
}

export function thanksPage(outlet: Record<string, any>) {
  return shell("Thank you", `<h1>Thank you.</h1><p class="muted">Your feedback is with ${esc(outlet.name || "the owner")}.</p>`);
}

/** Owner dashboard: a static shell; data comes from /owner/api/overview with the session token. */
export function ownerPage() {
  const script = `
const $=(s)=>document.querySelector(s);const app=$('#app');
const inr=(n)=>'₹'+Number(n||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
const esc=(v)=>String(v??'').replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const localDate=()=>{const d=new Date();return new Date(d.getTime()-d.getTimezoneOffset()*6e4).toISOString().slice(0,10)};
const bills=(n)=>(n||0)+(Number(n)===1?' bill':' bills');
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const dayLabel=(iso)=>{const p=String(iso||'').split('-');return p.length===3?p[2]+' '+(MON[Number(p[1])-1]||p[1]):String(iso||'');};
const METHOD={cash:'Cash',card:'Card',upi:'UPI',other:'Other'};const method=(m)=>METHOD[m]||String(m||'Other').replace(/^./,c=>c.toUpperCase());
const ago=(s)=>{if(!s)return 'never';const m=Math.round((Date.now()-Date.parse(s.replace(' ','T')+'Z'))/6e4);return m<2?'just now':m<60?m+' min ago':m<1440?Math.round(m/60)+' h ago':Math.round(m/1440)+' days ago'};
function login(msg){app.innerHTML='<h1>Owner dashboard</h1><p class="muted">Sales from every outlet, as the tills sync.</p><form id="f"><label for="e">Email</label><input id="e" type="email" autocomplete="username" required><label for="p">Password</label><input id="p" type="password" autocomplete="current-password" required>'+(msg?'<p class="small" role="alert" style="color:var(--err)">'+esc(msg)+'</p>':'')+'<p style="margin-top:1.25rem"><button>Sign in</button></p><p class="muted small">Set the email and password on the till: Settings, Cloud and online.</p></form>';
 $('#f').onsubmit=async(e)=>{e.preventDefault();const r=await fetch('/owner/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:$('#e').value,password:$('#p').value})});const d=await r.json().catch(()=>({}));if(!d.success)return login(d.message||'Could not sign in.');localStorage.setItem('vc_owner',d.token);load(7)}}
async function load(days){const t=localStorage.getItem('vc_owner');if(!t)return login();app.innerHTML='<p class="muted">Loading…</p>';
 const r=await fetch('/owner/api/overview?days='+days+'&today='+localDate(),{headers:{Authorization:'Bearer '+t}});const d=await r.json().catch(()=>({}));
 if(!d.success){localStorage.removeItem('vc_owner');return login(d.message)}
 let h='<div class="top"><h1>Owner dashboard</h1><span class="small muted">'+esc(d.email)+' · <a href="#" id="out">Sign out</a></span></div><p class="tabs small">'+[1,7,30].map(n=>'<a href="#" data-d="'+n+'"'+(n===d.days?' aria-current="true"':'')+'>'+(n===1?'Today':'Last '+n+' days')+'</a>').join('')+'</p>';
 for(const o of d.outlets){const max=Math.max(1,...o.series.map(s=>s.sales));const total=o.series.reduce((a,s)=>a+s.sales,0);const nBills=o.series.reduce((a,s)=>a+s.bills,0);
  h+='<section><h2 class="on">'+esc(o.outlet.name||'Outlet')+'</h2><p class="muted small">Last sync '+ago(o.outlet.lastSyncAt)+(o.outlet.menuPublic?' · <a href="/m/'+esc(o.outlet.slug)+'" target="_blank" rel="noopener">online menu</a>':'')+'</p>';
  h+='<div class="kpis"><div><p class="muted small">Today</p><p class="k num">'+inr(o.today.sales)+'</p><p class="muted small num">'+bills(o.today.bills)+'</p></div><div><p class="muted small">Yesterday</p><p class="k num">'+inr(o.yesterday&&o.yesterday.sales)+'</p><p class="muted small num">'+bills(o.yesterday&&o.yesterday.bills)+'</p></div><div><p class="muted small">'+(d.days===1?'Today':'Last '+d.days+' days')+'</p><p class="k num">'+inr(total)+'</p><p class="muted small num">'+bills(nBills)+'</p></div></div>';
  h+='<h3>Sales by day</h3>'+(o.series.length?o.series.map(s=>'<div class="bar"><span class="num small">'+esc(dayLabel(s.date))+'</span><span class="track"><span style="width:'+(s.sales/max*100).toFixed(1)+'%"></span></span><span class="num small">'+inr(s.sales)+'</span></div>').join(''):'<p class="muted small">No sales synced in this period.</p>');
  h+='<h3>Payments</h3>'+(o.payments.length?o.payments.map(p=>'<div class="row small"><span>'+esc(method(p.method))+'</span><span class="num">'+inr(p.sales)+' · '+bills(p.bills)+'</span></div>').join(''):'<p class="muted small">None yet.</p>');
  h+='<h3>Top items</h3>'+(o.topItems.length?o.topItems.map(i=>'<div class="row small"><span>'+esc(i.name)+'</span><span class="num">'+i.qty+' sold · '+inr(i.sales)+'</span></div>').join(''):'<p class="muted small">None yet.</p>');
  h+='<h3>Customer feedback</h3>'+(o.feedback.count?'<p class="small"><span class="num">'+o.feedback.average+'</span> out of 5 from '+o.feedback.count+(Number(o.feedback.count)===1?' rating':' ratings')+'</p>':'<p class="muted small">'+(o.outlet.feedbackEnabled?'No ratings yet.':'Feedback QR on receipts is off on the till.')+'</p>')+o.feedback.recent.map(f=>'<div class="row small"><span>'+'<span class="dot" style="background:'+(f.rating>=4?'var(--ok)':f.rating<=2?'var(--err)':'var(--warn)')+'"></span>'+f.rating+'/5 '+esc(f.comment||'')+'</span><span class="muted num">bill '+f.billno+'</span></div>').join('');
  h+='</section>'}
 if(!d.outlets.length)h+='<p class="muted">No outlets yet. Turn on cloud sync on the till.</p>';
 app.innerHTML=h;$('#out').onclick=(e)=>{e.preventDefault();localStorage.removeItem('vc_owner');login()};
 document.querySelectorAll('[data-d]').forEach(a=>a.onclick=(e)=>{e.preventDefault();load(Number(a.dataset.d))})}
load(7);`;
  return shell(
    "ViperCore owner dashboard",
    `<div id="app"></div>`,
    `.top{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;flex-wrap:wrap}
     .tabs{display:flex;gap:1.25rem;margin:1rem 0 0;border-bottom:1px solid var(--rule);padding-bottom:.5rem}.tabs a{text-decoration:none;color:var(--muted)}.tabs a[aria-current]{color:var(--ink);font-weight:600}
     h2.on{font-size:1.25rem;margin-top:2.25rem}h3{font-size:.875rem;margin:1.75rem 0 .25rem}
     .kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;margin-top:1rem;border-top:1px solid var(--rule);padding-top:.75rem}.k{font-size:1.35rem;font-weight:600;margin:.1rem 0}
     .bar{display:grid;grid-template-columns:3.2rem 1fr 7rem;gap:.75rem;align-items:center;padding:.3rem 0}.bar>span:last-child{text-align:right}
     .track{height:8px;background:var(--rule);border-radius:4px;overflow:hidden}.track span{display:block;height:100%;background:var(--ink)}
     @media (max-width:520px){.kpis{grid-template-columns:1fr 1fr}}`,
    script
  );
}
