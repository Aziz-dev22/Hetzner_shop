import type { AppEnv } from "./auth";
import { decryptSecret } from "./security";
import { HetznerClient } from "./hetzner";
import { checkOxaStatus, checkNowStatus } from "./payments";

type JobEnv = AppEnv & { TELEGRAM_WEBHOOK_SECRET: string; APP_ENV: string; TELEGRAM_WEBHOOK_PATH: string; RESEND_API_KEY?: string; EMAIL_FROM?: string };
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
    const owner=await env.DB.prepare("SELECT telegram_id,email FROM users WHERE id=?").bind(ownerId).first<{telegram_id:string;email:string|null}>();
    if(owner?.telegram_id&&!owner.telegram_id.startsWith("email:"))ids.push(owner.telegram_id);
    if(owner?.email&&env.RESEND_API_KEY&&env.EMAIL_FROM){
      try{await fetch("https://api.resend.com/emails",{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+env.RESEND_API_KEY},body:JSON.stringify({from:env.EMAIL_FROM,to:[owner.email],subject:"اطلاع‌رسانی Baluch Market",html:"<div style='font-family:Arial;direction:rtl'><p>"+String(message).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/\\n/g,"<br>")+"</p></div>"})});}
      catch(e){console.error("email_notification_failed",e);}
    }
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


export async function completeServerOrder(env:JobEnv,orderId:number):Promise<void>{
  const order=await env.DB.prepare(`SELECT o.*,p.provider_id,p.server_type,p.location,p.margin_percent,p.include_ipv6 AS plan_ipv6
    FROM orders o JOIN plans p ON p.id=o.server_plan_id WHERE o.id=?`).bind(orderId).first<Record<string,unknown>>();
  if(!order||order.status==="completed"&&order.server_id)return;
  const claim=await env.DB.prepare("UPDATE orders SET status='provisioning',updated_at=unixepoch() WHERE id=? AND (status='paid' OR (status='provisioning_failed' AND updated_at<unixepoch()-300) OR (status='provisioning' AND updated_at<unixepoch()-300))").bind(orderId).run();
  if(!claim.meta.changes)return;
  const providerId=Number(order.provider_id);
  const client=await providerClient(env,providerId);
  let server:any=null;
  const existing=await client.listServers() as Array<any>;
  server=existing.find(item=>String(item.labels?.baluch_order_id||"")===String(orderId))||null;
  if(!server){
    server=await client.createServer({
      name:String(order.server_name||"baluch-server"),
      server_type:String(order.server_type),
      image:String(order.server_image||"ubuntu-24.04"),
      location:String(order.location),
      include_ipv6:Number(order.server_include_ipv6||0)===1&&Number(order.plan_ipv6||0)===1,
      order_id:orderId
    });
  }
  const owner=await env.DB.prepare("SELECT role FROM users WHERE id=?").bind(Number(order.user_id)).first<{role:string}>();
  const expires=Math.floor(Date.now()/1000)+Number(order.term_days||30)*86400;
  await env.DB.prepare(`INSERT INTO servers(hetzner_server_id,provider_id,provider_type,owner_user_id,plan_id,name,server_type,location,ipv4,ipv6,status,expires_at,traffic_limit_bytes,monthly_price_usd_cents,margin_percent,protected_from_automation,last_synced_at)
    VALUES(?,?,'hetzner',?,?,?,?,?,?,?,?,?,20000000000000,?,?,?,unixepoch())
    ON CONFLICT(provider_id,hetzner_server_id) DO UPDATE SET owner_user_id=excluded.owner_user_id,plan_id=excluded.plan_id,expires_at=excluded.expires_at,monthly_price_usd_cents=excluded.monthly_price_usd_cents,updated_at=unixepoch()`)
    .bind(String(server.id),providerId,Number(order.user_id),Number(order.server_plan_id),String(server.name),String(order.server_type),String(order.location),server.public_net?.ipv4?.ip||null,server.public_net?.ipv6?.ip||null,server.status,expires,Number(order.server_monthly_price_usd_cents),Number(order.server_margin_percent),owner?.role==="admin"?1:0).run();
  const local=await env.DB.prepare("SELECT id FROM servers WHERE provider_id=? AND hetzner_server_id=?").bind(providerId,String(server.id)).first<{id:number}>();
  await env.DB.prepare("UPDATE orders SET status='completed',server_id=?,updated_at=unixepoch() WHERE id=?").bind(local?.id||null,orderId).run();
  await notifyOwnerAndAdmins(env,Number(order.user_id),"سرور شما ساخته شد: "+String(server.name)+" · "+String(server.public_net?.ipv4?.ip||"IP در حال تخصیص"));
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

  const retryServerOrders=await env.DB.prepare("SELECT id,user_id FROM orders WHERE server_plan_id IS NOT NULL AND (status='paid' OR (status='provisioning_failed' AND updated_at<unixepoch()-300) OR (status='provisioning' AND updated_at<unixepoch()-300)) ORDER BY id LIMIT 20").all<{id:number;user_id:number}>();
  for(const order of retryServerOrders.results||[]){
    try{await completeServerOrder(env,Number(order.id));}
    catch(e){await env.DB.prepare("UPDATE orders SET status='provisioning_failed',updated_at=unixepoch() WHERE id=?").bind(Number(order.id)).run();console.error("server_order_retry_failed",order.id,e);}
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


  // Poll crypto gateways and settle wallet top-ups or product orders.
  const pendingPayments=await env.DB.prepare("SELECT id,provider,provider_payment_id,wallet_topup_id,order_id,amount_usd_cents,expires_at FROM payments WHERE status='pending' AND provider IN ('oxapay','nowpayments') ORDER BY id LIMIT 100").all<Record<string,unknown>>();
  for(const payment of pendingPayments.results||[]){
    try{
      const provider=String(payment.provider),topupId=payment.wallet_topup_id===null?null:Number(payment.wallet_topup_id),orderId=payment.order_id===null?null:Number(payment.order_id);
      const secretKey=provider==="oxapay"?"gateway_oxapay_api_key":"gateway_nowpayments_api_key";
      const secret=await env.DB.prepare("SELECT value FROM admin_settings WHERE key=?").bind(secretKey).first<{value:string}>();
      if(!secret?.value)continue;
      const apiKey=await decryptSecret(secret.value,env.ENCRYPTION_KEY);
      let status="",amount:number|undefined,externalOrderId:string|undefined;
      if(provider==="oxapay"){
        const result=await checkOxaStatus(apiKey,String(payment.provider_payment_id));status=result.status.toLowerCase();amount=result.amount;externalOrderId=result.orderId;
      }else{
        const result=await checkNowStatus(apiKey,String(payment.provider_payment_id));status=result.status.toLowerCase();amount=result.priceAmount;externalOrderId=result.orderId;
      }
      const expectedOrder=topupId!==null?"topup-"+topupId:"order-"+orderId;
      if(externalOrderId&&externalOrderId!==expectedOrder){console.error("payment_order_mismatch",payment.id,externalOrderId);continue;}
      if(amount!==undefined&&Number.isFinite(amount)&&Math.abs(amount-Number(payment.amount_usd_cents)/100)>0.03){console.error("payment_amount_mismatch",payment.id,amount);continue;}
      const paid=provider==="nowpayments"?status==="finished":["paid","confirmed","complete","completed"].includes(status);
      const expired=payment.expires_at!==null&&Number(payment.expires_at)<=now;
      const failed=["failed","expired","refunded","cancelled","canceled"].includes(status)||expired;
      if(paid){
        const claimed=await env.DB.prepare("UPDATE payments SET status='confirmed',raw_status=?,updated_at=unixepoch() WHERE id=? AND status='pending'").bind(status,Number(payment.id)).run();
        if(!claimed.meta.changes)continue;
        if(topupId!==null){
          await env.DB.prepare("UPDATE wallet_topups SET status='approved',admin_note=? WHERE id=? AND status='pending'").bind(provider+" confirmed",topupId).run();
        }else if(orderId!==null){
          const order=await env.DB.prepare("SELECT o.*,p.delivery_method,p.title FROM orders o LEFT JOIN products p ON p.id=o.product_id WHERE o.id=?").bind(orderId).first<Record<string,unknown>>();
          if(!order||order.status!=="pending_payment")continue;
          if(order.server_plan_id!==null){
            await env.DB.prepare("UPDATE orders SET status='paid',updated_at=unixepoch() WHERE id=?").bind(orderId).run();
            try{await completeServerOrder(env,orderId);}catch(e){await env.DB.prepare("UPDATE orders SET status='provisioning_failed',updated_at=unixepoch() WHERE id=?").bind(orderId).run();await notifyOwnerAndAdmins(env,Number(order.user_id),"پرداخت تأیید شد اما ساخت سرور با خطا روبه‌رو شد؛ درخواست برای بررسی ادمین ثبت شد.");console.error("server_order_fulfillment_failed",orderId,e);}
          }else if(order.product_id!==null&&order.delivery_method==="automatic"){
            await env.DB.prepare("UPDATE inventory_items SET status='delivered',delivered_at=unixepoch() WHERE order_id=? AND status='reserved'").bind(orderId).run();
            await env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=CASE WHEN (SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available')=0 THEN 0 ELSE 1 END,updated_at=unixepoch() WHERE id=?").bind(Number(order.product_id),Number(order.product_id),Number(order.product_id)).run();
            await env.DB.prepare("UPDATE orders SET status='delivered',delivered_at=unixepoch(),updated_at=unixepoch() WHERE id=?").bind(orderId).run();
            await notifyOwnerAndAdmins(env,Number(order.user_id),"پرداخت سفارش شماره "+orderId+" تأیید و تحویل خودکار انجام شد.");
          }else{
            await env.DB.prepare("UPDATE orders SET status='paid',updated_at=unixepoch() WHERE id=?").bind(orderId).run();
            await notifyOwnerAndAdmins(env,Number(order.user_id),"پرداخت سفارش شماره "+orderId+" تأیید شد و در انتظار تحویل ادمین است.");
          }
        }
      }else if(failed){
        const claimed=await env.DB.prepare("UPDATE payments SET status='failed',raw_status=?,updated_at=unixepoch() WHERE id=? AND status='pending'").bind(status||"timeout",Number(payment.id)).run();
        if(!claimed.meta.changes)continue;
        if(topupId!==null){
          await env.DB.prepare("UPDATE wallet_topups SET status='failed',admin_note=? WHERE id=? AND status='pending'").bind(provider+" "+(status||"timeout"),topupId).run();
        }else if(orderId!==null){
          const order=await env.DB.prepare("SELECT * FROM orders WHERE id=? AND status='pending_payment'").bind(orderId).first<Record<string,unknown>>();
          if(order){
            await env.DB.prepare("UPDATE orders SET status='failed',updated_at=unixepoch() WHERE id=?").bind(orderId).run();
            if(order.product_id!==null){
              const product=await env.DB.prepare("SELECT delivery_method FROM products WHERE id=?").bind(Number(order.product_id)).first<{delivery_method:string}>();
              if(product?.delivery_method==="automatic"){
                await env.DB.prepare("UPDATE inventory_items SET status='available',order_id=NULL,delivered_at=NULL WHERE order_id=? AND status='reserved'").bind(orderId).run();
                await env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=1,updated_at=unixepoch() WHERE id=?").bind(Number(order.product_id),Number(order.product_id)).run();
              }else await env.DB.prepare("UPDATE products SET stock=CASE WHEN stock<0 THEN stock ELSE stock+? END,is_active=1,updated_at=unixepoch() WHERE id=?").bind(Number(order.quantity||1),Number(order.product_id)).run();
            }
            const walletRefund=Number(order.wallet_amount_usd_cents||0);
            if(walletRefund>0){
              await env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(walletRefund,Number(order.user_id)).run();
              await env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'checkout_refund',?,'Refund after payment failure' FROM users WHERE id=?").bind(walletRefund,"order-"+orderId,Number(order.user_id)).run();
            }
            const redemptions=await env.DB.prepare("SELECT coupon_id FROM coupon_redemptions WHERE order_id=?").bind(orderId).all<{coupon_id:number}>();
            for(const redemption of redemptions.results||[])await env.DB.prepare("UPDATE coupons SET used_count=CASE WHEN used_count>0 THEN used_count-1 ELSE 0 END WHERE id=?").bind(redemption.coupon_id).run();
            await env.DB.prepare("DELETE FROM coupon_redemptions WHERE order_id=?").bind(orderId).run();
            await notifyOwnerAndAdmins(env,Number(order.user_id),`پرداخت سفارش شماره ${orderId} ناموفق یا منقضی شد؛ مبلغ کیف پول به حساب شما برگشت.`);
          }
        }
      }
    }catch(e){console.error("payment_poll_failed",payment.id,e);}
  }


  // Expire unpaid Zarinpal checkouts; bank callbacks are verified separately.
  const expiredBank=await env.DB.prepare("SELECT * FROM payments WHERE provider='zarinpal' AND status='pending' AND expires_at IS NOT NULL AND expires_at<=? LIMIT 100").bind(now).all<Record<string,unknown>>();
  for(const payment of expiredBank.results||[]){
    const claimed=await env.DB.prepare("UPDATE payments SET status='failed',raw_status='timeout',updated_at=unixepoch() WHERE id=? AND status='pending'").bind(Number(payment.id)).run();
    if(!claimed.meta.changes)continue;
    if(payment.wallet_topup_id!==null){
      await env.DB.prepare("UPDATE wallet_topups SET status='failed',admin_note='Zarinpal invoice expired' WHERE id=? AND status='pending'").bind(Number(payment.wallet_topup_id)).run();
    }else if(payment.order_id!==null){
      const order=await env.DB.prepare("SELECT * FROM orders WHERE id=? AND status='pending_payment'").bind(Number(payment.order_id)).first<Record<string,unknown>>();
      if(!order)continue;
      await env.DB.prepare("UPDATE orders SET status='failed',updated_at=unixepoch() WHERE id=?").bind(Number(order.id)).run();
      if(order.product_id!==null){
        const product=await env.DB.prepare("SELECT delivery_method FROM products WHERE id=?").bind(Number(order.product_id)).first<{delivery_method:string}>();
        if(product?.delivery_method==="automatic"){
          await env.DB.prepare("UPDATE inventory_items SET status='available',order_id=NULL WHERE order_id=? AND status='reserved'").bind(Number(order.id)).run();
          await env.DB.prepare("UPDATE products SET stock=(SELECT COUNT(*) FROM inventory_items WHERE product_id=? AND status='available'),is_active=1 WHERE id=?").bind(Number(order.product_id),Number(order.product_id)).run();
        }else await env.DB.prepare("UPDATE products SET stock=CASE WHEN stock<0 THEN stock ELSE stock+? END,is_active=1 WHERE id=?").bind(Number(order.quantity||1),Number(order.product_id)).run();
      }
      const refund=Number(order.wallet_amount_usd_cents||0);
      if(refund>0){
        await env.DB.prepare("UPDATE users SET wallet_balance_usd_cents=wallet_balance_usd_cents+?,updated_at=unixepoch() WHERE id=?").bind(refund,Number(order.user_id)).run();
        await env.DB.prepare("INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description) SELECT id,?,wallet_balance_usd_cents,'checkout_refund',?,'Zarinpal checkout expired' FROM users WHERE id=?").bind(refund,"order-"+order.id,Number(order.user_id)).run();
      }
      const redemptions=await env.DB.prepare("SELECT coupon_id FROM coupon_redemptions WHERE order_id=?").bind(Number(order.id)).all<{coupon_id:number}>();
      for(const redemption of redemptions.results||[])await env.DB.prepare("UPDATE coupons SET used_count=CASE WHEN used_count>0 THEN used_count-1 ELSE 0 END WHERE id=?").bind(redemption.coupon_id).run();
      await env.DB.prepare("DELETE FROM coupon_redemptions WHERE order_id=?").bind(Number(order.id)).run();
    }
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