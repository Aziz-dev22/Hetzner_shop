import type { AppEnv } from "./auth";

type BotEnv = AppEnv & { PUBLIC_BASE_URL?: string; MINI_APP_URL?: string };
async function telegramCall(token:string,method:string,body:unknown){
  const response=await fetch(`https://api.telegram.org/bot${token}/${method}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const data=await response.json().catch(()=>({})) as {ok?:boolean;description?:string};
  if(!response.ok||!data.ok)throw new Error(data.description||"Telegram API error");
}
async function send(token:string,chatId:string|number,text:string,replyMarkup?:unknown){
  await telegramCall(token,"sendMessage",{chat_id:chatId,text,reply_markup:replyMarkup,disable_web_page_preview:true});
}
function mainKeyboard(url:string,customButtons:Array<{label:string;url:string}> = [],english=false){
  const rows:any[]=[[{text:english?"🛍 Open shop and account":"🛍 ورود به فروشگاه و پنل",web_app:{url}}],[{text:english?"🖥 My servers":"🖥 سرورهای من",callback_data:"my_servers"},{text:english?"💰 Wallet":"💰 کیف پول",callback_data:"my_wallet"}]];
  for(let i=0;i<customButtons.length;i+=2)rows.push(customButtons.slice(i,i+2).map(b=>({text:b.label,url:b.url})));
  return {inline_keyboard:rows};
}
export async function processTelegramUpdate(env:BotEnv,update:Record<string,any>):Promise<void>{
  const message=update.message||update.edited_message;
  const callback=update.callback_query;
  const from=message?.from||callback?.from;
  const chatId=message?.chat?.id||callback?.message?.chat?.id;
  if(!from?.id||!chatId)return;
  const telegramId=String(from.id);
  const adminIds=new Set((env.ADMIN_TELEGRAM_IDS||"").split(",").map(x=>x.trim()).filter(Boolean));
  const role=adminIds.has(telegramId)?"admin":"customer";
  await env.DB.prepare(`INSERT INTO users(telegram_id,username,first_name,last_name,role,language_code,updated_at)
    VALUES(?,?,?,?,?,?,unixepoch()) ON CONFLICT(telegram_id) DO UPDATE SET
    username=excluded.username,first_name=excluded.first_name,last_name=excluded.last_name,
    role=excluded.role,language_code=CASE WHEN users.language_locked=0 THEN excluded.language_code ELSE users.language_code END,updated_at=unixepoch()`)
    .bind(telegramId,typeof from.username==="string"?from.username:null,String(from.first_name||""),String(from.last_name||""),role,String(from.language_code||"fa").toLowerCase().startsWith("en")?"en":"fa").run();
  const user=await env.DB.prepare("SELECT id,role,wallet_balance_usd_cents,is_blocked,language_code FROM users WHERE telegram_id=?").bind(telegramId).first<{id:number;role:string;wallet_balance_usd_cents:number;is_blocked:number;language_code:string}>();
  if(!user||user.is_blocked)return;
  const english=user.role!=="admin"&&user.language_code==="en";
  if(callback){
    const data=String(callback.data||"");
    await telegramCall(env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
    if(data==="my_wallet"){
      await send(env.BOT_TOKEN,chatId,english?`Wallet balance: ${(user.wallet_balance_usd_cents/100).toFixed(2)}`:`موجودی کیف پول شما: ${(user.wallet_balance_usd_cents/100).toFixed(2)}`);
      return;
    }
    if(data==="my_servers"){
      const rows=await env.DB.prepare("SELECT name,ipv4,status,expires_at FROM servers WHERE owner_user_id=? AND status!='deleted' ORDER BY id DESC LIMIT 20").bind(user.id).all<{name:string;ipv4:string|null;status:string;expires_at:number|null}>();
      const lines=(rows.results||[]).map(s=>`• ${s.name} | ${s.ipv4||"IP در حال تخصیص"} | ${s.status}`).join("\n");
      await send(env.BOT_TOKEN,chatId,lines||(english?"No servers are assigned to your account yet.":"هنوز سروری به حساب شما اختصاص داده نشده است."));
      return;
    }
    return;
  }
  const text=String(message?.text||"").trim();
  const command=text.split(/\s+/)[0].split("@")[0].toLowerCase();
  const appUrl=env.MINI_APP_URL||env.PUBLIC_BASE_URL||"";
  let customButtons:Array<{label:string;url:string}>=[];
  try{const setting=await env.DB.prepare("SELECT value FROM admin_settings WHERE key='shop_custom_buttons'").first<{value:string}>();const parsed=JSON.parse(setting?.value||"[]");if(Array.isArray(parsed))customButtons=parsed.filter(x=>x&&typeof x.label==="string"&&typeof x.url==="string").slice(0,12);}catch{}
  if(command==="/start"||command==="/menu"){
    if(!appUrl){await send(env.BOT_TOKEN,chatId,english?"Welcome. The Mini App URL has not been configured yet.":"خوش آمدید. آدرس Mini App هنوز توسط مدیر تنظیم نشده است.");return;}
    await send(env.BOT_TOKEN,chatId,english?"Welcome to Baluch Market. Open the shop and manage your services below.":"به فروشگاه و پنل مدیریت خوش آمدید. برای ادامه دکمه زیر را بزنید.",mainKeyboard(appUrl,customButtons,english));
  }else if(command==="/wallet"){
    await send(env.BOT_TOKEN,chatId,english?`Wallet balance: ${(user.wallet_balance_usd_cents/100).toFixed(2)}`:`موجودی کیف پول شما: ${(user.wallet_balance_usd_cents/100).toFixed(2)}`);
  }else if(command==="/servers"){
    const rows=await env.DB.prepare("SELECT name,ipv4,status,expires_at FROM servers WHERE owner_user_id=? AND status!='deleted' ORDER BY id DESC LIMIT 20").bind(user.id).all<{name:string;ipv4:string|null;status:string;expires_at:number|null}>();
    const lines=(rows.results||[]).map(s=>`• ${s.name} | ${s.ipv4||"IP در حال تخصیص"} | ${s.status}`).join("\n");
    await send(env.BOT_TOKEN,chatId,lines||(english?"No servers are assigned to your account yet.":"هنوز سروری به حساب شما اختصاص داده نشده است."));
  }else if(command==="/admin"&&user.role==="admin"){
    await send(env.BOT_TOKEN,chatId,english?"Admin tools are available in the Mini App.":"منوی مدیریت در Mini App در دسترس است.",appUrl?mainKeyboard(appUrl,customButtons,english):undefined);
  }else if(command==="/help"){
    await send(env.BOT_TOKEN,chatId,english?"Commands:\n/start or /menu — Open the shop\n/servers — My servers\n/wallet — Wallet balance\n/help — Help":"دستورها:\n/start یا /menu — ورود به فروشگاه\n/servers — سرورهای من\n/wallet — موجودی کیف پول\n/help — راهنما");
  }else if(text){
    await send(env.BOT_TOKEN,chatId,english?"Use /start to open the shop and account panel.":"برای استفاده از امکانات فروشگاه و مدیریت، /start را بزنید.");
  }
}