import { Hono } from "hono";
import { resolveTelegramUser, type AppEnv } from "./auth";
import { encryptSecret, decryptSecret } from "./security";
import { HetznerClient } from "./hetzner";
import { runScheduledJobs } from "./jobs";

type Bindings = AppEnv & { TELEGRAM_WEBHOOK_SECRET: string; APP_ENV: string; TELEGRAM_WEBHOOK_PATH: string };
type SessionUser = Record<string, unknown>;
const app = new Hono<{ Bindings: Bindings; Variables: { user: SessionUser } }>();

async function authenticate(c: any): Promise<SessionUser | Response> {
  const result = await resolveTelegramUser(c.env.DB, c.req.header("X-Telegram-Init-Data") || "", c.env.BOT_TOKEN, c.env.ADMIN_TELEGRAM_IDS || "");
  if ("error" in result) return c.json({ ok: false, error: result.error }, 401);
  return result.user;
}
async function requireAdmin(c: any): Promise<SessionUser | Response> {
  const user = await authenticate(c);
  if (user instanceof Response) return user;
  if (user.role !== "admin") return c.json({ ok: false, error: "admin_required" }, 403);
  return user;
}
async function getProviderClient(c: any, id: number): Promise<HetznerClient> {
  const row = await c.env.DB.prepare("SELECT api_token_ciphertext FROM providers WHERE id=? AND provider_type='hetzner'").bind(id).first<{api_token_ciphertext:string}>();
  if (!row) throw new Error("provider_not_found");
  return new HetznerClient(await decryptSecret(row.api_token_ciphertext, c.env.ENCRYPTION_KEY));
}

app.get("/api/health", c => c.json({ok:true,service:"baluch-market-serverless",environment:c.env.APP_ENV||"unknown"}));
app.post("/api/auth/telegram", async c => {
  const body=await c.req.json<{initData?:string}>().catch(()=>({}));
  const result=await resolveTelegramUser(c.env.DB,body.initData||"",c.env.BOT_TOKEN,c.env.ADMIN_TELEGRAM_IDS||"");
  if("error" in result)return c.json({ok:false,error:result.error},401);
  return c.json({ok:true,user:result.user});
});
app.get("/api/me",async c=>{const u=await authenticate(c);if(u instanceof Response)return u;return c.json({ok:true,user:u});});
app.get("/api/products",async c=>{
  const rows=await c.env.DB.prepare("SELECT id,category,title,description,price_usd_cents,stock,image_url FROM products WHERE is_active=1 AND (is_hidden_when_sold_out=0 OR stock>0) ORDER BY category,title").all();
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
  const id=Number(c.req.param("id"));const body=await c.req.json<{action?:string}>().catch(()=>({}));
  const actions=["poweron","poweroff","reboot","reset_password","delete"];
  if(!Number.isSafeInteger(id)||id<=0||!actions.includes(body.action||""))return c.json({ok:false,error:"invalid_request"},400);
  const s=await c.env.DB.prepare("SELECT * FROM servers WHERE id=?").bind(id).first<Record<string,unknown>>();
  if(!s)return c.json({ok:false,error:"server_not_found"},404);
  if(u.role!=="admin"&&Number(s.owner_user_id)!==Number(u.id))return c.json({ok:false,error:"forbidden"},403);
  if(u.role!=="admin"&&s.protected_from_automation)return c.json({ok:false,error:"server_protected"},403);
  if(!s.provider_id)return c.json({ok:false,error:"provider_not_linked"},409);
  try{
    const client=await getProviderClient(c,Number(s.provider_id));const hid=Number(s.hetzner_server_id);let result:unknown={accepted:true};
    if(body.action==="poweron")await client.serverAction(hid,"poweron");
    else if(body.action==="poweroff")await client.serverAction(hid,"poweroff");
    else if(body.action==="reboot")await client.serverAction(hid,"reboot");
    else if(body.action==="reset_password")result={root_password:await client.changePassword(hid)};
    else if(body.action==="delete"){if(u.role!=="admin")return c.json({ok:false,error:"admin_approval_required"},403);await client.deleteServer(hid);await c.env.DB.prepare("UPDATE servers SET status='deleted',updated_at=unixepoch() WHERE id=?").bind(id).run();}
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
  const sql=`SELECT u.id,u.telegram_id,u.username,u.first_name,u.last_name,u.role,u.wallet_balance_usd_cents,u.is_blocked,
    (SELECT COUNT(*) FROM servers s WHERE s.owner_user_id=u.id AND s.status!='deleted') AS server_count
    FROM users u ${q?"WHERE u.telegram_id=? OR u.username LIKE ? OR u.first_name LIKE ? OR u.last_name LIKE ?":""}
    ORDER BY (u.wallet_balance_usd_cents>0 OR EXISTS(SELECT 1 FROM servers s WHERE s.owner_user_id=u.id AND s.status!='deleted')) DESC,u.id DESC LIMIT 50`;
  const rows=q?await c.env.DB.prepare(sql).bind(q,`%${q}%`,`%${q}%`,`%${q}%`).all():await c.env.DB.prepare(sql).all();
  return c.json({ok:true,users:rows.results});
});
app.post("/api/admin/users/:id/wallet",async c=>{
  const admin=await requireAdmin(c);if(admin instanceof Response)return admin;
  const id=Number(c.req.param("id"));const b=await c.req.json<{amountUsdCents?:number;description?:string}>().catch(()=>({}));const amount=Number(b.amountUsdCents);
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(amount)||amount===0||Math.abs(amount)>100000000)return c.json({ok:false,error:"invalid_amount"},400);
  const update=await c.env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=? AND wallet_balance_usd_cents+?>=0").bind(amount,id,amount).run();
  if(!update.meta.changes)return c.json({ok:false,error:"user_not_found_or_negative_balance"},409);
  await c.env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,description) SELECT id,?,wallet_balance_usd_cents,?,? FROM users WHERE id=?").bind(amount,amount>=0?"admin_credit":"admin_debit",String(b.description||"تغییر موجودی توسط ادمین").slice(0,300),id).run();
  return c.json({ok:true});
});
app.get("/api/admin/providers",async c=>{const u=await requireAdmin(c);if(u instanceof Response)return u;const rows=await c.env.DB.prepare("SELECT id,name,provider_type,is_active,sales_enabled,priority,created_at FROM providers ORDER BY priority,id").all();return c.json({ok:true,providers:rows.results});});
app.post("/api/admin/providers",async c=>{
  const u=await requireAdmin(c);if(u instanceof Response)return u;
  const b=await c.req.json<{name?:string;token?:string;priority?:number}>().catch(()=>({}));const name=(b.name||"").trim(),token=(b.token||"").trim();
  if(!name||!token||name.length>80||token.length>300)return c.json({ok:false,error:"name_and_token_required"},400);
  const encrypted=await encryptSecret(token,c.env.ENCRYPTION_KEY);
  const r=await c.env.DB.prepare("INSERT INTO providers(name,provider_type,api_token_ciphertext,priority) VALUES(?,'hetzner',?,?)").bind(name,encrypted,Number.isSafeInteger(b.priority)?b.priority:100).run();
  await c.env.DB.prepare("INSERT INTO admin_audit_log(admin_user_id,action,target_type,target_id,details) VALUES(?,'provider_created','provider',?,'Hetzner account added')").bind(Number(u.id),String(r.meta.last_row_id)).run();
  return c.json({ok:true,id:r.meta.last_row_id},201);
});
app.post("/api/admin/providers/:id/sync",async c=>{
  const u=await requireAdmin(c);if(u instanceof Response)return u;const pid=Number(c.req.param("id"));if(!Number.isSafeInteger(pid)||pid<=0)return c.json({ok:false,error:"invalid_provider"},400);
  try{const client=await getProviderClient(c,pid);const servers=await client.listServers();for(const s of servers){
    await c.env.DB.prepare(`INSERT INTO servers(hetzner_server_id,provider_id,provider_type,name,server_type,location,ipv4,ipv6,status,imported,protected_from_automation,last_synced_at,updated_at)
    VALUES(?,?,'hetzner',?,?,?,?,?,?,1,0,unixepoch(),unixepoch())
    ON CONFLICT(provider_id,hetzner_server_id) DO UPDATE SET provider_id=excluded.provider_id,provider_type='hetzner',name=excluded.name,server_type=excluded.server_type,location=excluded.location,ipv4=excluded.ipv4,ipv6=excluded.ipv6,status=excluded.status,last_synced_at=unixepoch(),updated_at=unixepoch()`)
    .bind(String(s.id),pid,s.name,s.server_type?.name||null,s.datacenter?.location?.name||null,s.public_net?.ipv4?.ip||null,s.public_net?.ipv6?.ip||null,s.status).run();
  }return c.json({ok:true,synced:servers.length});}catch(e){return c.json({ok:false,error:e instanceof Error?e.message:"sync_failed"},502);}
});
app.post("/api/telegram/webhook",async c=>{
  const secret=c.req.header("X-Telegram-Bot-Api-Secret-Token");if(!c.env.TELEGRAM_WEBHOOK_SECRET||secret!==c.env.TELEGRAM_WEBHOOK_SECRET)return c.json({ok:false,error:"unauthorized"},401);
  const update=await c.req.json().catch(()=>null);if(!update||typeof update!=="object")return c.json({ok:false,error:"invalid_update"},400);
  return c.json({ok:true});
});
app.notFound(c=>c.json({ok:false,error:"not_found"},404));
app.onError((error,c)=>{console.error("request_failed",error);return c.json({ok:false,error:"internal_error"},500);});
export default {\n  fetch: app.fetch,\n  scheduled: (_controller: ScheduledController, env: Bindings, _ctx: ExecutionContext) => runScheduledJobs(env),\n};