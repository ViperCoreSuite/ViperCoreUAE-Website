import { readOptions } from "./menuOptions";
/**
 * Server-rendered pages for the cloud add-ons. They wear the POS's own
 * language (creamCharcoal): cream paper, charcoal ink, hairlines, status colour
 * only where it means something. No frameworks, no web fonts (system stack),
 * every interpolated value escaped.
 */

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export const inr = (n: unknown) =>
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

export function shell(title: string, body: string, extraCss = "", script = "") {
  return `<!doctype html><html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex"><style>${BASE_CSS}${extraCss}</style></head>
<body><main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

export function notFoundPage(message: string) {
  return shell("Not available", `<h1>Not available</h1><p class="muted">${esc(message)}</p>`);
}

export type MenuOrdering = { slug: string; token: string; tableLabel: string } | { closed: true } | null;

/**
 * The public menu. With `ordering` (a valid table QR on an outlet that takes
 * orders) each available item gets an Add control, a bar at the foot shows
 * the running total, and "Review order" opens the note / name / phone form.
 */
export function menuPage(outlet: Record<string, any>, items: Array<Record<string, any>>, ordering: MenuOrdering = null) {
  const canOrder = Boolean(ordering && "token" in ordering);
  // Add-ons (Extra cheese) are not rows of their own: each is listed under
  // the items it goes on, from that item's add-on groups.
  const addons = new Map<number, Record<string, any>>();
  for (const it of items) if (it.is_addon) addons.set(Number(it.item_id), it);
  const optionsOf = (it: Record<string, any>) => readOptions(it.options)
    .map((g) => ({
      n: g.name,
      min: g.min,
      max: g.max,
      o: g.ids.map((id) => addons.get(id)).filter((a) => a && a.available).map((a) => ({ i: Number(a!.item_id), n: String(a!.name), p: Number(a!.price) || 0 })),
    }))
    .filter((g) => g.o.length > 0);
  const groups = new Map<string, Array<Record<string, any>>>();
  for (const it of items) {
    if (it.is_addon) continue;
    const k = it.category || "Menu";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(it);
  }
  const sections = [...groups.entries()].map(([cat, list]) => `
    <h2>${esc(cat)}</h2>
    ${list.map((it) => {
      const opts = it.available ? optionsOf(it) : [];
      // A required choice (a size, a crust) with nothing left makes the item itself unavailable.
      const lacking = it.available && readOptions(it.options).some((g) => g.min > 0 && (opts.find((o) => o.n === g.name)?.o.length ?? 0) < g.min);
      if (lacking) it = { ...it, available: 0 };
      const orderable = canOrder && it.available && Number.isFinite(Number(it.item_id));
      const extras = opts.length
        ? `<span class="muted small extras">${esc(opts.map((g) => `${g.n}: ${g.o.map((o) => `${o.n}${o.p ? ` +${inr(o.p)}` : ""}`).join(", ")}`).join(" · "))}</span>`
        : "";
      return `
      <div class="row${it.available ? "" : " off"}"${orderable ? ` data-id="${Number(it.item_id)}" data-name="${esc(it.name)}" data-price="${Number(it.price) || 0}"${opts.length ? ` data-opts="${esc(JSON.stringify(opts))}"` : ""}` : ""}>
        <span><span class="dot" style="background:${it.veg ? "var(--ok)" : "var(--err)"}" title="${it.veg ? "Veg" : "Non-veg"}" aria-label="${it.veg ? "Veg" : "Non-veg"}"></span>${esc(it.name)}${extras}</span>
        <span class="end"><span class="num">${it.available ? inr(it.price) : "Sold out"}</span>${orderable ? `<span class="q"></span>` : ""}</span>
      </div>`;
    }).join("")}`).join("");

  let intro = `<p class="muted small">Live from the counter. ${esc(outlet.price_note || "Prices as charged at the counter.")}</p>`;
  let tail = "";
  let script = "";
  let css = `.off{color:var(--muted)}.end{display:inline-flex;align-items:center;gap:.75rem;flex-shrink:0}.extras{display:block;margin:.15rem 0 0 1.1rem}`;
  if (ordering && "closed" in ordering) {
    intro += `<p class="small" style="margin-top:.75rem">Ordering from the table is not available right now. Please order with the staff.</p>`;
  }
  if (ordering && "token" in ordering) {
    intro = `<p class="small" style="margin-top:.5rem"><strong>${esc(ordering.tableLabel)}</strong> · order from your phone. The staff confirm every order.</p>` + intro;
    tail = `
     <section id="rev" hidden aria-labelledby="rev-h">
       <h2 id="rev-h" style="font-size:1.25rem">Your order</h2>
       <div id="lines"></div>
       <div class="row"><strong>Total</strong><strong class="num" id="tot"></strong></div>
       <p class="muted small">${esc(outlet.price_note || "")}</p>
       <form id="of" novalidate>
         <label for="on">Your name</label><input id="on" name="name" autocomplete="name" maxlength="60" required>
         <label for="op">Mobile number</label><input id="op" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" required>
         <label for="onote">Note for the kitchen (optional)</label><textarea id="onote" name="note" rows="3" maxlength="200" placeholder="Less spicy, no onion…"></textarea>
         <p id="oerr" class="small" role="alert" style="color:var(--err)"></p>
         <p class="acts"><button type="submit" id="send">Place order</button><button type="button" class="sec" id="back">Back to menu</button></p>
       </form>
     </section>
     <div class="bar" id="bar" hidden><span class="num" id="sum"></span><button type="button" id="review">Review order</button></div>
     <div id="ord" data-slug="${esc(ordering.slug)}" data-t="${esc(ordering.token)}" hidden></div>`;
    css += `
     .q button,.sec{min-height:44px;min-width:44px;padding:0 .9rem;background:transparent;color:var(--ink);border:1px solid var(--ink);font-weight:600}
     .q .n{display:inline-block;min-width:1.75rem;text-align:center;font-variant-numeric:tabular-nums}
     .q{display:inline-flex;align-items:center;gap:.25rem}
     .bar{position:fixed;left:0;right:0;bottom:0;display:flex;justify-content:space-between;align-items:center;gap:1rem;padding:.75rem max(1.25rem,calc((100vw - 44rem)/2 + 1.25rem));background:var(--bg);border-top:1px solid var(--rule)}
     .acts{display:flex;gap:.75rem;flex-wrap:wrap;margin-top:1.25rem}
     .opt{padding:.25rem 0 1rem;border-bottom:1px solid var(--rule)}
     .opt h3{font-size:.9rem;margin:.75rem 0 .4rem}
     .opt .ch{display:flex;flex-wrap:wrap;gap:.5rem}
     .opt .ch button{min-height:44px;padding:0 .9rem;background:transparent;color:var(--ink);border:1px solid var(--rule);font-weight:500}
     .opt .ch button[aria-pressed="true"]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
     .sub{display:block;color:var(--muted);font-size:.875rem}
     main{padding-bottom:6rem}`;
    script = ORDER_SCRIPT;
  }
  return shell(
    `${outlet.name || "Menu"} · Menu`,
    `<div id="menu"><h1>${esc(outlet.name || "Menu")}</h1>
     ${outlet.address ? `<p class="muted small">${esc(outlet.address)}</p>` : ""}
     ${intro}
     ${sections || `<p class="muted" style="margin-top:2rem">The menu is being updated. Please ask at the counter.</p>`}
     <footer>Menu by ViperCore</footer></div>${tail}`,
    css,
    script
  );
}

// Client side of the ordering menu. Plain JS, no framework; the cart lives in
// sessionStorage so a reload does not lose it. Every price shown here is
// re-checked by the server against the synced menu.
const ORDER_SCRIPT = `
const $=(s)=>document.querySelector(s);const ord=$('#ord');const slug=ord.dataset.slug,t=ord.dataset.t;const KEY='vc_cart2_'+slug+'_'+t;
const inr=(n)=>'₹'+Number(n||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
const esc=(v)=>String(v??'').replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rows=[...document.querySelectorAll('[data-id]')];
const info=new Map();const extra=new Map();
for(const r of rows){let opts=[];try{opts=JSON.parse(r.dataset.opts||'[]')}catch(e){opts=[]}
 info.set(r.dataset.id,{name:r.dataset.name,price:Number(r.dataset.price),opts});for(const g of opts)for(const o of g.o)extra.set(String(o.i),o)}
// The cart is a list of lines: an item, the add-ons chosen for it, how many.
let cart=[];try{cart=JSON.parse(sessionStorage.getItem(KEY)||'[]')}catch(e){cart=[]}
if(!Array.isArray(cart))cart=[];
cart=cart.filter((l)=>l&&info.has(String(l.id))&&l.q>0&&Array.isArray(l.a)&&l.a.every((a)=>extra.has(String(a))));
const save=()=>{try{sessionStorage.setItem(KEY,JSON.stringify(cart))}catch(e){}};
const qtyOf=(id)=>cart.filter((l)=>String(l.id)===String(id)).reduce((n,l)=>n+l.q,0);
const linePrice=(l)=>info.get(String(l.id)).price+l.a.reduce((s,a)=>s+extra.get(String(a)).p,0);
function addLine(id,a){const key=a.slice().sort().join(',');const hit=cart.find((l)=>String(l.id)===String(id)&&l.a.slice().sort().join(',')===key);
 if(qtyOf(id)>=20)return;if(hit)hit.q+=1;else cart.push({id:Number(id),a,q:1})}
function dropOne(id){for(let i=cart.length-1;i>=0;i--){if(String(cart[i].id)===String(id)){cart[i].q-=1;if(cart[i].q<=0)cart.splice(i,1);return}}}
function control(r){const id=r.dataset.id,q=qtyOf(id),name=esc(r.dataset.name),el=r.querySelector('.q');
 el.innerHTML=q?'<button type="button" data-d="-1" aria-label="One less '+name+'">−</button><span class="n" aria-live="polite">'+q+'</span><button type="button" data-d="1" aria-label="One more '+name+'">+</button>':'<button type="button" data-d="1" aria-label="Add '+name+'">Add</button>';}
function totals(){let n=0,s=0;for(const l of cart){n+=l.q;s+=l.q*linePrice(l)}return{n,s}}
function paint(){rows.forEach(control);const{n,s}=totals();$('#bar').hidden=n===0||!$('#rev').hidden;$('#sum').textContent=n+(n===1?' item · ':' items · ')+inr(s);save()}
// An item with add-ons asks which ones before it is added.
function choose(r){const old=document.querySelector('.opt');if(old)old.remove();const id=r.dataset.id,it=info.get(id);const picked=new Set();
 const box=document.createElement('div');box.className='opt';
 function draw(msg){box.innerHTML=it.opts.map((g,gi)=>'<h3>'+esc(g.n)+' <span class="muted">'+(g.min>0&&g.max===1?'choose one':g.min>0?'choose at least '+g.min:g.max?'up to '+g.max:'optional')+'</span></h3><div class="ch">'+g.o.map((o)=>'<button type="button" data-g="'+gi+'" data-o="'+o.i+'" aria-pressed="'+picked.has(o.i)+'">'+esc(o.n)+(o.p?' +'+inr(o.p):'')+'</button>').join('')+'</div>').join('')
  +'<p class="small" role="alert" style="color:var(--err);margin-top:.5rem">'+esc(msg||'')+'</p><p class="acts" style="margin-top:.5rem"><button type="button" data-ok="1">Add to order</button><button type="button" class="sec" data-no="1">Cancel</button></p>'}
 box.addEventListener('click',(e)=>{const b=e.target.closest('button');if(!b)return;
  if(b.dataset.no){box.remove();return}
  if(b.dataset.ok){for(const g of it.opts){const n=g.o.filter((o)=>picked.has(o.i)).length;if(n<g.min){draw(g.min===1?'Choose one from '+g.n+'.':'Choose at least '+g.min+' from '+g.n+'.');return}}
   addLine(id,[...picked]);box.remove();paint();return}
  const g=it.opts[Number(b.dataset.g)],o=Number(b.dataset.o);
  if(picked.has(o))picked.delete(o);else{const chosen=g.o.filter((x)=>picked.has(x.i));if(g.max===1)chosen.forEach((x)=>picked.delete(x.i));else if(g.max&&chosen.length>=g.max)return;picked.add(o)}
  draw('')});
 draw('');r.after(box);box.querySelector('button').focus()}
document.addEventListener('click',(e)=>{const b=e.target.closest('.q button');if(!b)return;const r=b.closest('[data-id]');const id=r.dataset.id;
 if(Number(b.dataset.d)<0)dropOne(id);else if(info.get(id).opts.length)return choose(r);else addLine(id,[]);paint()});
function review(){const{s}=totals();$('#lines').innerHTML=cart.map((l)=>{const i=info.get(String(l.id));
  const subs=l.a.map((a)=>'<span class="sub">+ '+esc(extra.get(String(a)).n)+'</span>').join('');
  return '<div class="row"><span>'+l.q+' × '+esc(i.name)+subs+'</span><span class="num">'+inr(l.q*linePrice(l))+'</span></div>'}).join('');
 $('#tot').textContent=inr(s);$('#menu').hidden=true;$('#rev').hidden=false;$('#bar').hidden=true;window.scrollTo(0,0);$('#on').focus()}
$('#review').onclick=review;$('#back').onclick=()=>{$('#rev').hidden=true;$('#menu').hidden=false;paint()};
$('#of').onsubmit=async(e)=>{e.preventDefault();const err=$('#oerr');err.textContent='';const btn=$('#send');btn.disabled=true;btn.textContent='Sending…';
 try{const r=await fetch('/o/'+encodeURIComponent(slug),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({t,items:cart.map((l)=>({id:l.id,qty:l.q,addons:l.a})),name:$('#on').value,phone:$('#op').value,note:$('#onote').value})});
  const d=await r.json().catch(()=>({}));if(!d.success){err.textContent=d.message||'Could not send the order. Please try again.';return}
  cart=[];save();location.href=d.statusUrl}catch(x){err.textContent='No connection. Please try again.'}finally{btn.disabled=false;btn.textContent='Place order'}};
paint();`;

/** What the guest sees after ordering; polls the status JSON while the order is open. */
export function orderStatusPage(outlet: Record<string, any>, order: Record<string, any>, view: Record<string, any>, slug: string, key: string) {
  const steps = [["pending", "Sent"], ["accepted", "Accepted"], ["preparing", "Being prepared"], ["ready", "Ready"]];
  const items = Array.isArray(order.items) ? order.items : [];
  const initial = JSON.stringify({ status: view.status, label: view.label, reason: view.reason, stale: view.stale }).replace(/</g, "\\u003c");
  const script = `
const $=(s)=>document.querySelector(s);const box=$('#st');const url=box.dataset.url;const ORDER=['pending','accepted','preparing','ready','completed'];
const DESC={pending:'Waiting for the staff to confirm your order.',accepted:'The kitchen has your order.',preparing:'Your food is being prepared.',ready:'Your order is ready. It will be with you shortly.',completed:'Enjoy your meal.',rejected:'The restaurant could not take this order.',cancelled:'This order was cancelled.'};
function show(d){$('#sl').textContent=d.label;let desc=DESC[d.status]||'';if(d.reason&&(d.status==='rejected'||d.status==='cancelled'))desc+=' '+d.reason;
 if(d.stale)desc='The restaurant has not confirmed this order yet. Please ask the staff.';$('#sd').textContent=desc;
 const at=ORDER.indexOf(d.status);document.querySelectorAll('[data-step]').forEach(li=>{const i=ORDER.indexOf(li.dataset.step);li.className=at<0?'todo':i<at?'done':i===at?'now':'todo'});
 return ['completed','rejected','cancelled'].includes(d.status)||d.stale}
let wait=8000;const started=Date.now();
async function tick(){try{const r=await fetch(url,{cache:'no-store'});const d=await r.json();if(d.success&&show(d))return}catch(e){}
 if(Date.now()-started>30*60000)wait=60000;setTimeout(tick,wait)}
const t=$('#at');if(t){const d=new Date(t.dataset.utc.replace(' ','T')+'Z');if(!isNaN(d))t.textContent=d.toLocaleTimeString('en-IN',{hour:'numeric',minute:'2-digit'})}
if(!show(${initial}))setTimeout(tick,wait);`;
  return shell(
    `Your order · ${outlet.name || ""}`,
    `<h1>${esc(outlet.name || "Your order")}</h1>
     <p class="muted small">${order.tableLabel ? `${esc(order.tableLabel)} · ` : ""}placed at <span id="at" data-utc="${esc(order.createdAt)}">${esc(String(order.createdAt || "").slice(11, 16))}</span></p>
     <div id="st" data-url="/o/${esc(encodeURIComponent(slug))}/${esc(order.id)}/status?k=${esc(encodeURIComponent(key))}" aria-live="polite">
       <h2 id="sl" style="font-size:1.5rem;margin-top:1.5rem">${esc(view.label)}</h2>
       <p id="sd" class="muted"></p>
     </div>
     <ol class="steps">${steps.map(([k, l]) => `<li data-step="${k}">${esc(l)}</li>`).join("")}</ol>
     <h2>Your order</h2>
     ${items.map((i: any) => `<div class="row"><span>${Number(i.qty)} × ${esc(i.name)}</span><span class="num">${inr(Number(i.qty) * Number(i.price))}</span></div>`).join("")}
     <div class="row"><strong>Total</strong><strong class="num">${inr(order.total)}</strong></div>
     ${order.note ? `<p class="muted small" style="margin-top:.75rem">Note: ${esc(order.note)}</p>` : ""}
     <footer>This page updates by itself. Ordered by mistake? Tell the staff.</footer>`,
    `.steps{list-style:none;padding:0;margin:1.25rem 0 0;display:flex;gap:1.25rem;flex-wrap:wrap;border-top:1px solid var(--rule);padding-top:.75rem;font-size:.875rem}
     .steps .todo{color:var(--muted)}.steps .now{font-weight:600}`,
    script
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
 if(d.outlets.length>1){const opt=(o)=>esc(o.outlet.name||'Outlet');
  h+='<section><h2 class="on">Copy a menu to other outlets</h2><p class="muted small">Sends items, categories, prices and on/off switches. Each outlet\u2019s till lists the changes and applies them only after staff confirm. Items that are not in the copied menu are left alone.</p>'
   +'<form id="mp"><label for="mpf">Copy from</label><select id="mpf">'+d.outlets.map(o=>'<option value="'+o.ref+'">'+opt(o)+'</option>').join('')+'</select>'
   +'<fieldset class="to"><legend class="small" style="font-weight:600">Send to</legend>'+d.outlets.map(o=>'<label class="ck"><input type="checkbox" value="'+o.ref+'">'+opt(o)+'</label>').join('')+'</fieldset>'
   +'<p id="mpm" class="small" role="status"></p><p style="margin-top:1rem"><button>Send menu</button></p></form></section>'}
 app.innerHTML=h;
 const mp=$('#mp');if(mp)mp.onsubmit=async(e)=>{e.preventDefault();const from=Number($('#mpf').value);const m=$('#mpm');
  const to=[...mp.querySelectorAll('.to input:checked')].map(i=>Number(i.value)).filter(v=>v!==from);if(!to.length){m.textContent='Tick at least one other outlet.';return}
  m.textContent='Sending\u2026';const r=await fetch('/owner/api/menu-push',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+t},body:JSON.stringify({from,to})});
  const x=await r.json().catch(()=>({}));if(!x.success){m.textContent=x.message||'Could not send the menu.';return}
  const ok=x.results.filter(q=>q.sent).length,bad=x.results.filter(q=>!q.sent);
  m.textContent=x.items+' items sent to '+ok+(ok===1?' outlet':' outlets')+'. Each till asks staff to confirm before anything changes.'+(bad.length?' Not sent to '+bad.length+': '+bad[0].message:'')};
 $('#out').onclick=(e)=>{e.preventDefault();localStorage.removeItem('vc_owner');login()};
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
     select{font:inherit;width:100%;min-height:44px;padding:0 .75rem;border:1px solid var(--ink);border-radius:.5rem;background:transparent;color:var(--ink)}
     .to{border:0;padding:0;margin:1rem 0 0}.ck{display:flex;align-items:center;gap:.6rem;font-weight:400;margin:0;min-height:44px}.ck input{width:20px;min-height:20px;margin:0}
     @media (max-width:520px){.kpis{grid-template-columns:1fr 1fr}}`,
    script
  );
}
