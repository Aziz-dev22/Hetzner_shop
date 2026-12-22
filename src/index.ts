import { Hono } from "hono";
import { resolveTelegramUser, type AppEnv } from "./auth";
import { encryptSecret, decryptSecret } from "./security";
import { HetznerClient } from "./hetzner";
import { calculateMonthlyPriceUsdCents } from "./pricing";
import { runScheduledJobs, notifyOwnerAndAdmins, completeServerOrder } from "./jobs";
import { createOxaInvoice, createNowPayment, getLiveUsdtTomanRate, createZarinpalRequest, verifyZarinpal } from "./payments";
import { processTelegramUpdate } from "./bot";

type Bindings = AppEnv & { TELEGRAM_WEBHOOK_SECRET: string; APP_ENV: string; TELEGRAM_WEBHOOK_PATH: string; PUBLIC_BASE_URL?: string; MINI_APP_URL?: string; RESEND_API_KEY?: string; EMAIL_FROM?: string };
type SessionUser = Record<string, unknown>;
function nowToken(){ return crypto.randomUUID().replace(/-/g,"").slice(0,8); }
const app = new Hono<{ Bindings: Bindings; Variables: { user: SessionUser } }>();

async function authenticate(c: any): Promise<SessionUser | Response> {
  const initData=c.req.header("X-Telegram-Init-Data")||"";
  if(initData){
    const result=await resolveTelegramUser(c.env.DB,initData,c.env.BOT_TOKEN,c.env.ADMIN_TELEGRAM_IDS||"");
    if("error" in result)return c.json({ok:false,error:result.error},401);
    return result.user;
  }
  const authorization=c.req.header("Authorization")||"";
  const token=authorization.startsWith("Bearer ")?authorization.slice(7).trim():"";
  if(!token)return c.json({ok:false,error:"authentication_required"},401);
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token));
  const tokenHash=[...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,"0")).join("");
  const row=await c.env.DB.prepare(`SELECT u.id,u.telegram_id,u.email,u.username,u.first_name,u.last_name,u.role,u.wallet_balance_usd_cents,u.is_blocked,u.language_code
    FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>unixepoch()`).bind(tokenHash).first() as SessionUser|null;
  if(!row||row.is_blocked)return c.json({ok:false,error:"invalid_or_expired_session"},401);
  return row;
}
async function requireAdmin(c: any): Promise<SessionUser | Response> {
  const user = await authenticate(c);
  if (user instanceof Response) return user;
  if (user.role !== "admin") return c.json({ ok: false, error: "admin_required" }, 403);
  return user;
}


type CouponReservation={couponId:number|null;discountUsdCents:number;error?:string};
async function reserveCoupon(c:any,code:string|undefined,scope:string,userId:number,subtotal:number):Promise<CouponReservation>{
  const normalized=String(code||"").trim().toUpperCase();
  if(!normalized)return {couponId:null,discountUsdCents:0};
  const coupon=await c.env.DB.prepare("SELECT * FROM coupons WHERE code=? COLLATE NOCASE AND is_active=1").bind(normalized).first() as any;
  if(!coupon)return {couponId:null,discountUsdCents:0,error:"کد تخفیف معتبر نیست."};
  if(coupon.applies_to!=="all"&&coupon.applies_to!==scope&&!(scope.startsWith("server")&&coupon.applies_to==="servers"))return {couponId:null,discountUsdCents:0,error:"این کد تخفیف برای این نوع خرید قابل استفاده نیست."};
  if(coupon.expires_at&&Number(coupon.expires_at)<=Math.floor(Date.now()/1000))return {couponId:null,discountUsdCents:0,error:"مهلت استفاده از کد تخفیف تمام شده است."};
  if(coupon.max_uses!==null&&Number(coupon.used_count)>=Number(coupon.max_uses))return {couponId:null,discountUsdCents:0,error:"ظرفیت استفاده از کد تخفیف تکمیل شده است."};
  if(coupon.max_uses_per_user!==null){
    const used=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM coupon_redemptions WHERE coupon_id=? AND user_id=?").bind(Number(coupon.id),userId).first() as any;
    if(Number(used?.count||0)>=Number(coupon.max_uses_per_user))return {couponId:null,discountUsdCents:0,error:"سقف استفاده شما از این کد تخفیف تکمیل شده است."};
  }
  const discount=Math.min(subtotal,Math.max(0,Number(coupon.discount_usd_cents||0)>0?Number(coupon.discount_usd_cents):Math.floor(subtotal*Number(coupon.discount_percent||0)/100)));
  const reserved=await c.env.DB.prepare("UPDATE coupons SET used_count=used_count+1 WHERE id=? AND is_active=1 AND (max_uses IS NULL OR used_count<max_uses) AND (expires_at IS NULL OR expires_at>unixepoch())").bind(Number(coupon.id)).run();
  if(!reserved.meta.changes)return {couponId:null,discountUsdCents:0,error:"کد تخفیف هم‌اکنون به سقف استفاده رسیده است."};
  return {couponId:Number(coupon.id),discountUsdCents:discount};
}
async function releaseCoupon(c:any,couponId:number|null){if(couponId!==null)await c.env.DB.prepare("UPDATE coupons SET used_count=CASE WHEN used_count>0 THEN used_count-1 ELSE 0 END WHERE id=?").bind(couponId).run();}
async function recordCoupon(c:any,couponId:number|null,userId:number,orderId:number){if(couponId!==null)await c.env.DB.prepare("INSERT OR IGNORE INTO coupon_redemptions(coupon_id,user_id,order_id) VALUES(?,?,?)").bind(couponId,userId,orderId).run();}

async function getGatewaySecret(c:any,key:string):Promise<string>{
  const row=await c.env.DB.prepare("SELECT value FROM admin_settings WHERE key=?").bind(key).first() as {value:string}|null;
  if(!row?.value)return "";
  return decryptSecret(row.value,c.env.ENCRYPTION_KEY);
}
async function setGatewaySecret(c:any,key:string,value:string):Promise<void>{
  const encrypted=await encryptSecret(value,c.env.ENCRYPTION_KEY);
  await c.env.DB.prepare("INSERT INTO admin_settings(key,value,updated_at) VALUES(?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()")
    .bind(key,encrypted).run();
}
async function getGatewayFlag(c:any,key:string):Promise<string>{
  const row=await c.env.DB.prepare("SELECT value FROM admin_settings WHERE key=?").bind(key).first() as {value:string}|null;
  return row?.value||"";
}

async function getProviderClient(c: any, id: number): Promise<HetznerClient> {
  const row = await c.env.DB.prepare("SELECT api_token_ciphertext FROM providers WHERE id=? AND provider_type='hetzner'").bind(id).first() as {api_token_ciphertext:string} | null;
  if (!row) throw new Error("provider_not_found");
  return new HetznerClient(await decryptSecret(row.api_token_ciphertext, c.env.ENCRYPTION_KEY));
}


function sha256Hex(value:string):Promise<string>{
  return crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)).then(buf=>[...new Uint8Array(buf)].map(x=>x.toString(16).padStart(2,"0")).join(""));
}
function randomHex(bytes:number):string{
  const data=crypto.getRandomValues(new Uint8Array(bytes));
  return [...data].map(x=>x.toString(16).padStart(2,"0")).join("");
}
app.post("/api/auth/email/request",async c=>{
  const b=await c.req.json<{email?:string}>().catch(()=>({} as any));
  const email=String(b.email||"").trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return c.json({ok:false,error:"invalid_email"},400);
  if(!c.env.RESEND_API_KEY||!c.env.EMAIL_FROM)return c.json({ok:false,error:"email_service_not_configured"},503);
  const recent=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM email_login_codes WHERE email=? AND created_at>unixepoch()-600").bind(email).first() as any;
  if(Number(recent?.count||0)>=3)return c.json({ok:false,error:"too_many_codes"},429);
  let user=await c.env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first<{id:number}>();
  if(!user){
    await c.env.DB.prepare("INSERT OR IGNORE INTO users(telegram_id,email,first_name,updated_at) VALUES(?,?,?,unixepoch())")
      .bind("email:"+email,email,email.split("@")[0].slice(0,64)).run();
    user=await c.env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first<{id:number}>();
  }
  if(!user)return c.json({ok:false,error:"user_create_failed"},500);
  const code=String(crypto.getRandomValues(new Uint32Array(1))[0]%1000000).padStart(6,"0"),codeHash=await sha256Hex(email+":"+code);
  await c.env.DB.prepare("INSERT INTO email_login_codes(email,code_hash,expires_at) VALUES(?,?,unixepoch()+600)").bind(email,codeHash).run();
  const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+c.env.RESEND_API_KEY},body:JSON.stringify({
    from:c.env.EMAIL_FROM,to:[email],subject:"کد ورود Baluch Market",html:"<div style='font-family:Arial;direction:rtl'><h2>کد ورود شما</h2><p style='font-size:28px;letter-spacing:8px'><b>"+code+"</b></p><p>این کد تا ۱۰ دقیقه معتبر است. اگر شما درخواست نداده‌اید، این ایمیل را نادیده بگیرید.</p></div>"
  })});
  if(!response.ok){console.error("resend_email_failed",await response.text());return c.json({ok:false,error:"email_delivery_failed"},502);}
  return c.json({ok:true,message:"کد ورود به ایمیل شما ارسال شد."});
});
app.post("/api/auth/email/verify",async c=>{
  const b=await c.req.json<{email?:string;code?:string}>().catch(()=>({} as any));
  const email=String(b.email||"").trim().toLowerCase(),code=String(b.code||"").trim();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!/^\d{6}$/.test(code))return c.json({ok:false,error:"invalid_code"},400);
  const row=await c.env.DB.prepare("SELECT * FROM email_login_codes WHERE email=? AND consumed_at IS NULL AND expires_at>unixepoch() AND attempts<5 ORDER BY id DESC LIMIT 1").bind(email).first<Record<string,unknown>>();
  if(!row)return c.json({ok:false,error:"code_expired"},400);
  const expected=String(row.code_hash),actual=await sha256Hex(email+":"+code);
  if(expected!==actual){await c.env.DB.prepare("UPDATE email_login_codes SET attempts=attempts+1 WHERE id=?").bind(Number(row.id)).run();return c.json({ok:false,error:"invalid_code"},400);}
  await c.env.DB.prepare("UPDATE email_login_codes SET consumed_at=unixepoch() WHERE id=? AND consumed_at IS NULL").bind(Number(row.id)).run();
  const user=await c.env.DB.prepare("SELECT id,telegram_id,email,username,first_name,last_name,role,wallet_balance_usd_cents,is_blocked,language_code FROM users WHERE email=?").bind(email).first() as SessionUser|null;
  if(!user||user.is_blocked)return c.json({ok:false,error:"user_blocked"},403);
  const token=randomHex(32),tokenHash=await sha256Hex(token);
  await c.env.DB.prepare("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES(?,?,unixepoch()+2592000)").bind(Number(user.id),tokenHash).run();
  return c.json({ok:true,token,user});
});
app.post("/api/auth/logout",async c=>{
  const authorization=c.req.header("Authorization")||"",token=authorization.startsWith("Bearer ")?authorization.slice(7).trim():"";
  if(token){const hash=await sha256Hex(token);await c.env.DB.prepare("UPDATE auth_sessions SET revoked_at=unixepoch() WHERE token_hash=? AND revoked_at IS NULL").bind(hash).run();}
  return c.json({ok:true});
});

app.get("/api/health", c => c.json({ok:true,service:"baluch-market-serverless",environment:c.env.APP_ENV||"unknown"}));
app.post("/api/auth/telegram", async c => {
  const body=await c.req.json<{initData?:string}>().catch(()=>({} as any));
  const result=await resolveTelegramUser(c.env.DB,body.initData||"",c.env.BOT_TOKEN,c.env.ADMIN_TELEGRAM_IDS||"");
  if("error" in result)return c.json({ok:false,error:result.error},401);
  return c.json({ok:true,user:result.user});
});
app.post("/api/account/language",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{languageCode?:string}>().catch(()=>({} as any));
  const language=b.languageCode==="en"?"en":b.languageCode==="fa"?"fa":null;
  if(!language)return c.json({ok:false,error:"invalid_language"},400);
  await c.env.DB.prepare("UPDATE users SET language_code=?,language_locked=1,updated_at=unixepoch() WHERE id=?").bind(language,Number(user.id)).run();
  return c.json({ok:true,languageCode:language});
});
app.get("/api/me",async c=>{const u=await authenticate(c);if(u instanceof Response)return u;return c.json({ok:true,user:u});});
app.get("/api/categories",async c=>{
  const rows=await c.env.DB.prepare("SELECT id,name,slug,sort_order FROM product_categories WHERE is_active=1 ORDER BY sort_order,name").all();
  return c.json({ok:true,categories:rows.results});
});
app.get("/api/products",async c=>{
  const category=(c.req.query("category")||"").trim();
  const sql="SELECT id,category,title,description,price_usd_cents,stock,image_url FROM products WHERE is_active=1 AND (is_hidden_when_sold_out=0 OR stock>0 OR stock<0) "+(category?"AND category=? ":"")+"ORDER BY category,title";
  const rows=category?await c.env.DB.prepare(sql).bind(category).all():await c.env.DB.prepare(sql).all();
  return c.json({ok:true,products:rows.results});
});
app.get("/api/servers",async c=>{
  const u=await authenticate(c);if(u instanceof Response)return u;
  const rows=u.role==="admin"
    ? await c.env.DB.prepare("SELECT * FROM servers ORDER BY created_at DESC").all()
    : await c.env.DB.prepare("SELECT * FROM servers WHERE owner_user_id=? ORDER BY created_at DESC").bind(Number(u.id)).all();
  return c.json({ok:true,servers:rows.results});
});
app.post("/api/servers/:id/action",async c=>{
  const u=await authenticate(c);if(u instanceof Response)return u;
  const id=Number(c.req.param("id"));const body=await c.req.json<{action?:string;image?:string}>().catch(()=>({} as any));
  const actions=["poweron","poweroff","reboot","reset_password","rebuild","delete"];
  const rebuildImage=String(body.image||"ubuntu-24.04").trim();
  if(body.action==="rebuild"&&!["ubuntu-24.04","ubuntu-22.04","debian-13","debian-12"].includes(rebuildImage))return c.json({ok:false,error:"unsupported_image"},400);
  if(!Number.isSafeInteger(id)||id<=0||!actions.includes(body.action||""))return c.json({ok:false,error:"invalid_request"},400);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!s)return c.json({ok:false,error:"server_not_found"},404);
  if(u.role!=="admin"&&Number(s.owner_user_id)!==Number(u.id))return c.json({ok:false,error:"forbidden"},403);
  if(u.role!=="admin"&&s.protected_from_automation)return c.json({ok:false,error:"server_protected"},403);
  if(u.role!=="admin"&&s.pending_admin_action&&body.action!=="delete")return c.json({ok:false,error:"renewal_or_admin_review_required"},409);
  if(!s.provider_id)return c.json({ok:false,error:"provider_not_linked"},409);
  try{
    const client=await getProviderClient(c,Number(s.provider_id));const hid=Number(s.hetzner_server_id);let result:unknown={accepted:true};
    if(body.action==="poweron"){
      await client.serverAction(hid,"poweron");
      if(u.role==="admin"&&(s.pending_admin_action||Number(s.expires_at||0)<=Math.floor(Date.now()/1000))){
        await c.env.DB.batch([
          c.env.DB.prepare("UPDATE servers SET admin_reactivated=1,pending_admin_action=NULL,status='running',updated_at=unixepoch() WHERE id=?").bind(id),
          c.env.DB.prepare("UPDATE server_actions SET status='dismissed',details='Dismissed after administrator reactivation',completed_at=unixepoch() WHERE server_id=? AND status='pending'").bind(id)
        ]);
      }
    }
    else if(body.action==="poweroff")await client.serverAction(hid,"poweroff");
    else if(body.action==="reboot")await client.serverAction(hid,"reboot");
    else if(body.action==="reset_password")result={root_password:await client.changePassword(hid)};
    else if(body.action==="rebuild"){await client.rebuild(hid,rebuildImage);result={image:rebuildImage};}
    else if(body.action==="delete"){if(u.role!=="admin"){await c.env.DB.prepare("INSERT INTO server_actions(server_id,requested_by_user_id,action,status,details) VALUES(?,?,'delete','pending','Customer requested deletion')").bind(id,Number(u.id)).run();await c.env.DB.prepare("UPDATE servers SET pending_admin_action='delete_request',updated_at=unixepoch() WHERE id=?").bind(id).run();await notifyOwnerAndAdmins(c.env,Number(u.id),"Deletion request sent to admin.");return c.json({ok:true,pendingAdminApproval:true});}await client.deleteServer(hid);await c.env.DB.prepare("UPDATE servers SET status='deleted',updated_at=unixepoch() WHERE id=?").bind(id).run();}
    await c.env.DB.prepare("INSERT INTO server_actions(server_id,requested_by_user_id,action,status,details,completed_at) VALUES(?,?,?,'completed','API request accepted',unixepoch())").bind(id,Number(u.id),body.action).run();
    return c.json({ok:true,result});
  }catch(e){const message=e instanceof Error?e.message:"provider_error";await c.env.DB.prepare("INSERT INTO server_actions(server_id,requested_by_user_id,action,status,details,completed_at) VALUES(?,?,?,'failed',?,unixepoch())").bind(id,Number(u.id),body.action,message.slice(0,1000)).run();return c.json({ok:false,error:message},502);}
});
app.get("/api/admin/overview",async c=>{
  const u=await requireAdmin(c);if(u instanceof Response)return u;
  const [users,servers,orders,revenue]=await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS count FROM users").first(),
    c.env.DB.prepare("SELECT COUNT(*) AS count FROM servers WHERE status!='deleted'").first(),
    c.env.DB.prepare("SELECT COUNT(*) AS count FROM orders").first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount_usd_cents),0) AS cents FROM orders WHERE status IN ('paid','delivered','completed')").first()
  ]);
  return c.json({ok:true,users,servers,orders,revenue});
});
app.get("/api/admin/users",async c=>{
  const u=await requireAdmin(c);if(u instanceof Response)return u;
  const q=(c.req.query("q")||"").trim().replace(/^@/,"");
  const page=Math.max(1,Math.min(10000,Number(c.req.query("page")||1)));
  const pageSize=20,offset=(page-1)*pageSize;
  const where=q?"WHERE u.telegram_id=? OR u.username LIKE ? OR u.first_name LIKE ? OR u.last_name LIKE ?":"";
  const countSql="SELECT COUNT(*) AS total FROM users u "+where;
  const count=q?await c.env.DB.prepare(countSql).bind(q,"%"+q+"%","%"+q+"%","%"+q+"%").first():await c.env.DB.prepare(countSql).first();
  const sql=`SELECT u.id,u.telegram_id,u.username,u.first_name,u.last_name,u.role,u.wallet_balance_usd_cents,u.is_blocked,
    (SELECT COUNT(*) FROM servers s WHERE s.owner_user_id=u.id AND s.status!='deleted') AS server_count
    FROM users u ${where}
    ORDER BY (u.wallet_balance_usd_cents>0 OR EXISTS(SELECT 1 FROM servers s WHERE s.owner_user_id=u.id AND s.status!='deleted')) DESC,u.id DESC LIMIT ? OFFSET ?`;
  const rows=q?await c.env.DB.prepare(sql).bind(q,"%"+q+"%","%"+q+"%","%"+q+"%",pageSize,offset).all():await c.env.DB.prepare(sql).bind(pageSize,offset).all();
  const total=Number((count as any)?.total||0);
  return c.json({ok:true,users:rows.results,page,pageSize,total,pages:Math.ceil(total/pageSize)});
});
app.post("/api/admin/users/:id/wallet",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{amountUsdCents?:number;description?:string}>().catch(()=>({} as any));const amount=Number(b.amountUsdCents);
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(amount)||amount===0||Math.abs(amount)>100000000)return c.json({ok:false,error:"invalid_amount"},400);
  const update=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(amount,id).run();
  if(!update.meta.changes)return c.json({ok:false,error:"user_not_found_or_negative_balance"},409);
  await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,?,? FROM users WHERE id=?").bind(amount,amount>=0?"admin_credit":"admin_debit",String(b.description||"تغییر موجودی توسط ادمین").slice(0,300),id).run();
  return c.json({ok:true});
});
app.post("/api/admin/users/:id/block",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id")),b=await c.req.json<{blocked?:boolean}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||id<=0||typeof b.blocked!=="boolean")return c.json({ok:false,error:"invalid_request"},400);
  const target=await c.env.DB.prepare("SELECT id,role FROM users WHERE id=?").bind(id).first<{id:number;role:string}>();
  if(!target)return c.json({ok:false,error:"user_not_found"},404);
  if(target.role==="admin"||id===Number(admin.id))return c.json({ok:false,error:"admin_account_protected"},403);
  await c.env.DB.prepare("UPDATE users SET is_blocked=?,updated_at=unixepoch() WHERE id=?").bind(b.blocked?1:0,id).run();
  if(b.blocked)await c.env.DB.prepare("UPDATE auth_sessions SET revoked_at=unixepoch() WHERE user_id=? AND revoked_at IS NULL").bind(id).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,?,?,?,?)")
    .bind(Number(admin.id),b.blocked?"user_blocked":"user_unblocked","user",String(id),"User access status changed").run();
  return c.json({ok:true,blocked:b.blocked});
});
app.get("/api/admin/providers",async c=>{const u=await requireAdmin(c);if(u instanceof Response)return u;const rows=await c.env.DB.prepare("SELECT id,name,provider_type,is_active,sales_enabled,priority,created_at FROM providers ORDER BY priority,id").all();return c.json({ok:true,providers:rows.results});});
app.post("/api/admin/providers",async c=>{
  const u=await requireAdmin(c);if(u instanceof Response)return u;
  const b=await c.req.json<{name?:string;token?:string;priority?:number}>().catch(()=>({} as any));const name=(b.name||"").trim(),token=(b.token||"").trim();
  if(!name||!token||name.length>80||token.length>300)return c.json({ok:false,error:"name_and_token_required"},400);
  const encrypted=await encryptSecret(token,c.env.ENCRYPTION_KEY);
  const r=await c.env.DB.prepare("INSERT INTO providers(name,provider_type,api_token_ciphertext,priority) VALUES(?,'hetzner',?,?)").bind(name,encrypted,Number.isSafeInteger(b.priority)?b.priority:100).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'provider_created','provider',?,'Hetzner account added')").bind(Number(u.id),String(r.meta.last_row_id)).run();
  return c.json({ok:true,id:r.meta.last_row_id},201);
});
app.post("/api/admin/providers/:id/settings",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id")),b=await c.req.json<{isActive?:boolean;salesEnabled?:boolean;priority?:number;name?:string}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||id<=0)return c.json({ok:false,error:"invalid_provider"},400);
  const current=await c.env.DB.prepare("SELECT id FROM providers WHERE id=?").bind(id).first();
  if(!current)return c.json({ok:false,error:"provider_not_found"},404);
  if(b.isActive===undefined&&b.salesEnabled===undefined&&b.priority===undefined&&b.name===undefined)return c.json({ok:false,error:"no_changes"},400);
  if(b.name!==undefined&&(!String(b.name).trim()||String(b.name).trim().length>80))return c.json({ok:false,error:"invalid_name"},400);
  if(b.priority!==undefined&&!Number.isSafeInteger(b.priority))return c.json({ok:false,error:"invalid_priority"},400);
  await c.env.DB.prepare(`UPDATE providers SET name=COALESCE(?,name),is_active=COALESCE(?,is_active),sales_enabled=COALESCE(?,sales_enabled),priority=COALESCE(?,priority),updated_at=unixepoch() WHERE id=?`)
    .bind(b.name===undefined?null:String(b.name).trim(),b.isActive===undefined?null:(b.isActive?1:0),b.salesEnabled===undefined?null:(b.salesEnabled?1:0),b.priority===undefined?null:b.priority,id).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'provider_settings_updated','provider',?,?)")
    .bind(Number(admin.id),String(id),JSON.stringify(b).slice(0,1000)).run();
  return c.json({ok:true});
});
app.delete("/api/admin/providers/:id",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));if(!Number.isSafeInteger(id)||id<=0)return c.json({ok:false,error:"invalid_provider"},400);
  const linked=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM servers WHERE provider_id=? AND status!='deleted'").bind(id).first<{count:number}>();
  if(Number(linked?.count||0)>0)return c.json({ok:false,error:"provider_has_active_servers"},409);
  const removed=await c.env.DB.prepare("DELETE FROM providers WHERE id=?").bind(id).run();
  if(!removed.meta.changes)return c.json({ok:false,error:"provider_not_found"},404);
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'provider_deleted','provider',?,'Provider removed; no active servers were linked')").bind(Number(admin.id),String(id)).run();
  return c.json({ok:true});
});
app.post("/api/admin/providers/:id/sync",async c=>{
  const u=await requireAdmin(c);if(u instanceof Response)return u;const pid=Number(c.req.param("id"));if(!Number.isSafeInteger(pid)||pid<=0)return c.json({ok:false,error:"invalid_provider"},400);
  try{const client=await getProviderClient(c,pid);const servers=await client.listServers();for(const s of servers){
    await c.env.DB.prepare(`INSERT INTO servers(hetzner_server_id,provider_id,provider_type,name,server_type,location,ipv4,ipv6,status,expires_at,traffic_limit_bytes,imported,protected_from_automation,last_synced_at,updated_at)
    VALUES(?,?,'hetzner',?,?,?,?,?,?,unixepoch()+2592000,20000000000000,1,0,unixepoch(),unixepoch())
    ON CONFLICT(provider_id,hetzner_server_id) DO UPDATE SET provider_id=excluded.provider_id,provider_type='hetzner',name=excluded.name,server_type=excluded.server_type,location=excluded.location,ipv4=excluded.ipv4,ipv6=excluded.ipv6,status=excluded.status,expires_at=COALESCE(servers.expires_at,unixepoch()+2592000),traffic_limit_bytes=COALESCE(servers.traffic_limit_bytes,20000000000000),imported=1,last_synced_at=unixepoch(),updated_at=unixepoch()`)
    .bind(String(s.id),pid,s.name,s.server_type?.name||null,(s.location?.name||s.datacenter?.location?.name)||null,s.public_net?.ipv4?.ip||null,s.public_net?.ipv6?.ip||null,s.status).run();
  }return c.json({ok:true,synced:servers.length});}catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"sync_failed"},502);}
});

app.get("/api/plans",async c=>{
  const rows=await c.env.DB.prepare(`SELECT p.*,v.name AS provider_name FROM plans p JOIN providers v ON v.id=p.provider_id
    WHERE p.is_active=1 AND v.is_active=1 AND v.sales_enabled=1 ORDER BY p.sort_order,p.id`).all<Record<string,unknown>>();
  const plans=[];
  for(const p of rows.results||[]){
    try{
      const client=await getProviderClient(c,Number(p.provider_id));
      const type=await client.getServerType(String(p.server_type));
      if(!type)continue;
      const pricing=await calculateMonthlyPriceUsdCents(c.env.DB,type,String(p.location),Number(p.margin_percent));
      plans.push({id:p.id,name:p.display_name,serverType:p.server_type,location:p.location,monthlyPriceUsdCents:pricing.amountUsdCents,includeIpv6:!!p.include_ipv6});
    }catch(error){console.warn("plan_unavailable",p.id,error);}
  }
  return c.json({ok:true,plans});
});

app.get("/api/admin/plans",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const rows=await c.env.DB.prepare("SELECT p.*,v.name AS provider_name FROM plans p JOIN providers v ON v.id=p.provider_id ORDER BY p.id DESC").all();
  return c.json({ok:true,plans:rows.results});
});
app.post("/api/admin/plans/:id/active",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id")),b=await c.req.json<{active?:boolean}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||typeof b.active!=="boolean")return c.json({ok:false,error:"invalid_request"},400);
  await c.env.DB.prepare("UPDATE plans SET is_active=? WHERE id=?").bind(b.active?1:0,id).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'plan_status_changed','plan',?,?)").bind(Number(admin.id),String(id),String(b.active)).run();
  return c.json({ok:true});
});
app.post("/api/admin/plans",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{providerId?:number;serverType?:string;location?:string;displayName?:string;marginPercent?:number;includeIpv6?:boolean}>().catch(()=>({} as any));
  const providerId=Number(b.providerId),serverType=(b.serverType||"").trim(),location=(b.location||"").trim(),displayName=(b.displayName||"").trim(),margin=Number(b.marginPercent??20);
  if(!Number.isSafeInteger(providerId)||providerId<=0||!serverType||!location||!displayName||!Number.isFinite(margin)||margin<0||margin>500)return c.json({ok:false,error:"invalid_plan"},400);
  try{
    const client=await getProviderClient(c,providerId);const type=await client.getServerType(serverType);if(!type)return c.json({ok:false,error:"server_type_not_found"},404);
    await calculateMonthlyPriceUsdCents(c.env.DB,type,location,margin);
    const r=await c.env.DB.prepare("INSERT INTO plans(provider_id,server_type,location,display_name,margin_percent,include_ipv6) VALUES(?,?,?,?,?,?)")
      .bind(providerId,serverType,location,displayName,margin,b.includeIpv6?1:0).run();
    await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'plan_created','plan',?,?)")
      .bind(Number(admin.id),String(r.meta.last_row_id),`${serverType} @ ${location}`).run();
    return c.json({ok:true,id:r.meta.last_row_id},201);
  }catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"plan_create_failed"},400);}
});

app.post("/api/servers/purchase",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{planId?:number;days?:number;image?:string;name?:string;includeIpv6?:boolean;couponCode?:string}>().catch(()=>({} as any));
  const planId=Number(b.planId),days=Number(b.days||30),image=(b.image||"ubuntu-24.04").trim(),name=((b.name||"baluch-server").trim().toLowerCase().replace(/[^a-z0-9-]/g,"-").replace(/^-+|-+$/g,"").slice(0,63)||"baluch-server");
  if(!Number.isSafeInteger(planId)||planId<=0||![1,3,7,30].includes(days)||!["ubuntu-24.04","ubuntu-22.04","debian-13","debian-12"].includes(image))return c.json({ok:false,error:"invalid_purchase"},400);
  const plan=await c.env.DB.prepare(`SELECT p.*,v.is_active,v.sales_enabled FROM plans p JOIN providers v ON v.id=p.provider_id WHERE p.id=? AND p.is_active=1`).bind(planId).first<Record<string,unknown>>();
  if(!plan||!plan.is_active||!plan.sales_enabled)return c.json({ok:false,error:"plan_unavailable"},404);
  const client=await getProviderClient(c,Number(plan.provider_id));
  const type=await client.getServerType(String(plan.server_type));if(!type)return c.json({ok:false,error:"server_type_unavailable"},409);
  let pricing;
  try{pricing=await calculateMonthlyPriceUsdCents(c.env.DB,type,String(plan.location),Number(plan.margin_percent));}
  catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"pricing_failed"},409);}
  const subtotal=Math.ceil(pricing.amountUsdCents*days/30);
  const coupon=await reserveCoupon(c,b.couponCode,"server_purchase",Number(user.id),subtotal);
  if(coupon.error)return c.json({ok:false,error:coupon.error},400);
  const amount=Math.max(0,subtotal-coupon.discountUsdCents);
  if(amount>0){
    const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?").bind(amount,Number(user.id),amount).run();
    if(!debit.meta.changes){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:amount},402);}
  }
  let server;
  try{
    server=await client.createServer({name,server_type:String(plan.server_type),image,location:String(plan.location),include_ipv6:b.includeIpv6===true&&!!plan.include_ipv6});
  }catch(e){
    await releaseCoupon(c,coupon.couponId);
    if(amount>0){
      await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(amount,Number(user.id)).run();
      await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'server_purchase_refund','Refund after Hetzner creation failure' FROM users WHERE id=?").bind(amount,Number(user.id)).run();
    }
    return c.json({ok:false,error:e instanceof Error?e.message:"hetzner_create_failed",refunded:true},502);
  }
  try{
    const expiresAt=Math.floor(Date.now()/1000)+days*86400;
    const batch=await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO servers(hetzner_server_id,provider_id,provider_type,owner_user_id,plan_id,name,server_type,location,ipv4,ipv6,status,expires_at,traffic_limit_bytes,monthly_price_usd_cents,margin_percent,protected_from_automation,last_synced_at)
        VALUES(?,?,'hetzner',?,?,?,?,?,?,?,?,?,20000000000000,?,?,0,unixepoch())`)
        .bind(String(server.id),Number(plan.provider_id),Number(user.id),planId,server.name,String(plan.server_type),String(plan.location),server.public_net?.ipv4?.ip||null,server.public_net?.ipv6?.ip||null,server.status,expiresAt,pricing.amountUsdCents,Number(plan.margin_percent)),
      c.env.DB.prepare(`INSERT INTO orders(user_id,amount_usd_cents,status,payment_provider,server_id,term_days,coupon_id)
        VALUES(?,?,'completed','wallet',(SELECT id FROM servers WHERE provider_id=? AND hetzner_server_id=?),?,?)`)
        .bind(Number(user.id),amount,Number(plan.provider_id),String(server.id),days,coupon.couponId),
      ...(amount>0?[c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'server_purchase',? FROM users WHERE id=?").bind(-amount,"خرید سرور "+server.name,Number(user.id))]:[])
    ]);
    const orderRow=await c.env.DB.prepare("SELECT id FROM orders WHERE server_id=(SELECT id FROM servers WHERE provider_id=? AND hetzner_server_id=?) ORDER BY id DESC LIMIT 1").bind(Number(plan.provider_id),String(server.id)).first() as {id:number}|null;await recordCoupon(c,coupon.couponId,Number(user.id),Number(orderRow?.id||0));
    await notifyOwnerAndAdmins(c.env,Number(user.id),`✅ سرور ${server.name} ساخته شد. IP: ${server.public_net?.ipv4?.ip||"در حال تخصیص"}`);
    return c.json({ok:true,server:{id:server.id,name:server.name,ipv4:server.public_net?.ipv4?.ip||null,ipv6:server.public_net?.ipv6?.ip||null,status:server.status},amountUsdCents:amount,days});
  }catch(e){
    try{await client.deleteServer(server.id);}catch(cleanup){console.error("orphan_server_cleanup_failed",cleanup);}
    await releaseCoupon(c,coupon.couponId);
    if(amount>0){await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(amount,Number(user.id)).run();await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'server_purchase_refund','Refund after database failure' FROM users WHERE id=?").bind(amount,Number(user.id)).run();}
    return c.json({ok:false,error:"purchase_finalize_failed",refunded:true},500);
  }
});

app.post("/api/servers/:id/renew",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));const b=await c.req.json<{days?:number;couponCode?:string}>().catch(()=>({} as any));const days=Number(b.days);
  if(!Number.isSafeInteger(id)||id<=0||![1,3,7,30].includes(days))return c.json({ok:false,error:"invalid_renewal"},400);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!s)return c.json({ok:false,error:"server_not_found"},404);
  if(user.role!=="admin"&&Number(s.owner_user_id)!==Number(user.id))return c.json({ok:false,error:"forbidden"},403);
  let monthly=Number(s.monthly_price_usd_cents||0);
  if(monthly<=0&&s.provider_id&&s.server_type&&s.location){
    try{const type=await (await getProviderClient(c,Number(s.provider_id))).getServerType(String(s.server_type));if(type){const p=await calculateMonthlyPriceUsdCents(c.env.DB,type,String(s.location),Number(s.margin_percent||20));monthly=p.amountUsdCents;}}
    catch(e){console.error("renewal_live_price_fallback_failed",e);}
  }
  if(monthly<=0)return c.json({ok:false,error:"renewal_price_unavailable"},409);
  const subtotal=Math.ceil(monthly*days/30);
  const coupon=await reserveCoupon(c,b.couponCode,"server_renewal",Number(user.id),subtotal);
  if(coupon.error)return c.json({ok:false,error:coupon.error},400);
  const amount=Math.max(0,subtotal-coupon.discountUsdCents);
  if(amount>0){
    const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?")
      .bind(amount,Number(user.id),amount).run();
    if(!debit.meta.changes){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:amount},402);}
  }
  const oldExpiry=Number(s.expires_at||0),newExpiry=Math.max(oldExpiry,Math.floor(Date.now()/1000))+days*86400;
  const order=await c.env.DB.prepare("INSERT INTO orders(user_id,amount_usd_cents,status,payment_provider,server_id,term_days,coupon_id) VALUES(?,?,'completed','wallet',?,?,?) RETURNING id")
    .bind(Number(user.id),amount,id,days,coupon.couponId).first<{id:number}>();
  if(!order){
    await releaseCoupon(c,coupon.couponId);
    if(amount>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(amount,Number(user.id)).run();
    return c.json({ok:false,error:"renewal_order_failed",refunded:true},500);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE servers SET expires_at=?,monthly_price_usd_cents=?,pending_admin_action=NULL,admin_reactivated=0,expiry_warning_sent_at=NULL,expired_powered_off_at=NULL,traffic_warning_sent=0,traffic_used_bytes=0,traffic_in_bytes=0,traffic_out_bytes=0,quota_warning_sent_at=NULL,status=CASE WHEN status='off' THEN 'unknown' ELSE status END,updated_at=unixepoch() WHERE id=?").bind(newExpiry,monthly,id),
    c.env.DB.prepare("UPDATE server_actions SET status='dismissed',details='Automatically dismissed after successful server renewal',completed_at=unixepoch() WHERE server_id=? AND status='pending'").bind(id),
    c.env.DB.prepare("INSERT INTO server_renewals(server_id,user_id,days,amount_usd_cents,payment_source,status,completed_at,order_id) VALUES(?,?,?,?,?,'completed',unixepoch(),?)").bind(id,Number(user.id),days,amount,"wallet",order.id),
    ...(amount>0?[c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'server_renewal',? FROM users WHERE id=?").bind(-amount,"تمدید سرور "+String(s.name)+" به مدت "+days+" روز",Number(user.id))]:[])
  ]);
  await recordCoupon(c,coupon.couponId,Number(user.id),order.id);
  let powerOnWarning=null;
  try{if(s.provider_id)await (await getProviderClient(c,Number(s.provider_id))).serverAction(Number(s.hetzner_server_id),"poweron");}
  catch(e){powerOnWarning=e instanceof Error?e.message:"power_on_failed";}
  return c.json({ok:true,newExpiresAt:newExpiry,amountUsdCents:amount,powerOnWarning});
});

app.post("/api/admin/servers/:id/expiry-adjust",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{days?:number;direction?:"increase"|"decrease";settleWallet?:boolean}>().catch(()=>({} as any));
  const days=Number(b.days);if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(days)||days<=0||days>3650||!["increase","decrease"].includes(b.direction||""))return c.json({ok:false,error:"invalid_adjustment"},400);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(id).first<Record<string,unknown>>();if(!s)return c.json({ok:false,error:"server_not_found"},404);
  const delta=(b.direction==="increase"?1:-1)*days*86400;const expiry=Math.max(0,Number(s.expires_at||Math.floor(Date.now()/1000))+delta);
  const amount=Math.ceil(Number(s.monthly_price_usd_cents||0)*days/30)*(b.direction==="increase"?-1:1);
  if(b.settleWallet&&s.owner_user_id){
    await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(amount,Number(s.owner_user_id)).run();
    await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'admin_expiry_adjustment',? FROM users WHERE id=?").bind(amount,`تغییر مهلت سرور ${s.name}`,Number(s.owner_user_id)).run();
  }
  if(expiry>Math.floor(Date.now()/1000)){
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE servers SET expires_at=?,pending_admin_action=NULL,admin_reactivated=0,expiry_warning_sent_at=NULL,updated_at=unixepoch() WHERE id=?").bind(expiry,id),
      c.env.DB.prepare("UPDATE server_actions SET status='dismissed',details='Dismissed after administrator extended server expiry',completed_at=unixepoch() WHERE server_id=? AND status='pending' AND action='review_delete'").bind(id)
    ]);
  }else{
    await c.env.DB.prepare("UPDATE servers SET expires_at=?,updated_at=unixepoch() WHERE id=?").bind(expiry,id).run();
  }
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'server_expiry_adjusted','server',?,?)").bind(Number(admin.id),String(id),`${b.direction} ${days} days; wallet=${!!b.settleWallet}`).run();
  return c.json({ok:true,expiresAt:expiry,walletDeltaUsdCents:b.settleWallet?amount:0});
});

app.post("/api/admin/servers/:id/transfer",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{telegramId?:string}>().catch(()=>({} as any));
  const telegramId=String(b.telegramId||"").trim();if(!Number.isSafeInteger(id)||id<=0||!/^[0-9]{3,20}$/.test(telegramId))return c.json({ok:false,error:"invalid_request"},400);
  await c.env.DB.prepare("INSERT OR IGNORE INTO users(telegram_id,first_name,role,updated_at) VALUES(?,'','customer',unixepoch())").bind(telegramId).run();
  const target=await c.env.DB.prepare("SELECT id,role FROM users WHERE telegram_id=?").bind(telegramId).first<{id:number;role:string}>();if(!target)return c.json({ok:false,error:"user_create_failed"},500);
  const update=await c.env.DB.prepare("UPDATE servers SET owner_user_id=?,protected_from_automation=?,admin_reactivated=0,updated_at=unixepoch() WHERE id=?").bind(target.id,target.role==="admin"?1:0,id).run();
  if(!update.meta.changes)return c.json({ok:false,error:"server_not_found"},404);
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'server_owner_transferred','server',?,?)").bind(Number(admin.id),String(id),`new owner user_id=${target.id}`).run();
  return c.json({ok:true,newOwnerUserId:target.id});
});


app.post("/api/servers/:id/ipv6",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));if(!Number.isSafeInteger(id)||id<=0)return c.json({ok:false,error:"invalid_server"},400);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!s)return c.json({ok:false,error:"server_not_found"},404);
  if(user.role!=="admin"&&Number(s.owner_user_id)!==Number(user.id))return c.json({ok:false,error:"forbidden"},403);
  if(s.provider_type!=="hetzner"||!s.provider_id)return c.json({ok:false,error:"hetzner_only"},400);
  if(s.ipv6)return c.json({ok:true,ipv6:s.ipv6,alreadyAssigned:true});
  try{
    const client=await getProviderClient(c,Number(s.provider_id));
    const live=await client.getServer(Number(s.hetzner_server_id));
    if(live.status!=="off")return c.json({ok:false,error:"server_must_be_powered_off_for_primary_ipv6"},409);
    const location=live.location?.name||s.location||live.datacenter?.location?.name;
    if(!location)return c.json({ok:false,error:"server_location_unavailable"},409);
    const ip=await client.createPrimaryIP({name:`ipv6-server-${s.hetzner_server_id}`,type:"ipv6",location,assigneeId:Number(s.hetzner_server_id)});
    await c.env.DB.prepare("UPDATE servers SET ipv6=?,updated_at=unixepoch() WHERE id=?").bind(ip.ip,id).run();
    await c.env.DB.prepare("INSERT INTO ip_assets(provider_id,hetzner_ip_id,ip_address,ip_type,location,server_id,owner_user_id,status) VALUES(?,?,?,'ipv6',?,?,?,'assigned') ON CONFLICT(provider_id,ip_address) DO UPDATE SET hetzner_ip_id=excluded.hetzner_ip_id,server_id=excluded.server_id,owner_user_id=excluded.owner_user_id,status='assigned',updated_at=unixepoch()")
      .bind(Number(s.provider_id),String(ip.id),ip.ip,String(s.location||""),id,s.owner_user_id?Number(s.owner_user_id):null).run();
    await notifyOwnerAndAdmins(c.env,Number(s.owner_user_id)||null,`IPv6 برای سرور ${s.name} تخصیص یافت: ${ip.ip}`);
    return c.json({ok:true,ipv6:ip.ip});
  }catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"ipv6_assignment_failed"},502);}
});

app.get("/api/admin/server-actions",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const rows=await c.env.DB.prepare(`SELECT a.*,s.name AS server_name,s.hetzner_server_id,s.owner_user_id FROM server_actions a
    JOIN servers s ON s.id=a.server_id WHERE a.status='pending' ORDER BY a.created_at ASC LIMIT 100`).all();
  return c.json({ok:true,actions:rows.results});
});
app.post("/api/admin/server-actions/:id/resolve",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const actionId=Number(c.req.param("id"));const b=await c.req.json<{decision?:"delete"|"dismiss"}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(actionId)||actionId<=0||!["delete","dismiss"].includes(b.decision||""))return c.json({ok:false,error:"invalid_request"},400);
  const action=await c.env.DB.prepare("SELECT * FROM server_actions WHERE id=? AND status='pending'").bind(actionId).first<Record<string,unknown>>();
  if(!action)return c.json({ok:false,error:"action_not_found"},404);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(Number(action.server_id)).first<Record<string,unknown>>();
  if(!s)return c.json({ok:false,error:"server_not_found"},404);
  if(b.decision==="delete"){
    if(action.action==="review_delete"&&!["expiry_review","quota_limit_review"].includes(String(s.pending_admin_action||""))){
      await c.env.DB.prepare("UPDATE server_actions SET status='dismissed',details='Stale review: server is no longer awaiting expiry/quota deletion review',completed_at=unixepoch() WHERE id=? AND status='pending'").bind(actionId).run();
      return c.json({ok:false,error:"stale_server_review"},409);
    }
    if(!s.pending_admin_action){
      await c.env.DB.prepare("UPDATE server_actions SET status='dismissed',details='Stale action: server no longer has a pending admin action',completed_at=unixepoch() WHERE id=? AND status='pending'").bind(actionId).run();
      return c.json({ok:false,error:"stale_server_action"},409);
    }
    try{if(s.provider_id)await (await getProviderClient(c,Number(s.provider_id))).deleteServer(Number(s.hetzner_server_id));}
    catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"delete_failed"},502);}
    await c.env.DB.prepare("UPDATE servers SET status='deleted',pending_admin_action=NULL,updated_at=unixepoch() WHERE id=?").bind(Number(s.id)).run();
  }else{
    await c.env.DB.prepare(`UPDATE servers SET pending_admin_action=CASE
      WHEN ?='review_delete' AND pending_admin_action IN ('expiry_review','quota_limit_review') THEN NULL
      WHEN ?='delete' AND pending_admin_action='delete_request' THEN NULL
      ELSE pending_admin_action END,updated_at=unixepoch() WHERE id=?`)
      .bind(String(action.action),String(action.action),Number(s.id)).run();
  }
  await c.env.DB.prepare("UPDATE server_actions SET status=?,details=?,completed_at=unixepoch() WHERE id=?")
    .bind(b.decision==="delete"?"approved":"dismissed",`Resolved by admin ${admin.telegram_id}`,actionId).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,?,?,?,?)")
    .bind(Number(admin.id),`server_action_${b.decision}`,"server",String(s.id),`action_id=${actionId}`).run();
  return c.json({ok:true});
});


app.post("/api/servers/:id/change-ip",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));if(!Number.isSafeInteger(id)||id<=0)return c.json({ok:false,error:"invalid_server"},400);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!s)return c.json({ok:false,error:"server_not_found"},404);
  if(user.role!=="admin"&&Number(s.owner_user_id)!==Number(user.id))return c.json({ok:false,error:"forbidden"},403);
  if(!s.provider_id||s.provider_type!=="hetzner")return c.json({ok:false,error:"hetzner_only"},400);
  const freeSetting=Number(await getGatewayFlag(c,"ip_free_changes")||2),priceSetting=Number(await getGatewayFlag(c,"ip_change_price_usd_cents")||50);
  const paid=Number(s.ip_change_count||0)>=freeSetting,changePrice=Math.max(0,Math.floor(priceSetting));
  if(paid&&changePrice>0){
    const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?")
      .bind(changePrice,Number(user.id),changePrice).run();
    if(!debit.meta.changes)return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:changePrice},402);
  }
  const client=await getProviderClient(c,Number(s.provider_id));
  let newIpId:number|undefined,oldIpId:number|undefined,oldUnassigned=false,newAssigned=false,committed=false;
  try{
    const live=await client.getServer(Number(s.hetzner_server_id));
    if(live.status!=="off")throw new Error("برای تغییر IP ابتدا سرور را از داخل هتزنر خاموش کنید؛ ربات آن را خودکار خاموش نمی‌کند.");
    const publicNet=(live as any).public_net||{},old=publicNet.ipv4||{};
    oldIpId=Number(old.id);
    const location=(live as any).location?.name||(live as any).datacenter?.location?.name;
    if(!oldIpId||!location)throw new Error("اطلاعات Primary IPv4 یا موقعیت سرور از Hetzner دریافت نشد.");
    const created=await client.createPrimaryIP({name:"replace-"+String(s.hetzner_server_id)+"-"+nowToken(),type:"ipv4",location});
    newIpId=created.id;
    await client.unassignPrimaryIP(oldIpId);oldUnassigned=true;
    await client.assignPrimaryIP(newIpId,Number(s.hetzner_server_id));newAssigned=true;
    const cleanupAt=Math.floor(Date.now()/1000)+1800;
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE servers SET ipv4=?,ip_change_count=ip_change_count+1,previous_ip_id=?,previous_ip_address=?,previous_ip_cleanup_at=?,updated_at=unixepoch() WHERE id=?")
        .bind(created.ip,String(oldIpId),String(old.ip||""),cleanupAt,id),
      c.env.DB.prepare("INSERT OR REPLACE INTO pending_ip_cleanup(provider_id,ip_id,ip_address,cleanup_at) VALUES(?,?,?,?)")
        .bind(Number(s.provider_id),String(oldIpId),String(old.ip||""),cleanupAt)
    ]);
    committed=true;
    if(paid&&changePrice>0)await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'ip_change',? FROM users WHERE id=?")
      .bind(-changePrice,"تغییر IP سرور "+String(s.name),Number(user.id)).run();
    return c.json({ok:true,ipv4:created.ip,chargedUsdCents:paid?changePrice:0,previousIpHeldForSeconds:1800});
  }catch(e){
    if(!committed&&oldUnassigned){
      try{if(newAssigned)await client.unassignPrimaryIP(Number(newIpId));await client.assignPrimaryIP(Number(oldIpId),Number(s.hetzner_server_id));}
      catch(restoreError){console.error("primary_ip_rollback_failed",restoreError);await notifyOwnerAndAdmins(c.env,Number(s.owner_user_id)||null,"خطای بازیابی IP قبلی رخ داد؛ وضعیت IP سرور را فوراً در پنل Hetzner بررسی کنید.");}
    }
    if(newIpId&&!newAssigned){try{await client.deletePrimaryIP(newIpId);}catch{}}
    if(newIpId&&newAssigned&&!committed){try{await client.deletePrimaryIP(newIpId);}catch{}}
    if(paid&&changePrice>0){
      await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(changePrice,Number(user.id)).run();
      await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'ip_change_refund','Refund after IP change failure' FROM users WHERE id=?").bind(changePrice,Number(user.id)).run();
    }
    return c.json({ok:false,error:e instanceof Error?e.message:"ip_change_failed",refunded:paid&&changePrice>0},502);
  }
});

app.post("/api/admin/ip-settings",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{freeChanges?:number;priceUsdCents?:number}>().catch(()=>({} as any));
  const free=Number(b.freeChanges),price=Number(b.priceUsdCents);
  if(!Number.isSafeInteger(free)||free<0||free>100||!Number.isSafeInteger(price)||price<0||price>100000)return c.json({ok:false,error:"invalid_ip_settings"},400);
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO admin_settings(key,value,updated_at) VALUES('ip_free_changes',?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()").bind(String(free)),
    c.env.DB.prepare("INSERT INTO admin_settings(key,value,updated_at) VALUES('ip_change_price_usd_cents',?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()").bind(String(price))
  ]);
  return c.json({ok:true});
});
app.get("/api/admin/ip-settings",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  return c.json({ok:true,freeChanges:Number(await getGatewayFlag(c,"ip_free_changes")||2),priceUsdCents:Number(await getGatewayFlag(c,"ip_change_price_usd_cents")||50)});
});
app.get("/api/admin/ips",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const providers=await c.env.DB.prepare("SELECT id,name FROM providers WHERE provider_type='hetzner' ORDER BY id").all<{id:number;name:string}>();
  const all=[];
  for(const provider of providers.results||[]){
    try{
      const ips=await (await getProviderClient(c,provider.id)).listPrimaryIPs() as Array<Record<string,unknown>>;
      for(const ip of ips){
        const address=String(ip.ip||"");
        const serverId=ip.assignee_id?String(ip.assignee_id):null;
        const local=serverId?await c.env.DB.prepare("SELECT id,name,owner_user_id FROM servers WHERE provider_id=? AND hetzner_server_id=?").bind(provider.id,serverId).first<Record<string,unknown>>():null;
        all.push({providerId:provider.id,providerName:provider.name,ipId:ip.id,address,type:ip.type,location:ip.location,assigneeId:serverId,server:local?.name||null,serverDbId:local?.id||null,ownerUserId:local?.owner_user_id||null,status:serverId?"assigned":"unassigned"});
      }
    }catch(e){console.error("ip_list_failed",provider.id,e);}
  }
  return c.json({ok:true,ips:all});
});


app.post("/api/admin/categories",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{name?:string;sortOrder?:number}>().catch(()=>({} as any));
  const name=String(b.name||"").trim().slice(0,80),slug=name.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g,"-").replace(/^-|-$/g,"");
  if(!name||!slug)return c.json({ok:false,error:"category_name_required"},400);
  try{const r=await c.env.DB.prepare("INSERT INTO product_categories(name,slug,sort_order) VALUES(?,?,?)").bind(name,slug,Number(b.sortOrder||100)).run();return c.json({ok:true,id:r.meta.last_row_id},201);}
  catch{return c.json({ok:false,error:"category_already_exists"},409);}
});
app.post("/api/admin/categories/:id/active",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{active?:boolean}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||typeof b.active!=="boolean")return c.json({ok:false,error:"invalid_request"},400);
  await c.env.DB.prepare("UPDATE product_categories SET is_active=? WHERE id=?").bind(b.active?1:0,id).run();return c.json({ok:true});
});

app.get("/api/admin/coupons",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const rows=await c.env.DB.prepare("SELECT id,code,discount_percent,discount_usd_cents,applies_to,max_uses,used_count,max_uses_per_user,expires_at,is_active,created_at FROM coupons ORDER BY created_at DESC LIMIT 200").all();
  return c.json({ok:true,coupons:rows.results});
});
app.post("/api/admin/coupons",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{code?:string;discountPercent?:number;discountUsdCents?:number;appliesTo?:string;maxUses?:number|null;maxUsesPerUser?:number|null;expiresAt?:number|null}>().catch(()=>({} as any));
  const code=String(b.code||"").trim().toUpperCase(),percent=Number(b.discountPercent||0),fixed=Number(b.discountUsdCents||0);
  const scopes=["all","servers","server_purchase","server_renewal","product_purchase"];
  if(!/^[A-Z0-9_-]{3,40}$/.test(code)||percent<0||percent>100||fixed<0||!scopes.includes(String(b.appliesTo||"all"))||(!percent&&!fixed))return c.json({ok:false,error:"invalid_coupon"},400);
  const maxUses=b.maxUses===null||b.maxUses===undefined?null:Number(b.maxUses),perUser=b.maxUsesPerUser===null||b.maxUsesPerUser===undefined?null:Number(b.maxUsesPerUser),expires=b.expiresAt===null||b.expiresAt===undefined?null:Number(b.expiresAt);
  if(maxUses!==null&&(!Number.isSafeInteger(maxUses)||maxUses<1)||perUser!==null&&(!Number.isSafeInteger(perUser)||perUser<1)||expires!==null&&(!Number.isSafeInteger(expires)||expires<=Math.floor(Date.now()/1000)))return c.json({ok:false,error:"invalid_coupon_limits"},400);
  try{
    const result=await c.env.DB.prepare("INSERT INTO coupons(code,discount_percent,discount_usd_cents,applies_to,max_uses,max_uses_per_user,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(code,percent,fixed,String(b.appliesTo||"all"),maxUses,perUser,expires).run();
    await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'coupon_created','coupon',?,?)").bind(Number(admin.id),String(result.meta.last_row_id),code+" "+percent+"%").run();
    return c.json({ok:true,id:result.meta.last_row_id},201);
  }catch{return c.json({ok:false,error:"coupon_code_already_exists"},409);}
});
app.post("/api/admin/coupons/:id/active",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id")),b=await c.req.json<{active?:boolean}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||typeof b.active!=="boolean")return c.json({ok:false,error:"invalid_request"},400);
  await c.env.DB.prepare("UPDATE coupons SET is_active=? WHERE id=?").bind(b.active?1:0,id).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'coupon_status_changed','coupon',?,?)").bind(Number(admin.id),String(id),String(b.active)).run();
  return c.json({ok:true});
});
app.get("/api/admin/products",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const rows=await c.env.DB.prepare("SELECT * FROM products ORDER BY category,title").all();
  return c.json({ok:true,products:rows.results});
});
app.post("/api/admin/products/:id/settings",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{active?:boolean;priceUsdCents?:number;stock?:number;description?:string;imageUrl?:string}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||id<=0)return c.json({ok:false,error:"invalid_product"},400);
  const product=await c.env.DB.prepare("SELECT delivery_method FROM products WHERE id=?").bind(id).first<{delivery_method:string}>();if(!product)return c.json({ok:false,error:"product_not_found"},404);
  if(product.delivery_method==="automatic"&&b.stock!==undefined&&Number(b.stock)<0)return c.json({ok:false,error:"automatic_inventory_cannot_be_unlimited"},400);
  const imageUrl=b.imageUrl===undefined?null:String(b.imageUrl||"").trim();
  if(imageUrl){try{const u=new URL(imageUrl);if(!["http:","https:"].includes(u.protocol))throw new Error();}catch{return c.json({ok:false,error:"invalid_image_url"},400);}}
  await c.env.DB.prepare("UPDATE products SET is_active=COALESCE(?,is_active),price_usd_cents=COALESCE(?,price_usd_cents),stock=COALESCE(?,stock),description=COALESCE(?,description),image_url=COALESCE(?,image_url),updated_at=unixepoch() WHERE id=?")
    .bind(typeof b.active==="boolean"?(b.active?1:0):null,Number.isSafeInteger(b.priceUsdCents)&&Number(b.priceUsdCents)>=0?b.priceUsdCents:null,Number.isSafeInteger(b.stock)&&(Number(b.stock)>=0||Number(b.stock)<0)?b.stock:null,b.description===undefined?null:String(b.description).slice(0,2000),imageUrl,id).run();
  return c.json({ok:true});
});
app.post("/api/admin/products",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{category?:string;title?:string;description?:string;priceUsdCents?:number;stock?:number;imageUrl?:string;deliveryMethod?:"manual"|"automatic"}>().catch(()=>({} as any));
  const category=(b.category||"").trim(),title=(b.title||"").trim(),price=Number(b.priceUsdCents),stock=b.stock===undefined?1:Number(b.stock),deliveryMethod=b.deliveryMethod||"manual",effectiveStock=deliveryMethod==="automatic"?0:stock,imageUrl=String(b.imageUrl||"").trim();
  if(imageUrl){try{const u=new URL(imageUrl);if(!["http:","https:"].includes(u.protocol))throw new Error();}catch{return c.json({ok:false,error:"invalid_image_url"},400);}}
  if(!category||!title||!Number.isSafeInteger(price)||price<0||!Number.isSafeInteger(stock)||(b.deliveryMethod==="automatic"&&stock<0)||!["manual","automatic"].includes(deliveryMethod))return c.json({ok:false,error:"invalid_product"},400);
  await c.env.DB.prepare("INSERT OR IGNORE INTO product_categories(name,slug) VALUES(?,?)").bind(category,category.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g,"-")).run();
  const r=await c.env.DB.prepare("INSERT INTO products(category,title,description,price_usd_cents,stock,image_url,delivery_method) VALUES(?,?,?,?,?,?,?)")
    .bind(category,title,String(b.description||"").slice(0,2000),price,effectiveStock,imageUrl||null,deliveryMethod).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'product_created','product',?,?)")
    .bind(Number(admin.id),String(r.meta.last_row_id),title).run();
  return c.json({ok:true,id:r.meta.last_row_id},201);
});
app.post("/api/admin/products/:id/inventory",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{items?:string[]}>().catch(()=>({} as any));
  const items=(b.items||[]).map((x:string)=>String(x).trim()).filter(Boolean).slice(0,200);
  if(!Number.isSafeInteger(id)||id<=0||!items.length)return c.json({ok:false,error:"inventory_items_required"},400);
  const product=await c.env.DB.prepare("SELECT id,delivery_method FROM products WHERE id=?").bind(id).first<{id:number;delivery_method:string}>();
  if(!product)return c.json({ok:false,error:"product_not_found"},404);
  if(product.delivery_method!=="automatic")return c.json({ok:false,error:"automatic_delivery_only"},400);
  for(const item of items){
    const encrypted=await encryptSecret(item,c.env.ENCRYPTION_KEY);
    await c.env.DB.prepare("INSERT INTO inventory_items(product_id,secret_payload,status) VALUES(?,?,'available')").bind(id,encrypted).run();
  }
  await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=1,updated_at=unixepoch() WHERE id=?").bind(id,id).run();
  return c.json({ok:true,added:items.length});
});
app.post("/api/products/:id/purchase",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));const b=await c.req.json<{quantity?:number;couponCode?:string}>().catch(()=>({} as any));const quantity=Number(b.quantity||1);
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(quantity)||quantity<1||quantity>10)return c.json({ok:false,error:"invalid_order"},400);
  const p=await c.env.DB.prepare("SELECT * FROM products WHERE id=? AND is_active=1").bind(id).first<Record<string,unknown>>();
  if(!p)return c.json({ok:false,error:"product_unavailable"},404);
  if(Number(p.stock)>=0&&Number(p.stock)<quantity)return c.json({ok:false,error:"out_of_stock"},409);
  const subtotal=Number(p.price_usd_cents)*quantity;
  const coupon=await reserveCoupon(c,b.couponCode,"product_purchase",Number(user.id),subtotal);
  if(coupon.error)return c.json({ok:false,error:coupon.error},400);
  const total=Math.max(0,subtotal-coupon.discountUsdCents);
  let reservedItems:Array<{id:number;secret_payload:string}>=[];
  if(p.delivery_method==="automatic"){
    const rows=await c.env.DB.prepare("SELECT id,secret_payload FROM inventory_items WHERE product_id=? AND status='available' ORDER BY id LIMIT ?").bind(id,quantity).all<{id:number;secret_payload:string}>();
    reservedItems=rows.results||[];if(reservedItems.length!==quantity){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"inventory_out_of_sync"},409);}
  }
  if(total>0){const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?").bind(total,Number(user.id),total).run();if(!debit.meta.changes){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:total},402);}}
  const order=await c.env.DB.prepare("INSERT INTO orders(user_id,product_id,amount_usd_cents,status,payment_provider,quantity,coupon_id) VALUES(?,?,?,'paid','wallet',?,?) RETURNING id")
    .bind(Number(user.id),id,total,quantity,coupon.couponId).first<{id:number}>();
  if(!order){await releaseCoupon(c,coupon.couponId);if(total>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(total,Number(user.id)).run();return c.json({ok:false,error:"order_create_failed",refunded:true},500);}
  if(p.delivery_method==="automatic"){
    let ok=true;
    for(const item of reservedItems){
      const updated=await c.env.DB.prepare("UPDATE inventory_items SET status='delivered',order_id=?,delivered_at=unixepoch() WHERE id=? AND status='available'").bind(order.id,item.id).run();
      if(!updated.meta.changes){ok=false;break;}
    }
    if(!ok){
      await c.env.DB.prepare("UPDATE inventory_items SET status='available',order_id=NULL,delivered_at=NULL WHERE order_id=?").bind(order.id).run();
      await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=1 WHERE id=?").bind(id,id).run();
      await releaseCoupon(c,coupon.couponId);
      if(total>0){await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(total,Number(user.id)).run();await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'product_refund',?,'Refund after inventory conflict' FROM users WHERE id=?").bind(total,"order-"+order.id,Number(user.id)).run();}
      await c.env.DB.prepare("UPDATE orders SET status='stock_issue' WHERE id=?").bind(order.id).run();
      return c.json({ok:false,error:"inventory_reservation_conflict",refunded:true},409);
    }
    await c.env.DB.prepare("UPDATE orders SET status='delivered',delivered_at=unixepoch() WHERE id=?").bind(order.id).run();
    await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=CASE WHEN (SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available')=0 THEN 0 ELSE 1 END,updated_at=unixepoch() WHERE id=?").bind(id,id,id).run();
  }else{
    const stock=Number(p.stock)<0?{meta:{changes:1}}:await c.env.DB.prepare("UPDATE products SET stock=stock-?,is_active=CASE WHEN stock-?<=0 THEN 0 ELSE is_active END,updated_at=unixepoch() WHERE id=? AND stock>=?")
      .bind(quantity,quantity,id,quantity).run();
    if(!stock.meta.changes){
      await releaseCoupon(c,coupon.couponId);
      if(total>0){await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(total,Number(user.id)).run();await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'product_refund',?,'Refund after stock conflict' FROM users WHERE id=?").bind(total,"order-"+order.id,Number(user.id)).run();}
      await c.env.DB.prepare("UPDATE orders SET status='stock_issue' WHERE id=?").bind(order.id).run();
      return c.json({ok:false,error:"out_of_stock",refunded:true},409);
    }
  }
  await recordCoupon(c,coupon.couponId,Number(user.id),order.id);
  await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'product_purchase',?,? FROM users WHERE id=?")
    .bind(-total,"order-"+order.id,"خرید محصول "+String(p.title),Number(user.id)).run();
  if(p.delivery_method==="automatic"){
    const payloads=await c.env.DB.prepare("SELECT secret_payload FROM inventory_items WHERE order_id=? ORDER BY id").bind(order.id).all<{secret_payload:string}>();
    const delivery=[];
    for(const item of payloads.results||[])delivery.push(await decryptSecret(item.secret_payload,c.env.ENCRYPTION_KEY));
    return c.json({ok:true,orderId:order.id,status:"delivered",delivery});
  }
  await notifyOwnerAndAdmins(c.env,Number(user.id),`سفارش محصول «${p.title}» با شماره ${order.id} پرداخت شد و برای تحویل دستی در انتظار ادمین است.`);
  return c.json({ok:true,orderId:order.id,status:"paid_pending_delivery"});
});
app.get("/api/orders",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const rows=await c.env.DB.prepare(`SELECT o.id,o.product_id,o.server_id,o.amount_usd_cents,o.status,o.quantity,o.created_at,o.delivered_at,o.delivery_note,p.title,s.name AS server_name
    FROM orders o LEFT JOIN products p ON p.id=o.product_id LEFT JOIN servers s ON s.id=o.server_id WHERE o.user_id=? ORDER BY o.created_at DESC LIMIT 100`).bind(Number(user.id)).all();
  return c.json({ok:true,orders:rows.results});
});
app.get("/api/orders/:id/delivery",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));const order=await c.env.DB.prepare("SELECT id,status,user_id,delivery_note FROM orders WHERE id=?").bind(id).first<{id:number;status:string;user_id:number;delivery_note:string|null}>();
  if(!order||Number(order.user_id)!==Number(user.id))return c.json({ok:false,error:"order_not_found"},404);
  if(order.status!=="delivered")return c.json({ok:false,error:"not_delivered"},409);
  const rows=await c.env.DB.prepare("SELECT secret_payload FROM inventory_items WHERE order_id=? ORDER BY id").bind(id).all<{secret_payload:string}>();
  const delivery=[];for(const row of rows.results||[])delivery.push(await decryptSecret(row.secret_payload,c.env.ENCRYPTION_KEY));
  if(order.delivery_note)delivery.push(await decryptSecret(String(order.delivery_note),c.env.ENCRYPTION_KEY));
  return c.json({ok:true,delivery});
});


app.post("/api/admin/servers/purchase",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{telegramId?:string;planId?:number;days?:number;image?:string;name?:string;free?:boolean;includeIpv6?:boolean}>().catch(()=>({} as any));
  const telegramId=String(b.telegramId||admin.telegram_id||"").trim(),planId=Number(b.planId),days=Number(b.days||30);
  const image=String(b.image||"ubuntu-24.04");
  if(!/^\d{3,20}$/.test(telegramId)||!Number.isSafeInteger(planId)||planId<=0||![1,3,7,30].includes(days)||!["ubuntu-24.04","ubuntu-22.04","debian-13","debian-12"].includes(image))return c.json({ok:false,error:"invalid_purchase"},400);
  const target=await c.env.DB.prepare("SELECT id,telegram_id,role FROM users WHERE telegram_id=?").bind(telegramId).first<{id:number;telegram_id:string;role:string}>();
  if(!target)return c.json({ok:false,error:"target_user_not_found"},404);
  const plan=await c.env.DB.prepare("SELECT p.*,v.is_active,v.sales_enabled FROM plans p JOIN providers v ON v.id=p.provider_id WHERE p.id=? AND p.is_active=1").bind(planId).first<Record<string,unknown>>();
  if(!plan||!plan.is_active||!plan.sales_enabled)return c.json({ok:false,error:"plan_unavailable"},404);
  const client=await getProviderClient(c,Number(plan.provider_id)),type=await client.getServerType(String(plan.server_type));
  if(!type)return c.json({ok:false,error:"server_type_unavailable"},409);
  const pricing=await calculateMonthlyPriceUsdCents(c.env.DB,type,String(plan.location),Number(plan.margin_percent));
  const amount=b.free?0:Math.ceil(pricing.amountUsdCents*days/30);
  const name=String(b.name||"admin-created-server").trim().toLowerCase().replace(/[^a-z0-9-]/g,"-").slice(0,63);
  const balance=await c.env.DB.prepare("SELECT wallet_balance_usd_cents FROM users WHERE id=?").bind(target.id).first<{wallet_balance_usd_cents:number}>();
  if(!b.free&&Number(balance?.wallet_balance_usd_cents||0)<amount)return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:amount},402);
  const server=await client.createServer({name,server_type:String(plan.server_type),image,location:String(plan.location),include_ipv6:b.includeIpv6===true&&!!plan.include_ipv6});
  const expiry=Math.floor(Date.now()/1000)+days*86400;
  let charged=false;
  try{
    if(amount>0){
      const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?")
        .bind(amount,target.id,amount).run();
      if(!debit.meta.changes){await client.deleteServer(server.id);return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:amount},402);}
      charged=true;
    }
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO servers(hetzner_server_id,provider_id,provider_type,owner_user_id,plan_id,name,server_type,location,ipv4,ipv6,status,expires_at,traffic_limit_bytes,monthly_price_usd_cents,margin_percent,protected_from_automation,last_synced_at)
        VALUES(?,?,'hetzner',?,?,?,?,?,?,?,?,?,20000000000000,?,?,?,unixepoch())`)
        .bind(String(server.id),Number(plan.provider_id),target.id,planId,server.name,String(plan.server_type),String(plan.location),server.public_net?.ipv4?.ip||null,server.public_net?.ipv6?.ip||null,server.status,expiry,pricing.amountUsdCents,Number(plan.margin_percent),target.role==="admin"?1:0),
      c.env.DB.prepare("INSERT INTO orders(user_id,amount_usd_cents,status,payment_provider,server_id,term_days) VALUES(?,?,'completed','admin',(SELECT id FROM servers WHERE provider_id=? AND hetzner_server_id=?),?)")
        .bind(target.id,amount,Number(plan.provider_id),String(server.id),days),
      ...(amount>0?[
        c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'admin_server_purchase',? FROM users WHERE id=?").bind(-amount,"خرید سرور توسط ادمین",target.id)
      ]:[])
    ]);
    await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'admin_server_purchase','server',?,?)")
      .bind(Number(admin.id),String(server.id),`owner=${telegramId}; free=${!!b.free}; amount=${amount}`).run();
    await notifyOwnerAndAdmins(c.env,target.id,`سرور ${server.name} توسط مدیریت برای حساب شما ساخته شد.`);
    return c.json({ok:true,serverId:server.id,amountUsdCents:amount,free:!!b.free});
  }catch(e){
    try{await client.deleteServer(server.id);}catch(cleanup){console.error("admin_purchase_cleanup_failed",cleanup);}
    if(charged){
      await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(amount,target.id).run();
      await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,'admin_server_purchase_refund','Refund after admin server purchase failure' FROM users WHERE id=?").bind(amount,target.id).run();
    }
    return c.json({ok:false,error:"admin_purchase_finalize_failed",refunded:charged},500);
  }
});


app.get("/api/wallet/transactions",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const rows=await c.env.DB.prepare("SELECT id,amount_usd_cents,balance_after_usd_cents,type,reference,description,created_at FROM wallet_transactions WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 100").bind(Number(user.id)).all();
  return c.json({ok:true,transactions:rows.results});
});
app.get("/api/wallet/topups",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const rows=await c.env.DB.prepare("SELECT id,amount_usd_cents,method,status,admin_note,created_at,reviewed_at FROM wallet_topups WHERE user_id=? ORDER BY created_at DESC LIMIT 50").bind(Number(user.id)).all();
  return c.json({ok:true,topups:rows.results});
});
app.post("/api/wallet/topups/manual",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{amountUsdCents?:number;receiptUrl?:string}>().catch(()=>({} as any));
  const amount=Number(b.amountUsdCents),receipt=String(b.receiptUrl||"").trim();
  if(!Number.isSafeInteger(amount)||amount<100||amount>100000000||!receipt||receipt.length>1000)return c.json({ok:false,error:"invalid_topup"},400);
  try{const u=new URL(receipt);if(!["http:","https:"].includes(u.protocol))throw new Error();}catch{return c.json({ok:false,error:"invalid_receipt_url"},400);}
  const r=await c.env.DB.prepare("INSERT INTO wallet_topups(user_id,amount_usd_cents,method,status,receipt_url) VALUES(?,?,'manual','pending',?)")
    .bind(Number(user.id),amount,receipt).run();
  await notifyOwnerAndAdmins(c.env,Number(user.id),`درخواست شارژ دستی به مبلغ ${(amount/100).toFixed(2)} دلار ثبت شد و پس از بررسی ادمین اعمال می‌شود.`);
  return c.json({ok:true,topupId:r.meta.last_row_id,status:"pending"},201);
});
app.get("/api/admin/wallet-topups",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const rows=await c.env.DB.prepare(`SELECT t.*,u.telegram_id,u.username,u.first_name FROM wallet_topups t JOIN users u ON u.id=t.user_id
    WHERE t.status='pending' ORDER BY t.created_at ASC LIMIT 100`).all();
  return c.json({ok:true,topups:rows.results});
});
app.post("/api/admin/wallet-topups/:id/resolve",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{decision?:"approve"|"reject";note?:string}>().catch(()=>({} as any));
  if(!Number.isSafeInteger(id)||id<=0||!["approve","reject"].includes(b.decision||""))return c.json({ok:false,error:"invalid_request"},400);
  const topup=await c.env.DB.prepare("SELECT * FROM wallet_topups WHERE id=? AND status='pending'").bind(id).first<Record<string,unknown>>();
  if(!topup)return c.json({ok:false,error:"topup_not_found"},404);
  if(b.decision==="approve"){
    const claimed=await c.env.DB.prepare("UPDATE wallet_topups SET status='approved',admin_note=?,reviewed_at=unixepoch() WHERE id=? AND status='pending'")
      .bind(String(b.note||"").slice(0,500),id).run();
    if(!claimed.meta.changes)return c.json({ok:false,error:"topup_already_processed"},409);
  }else{
    await c.env.DB.prepare("UPDATE wallet_topups SET status='rejected',admin_note=?,reviewed_at=unixepoch() WHERE id=? AND status='pending'").bind(String(b.note||"").slice(0,500),id).run();
  }
  await notifyOwnerAndAdmins(c.env,Number(topup.user_id),b.decision==="approve"?"درخواست شارژ کیف پول شما تأیید شد.":"درخواست شارژ کیف پول شما رد شد.");
  return c.json({ok:true});
});

app.post("/api/support/tickets",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{subject?:string;message?:string}>().catch(()=>({} as any));
  const subject=String(b.subject||"پشتیبانی").trim().slice(0,120),message=String(b.message||"").trim();
  if(!message||message.length>5000)return c.json({ok:false,error:"message_required"},400);
  const r=await c.env.DB.prepare("INSERT INTO support_tickets(user_id,subject,status) VALUES(?,?,'open')").bind(Number(user.id),subject).run();
  await c.env.DB.prepare("INSERT INTO support_messages(ticket_id,sender_user_id,is_admin,body) VALUES(?,?,0,?)").bind(Number(r.meta.last_row_id),Number(user.id),message).run();
  await notifyOwnerAndAdmins(c.env,Number(user.id),`تیکت پشتیبانی جدید با شماره ${r.meta.last_row_id} ثبت شد.`);
  return c.json({ok:true,ticketId:r.meta.last_row_id},201);
});
app.get("/api/support/tickets",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const rows=user.role==="admin"
    ? await c.env.DB.prepare("SELECT t.*,u.telegram_id,u.username FROM support_tickets t JOIN users u ON u.id=t.user_id ORDER BY t.updated_at DESC LIMIT 100").all()
    : await c.env.DB.prepare("SELECT * FROM support_tickets WHERE user_id=? ORDER BY updated_at DESC").bind(Number(user.id)).all();
  return c.json({ok:true,tickets:rows.results});
});
app.get("/api/support/tickets/:id",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));const ticket=await c.env.DB.prepare("SELECT * FROM support_tickets WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!ticket||user.role!=="admin"&&Number(ticket.user_id)!==Number(user.id))return c.json({ok:false,error:"ticket_not_found"},404);
  const messages=await c.env.DB.prepare("SELECT id,is_admin,body,created_at FROM support_messages WHERE ticket_id=? ORDER BY created_at").bind(id).all();
  return c.json({ok:true,ticket,messages:messages.results});
});
app.post("/api/support/tickets/:id/reply",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));const b=await c.req.json<{message?:string}>().catch(()=>({} as any));const message=String(b.message||"").trim();
  if(!message||message.length>5000)return c.json({ok:false,error:"message_required"},400);
  const ticket=await c.env.DB.prepare("SELECT * FROM support_tickets WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!ticket||user.role!=="admin"&&Number(ticket.user_id)!==Number(user.id))return c.json({ok:false,error:"ticket_not_found"},404);
  await c.env.DB.prepare("INSERT INTO support_messages(ticket_id,sender_user_id,is_admin,body) VALUES(?,?,?,?)").bind(id,Number(user.id),user.role==="admin"?1:0,message).run();
  await c.env.DB.prepare("UPDATE support_tickets SET status=?,updated_at=unixepoch() WHERE id=?").bind(user.role==="admin"?"answered":"open",id).run();
  const notifyId=user.role==="admin"?Number(ticket.user_id):null;
  if(notifyId)await notifyOwnerAndAdmins(c.env,notifyId,`پاسخ جدیدی برای تیکت شماره ${id} ارسال شد.`);
  else await notifyOwnerAndAdmins(c.env,Number(user.id),`پاسخ جدید مشتری در تیکت شماره ${id} ثبت شد.`);
  return c.json({ok:true});
});
app.post("/api/admin/broadcast",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{message?:string}>().catch(()=>({} as any));const message=String(b.message||"").trim();
  if(!message||message.length>3500)return c.json({ok:false,error:"message_required"},400);
  const result=await c.env.DB.prepare("INSERT INTO notification_outbox(user_id,message,status) SELECT id,?,'pending' FROM users WHERE is_blocked=0 AND telegram_id NOT LIKE 'email:%'").bind(message).run();
  return c.json({ok:true,queued:result.meta.changes});
});


app.post("/api/admin/orders/:id/retry-server",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const order=await c.env.DB.prepare("SELECT id,user_id,status,server_plan_id FROM orders WHERE id=? AND server_plan_id IS NOT NULL").bind(id).first<{id:number;user_id:number;status:string;server_plan_id:number}>();
  if(!order||!["paid","provisioning_failed"].includes(order.status))return c.json({ok:false,error:"server_order_not_retryable"},404);
  if(order.status==="provisioning_failed")await c.env.DB.prepare("UPDATE orders SET status='paid',updated_at=unixepoch() WHERE id=? AND status='provisioning_failed'").bind(id).run();
  try{await completeServerOrder(c.env,id);return c.json({ok:true});}
  catch(e){await c.env.DB.prepare("UPDATE orders SET status='provisioning_failed',updated_at=unixepoch() WHERE id=?").bind(id).run();return c.json({ok:false,error:e instanceof Error?e.message:"provisioning_failed"},502);}
});
app.get("/api/admin/orders",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const rows=await c.env.DB.prepare(`SELECT o.*,u.telegram_id,u.username,p.title FROM orders o
    JOIN users u ON u.id=o.user_id LEFT JOIN products p ON p.id=o.product_id
    ORDER BY o.created_at DESC LIMIT 200`).all();
  return c.json({ok:true,orders:rows.results});
});
app.post("/api/admin/orders/:id/deliver",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{deliveryNote?:string}>().catch(()=>({} as any));
  const order=await c.env.DB.prepare("SELECT * FROM orders WHERE id=? AND product_id IS NOT NULL AND status='paid'").bind(id).first<Record<string,unknown>>();
  if(!order)return c.json({ok:false,error:"paid_manual_order_not_found"},404);
  const note=String(b.deliveryNote||"").trim().slice(0,4000);if(!note)return c.json({ok:false,error:"delivery_note_required"},400);
  const encryptedNote=await encryptSecret(note,c.env.ENCRYPTION_KEY);
  const update=await c.env.DB.prepare("UPDATE orders SET status='delivered',delivery_note=?,delivered_at=unixepoch(),updated_at=unixepoch() WHERE id=? AND status='paid'").bind(encryptedNote,id).run();
  if(!update.meta.changes)return c.json({ok:false,error:"order_already_processed"},409);
  await notifyOwnerAndAdmins(c.env,Number(order.user_id),`سفارش شماره ${id} تحویل داده شد. جزئیات را در بخش سفارش‌ها مشاهده کنید.`);
  return c.json({ok:true});
});
app.post("/api/admin/orders/:id/refund",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));
  if(!Number.isSafeInteger(id)||id<=0)return c.json({ok:false,error:"invalid_order_id"},400);
  const order=await c.env.DB.prepare("SELECT * FROM orders WHERE id=? AND status IN ('paid','delivered')").bind(id).first<Record<string,unknown>>();
  if(!order)return c.json({ok:false,error:"refundable_order_not_found"},404);

  // This endpoint credits the customer's wallet; it does not issue refunds through payment gateways.
  const walletRefund=order.payment_provider==="wallet"
    ? Number(order.amount_usd_cents||0)
    : Number(order.wallet_amount_usd_cents||0);
  const externalAmount=Number(order.external_amount_usd_cents||0);
  if(externalAmount>0||walletRefund<=0){
    return c.json({ok:false,error:"external_refund_requires_gateway",message:"این سفارش تماماً از کیف پول پرداخت نشده است؛ بازپرداخت درگاه باید جداگانه انجام شود."},409);
  }

  const claimed=await c.env.DB.prepare("UPDATE orders SET status='refunded',updated_at=unixepoch() WHERE id=? AND status IN ('paid','delivered')").bind(id).run();
  if(!claimed.meta.changes)return c.json({ok:false,error:"order_already_processed"},409);
  const credited=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(walletRefund,Number(order.user_id)).run();
  if(!credited.meta.changes){
    await c.env.DB.prepare("UPDATE orders SET status=? ,updated_at=unixepoch() WHERE id=? AND status='refunded'").bind(String(order.status),id).run();
    return c.json({ok:false,error:"refund_user_not_found"},404);
  }
  await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'admin_refund',?, 'بازپرداخت سفارش پرداخت‌شده از کیف پول' FROM users WHERE id=?")
    .bind(walletRefund,"refund-order-"+id,Number(order.user_id)).run();
  await notifyOwnerAndAdmins(c.env,Number(order.user_id),`مبلغ ${(walletRefund/100).toFixed(2)} دلار سفارش شماره ${id} به کیف پول شما بازگردانده شد.`);
  return c.json({ok:true,refundedUsdCents:walletRefund,refundMethod:"wallet"});
});


app.get("/api/shop-info",async c=>{
  const [rules,buttons,name,enamadUrl,enamadImageUrl]=await Promise.all([getGatewayFlag(c,"shop_rules"),getGatewayFlag(c,"shop_custom_buttons"),getGatewayFlag(c,"shop_name"),getGatewayFlag(c,"shop_enamad_url"),getGatewayFlag(c,"shop_enamad_image_url")]);
  let customButtons=[];try{customButtons=JSON.parse(buttons||"[]");if(!Array.isArray(customButtons))customButtons=[];}catch{}
  return c.json({ok:true,shopName:name||"Baluch Market",rules:rules||"",customButtons,enamadUrl,enamadImageUrl});
});
app.post("/api/admin/shop-info",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const b=await c.req.json<{shopName?:string;rules?:string;customButtons?:Array<{label:string;url:string}>;enamadUrl?:string;enamadImageUrl?:string}>().catch(()=>({} as any));
  const buttons=Array.isArray(b.customButtons)?b.customButtons.slice(0,12):[];
  for(const item of buttons){if(!item||typeof item.label!=="string"||!item.label.trim()||item.label.length>50||typeof item.url!=="string")return c.json({ok:false,error:"invalid_custom_button"},400);try{const u=new URL(item.url);if(!["http:","https:"].includes(u.protocol))throw new Error();}catch{return c.json({ok:false,error:"invalid_custom_button_url"},400);}}
  const enamadUrl=String(b.enamadUrl||"").trim(),enamadImageUrl=String(b.enamadImageUrl||"").trim();
  for(const value of [enamadUrl,enamadImageUrl])if(value){try{const u=new URL(value);if(u.protocol!=="https:")throw new Error();}catch{return c.json({ok:false,error:"invalid_enamad_url"},400);}}
  const settings=[["shop_name",String(b.shopName||"Baluch Market").trim().slice(0,80)],["shop_rules",String(b.rules||"").slice(0,5000)],["shop_custom_buttons",JSON.stringify(buttons)],["shop_enamad_url",enamadUrl],["shop_enamad_image_url",enamadImageUrl]];
  await c.env.DB.batch(settings.map(([key,value])=>c.env.DB.prepare("INSERT INTO admin_settings(key,value,updated_at) VALUES(?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()").bind(key,value)));
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'shop_info_updated','shop','main','Rules and custom menu buttons updated')").bind(Number(admin.id)).run();
  return c.json({ok:true});
});
app.get("/api/payment-options",async c=>{
  const [oxapay,nowpayments,zarinpal]=await Promise.all([
    getGatewaySecret(c,"gateway_oxapay_api_key"),getGatewaySecret(c,"gateway_nowpayments_api_key"),getGatewaySecret(c,"gateway_zarinpal_merchant_id")
  ]);
  const currencies=await getGatewayFlag(c,"gateway_nowpayments_currencies");
  return c.json({ok:true,methods:{manual:true,oxapay:!!oxapay,nowpayments:!!nowpayments,zarinpal:!!zarinpal},nowpaymentsCurrencies:currencies||"usdttrc20"});
});
app.get("/api/admin/gateways",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const [oxapay,nowpayments,zarinpal,currencies,sandbox]=await Promise.all([
    getGatewaySecret(c,"gateway_oxapay_api_key"),getGatewaySecret(c,"gateway_nowpayments_api_key"),getGatewaySecret(c,"gateway_zarinpal_merchant_id"),
    getGatewayFlag(c,"gateway_nowpayments_currencies"),getGatewayFlag(c,"gateway_zarinpal_sandbox")
  ]);
  return c.json({ok:true,gateways:{oxapay:!!oxapay,nowpayments:!!nowpayments,zarinpal:!!zarinpal,nowpaymentsCurrencies:currencies||"usdttrc20",zarinpalSandbox:sandbox==="1"}});
});
app.post("/api/admin/gateways/:provider",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const provider=c.req.param("provider");const b=await c.req.json<{apiKey?:string;merchantId?:string;payCurrencies?:string;sandbox?:boolean}>().catch(()=>({} as any));
  if(provider==="oxapay"){
    if(!b.apiKey||String(b.apiKey).length>500)return c.json({ok:false,error:"api_key_required"},400);
    await setGatewaySecret(c,"gateway_oxapay_api_key",String(b.apiKey).trim());
  }else if(provider==="nowpayments"){
    if(!b.apiKey||String(b.apiKey).length>500)return c.json({ok:false,error:"api_key_required"},400);
    const currencies=String(b.payCurrencies||"usdttrc20").split(",").map((x:string)=>x.trim().toLowerCase()).filter(Boolean);
    if(!currencies.length||currencies.some((x:string)=>!/^[a-z0-9]+$/.test(x)))return c.json({ok:false,error:"invalid_pay_currencies"},400);
    await setGatewaySecret(c,"gateway_nowpayments_api_key",String(b.apiKey).trim());
    await c.env.DB.prepare("INSERT INTO admin_settings(key,value,updated_at) VALUES('gateway_nowpayments_currencies',?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()").bind([...new Set(currencies)].join(",")).run();
  }else if(provider==="zarinpal"){
    if(!b.merchantId||String(b.merchantId).length>100)return c.json({ok:false,error:"merchant_id_required"},400);
    await setGatewaySecret(c,"gateway_zarinpal_merchant_id",String(b.merchantId).trim());
    await c.env.DB.prepare("INSERT INTO admin_settings(key,value,updated_at) VALUES('gateway_zarinpal_sandbox',?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()").bind(b.sandbox?"1":"0").run();
  }else return c.json({ok:false,error:"unsupported_gateway"},400);
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'gateway_configured','gateway',?, 'Gateway credentials updated')").bind(Number(admin.id),provider).run();
  return c.json({ok:true});
});

app.post("/api/wallet/topups/crypto",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{amountUsdCents?:number;provider?:"oxapay"|"nowpayments";payCurrency?:string}>().catch(()=>({} as any));
  const amount=Number(b.amountUsdCents),provider=b.provider;
  if(!Number.isSafeInteger(amount)||amount<100||amount>100000000||!["oxapay","nowpayments"].includes(provider||""))return c.json({ok:false,error:"invalid_topup"},400);
  const topup=await c.env.DB.prepare("INSERT INTO wallet_topups(user_id,amount_usd_cents,method,status) VALUES(?,?,?,'pending')").bind(Number(user.id),amount,provider).run();
  const topupId=Number(topup.meta.last_row_id),amountUsd=amount/100,orderId="topup-"+topupId;
  try{
    let paymentId="",checkoutUrl:string|null=null,details:Record<string,unknown>={};
    if(provider==="oxapay"){
      const key=await getGatewaySecret(c,"gateway_oxapay_api_key");if(!key)throw new Error("OxaPay is not configured");
      const invoice=await createOxaInvoice(key,amountUsd,orderId,"Wallet top-up #"+topupId);
      paymentId=invoice.trackId;checkoutUrl=invoice.paymentUrl;details={paymentUrl:invoice.paymentUrl};
    }else{
      const key=await getGatewaySecret(c,"gateway_nowpayments_api_key");if(!key)throw new Error("NOWPayments is not configured");
      const configured=(await getGatewayFlag(c,"gateway_nowpayments_currencies"))||"usdttrc20";
      const allowed=configured.split(",").map((x:string)=>x.trim().toLowerCase()).filter(Boolean);
      const currency=String(b.payCurrency||allowed[0]).toLowerCase();
      if(!allowed.includes(currency))throw new Error("Selected currency is not enabled by the administrator");
      const payment=await createNowPayment(key,amountUsd,orderId,currency,"Wallet top-up #"+topupId);
      paymentId=payment.paymentId;details={payAddress:payment.payAddress,payAmount:payment.payAmount,payCurrency:payment.payCurrency};
    }
    await c.env.DB.prepare("INSERT INTO payments(user_id,wallet_topup_id,provider,provider_payment_id,amount_usd_cents,currency,status,checkout_url,payment_details,expires_at) VALUES(?,?,?,?,?,'USD','pending',?,?,?)")
      .bind(Number(user.id),topupId,provider,paymentId,amount,checkoutUrl,JSON.stringify(details),Math.floor(Date.now()/1000)+3600).run();
    return c.json({ok:true,topupId,provider,paymentId,checkoutUrl,details,amountUsdCents:amount},201);
  }catch(e){
    await c.env.DB.prepare("UPDATE wallet_topups SET status='failed',admin_note=? WHERE id=?").bind(e instanceof Error?e.message:"payment_create_failed",topupId).run();
    return c.json({ok:false,error:e instanceof Error?e.message:"payment_create_failed"},502);
  }
});

app.post("/api/wallet/topups/zarinpal",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{amountUsdCents?:number}>().catch(()=>({} as any));const amount=Number(b.amountUsdCents);
  if(!Number.isSafeInteger(amount)||amount<100||amount>100000000)return c.json({ok:false,error:"invalid_topup"},400);
  const merchant=await getGatewaySecret(c,"gateway_zarinpal_merchant_id");if(!merchant)return c.json({ok:false,error:"zarinpal_not_configured"},409);
  const rate=await getLiveUsdtTomanRate(c.env.DB);
  const amountToman=Math.ceil((amount/100)*rate);
  const topup=await c.env.DB.prepare("INSERT INTO wallet_topups(user_id,amount_usd_cents,method,status,currency_rate) VALUES(?,?,'zarinpal','pending',?)").bind(Number(user.id),amount,rate).run();
  const topupId=Number(topup.meta.last_row_id);
  try{
    const base=(c.env.PUBLIC_BASE_URL||new URL(c.req.url).origin).replace(/\/$/,"");
    const sandbox=(await getGatewayFlag(c,"gateway_zarinpal_sandbox"))==="1";
    const payment=await createZarinpalRequest(merchant,amountToman,base+"/api/payments/zarinpal/callback?topupId="+topupId,"شارژ کیف پول #"+topupId,sandbox);
    const details={amountToman,amountRial:payment.amountRial,rate,authority:payment.authority};
    await c.env.DB.prepare("INSERT INTO payments(user_id,wallet_topup_id,provider,provider_payment_id,amount_usd_cents,amount_local,currency,status,checkout_url,payment_details,expires_at) VALUES(?,?,'zarinpal',?,?,?,'IRR','pending',?,?,?)")
      .bind(Number(user.id),topupId,payment.authority,amount,payment.amountRial,payment.paymentUrl,JSON.stringify(details),Math.floor(Date.now()/1000)+3600).run();
    return c.json({ok:true,topupId,checkoutUrl:payment.paymentUrl,amountToman,rate},201);
  }catch(e){
    await c.env.DB.prepare("UPDATE wallet_topups SET status='failed',admin_note=? WHERE id=?").bind(e instanceof Error?e.message:"zarinpal_request_failed",topupId).run();
    return c.json({ok:false,error:e instanceof Error?e.message:"zarinpal_request_failed"},502);
  }
});

app.get("/api/payments/zarinpal/callback",async c=>{
  const authority=c.req.query("Authority")||"",status=c.req.query("Status")||"";
  const topupRaw=c.req.query("topupId"),orderRaw=c.req.query("orderId");
  const topupId=topupRaw?Number(topupRaw):null,orderId=orderRaw?Number(orderRaw):null;
  if(!authority||!topupId&&!orderId)return c.json({ok:false,error:"payment_reference_missing"},400);
  const payment=await c.env.DB.prepare("SELECT * FROM payments WHERE provider='zarinpal' AND provider_payment_id=? AND status='pending' AND ((wallet_topup_id IS NOT NULL AND wallet_topup_id=?) OR (order_id IS NOT NULL AND order_id=?))")
    .bind(authority,topupId,orderId).first<Record<string,unknown>>();
  if(!payment)return c.json({ok:false,error:"payment_not_found_or_processed"},404);
  if(status.toUpperCase()!=="OK"){
    await c.env.DB.prepare("UPDATE payments SET status='failed',raw_status='cancelled',updated_at=unixepoch() WHERE id=? AND status='pending'").bind(Number(payment.id)).run();
    if(topupId!==null)await c.env.DB.prepare("UPDATE wallet_topups SET status='failed',admin_note='Zarinpal cancelled' WHERE id=? AND status='pending'").bind(topupId).run();
    if(orderId!==null){
      const order=await c.env.DB.prepare("SELECT * FROM orders WHERE id=? AND status='pending_payment'").bind(orderId).first<Record<string,unknown>>();
      if(order){
        await c.env.DB.prepare("UPDATE orders SET status='failed',updated_at=unixepoch() WHERE id=?").bind(orderId).run();
        const product=order.product_id?await c.env.DB.prepare("SELECT delivery_method FROM products WHERE id=?").bind(Number(order.product_id)).first<{delivery_method:string}>():null;
        if(product?.delivery_method==="automatic"){
          await c.env.DB.prepare("UPDATE inventory_items SET status='available',order_id=NULL WHERE order_id=? AND status='reserved'").bind(orderId).run();
          await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=1 WHERE id=?").bind(Number(order.product_id),Number(order.product_id)).run();
        }else if(order.product_id!==null)await c.env.DB.prepare("UPDATE products SET stock=CASE WHEN stock<0 THEN stock ELSE stock+? END,is_active=1 WHERE id=?").bind(Number(order.quantity||1),Number(order.product_id)).run();
        const redemptions=await c.env.DB.prepare("SELECT coupon_id FROM coupon_redemptions WHERE order_id=?").bind(orderId).all<{coupon_id:number}>();for(const redemption of redemptions.results||[])await c.env.DB.prepare("UPDATE coupons SET used_count=CASE WHEN used_count>0 THEN used_count-1 ELSE 0 END WHERE id=?").bind(redemption.coupon_id).run();await c.env.DB.prepare("DELETE FROM coupon_redemptions WHERE order_id=?").bind(orderId).run();
        const refund=Number(order.wallet_amount_usd_cents||0);
        if(refund>0){await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(refund,Number(order.user_id)).run();await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'checkout_refund',?,'Zarinpal cancelled' FROM users WHERE id=?").bind(refund,"order-"+orderId,Number(order.user_id)).run();}
      }
    }
    return c.json({ok:false,error:"payment_cancelled"});
  }
  const merchant=await getGatewaySecret(c,"gateway_zarinpal_merchant_id"),sandbox=(await getGatewayFlag(c,"gateway_zarinpal_sandbox"))==="1";
  try{
    const verified=await verifyZarinpal(merchant,authority,Number(payment.amount_local),sandbox);
    if(verified.code!==100&&verified.code!==101)return c.json({ok:false,error:"zarinpal_verification_failed",code:verified.code},400);
    await c.env.DB.prepare("UPDATE payments SET status='confirmed',raw_status=?,updated_at=unixepoch() WHERE id=? AND status='pending'").bind(String(verified.refId||verified.code),Number(payment.id)).run();
    if(topupId!==null){
      await c.env.DB.prepare("UPDATE wallet_topups SET status='approved',admin_note=? WHERE id=? AND status='pending'").bind("Zarinpal ref: "+String(verified.refId||""),topupId).run();
    }else if(orderId!==null){
      const order=await c.env.DB.prepare("SELECT o.*,p.delivery_method,p.title FROM orders o LEFT JOIN products p ON p.id=o.product_id WHERE o.id=?").bind(orderId).first<Record<string,unknown>>();
      if(order&&order.status==="pending_payment"){
        if(order.server_plan_id!==null){
          await c.env.DB.prepare("UPDATE orders SET status='paid',updated_at=unixepoch() WHERE id=?").bind(orderId).run();
          try{await completeServerOrder(c.env,orderId);}catch(e){await c.env.DB.prepare("UPDATE orders SET status='provisioning_failed',updated_at=unixepoch() WHERE id=?").bind(orderId).run();await notifyOwnerAndAdmins(c.env,Number(order.user_id),"پرداخت تأیید شد اما ساخت سرور با خطا روبه‌رو شد؛ برای بررسی ادمین ثبت شد.");}
        }else if(order.product_id!==null&&order.delivery_method==="automatic"){
          await c.env.DB.prepare("UPDATE inventory_items SET status='delivered',delivered_at=unixepoch() WHERE order_id=? AND status='reserved'").bind(orderId).run();
          await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=CASE WHEN (SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available')=0 THEN 0 ELSE 1 END WHERE id=?").bind(Number(order.product_id),Number(order.product_id),Number(order.product_id)).run();
          await c.env.DB.prepare("UPDATE orders SET status='delivered',delivered_at=unixepoch(),updated_at=unixepoch() WHERE id=?").bind(orderId).run();
        }else await c.env.DB.prepare("UPDATE orders SET status='paid',updated_at=unixepoch() WHERE id=?").bind(orderId).run();
        if(order.server_plan_id===null)await notifyOwnerAndAdmins(c.env,Number(order.user_id),"پرداخت زرین‌پال سفارش شماره "+orderId+" تأیید شد.");
      }
    }
    return c.json({ok:true,message:"پرداخت تأیید شد.",refId:verified.refId});
  }catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"verification_failed"},502);}
});

app.post("/api/products/:id/checkout",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const id=Number(c.req.param("id"));const b=await c.req.json<{quantity?:number;couponCode?:string;provider?:"wallet"|"oxapay"|"nowpayments"|"zarinpal";walletUseUsdCents?:number;payCurrency?:string}>().catch(()=>({} as any));
  const quantity=Number(b.quantity||1),provider=b.provider||"wallet";
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(quantity)||quantity<1||quantity>10||!["wallet","oxapay","nowpayments","zarinpal"].includes(provider))return c.json({ok:false,error:"invalid_checkout"},400);
  const p=await c.env.DB.prepare("SELECT * FROM products WHERE id=? AND is_active=1").bind(id).first<Record<string,unknown>>();
  if(!p||(Number(p.stock)>=0&&Number(p.stock)<quantity)||(p.delivery_method==="automatic"&&Number(p.stock)<0))return c.json({ok:false,error:"product_unavailable_or_out_of_stock"},409);
  const subtotal=Number(p.price_usd_cents)*quantity;
  const coupon=await reserveCoupon(c,b.couponCode,"product_purchase",Number(user.id),subtotal);
  if(coupon.error)return c.json({ok:false,error:coupon.error},400);
  const total=Math.max(0,subtotal-coupon.discountUsdCents);
  const walletUse=provider==="wallet"?total:Math.max(0,Math.min(total,Number(b.walletUseUsdCents||0)));
  const externalDue=total-walletUse;
  if(provider==="wallet"&&externalDue>0){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"wallet_payment_required"},400);}
  if(walletUse>0){
    const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?")
      .bind(walletUse,Number(user.id),walletUse).run();
    if(!debit.meta.changes){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:walletUse},402);}
  }
  const now=Math.floor(Date.now()/1000);
  const order=await c.env.DB.prepare("INSERT INTO orders(user_id,product_id,amount_usd_cents,status,payment_provider,quantity,wallet_amount_usd_cents,external_amount_usd_cents,coupon_id,reservation_expires_at) VALUES(?,?,?,'pending_payment',?,?,?,?,?,?) RETURNING id")
    .bind(Number(user.id),id,total,provider,quantity,walletUse,externalDue,coupon.couponId,now+3600).first<{id:number}>();
  if(!order){
    await releaseCoupon(c,coupon.couponId);
    if(walletUse>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();
    return c.json({ok:false,error:"order_create_failed"},500);
  }
  if(p.delivery_method==="automatic"){
    const rows=await c.env.DB.prepare("SELECT id FROM inventory_items WHERE product_id=? AND status='available' ORDER BY id LIMIT ?").bind(id,quantity).all<{id:number}>();
    const inventoryIds=(rows.results||[]).map(x=>x.id);
    if(inventoryIds.length!==quantity){await c.env.DB.prepare("UPDATE orders SET status='failed' WHERE id=?").bind(order.id).run();await releaseCoupon(c,coupon.couponId);if(walletUse>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();return c.json({ok:false,error:"inventory_out_of_sync",refunded:true},409);}
    for(const itemId of inventoryIds){
      const reserved=await c.env.DB.prepare("UPDATE inventory_items SET status='reserved',order_id=? WHERE id=? AND status='available'").bind(order.id,itemId).run();
      if(!reserved.meta.changes){
        await c.env.DB.prepare("UPDATE inventory_items SET status='available',order_id=NULL WHERE order_id=?").bind(order.id).run();
        await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available') WHERE id=?").bind(id,id).run();
        await c.env.DB.prepare("UPDATE orders SET status='failed' WHERE id=?").bind(order.id).run();
        await releaseCoupon(c,coupon.couponId);
        if(walletUse>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();
        return c.json({ok:false,error:"inventory_reservation_conflict",refunded:true},409);
      }
    }
    await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),updated_at=unixepoch() WHERE id=?").bind(id,id).run();
  }else{
    const stock=Number(p.stock)<0?{meta:{changes:1}}:await c.env.DB.prepare("UPDATE products SET stock=stock-?,updated_at=unixepoch() WHERE id=? AND stock>=?").bind(quantity,id,quantity).run();
    if(!stock.meta.changes){
      await c.env.DB.prepare("UPDATE orders SET status='failed' WHERE id=?").bind(order.id).run();await releaseCoupon(c,coupon.couponId);
      if(walletUse>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();
      return c.json({ok:false,error:"out_of_stock",refunded:true},409);
    }
  }
  if(walletUse>0)await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'product_checkout',?,? FROM users WHERE id=?")
    .bind(-walletUse,"order-"+order.id,"پرداخت کیف پول سفارش "+order.id,Number(user.id)).run();
  await recordCoupon(c,coupon.couponId,Number(user.id),order.id);
  if(externalDue===0){
    if(p.delivery_method==="automatic"){
      await c.env.DB.prepare("UPDATE inventory_items SET status='delivered',delivered_at=unixepoch() WHERE order_id=? AND status='reserved'").bind(order.id).run();
      await c.env.DB.prepare("UPDATE orders SET status='delivered',delivered_at=unixepoch(),updated_at=unixepoch() WHERE id=?").bind(order.id).run();
      await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=CASE WHEN (SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available')=0 THEN 0 ELSE 1 END WHERE id=?").bind(id,id,id).run();
    }else await c.env.DB.prepare("UPDATE orders SET status='paid',updated_at=unixepoch() WHERE id=?").bind(order.id).run();
    return c.json({ok:true,orderId:order.id,status:p.delivery_method==="automatic"?"delivered":"paid_pending_delivery",externalDueUsdCents:0});
  }
  try{
    let paymentId="",checkoutUrl:string|null=null,details:Record<string,unknown>={},currency="USD",amountLocal:number|null=null;
    if(provider==="oxapay"){
      const key=await getGatewaySecret(c,"gateway_oxapay_api_key");if(!key)throw new Error("OxaPay is not configured");
      const invoice=await createOxaInvoice(key,externalDue/100,"order-"+order.id,"Product order #"+order.id);paymentId=invoice.trackId;checkoutUrl=invoice.paymentUrl;details={paymentUrl:checkoutUrl};
    }else if(provider==="nowpayments"){
      const key=await getGatewaySecret(c,"gateway_nowpayments_api_key");if(!key)throw new Error("NOWPayments is not configured");
      const configured=(await getGatewayFlag(c,"gateway_nowpayments_currencies"))||"usdttrc20";const allowed=configured.split(",").map((x:string)=>x.trim().toLowerCase()).filter(Boolean);
      const selected=String(b.payCurrency||allowed[0]).toLowerCase();if(!allowed.includes(selected))throw new Error("Selected currency is not enabled");
      const pay=await createNowPayment(key,externalDue/100,"order-"+order.id,selected,"Product order #"+order.id);paymentId=pay.paymentId;details={payAddress:pay.payAddress,payAmount:pay.payAmount,payCurrency:pay.payCurrency};
    }else{
      const merchant=await getGatewaySecret(c,"gateway_zarinpal_merchant_id");if(!merchant)throw new Error("Zarinpal is not configured");
      const rate=await getLiveUsdtTomanRate(c.env.DB),toman=Math.ceil((externalDue/100)*rate),sandbox=(await getGatewayFlag(c,"gateway_zarinpal_sandbox"))==="1";
      const base=(c.env.PUBLIC_BASE_URL||new URL(c.req.url).origin).replace(/\/$/,"");
      const pay=await createZarinpalRequest(merchant,toman,base+"/api/payments/zarinpal/callback?orderId="+order.id,"خرید محصول #"+order.id,sandbox);
      paymentId=pay.authority;checkoutUrl=pay.paymentUrl;currency="IRR";amountLocal=pay.amountRial;details={amountToman:toman,amountRial:pay.amountRial,rate,authority:pay.authority};
    }
    await c.env.DB.prepare("INSERT INTO payments(user_id,order_id,provider,provider_payment_id,amount_usd_cents,amount_local,currency,status,checkout_url,payment_details,expires_at) VALUES(?,?,?,?,?,?,?,'pending',?,?,?)")
      .bind(Number(user.id),order.id,provider,paymentId,externalDue,amountLocal,currency,checkoutUrl,JSON.stringify(details),now+3600).run();
    return c.json({ok:true,orderId:order.id,status:"pending_payment",provider,checkoutUrl,details,externalDueUsdCents:externalDue},201);
  }catch(e){
    await c.env.DB.prepare("UPDATE orders SET status='failed',updated_at=unixepoch() WHERE id=?").bind(order.id).run();
    if(p.delivery_method==="automatic")await c.env.DB.prepare("UPDATE inventory_items SET status='available',order_id=NULL WHERE order_id=? AND status='reserved'").bind(order.id).run();
    if(p.delivery_method==="automatic")await c.env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=1,updated_at=unixepoch() WHERE id=?").bind(id,id).run();
    else await c.env.DB.prepare("UPDATE products SET stock=CASE WHEN stock<0 THEN stock ELSE stock+? END,is_active=1,updated_at=unixepoch() WHERE id=?").bind(quantity,id).run();
    await c.env.DB.prepare("DELETE FROM coupon_redemptions WHERE order_id=?").bind(order.id).run();await releaseCoupon(c,coupon.couponId);
    if(walletUse>0){await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'product_checkout_refund',?,'Refund after gateway error' FROM users WHERE id=?").bind(walletUse,"order-"+order.id,Number(user.id)).run();}
    return c.json({ok:false,error:e instanceof Error?e.message:"gateway_create_failed",refunded:true},502);
  }
});


app.post("/api/servers/checkout",async c=>{
  const user=await authenticate(c);if(user instanceof Response)return user;
  const b=await c.req.json<{planId?:number;days?:number;image?:string;name?:string;includeIpv6?:boolean;couponCode?:string;provider?:"oxapay"|"nowpayments"|"zarinpal";walletUseUsdCents?:number;payCurrency?:string}>().catch(()=>({} as any));
  const planId=Number(b.planId),days=Number(b.days||30),image=String(b.image||"ubuntu-24.04"),provider=b.provider;
  if(!Number.isSafeInteger(planId)||planId<=0||![1,3,7,30].includes(days)||!["ubuntu-24.04","ubuntu-22.04","debian-13","debian-12"].includes(image)||!["oxapay","nowpayments","zarinpal"].includes(provider||""))return c.json({ok:false,error:"invalid_server_checkout"},400);
  const plan=await c.env.DB.prepare("SELECT p.*,v.is_active,v.sales_enabled FROM plans p JOIN providers v ON v.id=p.provider_id WHERE p.id=? AND p.is_active=1").bind(planId).first<Record<string,unknown>>();
  if(!plan||!plan.is_active||!plan.sales_enabled)return c.json({ok:false,error:"plan_unavailable"},404);
  const client=await getProviderClient(c,Number(plan.provider_id)),type=await client.getServerType(String(plan.server_type));
  if(!type)return c.json({ok:false,error:"server_type_unavailable"},409);
  const pricing=await calculateMonthlyPriceUsdCents(c.env.DB,type,String(plan.location),Number(plan.margin_percent));
  const subtotal=Math.ceil(pricing.amountUsdCents*days/30);
  const coupon=await reserveCoupon(c,b.couponCode,"server_purchase",Number(user.id),subtotal);
  if(coupon.error)return c.json({ok:false,error:coupon.error},400);
  const total=Math.max(0,subtotal-coupon.discountUsdCents),walletUse=Math.max(0,Math.min(total,Number(b.walletUseUsdCents||0))),externalDue=total-walletUse;
  if(externalDue<=0){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"use_wallet_purchase_endpoint"},400);}
  if(walletUse>0){
    const debit=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents-?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents>=?")
      .bind(walletUse,Number(user.id),walletUse).run();
    if(!debit.meta.changes){await releaseCoupon(c,coupon.couponId);return c.json({ok:false,error:"insufficient_wallet",requiredUsdCents:walletUse},402);}
  }
  const name=(String(b.name||"baluch-server").trim().toLowerCase().replace(/[^a-z0-9-]/g,"-").replace(/^-+|-+$/g,"").slice(0,63)||"baluch-server"),now=Math.floor(Date.now()/1000);
  const order=await c.env.DB.prepare(`INSERT INTO orders(user_id,amount_usd_cents,status,payment_provider,term_days,coupon_id,wallet_amount_usd_cents,external_amount_usd_cents,reservation_expires_at,server_plan_id,server_image,server_name,server_include_ipv6,server_monthly_price_usd_cents,server_margin_percent)
    VALUES(?,?,'pending_payment',?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
    .bind(Number(user.id),total,provider,days,coupon.couponId,walletUse,externalDue,now+3600,planId,image,name,b.includeIpv6&&plan.include_ipv6?1:0,pricing.amountUsdCents,Number(plan.margin_percent)).first<{id:number}>();
  if(!order){
    await releaseCoupon(c,coupon.couponId);
    if(walletUse>0)await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();
    return c.json({ok:false,error:"order_create_failed"},500);
  }
  if(walletUse>0)await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'server_checkout',?,? FROM users WHERE id=?")
    .bind(-walletUse,"order-"+order.id,"پرداخت کیف پول سفارش سرور "+order.id,Number(user.id)).run();
  await recordCoupon(c,coupon.couponId,Number(user.id),order.id);
  try{
    let paymentId="",checkoutUrl:string|null=null,details:Record<string,unknown>={},currency="USD",amountLocal:number|null=null;
    if(provider==="oxapay"){
      const key=await getGatewaySecret(c,"gateway_oxapay_api_key");if(!key)throw new Error("OxaPay is not configured");
      const invoice=await createOxaInvoice(key,externalDue/100,"order-"+order.id,"Server order #"+order.id);paymentId=invoice.trackId;checkoutUrl=invoice.paymentUrl;details={paymentUrl:checkoutUrl};
    }else if(provider==="nowpayments"){
      const key=await getGatewaySecret(c,"gateway_nowpayments_api_key");if(!key)throw new Error("NOWPayments is not configured");
      const configured=(await getGatewayFlag(c,"gateway_nowpayments_currencies"))||"usdttrc20",allowed=configured.split(",").map((x:string)=>x.trim().toLowerCase()).filter(Boolean),selected=String(b.payCurrency||allowed[0]).toLowerCase();
      if(!allowed.includes(selected))throw new Error("Selected currency is not enabled");
      const pay=await createNowPayment(key,externalDue/100,"order-"+order.id,selected,"Server order #"+order.id);paymentId=pay.paymentId;details={payAddress:pay.payAddress,payAmount:pay.payAmount,payCurrency:pay.payCurrency};
    }else{
      const merchant=await getGatewaySecret(c,"gateway_zarinpal_merchant_id");if(!merchant)throw new Error("Zarinpal is not configured");
      const rate=await getLiveUsdtTomanRate(c.env.DB),toman=Math.ceil((externalDue/100)*rate),sandbox=(await getGatewayFlag(c,"gateway_zarinpal_sandbox"))==="1",base=(c.env.PUBLIC_BASE_URL||new URL(c.req.url).origin).replace(/\/$/,"");
      const pay=await createZarinpalRequest(merchant,toman,base+"/api/payments/zarinpal/callback?orderId="+order.id,"خرید سرور #"+order.id,sandbox);paymentId=pay.authority;checkoutUrl=pay.paymentUrl;currency="IRR";amountLocal=pay.amountRial;details={amountToman:toman,amountRial:pay.amountRial,rate,authority:pay.authority};
    }
    await c.env.DB.prepare("INSERT INTO payments(user_id,order_id,provider,provider_payment_id,amount_usd_cents,amount_local,currency,status,checkout_url,payment_details,expires_at) VALUES(?,?,?,?,?,?,?,'pending',?,?,?)")
      .bind(Number(user.id),order.id,provider,paymentId,externalDue,amountLocal,currency,checkoutUrl,JSON.stringify(details),now+3600).run();
    return c.json({ok:true,orderId:order.id,provider,checkoutUrl,details,externalDueUsdCents:externalDue},201);
  }catch(e){
    await c.env.DB.prepare("UPDATE orders SET status='failed',updated_at=unixepoch() WHERE id=?").bind(order.id).run();
    await c.env.DB.prepare("DELETE FROM coupon_redemptions WHERE order_id=?").bind(order.id).run();await releaseCoupon(c,coupon.couponId);
    if(walletUse>0){await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+? WHERE id=?").bind(walletUse,Number(user.id)).run();await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'server_checkout_refund',?,'Refund after gateway error' FROM users WHERE id=?").bind(walletUse,"order-"+order.id,Number(user.id)).run();}
    return c.json({ok:false,error:e instanceof Error?e.message:"gateway_create_failed",refunded:true},502);
  }
});

app.get("/api/admin/telegram/webhook",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const response=await fetch("https://api.telegram.org/bot"+c.env.BOT_TOKEN+"/getWebhookInfo");
  const data=await response.json().catch(()=>({})) as any;
  if(!response.ok||!data.ok)return c.json({ok:false,error:data.description||"telegram_api_error"},502);
  return c.json({ok:true,webhook:data.result});
});
app.post("/api/admin/telegram/webhook",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const base=(c.env.PUBLIC_BASE_URL||"").replace(/\/$/,"");
  if(!base)return c.json({ok:false,error:"PUBLIC_BASE_URL_not_configured"},409);
  const response=await fetch("https://api.telegram.org/bot"+c.env.BOT_TOKEN+"/setWebhook",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({url:base+"/api/telegram/webhook",secret_token:c.env.TELEGRAM_WEBHOOK_SECRET,allowed_updates:["message","callback_query"]})
  });
  const data=await response.json().catch(()=>({})) as any;
  if(!response.ok||!data.ok)return c.json({ok:false,error:data.description||"telegram_api_error"},502);
  await fetch("https://api.telegram.org/bot"+c.env.BOT_TOKEN+"/setMyCommands",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({commands:[{command:"start",description:"ورود به فروشگاه"},{command:"servers",description:"سرورهای من"},{command:"wallet",description:"موجودی کیف پول"},{command:"help",description:"راهنما"}]})
  });
  const miniUrl=c.env.MINI_APP_URL||base;
  await fetch("https://api.telegram.org/bot"+c.env.BOT_TOKEN+"/setChatMenuButton",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({menu_button:{type:"web_app",text:"Baluch Market",web_app:{url:miniUrl}}})
  });
  return c.json({ok:true,webhookUrl:base+"/api/telegram/webhook",miniAppUrl:miniUrl});
});
app.post("/api/telegram/webhook",async c=>{
  const secret=c.req.header("X-Telegram-Bot-Api-Secret-Token");if(!c.env.TELEGRAM_WEBHOOK_SECRET||secret!==c.env.TELEGRAM_WEBHOOK_SECRET)return c.json({ok:false,error:"unauthorized"},401);
  const update=await c.req.json().catch(()=>null);if(!update||typeof update!=="object")return c.json({ok:false,error:"invalid_update"},400);
  const eventId=String((update as any).update_id??crypto.randomUUID());
  const inserted=await c.env.DB.prepare("INSERT OR IGNORE INTO webhook_events(provider,event_id) VALUES('telegram',?)").bind(eventId).run();
  if(!inserted.meta.changes)return c.json({ok:true,duplicate:true});
  try{await processTelegramUpdate(c.env,update as Record<string,any>);return c.json({ok:true});}
  catch(error){
    await c.env.DB.prepare("DELETE FROM webhook_events WHERE provider='telegram' AND event_id=?").bind(eventId).run();
    console.error("telegram_update_failed",error);
    return c.json({ok:false,error:"update_processing_failed"},500);
  }
});
app.notFound(c=>c.json({ok:false,error:"not_found"},404));
app.onError((error,c)=>{console.error("request_failed",error);return c.json({ok:false,error:"internal_error"},500);});
export default {
  fetch: app.fetch,
  scheduled: (_controller: ScheduledController, env: Bindings, _ctx: ExecutionContext) => runScheduledJobs(env),
};