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
  if(view==="buy")loadPlans();
  if(view==="shop")loadProducts();
  if(view==="servers")loadServers();
  if(view==="account")loadAccount();
  if(view==="wallet")loadWallet();
  if(view==="support")loadSupport();
  if(view==="admin"&&currentUser?.role==="admin")loadAdmin();
}
document.querySelectorAll(".tab").forEach(el=>el.addEventListener("click",()=>show(el.dataset.view)));
function card(title,body,extra=""){return `<article class="data-card"><h3>${title}</h3><div>${body}</div>${extra}</article>`;}
async function loadPlans(){
  const target=document.querySelector("#plans");target.innerHTML="<p>در حال دریافت قیمت‌های لحظه‌ای…</p>";
  try{
    const data=await api("/api/plans");
    target.innerHTML=data.plans.length?data.plans.map(p=>card(esc(p.name),`<p>نوع: ${esc(p.serverType)} · موقعیت: ${esc(p.location)}</p><strong>${money(p.monthlyPriceUsdCents)} / ماه</strong><p><label>مدت <select class="term" data-plan="${p.id}"><option value="30">۳۰ روز</option><option value="7">۷ روز</option><option value="3">۳ روز</option><option value="1">۱ روز</option></select></label></p><p><label>سیستم‌عامل <select class="image" data-plan="${p.id}"><option value="ubuntu-24.04">Ubuntu 24.04</option><option value="ubuntu-22.04">Ubuntu 22.04</option><option value="debian-13">Debian 13</option><option value="debian-12">Debian 12</option></select></label></p>${p.includeIpv6?'<label><input type="checkbox" class="ipv6" data-plan="'+p.id+'"> فعال‌سازی IPv6</label>':''}`,`<button class="action buy-server" data-plan="${p.id}">خرید با کیف پول</button>`)).join(""):"<p>فعلاً پلن فعالی برای فروش وجود ندارد.</p>";
    target.querySelectorAll(".buy-server").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.plan;const days=Number(target.querySelector(`.term[data-plan="${id}"]`).value);const image=target.querySelector(`.image[data-plan="${id}"]`).value;const ipv6=!!target.querySelector(`.ipv6[data-plan="${id}"]`)?.checked;
      if(!confirm("خرید سرور و کسر هزینه از کیف پول انجام شود؟"))return;
      btn.disabled=true;try{const result=await api("/api/servers/purchase",{method:"POST",body:JSON.stringify({planId:Number(id),days,image,includeIpv6:ipv6})});alert("سرور ساخته شد: "+(result.server.ipv4||result.server.name));const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);show("servers");}catch(e){alert(e.message);}finally{btn.disabled=false;}
    }));
  }catch(e){target.textContent=e.message;}
}
async function loadProducts(){
  const target=document.querySelector("#products");target.innerHTML="<p>در حال دریافت محصولات…</p>";
  try{const data=await api("/api/products");target.innerHTML=data.products.length?data.products.map(p=>card(esc(p.title),`<p>${esc(p.description)}</p><strong>${money(p.price_usd_cents)}</strong><p>موجودی: ${esc(p.stock)}</p><label>تعداد <select class="product-qty" data-product="${p.id}"><option>1</option><option>2</option><option>3</option></select></label>`,`<button class="action buy-product" data-product="${p.id}">خرید با کیف پول</button>`)).join(""):"<p>فعلاً محصول فعالی وجود ندارد.</p>";target.querySelectorAll(".buy-product").forEach(btn=>btn.addEventListener("click",async()=>{const id=btn.dataset.product;const quantity=Number(target.querySelector(`.product-qty[data-product="${id}"]`).value);if(!confirm("خرید محصول از کیف پول انجام شود؟"))return;btn.disabled=true;try{const result=await api("/api/products/"+id+"/purchase",{method:"POST",body:JSON.stringify({quantity})});alert(result.status==="delivered"?"تحویل خودکار:\n"+result.delivery.join("\n"):"سفارش ثبت شد و منتظر تحویل ادمین است.");const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);}catch(e){alert(e.message);}finally{btn.disabled=false;}}));}
  catch(e){target.textContent=e.message;}
}
async function loadServers(){
  const target=document.querySelector("#servers");target.innerHTML="<p>در حال دریافت سرورها…</p>";
  try{const data=await api("/api/servers");target.innerHTML=data.servers.length?data.servers.map(s=>{
    const controls=["poweron","poweroff","reboot","reset_password","delete"].map(a=>`<button class="action" data-server="${s.id}" data-action="${a}">${({poweron:"روشن",poweroff:"خاموش",reboot:"ریبوت",reset_password:"تغییر رمز",delete:"درخواست حذف"})[a]}</button>`).join("");
    return card(esc(s.name),`<p>IP: ${esc(s.ipv4||"—")}</p><p>IPv6: ${esc(s.ipv6||"ندارد")}</p><p>نوع: ${esc(s.server_type||"—")} · وضعیت: ${esc(s.status)}</p><p>انقضا: ${s.expires_at?new Date(s.expires_at*1000).toLocaleDateString("fa-IR"):"ثبت نشده"}</p><p>مصرف ترافیک: ${((Number(s.traffic_used_bytes)||0)/1e12).toFixed(2)} / 20 TB</p>`,`<div class="actions">${controls}<select class="renew-days" data-server="${s.id}"><option value="30">تمدید ۳۰ روز</option><option value="7">۷ روز</option><option value="3">۳ روز</option><option value="1">۱ روز</option></select><button class="action renew-server" data-server="${s.id}">تمدید</button><button class="action ipv6-server" data-server="${s.id}">تخصیص IPv6</button><button class="action change-ip-server" data-server="${s.id}">تغییر IPv4</button></div>`);
  }).join(""):"<p>هنوز سروری به حساب شما اختصاص داده نشده است.</p>";
  target.querySelectorAll("[data-server]").forEach(btn=>btn.addEventListener("click",async()=>{
    btn.disabled=true;try{const result=await api(`/api/servers/${btn.dataset.server}/action`,{method:"POST",body:JSON.stringify({action:btn.dataset.action})});if(result.result?.root_password)alert("رمز جدید: "+result.result.root_password);else alert("درخواست با موفقیت ارسال شد.");}catch(e){alert(e.message);}finally{btn.disabled=false;loadServers();}
  }));
  target.querySelectorAll(".renew-server").forEach(btn=>btn.addEventListener("click",async()=>{
    const id=btn.dataset.server;const days=Number(target.querySelector('.renew-days[data-server="'+id+'"]').value);
    if(!confirm("تمدید سرور به مدت "+days+" روز از کیف پول انجام شود؟"))return;
    btn.disabled=true;try{const result=await api("/api/servers/"+id+"/renew",{method:"POST",body:JSON.stringify({days})});alert("تمدید انجام شد. مبلغ: "+money(result.amountUsdCents));const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);loadServers();}catch(e){alert(e.message);}finally{btn.disabled=false;}
  }));
  target.querySelectorAll(".ipv6-server").forEach(btn=>btn.addEventListener("click",async()=>{
    if(!confirm("برای این سرور IPv6 خودکار از طریق API هتزنر تخصیص یابد؟"))return;
    btn.disabled=true;try{const result=await api("/api/servers/"+btn.dataset.server+"/ipv6",{method:"POST",body:"{}"});alert("IPv6: "+result.ipv6);loadServers();}catch(e){alert(e.message);}finally{btn.disabled=false;}
  }));
  target.querySelectorAll(".change-ip-server").forEach(btn=>btn.addEventListener("click",async()=>{
    if(!confirm("تغییر IP فقط وقتی سرور در Hetzner خاموش باشد انجام می‌شود. ادامه می‌دهید؟"))return;
    btn.disabled=true;try{const result=await api("/api/servers/"+btn.dataset.server+"/change-ip",{method:"POST",body:"{}"});alert("IP جدید: "+result.ipv4+"\nIP قبلی تا ۳۰ دقیقه نگه داشته می‌شود.");loadServers();}catch(e){alert(e.message);}finally{btn.disabled=false;}
  }));
  }catch(e){target.textContent=e.message;}
}

async function loadWallet(){
  const target=document.querySelector("#wallet-transactions");target.innerHTML="<p>در حال دریافت تراکنش‌ها…</p>";
  try{
    const [tx,opts]=await Promise.all([api("/api/wallet/transactions"),api("/api/payment-options")]);
    target.innerHTML=tx.transactions.length?tx.transactions.map(t=>card(esc(t.description||t.type),`<p>${new Date(t.created_at*1000).toLocaleString("fa-IR")}</p><strong>${money(t.amount_usd_cents)}</strong><p>موجودی پس از تراکنش: ${money(t.balance_after_usd_cents)}</p>`)).join(""):"<p>تراکنشی ثبت نشده است.</p>";
    const select=document.querySelector("#topup-provider");
    for(const option of select.options){if(option.value==="manual")continue;option.disabled=!opts.methods[option.value];}
    document.querySelector("#topup-currency").value=opts.nowpaymentsCurrencies||"usdttrc20";
    toggleTopupFields();
  }catch(e){target.textContent=e.message;}
}
function toggleTopupFields(){
  const method=document.querySelector("#topup-provider").value;
  document.querySelector("#currency-wrap").classList.toggle("hidden",method!=="nowpayments");
  document.querySelector("#receipt-wrap").classList.toggle("hidden",method!=="manual");
}
document.querySelector("#topup-provider").addEventListener("change",toggleTopupFields);
document.querySelector("#topup-submit").addEventListener("click",async()=>{
  const amount=Math.round(Number(document.querySelector("#topup-amount").value)*100),provider=document.querySelector("#topup-provider").value;
  const result=document.querySelector("#topup-result");result.textContent="در حال ایجاد درخواست…";
  try{
    let data;
    if(provider==="manual"){
      const receiptUrl=document.querySelector("#topup-receipt").value.trim();
      data=await api("/api/wallet/topups/manual",{method:"POST",body:JSON.stringify({amountUsdCents:amount,receiptUrl})});
      result.textContent="درخواست شارژ ثبت شد و منتظر تأیید ادمین است. شماره: "+data.topupId;
    }else if(provider==="zarinpal"){
      data=await api("/api/wallet/topups/zarinpal",{method:"POST",body:JSON.stringify({amountUsdCents:amount})});
      result.innerHTML=`<p>مبلغ پرداخت: ${Number(data.amountToman).toLocaleString("fa-IR")} تومان</p><p>نرخ تتر: ${Number(data.rate).toLocaleString("fa-IR")} تومان</p><button id="open-payment" class="action">رفتن به درگاه زرین‌پال</button>`;
      document.querySelector("#open-payment").addEventListener("click",()=>tg?.openLink?tg.openLink(data.checkoutUrl):window.open(data.checkoutUrl,"_blank"));
    }else{
      data=await api("/api/wallet/topups/crypto",{method:"POST",body:JSON.stringify({amountUsdCents:amount,provider,payCurrency:document.querySelector("#topup-currency").value.trim()})});
      if(data.checkoutUrl)result.innerHTML=`<p>فاکتور پرداخت آماده است.</p><button id="open-payment" class="action">پرداخت</button>`;
      else result.innerHTML=`<p>مبلغ: <b>${esc(data.details.payAmount)} ${esc(data.details.payCurrency)}</b></p><p class="address">${esc(data.details.payAddress)}</p><button id="copy-address" class="action">کپی آدرس</button>`;
      if(data.checkoutUrl)document.querySelector("#open-payment").addEventListener("click",()=>tg?.openLink?tg.openLink(data.checkoutUrl):window.open(data.checkoutUrl,"_blank"));
      if(data.details?.payAddress)document.querySelector("#copy-address").addEventListener("click",()=>navigator.clipboard?.writeText(data.details.payAddress));
    }
    const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);
    loadWallet();
  }catch(e){result.textContent=e.message;}
});
async function loadSupport(){
  const target=document.querySelector("#tickets");
  try{const data=await api("/api/support/tickets");target.innerHTML=data.tickets.length?data.tickets.map(t=>card("تیکت #"+t.id,`<p>${esc(t.subject)}</p><p>وضعیت: ${esc(t.status)}</p>`)).join(""):"<p>تیکتی ثبت نشده است.</p>";}
  catch(e){target.textContent=e.message;}
}
document.querySelector("#ticket-submit").addEventListener("click",async()=>{
  const subject=document.querySelector("#ticket-subject").value,message=document.querySelector("#ticket-message").value;
  try{const result=await api("/api/support/tickets",{method:"POST",body:JSON.stringify({subject,message})});alert("تیکت ثبت شد: #"+result.ticketId);document.querySelector("#ticket-message").value="";loadSupport();}
  catch(e){alert(e.message);}
});
async function loadAccount(){
  const target=document.querySelector("#account");
  target.innerHTML=card("مشخصات",`<p>نام: ${esc(currentUser?.first_name)} ${esc(currentUser?.last_name)}</p><p>شناسه تلگرام: ${esc(currentUser?.telegram_id)}</p><p>نام کاربری: @${esc(currentUser?.username||"—")}</p><p>نقش: ${esc(currentUser?.role)}</p><p>موجودی: ${money(currentUser?.wallet_balance_usd_cents)}</p>`);
  try{const data=await api("/api/orders");document.querySelector("#orders").innerHTML=data.orders.length?data.orders.map(o=>card("سفارش #"+o.id,`<p>${esc(o.title||"خرید سرور")} · ${esc(o.status)}</p><p>${money(o.amount_usd_cents)}</p>`)).join(""):"<p>سفارشی ثبت نشده است.</p>";}catch(e){document.querySelector("#orders").textContent=e.message;}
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
