import type { AppEnv } from "./auth";
import { decryptSecret } from "./security";
import { HetznerClient } from "./hetzner";

type JobEnv = AppEnv & { TELEGRAM_WEBHOOK_SECRET: string; APP_ENV: string; TELEGRAM_WEBHOOK_PATH: string };
const WARNING_BYTES = 19_500_000_000_000;
const LIMIT_BYTES = 20_000_000_000_000;

async function sendTelegram(token:string,chatId:string,text:string):Promise<void>{
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({chat_id:chatId,text,disable_web_page_preview:true})
  });
}
async function providerClient(env:JobEnv,providerId:number):Promise<HetznerClient>{
  const row=await env.DB.prepare("SELECT api_token_ciphertext FROM providers WHERE id=?").bind(providerId).first<{api_token_ciphertext:string}>();
  if(!row)throw new Error("provider_not_found");
  return new HetznerClient(await decryptSecret(row.api_token_ciphertext,env.ENCRYPTION_KEY));
}
export async function notifyOwnerAndAdmins(env:JobEnv,ownerId:number|null,message:string){
  const ids:string[]=[];
  if(ownerId!==null){
    const owner=await env.DB.prepare("SELECT telegram_id FROM users WHERE id=?").bind(ownerId).first<{telegram_id:string}>();
    if(owner?.telegram_id)ids.push(owner.telegram_id);
  }
  const admins=(env.ADMIN_TELEGRAM_IDS||"").split(",").map(x=>x.trim()).filter(Boolean);
  for(const id of [...new Set([...ids,...admins])]){
    try{await sendTelegram(env.BOT_TOKEN,id,message);}catch(e){console.error("notify_failed",e);}
  }
}
export async function runScheduledJobs(env:JobEnv):Promise<void>{
  const now=Math.floor(Date.now()/1000);
  const expiring=await env.DB.prepare(`SELECT id,hetzner_server_id,provider_id,owner_user_id,name,expires_at,pending_admin_action
    FROM servers WHERE expires_at IS NOT NULL AND expires_at<=? AND status NOT IN ('deleted','off','stopped') AND protected_from_automation=0`).bind(now).all<Record<string,unknown>>();
  for(const s of expiring.results||[]){
    try{
      if(s.provider_id)await (await providerClient(env,Number(s.provider_id))).serverAction(Number(s.hetzner_server_id),"poweroff");
      await env.DB.prepare("UPDATE servers SET status='off',pending_admin_action='renew_or_delete',updated_at=unixepoch() WHERE id=?").bind(Number(s.id)).run();
      await notifyOwnerAndAdmins(env,Number(s.owner_user_id)||null,`⏰ مهلت سرور ${s.name} به پایان رسیده و سرور خاموش شد. برای ادامه سرویس، تمدید لازم است.`);
    }catch(e){console.error("expiry_action_failed",s.id,e);}
  }

  const quota=await env.DB.prepare(`SELECT id,hetzner_server_id,provider_id,owner_user_id,name,traffic_used_bytes,quota_warning_sent_at,pending_admin_action
    FROM servers WHERE traffic_used_bytes>=? AND status NOT IN ('deleted','off','stopped') AND protected_from_automation=0`).bind(WARNING_BYTES).all<Record<string,unknown>>();
  for(const s of quota.results||[]){
    try{
      if(s.provider_id)await (await providerClient(env,Number(s.provider_id))).serverAction(Number(s.hetzner_server_id),"poweroff");
      const atLimit=Number(s.traffic_used_bytes)>=LIMIT_BYTES;
      await env.DB.prepare("UPDATE servers SET status='off',quota_warning_sent_at=COALESCE(quota_warning_sent_at,unixepoch()),pending_admin_action=?,updated_at=unixepoch() WHERE id=?")
        .bind(atLimit?"renew_or_delete":"quota_warning",Number(s.id)).run();
      await notifyOwnerAndAdmins(env,Number(s.owner_user_id)||null,atLimit
        ? `⛔ حجم مجاز سرور ${s.name} به ۲۰ ترابایت رسیده است. سرور خاموش شد؛ درخواست تمدید/حذف برای بررسی ادمین ثبت شد.`
        : `⚠️ مصرف سرور ${s.name} به ۱۹٫۵ ترابایت رسیده است. برای جلوگیری از عبور از سقف ۲۰ ترابایت، سرور خاموش شد.`);
    }catch(e){console.error("quota_action_failed",s.id,e);}
  }

  const pending=await env.DB.prepare("SELECT id,user_id,message FROM notification_outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY id LIMIT 50").bind(now).all<{id:number;user_id:number|null;message:string}>();
  for(const n of pending.results||[]){
    try{
      let chatId:string|null=null;
      if(n.user_id!==null){const u=await env.DB.prepare("SELECT telegram_id FROM users WHERE id=?").bind(n.user_id).first<{telegram_id:string}>();chatId=u?.telegram_id||null;}
      if(chatId)await sendTelegram(env.BOT_TOKEN,chatId,n.message);
      await env.DB.prepare("UPDATE notification_outbox SET status='sent',attempts=attempts+1 WHERE id=?").bind(n.id).run();
    }catch(e){
      await env.DB.prepare("UPDATE notification_outbox SET attempts=attempts+1,next_attempt_at=unixepoch()+300 WHERE id=?").bind(n.id).run();
      console.error("outbox_delivery_failed",n.id,e);
    }
  }
}