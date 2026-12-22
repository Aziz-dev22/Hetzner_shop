const tg = window.Telegram?.WebApp;
const statusEl = document.querySelector("#status");
const walletEl = document.querySelector("#wallet");
let currentUser = null;
const initData = tg?.initData || "";
const money = cents => new Intl.NumberFormat("fa-IR",{style:"currency",currency:"USD",maximumFractionDigits:2}).format((Number(cents)||0)/100);
const esc = value => String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function api(path, options={}) {
  const response = await fetch(path,{...options,headers:{"content-type":"application/json","X-Telegram-Init-Data":initData,...(options.headers||{})}});
  const data = await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(data.error||"خطا در ارتباط با سرور");
  return data;
}
function show(view){
  document.querySelectorAll(".view").forEach(el=>el.classList.toggle("hidden",el.id!==`view-${view}`));
  document.querySelectorAll(".tab").forEach(el=>el.classList.toggle("active",el.dataset.view===view));
  if(view==="shop")loadProducts();
  if(view==="servers")loadServers();
  if(view==="account")loadAccount();
  if(view==="admin"&&currentUser?.role==="admin")loadAdmin();
}
document.querySelectorAll(".tab").forEach(el=>el.addEventListener("click",()=>show(el.dataset.view)));
function card(title,body,extra=""){return `<article class="data-card"><h3>${title}</h3><div>${body}</div>${extra}</article>`;}
async function loadProducts(){
  const target=document.querySelector("#products");target.innerHTML="<p>در حال دریافت محصولات…</p>";
  try{const data=await api("/api/products");target.innerHTML=data.products.length?data.products.map(p=>card(esc(p.title),`<p>${esc(p.description)}</p><strong>${money(p.price_usd_cents)}</strong><p>موجودی: ${esc(p.stock)}</p>`)).join(""):"<p>فعلاً محصول فعالی وجود ندارد.</p>";}
  catch(e){target.textContent=e.message;}
}
async function loadServers(){
  const target=document.querySelector("#servers");target.innerHTML="<p>در حال دریافت سرورها…</p>";
  try{const data=await api("/api/servers");target.innerHTML=data.servers.length?data.servers.map(s=>{
    const controls=["poweron","poweroff","reboot","reset_password"].map(a=>`<button class="action" data-server="${s.id}" data-action="${a}">${({poweron:"روشن",poweroff:"خاموش",reboot:"ریبوت",reset_password:"تغییر رمز"})[a]}</button>`).join("");
    return card(esc(s.name),`<p>IP: ${esc(s.ipv4||"—")}</p><p>نوع: ${esc(s.server_type||"—")} · وضعیت: ${esc(s.status)}</p><p>انقضا: ${s.expires_at?new Date(s.expires_at*1000).toLocaleDateString("fa-IR"):"ثبت نشده"}</p>`,`<div class="actions">${controls}</div>`);
  }).join(""):"<p>هنوز سروری به حساب شما اختصاص داده نشده است.</p>";
  target.querySelectorAll("[data-server]").forEach(btn=>btn.addEventListener("click",async()=>{
    btn.disabled=true;try{const result=await api(`/api/servers/${btn.dataset.server}/action`,{method:"POST",body:JSON.stringify({action:btn.dataset.action})});if(result.result?.root_password)alert("رمز جدید: "+result.result.root_password);else alert("درخواست با موفقیت ارسال شد.");}catch(e){alert(e.message);}finally{btn.disabled=false;loadServers();}
  }));}catch(e){target.textContent=e.message;}
}
async function loadAccount(){
  const target=document.querySelector("#account");
  target.innerHTML=card("مشخصات",`<p>نام: ${esc(currentUser?.first_name)} ${esc(currentUser?.last_name)}</p><p>شناسه تلگرام: ${esc(currentUser?.telegram_id)}</p><p>نام کاربری: @${esc(currentUser?.username||"—")}</p><p>نقش: ${esc(currentUser?.role)}</p><p>موجودی: ${money(currentUser?.wallet_balance_usd_cents)}</p>`);
}
async function loadAdmin(){
  const target=document.querySelector("#admin");target.innerHTML="<p>در حال دریافت آمار…</p>";
  try{const d=await api("/api/admin/overview");target.innerHTML=card("آمار کلی",`<p>کاربران: ${d.users.count}</p><p>سرورها: ${d.servers.count}</p><p>سفارش‌ها: ${d.orders.count}</p><p>مجموع سفارش‌های پرداخت‌شده: ${money(d.revenue.cents)}</p>`)+`<div class="admin-search"><input id="user-query" placeholder="جستجوی کاربر یا شناسه تلگرام"/><button id="search-users" class="action">جستجو</button></div><div id="user-results"></div>`;
    document.querySelector("#search-users").addEventListener("click",async()=>{const q=document.querySelector("#user-query").value;const res=await api("/api/admin/users?q="+encodeURIComponent(q));document.querySelector("#user-results").innerHTML=res.users.map(u=>card(esc(u.first_name+" "+u.last_name),`<p>@${esc(u.username||"—")} · ${esc(u.telegram_id)}</p><p>موجودی: ${money(u.wallet_balance_usd_cents)} · سرورها: ${u.server_count}</p>`)).join("")||"کاربری پیدا نشد.";});
  }catch(e){target.textContent=e.message;}
}
async function start(){
  if(tg){tg.ready();tg.expand();}
  if(!initData){statusEl.textContent="فقط داخل تلگرام";return;}
  try{
    const data=await api("/api/auth/telegram",{method:"POST",body:JSON.stringify({initData})});
    currentUser=data.user;statusEl.textContent="متصل";statusEl.style.color="#55d5b0";
    walletEl.textContent=money(currentUser.wallet_balance_usd_cents);
    if(currentUser.role==="admin")document.querySelector(".admin-only").classList.remove("hidden");
    document.querySelector(".welcome h1").textContent=`سلام ${currentUser.first_name||""}، خوش آمدید 👋`;
  }catch(e){statusEl.textContent="خطای ورود";statusEl.style.color="#ff9b9b";console.error(e);}
}
start();
