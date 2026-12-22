import type { AppEnv } from "./auth";
import { decryptSecret } from "./security";
import { HetznerClient } from "./hetzner";
import { checkOxaStatus, checkNowStatus } from "./payments";

type JobEnv = AppEnv & { TELEGRAM_WEBHOOK_SECRET: string; APP_ENV: string; TELEGRAM_WEBHOOK_PATH: string };
const WARNING_BYTES = 19_500_000_000_000;
const LIMIT_BYTES = 20_000_000_000_000;
const EXPIRY_REMINDER_SECONDS = 48 * 3600;

async function sendTelegram(token:string,chatId:string,text:string):Promise<void>{
  const response=await fetch(`https://api.telegram.org/bot${token}/sendMessage`,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({chat_id:chatId,text,disable_web_page_preview:true})
  });
  if(!response.ok)throw new Error(`Telegram notification failed: ${response.status}`);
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
async function createAdminReview(env:JobEnv,serverId:number,ownerId:number|null,reason:string){
  await env.DB.prepare("INSERT INTO server_actions(server_id,requested_by_user_id,action,status,details) VALUES(?,NULL,'review_delete','pending',?)")
    .bind(serverId,reason).run();
  await notifyOwnerAndAdmins(env,ownerId,reason+"\nسرور خاموش شده و تا تأیید ادمین حذف نخواهد شد.");
}

export async function runScheduledJobs(env:JobEnv):Promise<void>{
  const now=Math.floor(Date.now()/1000);

  // Pull authoritative traffic counters from each Hetzner server.
  const monitored=await env.DB.prepare(`SELECT id,hetzner_server_id,provider_id,owner_user_id,name,traffic_warning_sent
    FROM servers WHERE provider_id IS NOT NULL AND owner_user_id IS NOT NULL
    AND protected_from_automation=0 AND admin_reactivated=0
    AND pending_admin_action IS NULL AND status!='deleted'`).all<Record<string,unknown>>();
  for(const s of monitored.results||[]){
    try{
      const client=await providerClient(env,Number(s.provider_id));
      const live=await client.getServer(Number(s.hetzner_server_id));
      const incoming=Math.max(0,Number(live.ingoing_traffic||0));
      const outgoing=Math.max(0,Number(live.outgoing_traffic||0));
      const total=incoming+outgoing;
      await env.DB.prepare("UPDATE servers SET traffic_in_bytes=?,traffic_out_bytes=?,traffic_used_bytes=?,traffic_limit_bytes=?,last_synced_at=unixepoch(),updated_at=unixepoch() WHERE id=?")
        .bind(incoming,outgoing,total,LIMIT_BYTES,Number(s.id)).run();

      if(total>=LIMIT_BYTES){
        if(live.status!=="off")await client.serverAction(Number(s.hetzner_server_id),"poweroff");
        await env.DB.prepare("UPDATE servers SET status='off',pending_admin_action='quota_limit_review',quota_warning_sent_at=COALESCE(quota_warning_sent_at,unixepoch()),updated_at=unixepoch() WHERE id=?")
          .bind(Number(s.id)).run();
        await createAdminReview(env,Number(s.id),Number(s.owner_user_id),`⛔ سقف قطعی ترافیک سرور «${s.name}» به ۲۰ ترابایت رسیده است.`);
      }else if(total>=WARNING_BYTES&&!s.traffic_warning_sent){
        await env.DB.prepare("UPDATE servers SET traffic_warning_sent=1,quota_warning_sent_at=unixepoch(),updated_at=unixepoch() WHERE id=?").bind(Number(s.id)).run();
        await notifyOwnerAndAdmins(env,Number(s.owner_user_id),`⚠️ هشدار مصرف سرور «${s.name}»: ${(total/1e12).toFixed(2)} ترابایت از سقف ۲۰ ترابایت مصرف شده است. در ۱۹٫۵ ترابایت فقط هشدار ارسال می‌شود؛ با رسیدن به ۲۰ ترابایت سرور خاموش و به ادمین ارجاع می‌شود.`);
      }
    }catch(e){console.error("traffic_sync_failed",s.id,e);}
  }

  // Send a one-time reminder 48 hours before expiry.
  const reminders=await env.DB.prepare(`SELECT id,owner_user_id,name,expires_at FROM servers
    WHERE expires_at>? AND expires_at<=? AND expiry_warning_sent_at IS NULL
    AND owner_user_id IS NOT NULL AND protected_from_automation=0 AND admin_reactivated=0
    AND pending_admin_action IS NULL`).bind(now,now+EXPIRY_REMINDER_SECONDS).all<Record<string,unknown>>();
  for(const s of reminders.results||[]){
    await env.DB.prepare("UPDATE servers SET expiry_warning_sent_at=unixepoch() WHERE id=? AND expiry_warning_sent_at IS NULL").bind(Number(s.id)).run();
    await notifyOwnerAndAdmins(env,Number(s.owner_user_id),`⏳ مهلت سرور «${s.name}» کمتر از ۴۸ ساعت دیگر به پایان می‌رسد. برای جلوگیری از توقف سرویس، تمدید کنید.`);
  }

  // Expiry and quota limit create an admin review request; servers are never auto-deleted.
  const expired=await env.DB.prepare(`SELECT id,hetzner_server_id,provider_id,owner_user_id,name FROM servers
    WHERE expires_at IS NOT NULL AND expires_at<=? AND owner_user_id IS NOT NULL
    AND protected_from_automation=0 AND admin_reactivated=0
    AND pending_admin_action IS NULL AND status!='deleted'`).bind(now).all<Record<string,unknown>>();
  for(const s of expired.results||[]){
    try{
      if(s.provider_id)await (await providerClient(env,Number(s.provider_id))).serverAction(Number(s.hetzner_server_id),"poweroff");
      await env.DB.prepare("UPDATE servers SET status='off',pending_admin_action='expiry_review',expired_powered_off_at=unixepoch(),deletion_requested_at=unixepoch(),updated_at=unixepoch() WHERE id=?")
        .bind(Number(s.id)).run();
      await createAdminReview(env,Number(s.id),Number(s.owner_user_id),`⏰ مهلت سرور «${s.name}» به پایان رسیده است. برای تمدید یا حذف نیاز به بررسی ادمین دارد.`);
    }catch(e){console.error("expiry_action_failed",s.id,e);}
  }

  // Previous primary IPs are retained for 30 minutes before deletion.
  const oldIps=await env.DB.prepare("SELECT id,provider_id,ip_id FROM pending_ip_cleanup WHERE cleanup_at<=? ORDER BY id LIMIT 50").bind(now).all<{id:number;provider_id:number;ip_id:string}>();
  for(const item of oldIps.results||[]){
    try{
      const client=await providerClient(env,item.provider_id);
      await client.deletePrimaryIP(Number(item.ip_id));
      await env.DB.prepare("DELETE FROM pending_ip_cleanup WHERE id=?").bind(item.id).run();
      await env.DB.prepare("UPDATE servers SET previous_ip_id=NULL,previous_ip_address=NULL,previous_ip_cleanup_at=NULL WHERE provider_id=? AND previous_ip_id=?")
        .bind(item.provider_id,item.ip_id).run();
    }catch(e){console.error("old_ip_cleanup_failed",item.id,e);}
  }


  // Poll crypto gateways and atomically approve top-ups only after confirmed settlement.
  const pendingPayments=await env.DB.prepare("SELECT id,provider,provider_payment_id,wallet_topup_id,amount_usd_cents FROM payments WHERE status='pending' AND provider IN ('oxapay','nowpayments') AND wallet_topup_id IS NOT NULL ORDER BY id LIMIT 100").all<Record<string,unknown>>();
  for(const payment of pendingPayments.results||[]){
    try{
      const provider=String(payment.provider),topupId=Number(payment.wallet_topup_id);
      const topup=await env.DB.prepare("SELECT status FROM wallet_topups WHERE id=?").bind(topupId).first<{status:string}>();
      if(!topup||topup.status!=="pending")continue;
      const secretKey=provider==="oxapay"?"gateway_oxapay_api_key":"gateway_nowpayments_api_key";
      const secret=await env.DB.prepare("SELECT value FROM admin_settings WHERE key=?").bind(secretKey).first<{value:string}>();
      if(!secret?.value)continue;
      const apiKey=await decryptSecret(secret.value,env.ENCRYPTION_KEY);
      let status="",amount:number|undefined,orderId:string|undefined;
      if(provider==="oxapay"){
        const result=await checkOxaStatus(apiKey,String(payment.provider_payment_id));status=result.status.toLowerCase();amount=result.amount;orderId=result.orderId;
      }else{
        const result=await checkNowStatus(apiKey,String(payment.provider_payment_id));status=result.status.toLowerCase();amount=result.priceAmount;orderId=result.orderId;
      }
      const expectedOrder="topup-"+topupId;
      if(orderId&&orderId!==expectedOrder){console.error("payment_order_mismatch",payment.id,orderId);continue;}
      if(amount!==undefined&&Number.isFinite(amount)&&Math.abs(amount-Number(payment.amount_usd_cents)/100)>0.03){console.error("payment_amount_mismatch",payment.id,amount);continue;}
      const paid=provider==="nowpayments"?status==="finished":["paid","confirmed","complete","completed"].includes(status);
      const failed=["failed","expired","refunded","cancelled","canceled"].includes(status);
      if(paid){
        await env.DB.prepare("UPDATE payments SET status='confirmed',raw_status=?,updated_at=unixepoch() WHERE id=? AND status='pending'").bind(status,Number(payment.id)).run();
        await env.DB.prepare("UPDATE wallet_topups SET status='approved',admin_note=? WHERE id=? AND status='pending'").bind(provider+" confirmed",topupId).run();
      }else if(failed){
        await env.DB.prepare("UPDATE payments SET status='failed',raw_status=?,updated_at=unixepoch() WHERE id=? AND status='pending'").bind(status,Number(payment.id)).run();
        await env.DB.prepare("UPDATE wallet_topups SET status='failed',admin_note=? WHERE id=? AND status='pending'").bind(provider+" "+status,topupId).run();
      }
    }catch(e){console.error("payment_poll_failed",payment.id,e);}
  }

  // Retry queued Telegram messages.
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