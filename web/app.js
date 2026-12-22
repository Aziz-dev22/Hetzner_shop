const tg = window.Telegram?.WebApp;
const statusEl = document.querySelector("#status");
const walletEl = document.querySelector("#wallet");
let currentUser = null;
let sessionToken = "";
try{sessionToken=sessionStorage.getItem("baluch_session")||"";}catch{}
const initData = tg?.initData || "";
const money = cents => new Intl.NumberFormat("fa-IR",{style:"currency",currency:"USD",maximumFractionDigits:2}).format((Number(cents)||0)/100);
const esc = value => String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function api(path, options={}) {
  const response = await fetch(path,{...options,headers:{"content-type":"application/json","X-Telegram-Init-Data":initData,...(sessionToken?{"Authorization":"Bearer "+sessionToken}:{}),...(options.headers||{})}});
  const data = await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(data.error||"خطا در ارتباط با سرور");
  return data;
}
function show(view){
  document.querySelectorAll(".view").forEach(el=>el.classList.toggle("hidden",el.id!==`view-${view}`));
  document.querySelectorAll(".tab").forEach(el=>el.classList.toggle("active",el.dataset.view===view));
  if(view==="home")loadHome();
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
function configurePaymentSelects(methods){document.querySelectorAll(".server-method,.product-method").forEach(select=>[...select.options].forEach(option=>{if(option.value!=="wallet")option.disabled=!methods[option.value];}));}
async function loadHome(){
  try{
    const info=await api("/api/shop-info");
    document.querySelector(".topbar strong").textContent=info.shopName;
    const rules=document.querySelector("#shop-rules");
    if(info.rules){rules.textContent=info.rules;rules.classList.remove("hidden");}else{rules.textContent="";rules.classList.add("hidden");}
    document.querySelector("#custom-buttons").innerHTML=info.customButtons.map(b=>'<a class="action custom-link" target="_blank" rel="noopener" href="'+esc(b.url)+'">'+esc(b.label)+'</a>').join("");
    const badge=document.querySelector("#enamad-badge");badge.innerHTML="";
    if(info.enamadUrl&&info.enamadImageUrl){const a=document.createElement("a");a.href=info.enamadUrl;a.target="_blank";a.rel="noopener";const img=document.createElement("img");img.src=info.enamadImageUrl;img.alt="نماد اعتماد الکترونیکی";img.loading="lazy";a.appendChild(img);badge.appendChild(a);}
  }catch(e){console.warn("shop_info_load_failed",e);}
}
async function loadPlans(){
  const target=document.querySelector("#plans");target.innerHTML="<p>در حال دریافت قیمت‌های لحظه‌ای…</p>";
  try{
    const [data,paymentOptions]=await Promise.all([api("/api/plans"),api("/api/payment-options")]);document.querySelector("#topup-currency").value=(paymentOptions.nowpaymentsCurrencies||"usdttrc20").split(",")[0];
    target.innerHTML=data.plans.length?data.plans.map(p=>card(esc(p.name),`<p>نوع: ${esc(p.serverType)} · موقعیت: ${esc(p.location)}</p><strong>${money(p.monthlyPriceUsdCents)} / ماه</strong><label>نام سرور<input class="server-name" data-plan="${p.id}" placeholder="نام دلخواه سرور"></label><label>مدت <select class="term" data-plan="${p.id}"><option value="30">۳۰ روز</option><option value="7">۷ روز</option><option value="3">۳ روز</option><option value="1">۱ روز</option></select></label><label>سیستم‌عامل <select class="image" data-plan="${p.id}"><option value="ubuntu-24.04">Ubuntu 24.04</option><option value="ubuntu-22.04">Ubuntu 22.04</option><option value="debian-13">Debian 13</option><option value="debian-12">Debian 12</option></select></label><label>روش پرداخت <select class="server-method" data-plan="${p.id}"><option value="wallet">کیف پول</option><option value="oxapay">OxaPay</option><option value="nowpayments">NOWPayments</option><option value="zarinpal">زرین‌پال</option></select></label><label>استفاده از کیف پول (دلار)<input class="server-wallet" data-plan="${p.id}" type="number" min="0" step="0.01" value="0"></label><label>کد تخفیف<input class="server-coupon" data-plan="${p.id}" placeholder="اختیاری"></label>${p.includeIpv6?'<label><input type="checkbox" class="ipv6" data-plan="'+p.id+'"> فعال‌سازی IPv6</label>':''}`,`<button class="action buy-server" data-plan="${p.id}">خرید سرور</button>`)).join(""):"<p>فعلاً پلن فعالی برای فروش وجود ندارد.</p>";
    configurePaymentSelects(paymentOptions.methods);
    target.querySelectorAll(".buy-server").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.plan,days=Number(target.querySelector('.term[data-plan="'+id+'"]').value),image=target.querySelector('.image[data-plan="'+id+'"]').value,provider=target.querySelector('.server-method[data-plan="'+id+'"]').value;
      const includeIpv6=!!target.querySelector('.ipv6[data-plan="'+id+'"]')?.checked,name=target.querySelector('.server-name[data-plan="'+id+'"]').value.trim(),walletUseUsdCents=Math.round(Number(target.querySelector('.server-wallet[data-plan="'+id+'"]').value||0)*100),couponCode=target.querySelector('.server-coupon[data-plan="'+id+'"]').value.trim();
      if(!confirm("سفارش سرور ثبت شود؟"))return;
      btn.disabled=true;
      try{
        let result;
        if(provider==="wallet")result=await api("/api/servers/purchase",{method:"POST",body:JSON.stringify({planId:Number(id),days,image,name,includeIpv6,couponCode})});
        else result=await api("/api/servers/checkout",{method:"POST",body:JSON.stringify({planId:Number(id),days,image,name,includeIpv6,couponCode,provider,walletUseUsdCents,payCurrency:document.querySelector("#topup-currency")?.value||"usdttrc20"})});
        if(result.checkoutUrl){alert("فاکتور پرداخت آماده شد. پس از پرداخت، سرور به صورت خودکار ساخته می‌شود.");tg?.openLink?tg.openLink(result.checkoutUrl):window.open(result.checkoutUrl,"_blank");}
        else if(result.details?.payAddress)alert("مبلغ: "+result.details.payAmount+" "+result.details.payCurrency+"\\nآدرس: "+result.details.payAddress);
        else alert("سرور ساخته شد: "+(result.server?.ipv4||result.server?.name||result.serverId));
        const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);show("servers");
      }catch(e){alert(e.message);}finally{btn.disabled=false;}
    }));
  }catch(e){target.textContent=e.message;}
}
async function loadProducts(category=""){
  const target=document.querySelector("#products");target.innerHTML="<p>در حال دریافت محصولات…</p>";
  try{
    const [data,cats,paymentOptions]=await Promise.all([api("/api/products"+(category?"?category="+encodeURIComponent(category):"")),api("/api/categories"),api("/api/payment-options")]);document.querySelector("#topup-currency").value=(paymentOptions.nowpaymentsCurrencies||"usdttrc20").split(",")[0];
    document.querySelector("#categories").innerHTML='<button class="tab '+(!category?'active':'')+'" data-category="">همه</button>'+cats.categories.map(x=>'<button class="tab '+(category===x.name?'active':'')+'" data-category="'+esc(x.name)+'">'+esc(x.name)+'</button>').join("");
    document.querySelectorAll("#categories [data-category]").forEach(btn=>btn.onclick=()=>loadProducts(btn.dataset.category));
    target.innerHTML=data.products.length?data.products.map(p=>card(esc(p.title),(p.image_url?'<img class="product-image" src="'+esc(p.image_url)+'" alt="" loading="lazy">':'')+`<p>${esc(p.description)}</p><strong>${money(p.price_usd_cents)}</strong><p>موجودی: ${Number(p.stock)<0?"نامحدود":esc(p.stock)}</p><label>تعداد <select class="product-qty" data-product="${p.id}"><option>1</option><option>2</option><option>3</option></select></label><label>روش پرداخت<select class="product-method" data-product="${p.id}"><option value="wallet">کیف پول</option><option value="oxapay">OxaPay</option><option value="nowpayments">NOWPayments</option><option value="zarinpal">زرین‌پال</option></select></label><label>مبلغ استفاده از کیف پول (دلار)<input class="product-wallet" data-product="${p.id}" type="number" min="0" step="0.01" value="0"></label><label>کد تخفیف<input class="product-coupon" data-product="${p.id}" placeholder="اختیاری"></label>`,`<button class="action buy-product" data-product="${p.id}">ثبت سفارش</button>`)).join(""):"<p>فعلاً محصول فعالی وجود ندارد.</p>";
    configurePaymentSelects(paymentOptions.methods);
    target.querySelectorAll(".buy-product").forEach(btn=>btn.addEventListener("click",async()=>{
      const id=btn.dataset.product,quantity=Number(target.querySelector('.product-qty[data-product="'+id+'"]').value),provider=target.querySelector('.product-method[data-product="'+id+'"]').value;
      const walletUseUsdCents=Math.round(Number(target.querySelector('.product-wallet[data-product="'+id+'"]').value||0)*100),couponCode=target.querySelector('.product-coupon[data-product="'+id+'"]').value.trim();
      if(!confirm("سفارش با روش پرداخت انتخاب‌شده ثبت شود؟"))return;
      btn.disabled=true;
      try{
        const result=await api("/api/products/"+id+"/checkout",{method:"POST",body:JSON.stringify({quantity,provider,walletUseUsdCents,couponCode,payCurrency:document.querySelector("#topup-currency")?.value||"usdttrc20"})});
        if(result.status==="delivered")alert("تحویل خودکار:\\n"+(result.delivery||[]).join("\\n"));
        else if(result.checkoutUrl){alert("فاکتور پرداخت آماده شد. پس از پرداخت، وضعیت سفارش به‌روزرسانی می‌شود.");tg?.openLink?tg.openLink(result.checkoutUrl):window.open(result.checkoutUrl,"_blank");}
        else if(result.details?.payAddress)alert("مبلغ: "+result.details.payAmount+" "+result.details.payCurrency+"\\nآدرس: "+result.details.payAddress);
        else alert("سفارش ثبت شد و در انتظار تحویل است.");
        const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);loadProducts();
      }catch(e){alert(e.message);}finally{btn.disabled=false;}
    }));
  }catch(e){target.textContent=e.message;}
}
async function loadServers(){
  const target=document.querySelector("#servers");target.innerHTML="<p>در حال دریافت سرورها…</p>";
  try{const data=await api("/api/servers");target.innerHTML=data.servers.length?data.servers.map(s=>{
    const expired=currentUser?.role!=="admin"&&(!!s.pending_admin_action||(s.expires_at&&s.expires_at*1000<=Date.now()));
    const controls=(expired?["delete"]:["poweron","poweroff","reboot","reset_password","rebuild","delete"]).map(a=>`<button class="action" data-server="${s.id}" data-action="${a}">${({poweron:"روشن",poweroff:"خاموش",reboot:"ریبوت",reset_password:"تغییر رمز",rebuild:"نصب مجدد سیستم‌عامل",delete:"درخواست حذف"})[a]}</button>`).join("");
    return card(esc(s.name),`<p>IP: ${esc(s.ipv4||"—")}</p><p>IPv6: ${esc(s.ipv6||"ندارد")}</p><p>نوع: ${esc(s.server_type||"—")} · وضعیت: ${esc(s.status)}</p><p>انقضا: ${s.expires_at?new Date(s.expires_at*1000).toLocaleDateString("fa-IR"):"ثبت نشده"}</p><p>مصرف ترافیک: ${((Number(s.traffic_used_bytes)||0)/1e12).toFixed(2)} / 20 TB</p>`,`<div class="actions">${controls}<select class="renew-days" data-server="${s.id}"><option value="30">تمدید ۳۰ روز</option><option value="7">۷ روز</option><option value="3">۳ روز</option><option value="1">۱ روز</option></select><button class="action renew-server" data-server="${s.id}">تمدید</button><button class="action change-ip-server" data-server="${s.id}">مدیریت IP</button></div>`);
  }).join(""):"<p>هنوز سروری به حساب شما اختصاص داده نشده است.</p>";
  target.querySelectorAll("[data-action][data-server]").forEach(btn=>btn.addEventListener("click",async()=>{
    btn.disabled=true;try{let image;if(btn.dataset.action==="rebuild"){image=prompt("سیستم‌عامل جدید را وارد کنید: ubuntu-24.04 / ubuntu-22.04 / debian-13 / debian-12","ubuntu-24.04");if(!image){btn.disabled=false;return;}if(!confirm("با نصب مجدد، اطلاعات دیسک سرور پاک می‌شود. ادامه می‌دهید؟")){btn.disabled=false;return;}}const result=await api(`/api/servers/${btn.dataset.server}/action`,{method:"POST",body:JSON.stringify({action:btn.dataset.action,image})});if(result.result?.root_password)alert("رمز جدید: "+result.result.root_password);else alert("درخواست با موفقیت ارسال شد.");}catch(e){alert(e.message);}finally{btn.disabled=false;loadServers();}
  }));
  target.querySelectorAll(".renew-server").forEach(btn=>btn.addEventListener("click",async()=>{
    const id=btn.dataset.server;const days=Number(target.querySelector('.renew-days[data-server="'+id+'"]').value);const couponCode=prompt("کد تخفیف (در صورت وجود):")||"";
    if(!confirm("تمدید سرور به مدت "+days+" روز از کیف پول انجام شود؟"))return;
    btn.disabled=true;try{const result=await api("/api/servers/"+id+"/renew",{method:"POST",body:JSON.stringify({days,couponCode})});alert("تمدید انجام شد. مبلغ: "+money(result.amountUsdCents));const me=await api("/api/me");currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);loadServers();}catch(e){alert(e.message);}finally{btn.disabled=false;}
  }));
  target.querySelectorAll(".change-ip-server").forEach(btn=>btn.addEventListener("click",async()=>{
    const choice=prompt("مدیریت IP:\n1 = تغییر IPv4\n2 = تخصیص IPv6 خودکار");if(!choice)return;
    btn.disabled=true;try{if(choice.trim()==="2"){const result=await api("/api/servers/"+btn.dataset.server+"/ipv6",{method:"POST",body:"{}"});alert("IPv6: "+result.ipv6);}else if(choice.trim()==="1"){if(!confirm("تغییر IPv4 فقط وقتی سرور در Hetzner خاموش باشد انجام می‌شود. ادامه می‌دهید؟"))return;const result=await api("/api/servers/"+btn.dataset.server+"/change-ip",{method:"POST",body:"{}"});alert("IP جدید: "+result.ipv4+"\nIP قبلی تا ۳۰ دقیقه نگه داشته می‌شود.");}else alert("گزینه نامعتبر است.");loadServers();}catch(e){alert(e.message);}finally{btn.disabled=false;}
  }));
  }catch(e){target.textContent=e.message;}
}

async function loadWallet(){
  const target=document.querySelector("#wallet-transactions");target.innerHTML="<p>در حال دریافت تراکنش‌ها…</p>";
  try{
    const [tx,opts,me,topups]=await Promise.all([api("/api/wallet/transactions"),api("/api/payment-options"),api("/api/me"),api("/api/wallet/topups")]);
    currentUser=me.user;walletEl.textContent=money(currentUser.wallet_balance_usd_cents);
    target.innerHTML=card("درخواست‌های شارژ",topups.topups.map(t=>`<p>#${t.id} · ${esc(t.method)} · ${money(t.amount_usd_cents)} · ${esc(t.status)}</p>`).join("")||"درخواست شارژی ثبت نشده است.")+(tx.transactions.length?tx.transactions.map(t=>card(esc(t.description||t.type),`<p>${new Date(t.created_at*1000).toLocaleString("fa-IR")}</p><strong>${money(t.amount_usd_cents)}</strong><p>موجودی پس از تراکنش: ${money(t.balance_after_usd_cents)}</p>`)).join(""):"<p>تراکنشی ثبت نشده است.</p>");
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
  try{
    const data=await api("/api/support/tickets");
    target.innerHTML=data.tickets.length?data.tickets.map(t=>card("تیکت #"+t.id,`<p>${esc(t.subject)}</p><p>وضعیت: ${esc(t.status)}</p>`,`<button class="action ticket-view" data-id="${t.id}">مشاهده و پاسخ</button>`)).join(""):"<p>تیکتی ثبت نشده است.</p>";
    target.querySelectorAll(".ticket-view").forEach(btn=>btn.onclick=async()=>{
      try{
        const id=btn.dataset.id,thread=await api("/api/support/tickets/"+id);
        const transcript=thread.messages.map(m=>(m.is_admin?"پشتیبانی: ":"شما: ")+m.body).join("\\n\\n");
        alert(transcript||"هنوز پاسخی ثبت نشده است.");
        const message=prompt("برای ارسال پاسخ، پیام خود را بنویسید:");
        if(message)await api("/api/support/tickets/"+id+"/reply",{method:"POST",body:JSON.stringify({message})});
        loadSupport();
      }catch(e){alert(e.message);}
    });
  }catch(e){target.textContent=e.message;}
}
document.querySelector("#ticket-submit").addEventListener("click",async()=>{
  const subject=document.querySelector("#ticket-subject").value,message=document.querySelector("#ticket-message").value;
  try{const result=await api("/api/support/tickets",{method:"POST",body:JSON.stringify({subject,message})});alert("تیکت ثبت شد: #"+result.ticketId);document.querySelector("#ticket-message").value="";loadSupport();}
  catch(e){alert(e.message);}
});
async function loadAccount(){
  const target=document.querySelector("#account");
  target.innerHTML=card("مشخصات",`<p>نام: ${esc(currentUser?.first_name)} ${esc(currentUser?.last_name)}</p><p>ایمیل: ${esc(currentUser?.email||"—")}</p><p>شناسه تلگرام: ${esc(currentUser?.telegram_id)}</p><p>نام کاربری: @${esc(currentUser?.username||"—")}</p><p>نقش: ${esc(currentUser?.role)}</p><p>موجودی: ${money(currentUser?.wallet_balance_usd_cents)}</p><label>زبان ربات و حساب<select id="account-language"><option value="fa" ${currentUser?.language_code==="fa"?"selected":""}>فارسی</option><option value="en" ${currentUser?.language_code==="en"?"selected":""}>English</option></select></label><button id="save-language" class="action">ذخیره زبان</button>`);
  document.querySelector("#save-language").onclick=async()=>{try{const languageCode=document.querySelector("#account-language").value;await api("/api/account/language",{method:"POST",body:JSON.stringify({languageCode})});currentUser.language_code=languageCode;alert("زبان ذخیره شد. از این پس پیام‌های ربات با این زبان ارسال می‌شوند.");}catch(e){alert(e.message);}};
  try{
    const data=await api("/api/orders");
    document.querySelector("#orders").innerHTML=data.orders.length?data.orders.map(o=>card("سفارش #"+o.id,`<p>${esc(o.title||o.server_name||"خرید سرور")} · ${esc(o.status)}</p><p>${money(o.amount_usd_cents)}</p><p>${o.server_name?"سرور: "+esc(o.server_name):""}</p>`,o.status==="delivered"?'<button class="action order-delivery" data-id="'+o.id+'">مشاهده اطلاعات تحویل</button>':"")).join(""):"<p>سفارشی ثبت نشده است.</p>";
    document.querySelectorAll(".order-delivery").forEach(btn=>btn.onclick=async()=>{try{const r=await api("/api/orders/"+btn.dataset.id+"/delivery");alert(r.delivery.join("\\n\\n"));}catch(e){alert(e.message);}});
  }catch(e){document.querySelector("#orders").textContent=e.message;}
}
async function loadAdmin(){
  const target=document.querySelector("#admin");target.innerHTML="<p>در حال دریافت اطلاعات مدیریت…</p>";
  try{
    const [d,gateways,topups,actions,orders,providers,ipSettings,shopInfo]=await Promise.all([
      api("/api/admin/overview"),api("/api/admin/gateways"),api("/api/admin/wallet-topups"),
      api("/api/admin/server-actions"),api("/api/admin/orders"),api("/api/admin/providers"),api("/api/admin/ip-settings"),api("/api/shop-info")
    ]);
    target.innerHTML=
      card("آمار کلی",`<p>کاربران: ${d.users.count}</p><p>سرورها: ${d.servers.count}</p><p>سفارش‌ها: ${d.orders.count}</p><p>مجموع فروش: ${money(d.revenue.cents)}</p>`)+
      `<div class="data-card"><h3>اتصال حساب Hetzner</h3><input id="provider-name" placeholder="نام حساب Hetzner"><input id="provider-token" placeholder="API Token" type="password"><button id="provider-add" class="action">افزودن حساب</button><div id="provider-list"></div></div>`+
      `<div class="data-card"><h3>ساخت پلن سرور</h3><input id="plan-provider" type="number" placeholder="شناسه حساب Hetzner"><input id="plan-type" placeholder="نوع سرور مثل cpx11"><input id="plan-location" placeholder="موقعیت مثل fsn1"><input id="plan-name" placeholder="نام نمایشی پلن"><input id="plan-margin" type="number" value="20" placeholder="درصد سود"><label><input id="plan-ipv6" type="checkbox"> امکان IPv6</label><button id="plan-add" class="action">ثبت پلن</button></div>`+
      `<div class="data-card"><h3>قوانین و منوی فروشگاه</h3><input id="shop-name" value="${esc(shopInfo.shopName)}" placeholder="نام فروشگاه"><textarea id="shop-rules-edit" placeholder="قوانین و توضیحات فروشگاه">${esc(shopInfo.rules)}</textarea><textarea id="shop-buttons-edit" placeholder='JSON دکمه‌ها'>${esc(JSON.stringify(shopInfo.customButtons))}</textarea><input id="shop-enamad-url" value="${esc(shopInfo.enamadUrl||"")}" placeholder="لینک صفحه استعلام اینماد"><input id="shop-enamad-image" value="${esc(shopInfo.enamadImageUrl||"")}" placeholder="لینک تصویر نماد اینماد"><button id="save-shop-info" class="action">ذخیره قوانین و دکمه‌ها</button></div>`+
      `<div class="data-card"><h3>پلن‌های موجود</h3><button id="load-admin-plans" class="action">بارگذاری پلن‌ها</button><div id="admin-plans"></div></div>`+
      `<div class="data-card"><h3>تنظیم درگاه‌ها</h3><input id="gateway-oxa" type="password" placeholder="OxaPay API Key"><button id="save-oxa" class="action">ذخیره OxaPay</button><hr><input id="gateway-now" type="password" placeholder="NOWPayments API Key"><input id="gateway-currencies" value="${esc(gateways.gateways.nowpaymentsCurrencies)}" placeholder="usdttrc20,trx"><button id="save-now" class="action">ذخیره NOWPayments</button><hr><input id="gateway-zarin" type="password" placeholder="Zarinpal Merchant ID"><label><input id="zarin-sandbox" type="checkbox" ${gateways.gateways.zarinpalSandbox?"checked":""}> حالت آزمایشی زرین‌پال</label><button id="save-zarin" class="action">ذخیره زرین‌پال</button><p>وضعیت: OxaPay ${gateways.gateways.oxapay?"فعال":"غیرفعال"} · NOWPayments ${gateways.gateways.nowpayments?"فعال":"غیرفعال"} · زرین‌پال ${gateways.gateways.zarinpal?"فعال":"غیرفعال"}</p></div>`+
      `<div class="data-card"><h3>مدیریت دسته‌بندی</h3><input id="category-name" placeholder="نام دسته‌بندی"><button id="category-add" class="action">افزودن دسته‌بندی</button></div><div class="data-card"><h3>مدیریت محصولات</h3><button id="load-admin-products" class="action">بارگذاری محصولات</button><div id="admin-products"></div></div><div class="data-card"><h3>افزودن محصول فروشگاه</h3><input id="product-category" placeholder="دسته‌بندی"><input id="product-title" placeholder="نام محصول"><textarea id="product-description" placeholder="توضیحات"></textarea><input id="product-image" placeholder="آدرس تصویر محصول (HTTPS)"><input id="product-price" type="number" placeholder="قیمت به سنت دلار"><input id="product-stock" type="number" value="1" placeholder="موجودی"><select id="product-delivery"><option value="manual">تحویل دستی</option><option value="automatic">تحویل خودکار</option></select><button id="product-add" class="action">افزودن محصول</button><p>برای کالای تحویل خودکار، اقلام را بعداً به انبار رمزنگاری‌شده اضافه کنید.</p></div>`+
      `<div class="data-card"><h3>مدیریت کدهای تخفیف</h3><button id="load-coupons" class="action">بارگذاری کدها</button><div id="coupon-list"></div></div>`+
      `<div class="data-card"><h3>ساخت کد تخفیف</h3><input id="coupon-code" placeholder="مثلاً BALUCH7"><input id="coupon-percent" type="number" min="0" max="100" value="7" placeholder="درصد تخفیف"><select id="coupon-scope"><option value="servers">خرید و تمدید سرور</option><option value="all">همه خریدها</option><option value="product_purchase">محصولات</option></select><input id="coupon-expiry" type="datetime-local"><input id="coupon-max" type="number" placeholder="حداکثر دفعات (اختیاری)"><button id="coupon-add" class="action">ساخت کد تخفیف</button></div>`+
      `<div class="data-card"><h3>تنظیم و ثبت webhook تلگرام</h3><p>آدرس عمومی: ${esc("PUBLIC_BASE_URL در Wrangler")}</p><button id="set-webhook" class="action">ثبت webhook</button><button id="get-webhook" class="action">بررسی webhook</button><div id="webhook-status"></div></div>`+
      `<div class="data-card"><h3>درخواست‌های شارژ در انتظار</h3><div id="topup-list">${topups.topups.map(t=>`<div class="data-card"><p>#${t.id} · ${esc(t.first_name||t.username||t.telegram_id)} · ${money(t.amount_usd_cents)}</p>${t.receipt_url?'<p><a target="_blank" rel="noopener" href="'+esc(t.receipt_url)+'">مشاهده رسید</a></p>':""}<button class="action topup-approve" data-id="${t.id}">تأیید</button><button class="action topup-reject" data-id="${t.id}">رد</button></div>`).join("")||"درخواستی وجود ندارد."}</div></div>`+
      `<div class="data-card"><h3>درخواست‌های بررسی سرور</h3><div id="action-list">${actions.actions.map(a=>`<div class="data-card"><p>#${a.id} · ${esc(a.server_name)} · ${esc(a.details)}</p><button class="action action-delete" data-id="${a.id}">تأیید حذف</button><button class="action action-dismiss" data-id="${a.id}">رد / بستن درخواست</button></div>`).join("")||"درخواستی وجود ندارد."}</div></div>`+
      `<div class="data-card"><h3>سفارش‌ها</h3><div id="order-list">${orders.orders.filter(o=>(o.status==="paid"&&o.product_id)||(o.server_plan_id&&["paid","provisioning_failed"].includes(o.status))).map(o=>`<div class="data-card"><p>#${o.id} · ${esc(o.title||"سفارش سرور")} · ${money(o.amount_usd_cents)} · ${esc(o.status)}</p>${o.server_plan_id?'<button class="action server-retry" data-id="'+o.id+'">تلاش مجدد ساخت سرور</button>':'<button class="action order-deliver" data-id="'+o.id+'">تحویل دستی</button><button class="action order-refund" data-id="'+o.id+'">بازپرداخت</button>'}</div>`).join("")||"سفارش معوقی وجود ندارد."}</div></div>`+
      `<div class="data-card"><h3>جستجوی کاربران</h3><div class="admin-search"><input id="user-query" placeholder="نام کاربری یا شناسه تلگرام"><button id="search-users" class="action">جستجو</button></div><div id="user-results"></div></div>`;
    document.querySelector("#provider-list").innerHTML=providers.providers.map(p=>`<div class="data-card"><p>#${p.id} · ${esc(p.name)} · حساب: ${p.is_active?"فعال":"غیرفعال"} · فروش: ${p.sales_enabled?"فعال":"غیرفعال"} · اولویت: ${p.priority}</p><button class="action provider-sync" data-id="${p.id}">همگام‌سازی سرورها</button><button class="action provider-sales" data-id="${p.id}" data-active="${p.sales_enabled?0:1}">${p.sales_enabled?"توقف فروش":"فعال‌سازی فروش"}</button><button class="action provider-active" data-id="${p.id}" data-active="${p.is_active?0:1}">${p.is_active?"غیرفعال‌کردن حساب":"فعال‌کردن حساب"}</button><button class="action provider-delete" data-id="${p.id}">حذف حساب</button></div>`).join("");
    document.querySelector("#provider-add").onclick=async()=>{try{const r=await api("/api/admin/providers",{method:"POST",body:JSON.stringify({name:document.querySelector("#provider-name").value,token:document.querySelector("#provider-token").value})});alert("حساب افزوده شد: "+r.id);loadAdmin();}catch(e){alert(e.message);}};
    document.querySelector("#load-admin-plans").onclick=async()=>{const box=document.querySelector("#admin-plans");try{const r=await api("/api/admin/plans");box.innerHTML=r.plans.map(p=>card(esc(p.display_name||p.server_type),"<p>#"+p.id+" · "+esc(p.provider_name)+" · "+esc(p.server_type)+" · "+esc(p.location)+"</p><p>"+(p.is_active?"فعال":"غیرفعال")+" · سود "+esc(p.margin_percent)+"%</p>",'<button class="action plan-toggle" data-id="'+p.id+'" data-active="'+(p.is_active?0:1)+'">'+(p.is_active?"غیرفعال‌سازی":"فعال‌سازی")+'</button>')).join("")||"پلنی ثبت نشده است.";box.querySelectorAll(".plan-toggle").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/plans/"+btn.dataset.id+"/active",{method:"POST",body:JSON.stringify({active:btn.dataset.active==="1"})});document.querySelector("#load-admin-plans").click();}catch(e){alert(e.message);}});}catch(e){box.textContent=e.message;}};
    document.querySelector("#plan-add").onclick=async()=>{try{await api("/api/admin/plans",{method:"POST",body:JSON.stringify({providerId:Number(document.querySelector("#plan-provider").value),serverType:document.querySelector("#plan-type").value,location:document.querySelector("#plan-location").value,displayName:document.querySelector("#plan-name").value,marginPercent:Number(document.querySelector("#plan-margin").value),includeIpv6:document.querySelector("#plan-ipv6").checked})});alert("پلن ثبت شد.");}catch(e){alert(e.message);}};
    document.querySelector("#save-shop-info").onclick=async()=>{try{const customButtons=JSON.parse(document.querySelector("#shop-buttons-edit").value||"[]");await api("/api/admin/shop-info",{method:"POST",body:JSON.stringify({shopName:document.querySelector("#shop-name").value,rules:document.querySelector("#shop-rules-edit").value,customButtons,enamadUrl:document.querySelector("#shop-enamad-url").value,enamadImageUrl:document.querySelector("#shop-enamad-image").value})});alert("اطلاعات فروشگاه ذخیره شد.");}catch(e){alert(e.message||"ساختار JSON دکمه‌ها معتبر نیست.");}};
    document.querySelector("#save-oxa").onclick=()=>saveGateway("oxapay",{apiKey:document.querySelector("#gateway-oxa").value});
    document.querySelector("#save-now").onclick=()=>saveGateway("nowpayments",{apiKey:document.querySelector("#gateway-now").value,payCurrencies:document.querySelector("#gateway-currencies").value});
    document.querySelector("#save-zarin").onclick=()=>saveGateway("zarinpal",{merchantId:document.querySelector("#gateway-zarin").value,sandbox:document.querySelector("#zarin-sandbox").checked});
    document.querySelector("#category-add").onclick=async()=>{try{await api("/api/admin/categories",{method:"POST",body:JSON.stringify({name:document.querySelector("#category-name").value})});alert("دسته‌بندی افزوده شد.");}catch(e){alert(e.message);}};
    document.querySelector("#load-admin-products").onclick=async()=>{const box=document.querySelector("#admin-products");try{const r=await api("/api/admin/products");box.innerHTML=r.products.map(p=>card(esc(p.title),"<p>"+esc(p.category)+" · "+money(p.price_usd_cents)+" · موجودی "+esc(p.stock)+" · "+(p.is_active?"فعال":"غیرفعال")+"</p>",'<div class="actions"><button class="action product-edit" data-id="'+p.id+'">ویرایش</button><button class="action product-toggle" data-id="'+p.id+'" data-active="'+(p.is_active?0:1)+'">'+(p.is_active?"غیرفعال‌سازی":"فعال‌سازی")+'</button></div>')).join("");box.querySelectorAll(".product-toggle").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/products/"+btn.dataset.id+"/settings",{method:"POST",body:JSON.stringify({active:btn.dataset.active==="1"})});document.querySelector("#load-admin-products").click();}catch(e){alert(e.message);}});box.querySelectorAll(".product-edit").forEach(btn=>btn.onclick=async()=>{const price=prompt("قیمت جدید به سنت دلار:");if(price===null)return;const stock=prompt("موجودی جدید:");if(stock===null)return;try{await api("/api/admin/products/"+btn.dataset.id+"/settings",{method:"POST",body:JSON.stringify({priceUsdCents:Number(price),stock:Number(stock)})});document.querySelector("#load-admin-products").click();}catch(e){alert(e.message);}});}catch(e){box.textContent=e.message;}};
    document.querySelector("#product-add").onclick=async()=>{try{await api("/api/admin/products",{method:"POST",body:JSON.stringify({category:document.querySelector("#product-category").value,title:document.querySelector("#product-title").value,description:document.querySelector("#product-description").value,imageUrl:document.querySelector("#product-image").value,priceUsdCents:Number(document.querySelector("#product-price").value),stock:Number(document.querySelector("#product-stock").value),deliveryMethod:document.querySelector("#product-delivery").value})});alert("محصول افزوده شد.");}catch(e){alert(e.message);}};
    document.querySelector("#load-coupons").onclick=async()=>{const box=document.querySelector("#coupon-list");try{const r=await api("/api/admin/coupons");box.innerHTML=r.coupons.map(x=>card(esc(x.code),"<p>"+esc(x.applies_to)+" · "+esc(x.discount_percent)+"% · "+esc(x.used_count)+(x.max_uses?"/"+esc(x.max_uses):"")+"</p><p>"+(x.is_active?"فعال":"غیرفعال")+" · "+(x.expires_at?new Date(x.expires_at*1000).toLocaleString("fa-IR"):"بدون انقضا")+"</p>",'<button class="action coupon-toggle" data-id="'+x.id+'" data-active="'+(x.is_active?0:1)+'">'+(x.is_active?"غیرفعال‌سازی":"فعال‌سازی")+'</button>')).join("")||"کدی ثبت نشده است.";box.querySelectorAll(".coupon-toggle").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/coupons/"+btn.dataset.id+"/active",{method:"POST",body:JSON.stringify({active:btn.dataset.active==="1"})});document.querySelector("#load-coupons").click();}catch(e){alert(e.message);}});}catch(e){box.textContent=e.message;}};
    document.querySelector("#coupon-add").onclick=async()=>{try{const expiry=document.querySelector("#coupon-expiry").value;await api("/api/admin/coupons",{method:"POST",body:JSON.stringify({code:document.querySelector("#coupon-code").value,discountPercent:Number(document.querySelector("#coupon-percent").value),appliesTo:document.querySelector("#coupon-scope").value,maxUses:Number(document.querySelector("#coupon-max").value)||null,expiresAt:expiry?Math.floor(new Date(expiry).getTime()/1000):null})});alert("کد تخفیف ساخته شد.");}catch(e){alert(e.message);}};
    document.querySelector("#set-webhook").onclick=async()=>{try{const r=await api("/api/admin/telegram/webhook",{method:"POST",body:"{}"});document.querySelector("#webhook-status").textContent="Webhook ثبت شد: "+r.webhookUrl;}catch(e){alert(e.message);}};
    document.querySelector("#get-webhook").onclick=async()=>{try{const r=await api("/api/admin/telegram/webhook");document.querySelector("#webhook-status").textContent=JSON.stringify(r.webhook);}catch(e){alert(e.message);}};
    document.querySelectorAll(".provider-sync").forEach(btn=>btn.onclick=async()=>{try{const r=await api("/api/admin/providers/"+btn.dataset.id+"/sync",{method:"POST",body:"{}"});alert("همگام‌سازی انجام شد: "+r.synced);}catch(e){alert(e.message);}});
    document.querySelectorAll(".provider-sales,.provider-active").forEach(btn=>btn.onclick=async()=>{try{const payload=btn.classList.contains("provider-sales")?{salesEnabled:btn.dataset.active==="1"}:{isActive:btn.dataset.active==="1"};await api("/api/admin/providers/"+btn.dataset.id+"/settings",{method:"POST",body:JSON.stringify(payload)});loadAdmin();}catch(e){alert(e.message);}});
    document.querySelectorAll(".provider-delete").forEach(btn=>btn.onclick=async()=>{if(!confirm("حساب حذف شود؟ در صورت داشتن سرور فعال حذف نمی‌شود."))return;try{await api("/api/admin/providers/"+btn.dataset.id,{method:"DELETE"});loadAdmin();}catch(e){alert(e.message);}});
    document.querySelectorAll(".topup-approve,.topup-reject").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/wallet-topups/"+btn.dataset.id+"/resolve",{method:"POST",body:JSON.stringify({decision:btn.classList.contains("topup-approve")?"approve":"reject"})});loadAdmin();}catch(e){alert(e.message);}});
    document.querySelectorAll(".action-delete,.action-dismiss").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/server-actions/"+btn.dataset.id+"/resolve",{method:"POST",body:JSON.stringify({decision:btn.classList.contains("action-delete")?"delete":"dismiss"})});loadAdmin();}catch(e){alert(e.message);}});
    document.querySelectorAll(".server-retry").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/orders/"+btn.dataset.id+"/retry-server",{method:"POST",body:"{}"});alert("درخواست ساخت مجدد ثبت شد.");loadAdmin();}catch(e){alert(e.message);}});
    document.querySelectorAll(".order-deliver").forEach(btn=>btn.onclick=async()=>{const deliveryNote=prompt("متن یا اطلاعات تحویل را وارد کنید:");if(!deliveryNote)return;try{await api("/api/admin/orders/"+btn.dataset.id+"/deliver",{method:"POST",body:JSON.stringify({deliveryNote})});loadAdmin();}catch(e){alert(e.message);}});
    document.querySelectorAll(".order-refund").forEach(btn=>btn.onclick=async()=>{if(!confirm("مبلغ سفارش به کیف پول مشتری بازگردد؟"))return;try{await api("/api/admin/orders/"+btn.dataset.id+"/refund",{method:"POST",body:"{}"});loadAdmin();}catch(e){alert(e.message);}});
    target.insertAdjacentHTML("beforeend",`
      <div class="data-card"><h3>تنظیمات تغییر IP</h3><input id="ip-free-changes" type="number" value="${ipSettings.freeChanges}" placeholder="تعداد تغییر رایگان"><input id="ip-change-price" type="number" value="${ipSettings.priceUsdCents}" placeholder="قیمت هر تغییر به سنت دلار"><button id="save-ip-settings" class="action">ذخیره تنظیمات IP</button></div><div class="data-card"><h3>مدیریت IPهای حساب‌ها</h3><button id="load-ips" class="action">نمایش همه IPها</button><div id="ip-inventory"></div></div>
      <div class="data-card"><h3>افزودن موجودی محصول خودکار</h3><input id="inventory-product-id" type="number" placeholder="شناسه محصول"><textarea id="inventory-items" placeholder="هر کد/اکانت در یک خط"></textarea><button id="inventory-add" class="action">افزودن به انبار</button></div>
      <div class="data-card"><h3>انتقال مالکیت سرور</h3><input id="transfer-server-id" type="number" placeholder="شناسه داخلی سرور"><input id="transfer-telegram-id" placeholder="شناسه عددی تلگرام مالک جدید"><button id="transfer-owner" class="action">انتقال مالکیت</button></div>
      <div class="data-card"><h3>تغییر مهلت سرور</h3><input id="expiry-server-id" type="number" placeholder="شناسه داخلی سرور"><input id="expiry-days" type="number" min="1" value="1" placeholder="تعداد روز"><label><input id="expiry-settle" type="checkbox"> تسویه از کیف پول مالک (افزایش = کسر، کاهش = واریز)</label><div class="actions"><button id="expiry-increase" class="action">افزایش مهلت</button><button id="expiry-decrease" class="action">کاهش مهلت</button></div></div><div class="data-card"><h3>خرید سرور توسط ادمین</h3><input id="admin-purchase-user" placeholder="شناسه تلگرام مشتری (خالی = خود ادمین)"><input id="admin-purchase-plan" type="number" placeholder="شناسه پلن"><select id="admin-purchase-days"><option value="30">۳۰ روز</option><option value="7">۷ روز</option><option value="3">۳ روز</option><option value="1">۱ روز</option></select><label><input id="admin-purchase-free" type="checkbox"> خرید رایگان</label><button id="admin-purchase" class="action">ساخت سرور</button></div>
      <div class="data-card"><h3>ارسال پیام همگانی</h3><textarea id="broadcast-message" placeholder="متن پیام برای همه کاربران"></textarea><button id="broadcast-send" class="action">ارسال همگانی</button></div>
      <div class="data-card"><h3>تیکت‌های پشتیبانی</h3><button id="load-tickets" class="action">بارگذاری تیکت‌ها</button><div id="admin-tickets"></div></div>
    `);
    document.querySelector("#save-ip-settings").onclick=async()=>{try{await api("/api/admin/ip-settings",{method:"POST",body:JSON.stringify({freeChanges:Number(document.querySelector("#ip-free-changes").value),priceUsdCents:Number(document.querySelector("#ip-change-price").value)})});alert("تنظیمات IP ذخیره شد.");}catch(e){alert(e.message);}};
    document.querySelector("#load-ips").onclick=async()=>{const box=document.querySelector("#ip-inventory");box.textContent="در حال دریافت…";try{const r=await api("/api/admin/ips");box.innerHTML=r.ips.map(ip=>card(esc(ip.address),`<p>${esc(ip.type)} · ${esc(ip.providerName)} · ${esc(ip.status)}</p><p>سرور: ${esc(ip.server||"تخصیص‌نیافته")} · مالک داخلی: ${esc(ip.ownerUserId||"—")}</p>`)).join("")||"IPای ثبت نشده است.";}catch(e){box.textContent=e.message;}};
    document.querySelector("#inventory-add").onclick=async()=>{const id=Number(document.querySelector("#inventory-product-id").value),items=document.querySelector("#inventory-items").value.split("\\n").map(x=>x.trim()).filter(Boolean);try{const r=await api("/api/admin/products/"+id+"/inventory",{method:"POST",body:JSON.stringify({items})});alert("تعداد "+r.added+" قلم به انبار افزوده شد.");}catch(e){alert(e.message);}};
    document.querySelector("#transfer-owner").onclick=async()=>{const id=Number(document.querySelector("#transfer-server-id").value),telegramId=document.querySelector("#transfer-telegram-id").value.trim();try{await api("/api/admin/servers/"+id+"/transfer",{method:"POST",body:JSON.stringify({telegramId})});alert("مالکیت منتقل شد.");}catch(e){alert(e.message);}};
    const adjustExpiry=async direction=>{const id=Number(document.querySelector("#expiry-server-id").value),days=Number(document.querySelector("#expiry-days").value),settleWallet=document.querySelector("#expiry-settle").checked;try{const r=await api("/api/admin/servers/"+id+"/expiry-adjust",{method:"POST",body:JSON.stringify({days,direction,settleWallet})});alert("مهلت جدید: "+new Date(r.expiresAt*1000).toLocaleString("fa-IR"));}catch(e){alert(e.message);}};document.querySelector("#expiry-increase").onclick=()=>adjustExpiry("increase");document.querySelector("#expiry-decrease").onclick=()=>adjustExpiry("decrease");
    document.querySelector("#admin-purchase").onclick=async()=>{const telegramId=document.querySelector("#admin-purchase-user").value.trim(),planId=Number(document.querySelector("#admin-purchase-plan").value),days=Number(document.querySelector("#admin-purchase-days").value),free=document.querySelector("#admin-purchase-free").checked;try{const r=await api("/api/admin/servers/purchase",{method:"POST",body:JSON.stringify({telegramId,planId,days,free})});alert("سرور ساخته شد: "+r.serverId);}catch(e){alert(e.message);}};
    document.querySelector("#broadcast-send").onclick=async()=>{const message=document.querySelector("#broadcast-message").value;if(!message||!confirm("این پیام برای تمام کاربران فعال ارسال شود؟"))return;try{const r=await api("/api/admin/broadcast",{method:"POST",body:JSON.stringify({message})});alert("پیام در صف ارسال قرار گرفت: "+r.queued);}catch(e){alert(e.message);}};
    document.querySelector("#load-tickets").onclick=async()=>{const box=document.querySelector("#admin-tickets");box.textContent="در حال دریافت…";try{const r=await api("/api/support/tickets");box.innerHTML=r.tickets.map(t=>card("تیکت #"+t.id,`<p>${esc(t.subject)} · ${esc(t.status)} · ${esc(t.username||t.user_id)}</p>`,`<button class="action ticket-reply" data-id="${t.id}">پاسخ</button><button class="action ticket-open" data-id="${t.id}">مشاهده</button>`)).join("")||"تیکتی وجود ندارد.";box.querySelectorAll(".ticket-reply").forEach(btn=>btn.onclick=async()=>{const message=prompt("پاسخ خود را بنویسید:");if(!message)return;try{await api("/api/support/tickets/"+btn.dataset.id+"/reply",{method:"POST",body:JSON.stringify({message})});alert("پاسخ ارسال شد.");}catch(e){alert(e.message);}});box.querySelectorAll(".ticket-open").forEach(btn=>btn.onclick=async()=>{const t=await api("/api/support/tickets/"+btn.dataset.id);alert(t.messages.map(m=>(m.is_admin?"ادمین: ":"کاربر: ")+m.body).join("\\n\\n"));});}catch(e){box.textContent=e.message;}};

    document.querySelector("#search-users").onclick=()=>searchUsers(1);
    document.querySelectorAll(".provider-sync").forEach(btn=>{});
  }catch(e){target.textContent=e.message;}
}
async function saveGateway(provider,body){try{await api("/api/admin/gateways/"+provider,{method:"POST",body:JSON.stringify(body)});alert("تنظیمات درگاه ذخیره شد.");}catch(e){alert(e.message);}}
async function searchUsers(page){
  const q=document.querySelector("#user-query")?.value||"";
  const target=document.querySelector("#user-results");if(!target)return;
  try{
    const data=await api("/api/admin/users?q="+encodeURIComponent(q)+"&page="+page);
    target.innerHTML=data.users.map(u=>card(esc(u.first_name+" "+u.last_name),`<p>@${esc(u.username||"—")} · ${esc(u.telegram_id)}</p><p>موجودی: ${money(u.wallet_balance_usd_cents)} · سرورها: ${u.server_count}</p>`,`<div class="actions"><button class="action user-credit" data-id="${u.id}">تغییر موجودی</button><button class="action user-block" data-id="${u.id}" data-blocked="${u.is_blocked?0:1}">${u.is_blocked?"رفع مسدودی":"مسدودسازی"}</button></div>`)).join("")||"کاربری پیدا نشد.";
    target.innerHTML+=`<div class="actions"><button class="action" id="users-prev" ${data.page<=1?"disabled":""}>قبلی</button><span>صفحه ${data.page} از ${data.pages}</span><button class="action" id="users-next" ${data.page>=data.pages?"disabled":""}>بعدی</button></div>`;
    document.querySelector("#users-prev").onclick=()=>searchUsers(page-1);document.querySelector("#users-next").onclick=()=>searchUsers(page+1);
    target.querySelectorAll(".user-credit").forEach(btn=>btn.onclick=async()=>{const value=prompt("مبلغ تغییر موجودی به سنت دلار (مثلاً 500 یا -200):");if(!value)return;try{await api("/api/admin/users/"+btn.dataset.id+"/wallet",{method:"POST",body:JSON.stringify({amountUsdCents:Number(value),description:"تغییر توسط ادمین"})});searchUsers(page);}catch(e){alert(e.message);}});
    target.querySelectorAll(".user-block").forEach(btn=>btn.onclick=async()=>{try{await api("/api/admin/users/"+btn.dataset.id+"/block",{method:"POST",body:JSON.stringify({blocked:btn.dataset.blocked==="1"})});searchUsers(page);}catch(e){alert(e.message);}});
  }catch(e){target.textContent=e.message;}
}
async function setAuthenticatedUser(user){
  currentUser=user;statusEl.textContent="متصل";statusEl.style.color="#55d5b0";
  walletEl.textContent=money(currentUser.wallet_balance_usd_cents);
  document.querySelector("#email-login").classList.add("hidden");
  document.querySelector("nav.tabs").classList.remove("hidden");document.querySelector("#view-home").classList.remove("hidden");
  if(currentUser.role==="admin")document.querySelector(".admin-only").classList.remove("hidden");
  document.querySelector(".welcome h1").textContent="سلام "+(currentUser.first_name||"")+"، خوش آمدید 👋";loadHome();
}
function showEmailLogin(){
  statusEl.textContent="ورود با ایمیل";
  document.querySelector("nav.tabs").classList.add("hidden");document.querySelectorAll(".view").forEach(el=>el.classList.add("hidden"));
  document.querySelector("#email-login").classList.remove("hidden");
}
document.querySelector("#email-request").addEventListener("click",async()=>{
  const status=document.querySelector("#email-login-status");status.textContent="در حال ارسال کد…";
  try{const r=await api("/api/auth/email/request",{method:"POST",body:JSON.stringify({email:document.querySelector("#login-email").value.trim()})});status.textContent=r.message;}
  catch(e){status.textContent=e.message;}
});
document.querySelector("#email-verify").addEventListener("click",async()=>{
  const status=document.querySelector("#email-login-status");status.textContent="در حال بررسی کد…";
  try{
    const r=await api("/api/auth/email/verify",{method:"POST",body:JSON.stringify({email:document.querySelector("#login-email").value.trim(),code:document.querySelector("#login-code").value.trim()})});
    sessionToken=r.token;try{sessionStorage.setItem("baluch_session",sessionToken);}catch{}
    await setAuthenticatedUser(r.user);show("home");
  }catch(e){status.textContent=e.message;}
});
async function start(){
  if(tg){tg.ready();tg.expand();}
  if(initData){
    try{const data=await api("/api/auth/telegram",{method:"POST",body:JSON.stringify({initData})});await setAuthenticatedUser(data.user);}
    catch(e){statusEl.textContent="خطای ورود";statusEl.style.color="#ff9b9b";console.error(e);}
    return;
  }
  if(sessionToken){
    try{const data=await api("/api/me");await setAuthenticatedUser(data.user);return;}
    catch{sessionToken="";try{sessionStorage.removeItem("baluch_session");}catch{}}
  }
  showEmailLogin();
}
start();
