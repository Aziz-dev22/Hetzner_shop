export type OxaInvoice = { trackId:string; paymentUrl:string };
export type NowPayment = { paymentId:string; payAddress:string; payAmount:string|number; payCurrency:string };
const JSON_HEADERS={"content-type":"application/json","accept":"application/json"};

async function readJson(response:Response):Promise<any>{
  const data=await response.json().catch(()=>({})) as any;
  if(!response.ok)throw new Error(String(data.message||data.error||response.statusText));
  return data;
}

export async function createOxaInvoice(apiKey:string,amountUsd:number,orderId:string,description:string):Promise<OxaInvoice>{
  const response=await fetch("https://api.oxapay.com/v1/payment/invoice",{
    method:"POST",headers:{...JSON_HEADERS,merchant_api_key:apiKey},
    body:JSON.stringify({amount:amountUsd,currency:"USD",lifetime:60,order_id:orderId,description:description.slice(0,120)})
  });
  const data=await readJson(response);const d=data.data||data;
  if(!d.track_id||!d.payment_url)throw new Error("OxaPay invoice response is missing track_id or payment_url");
  return {trackId:String(d.track_id),paymentUrl:String(d.payment_url)};
}
export async function checkOxaStatus(apiKey:string,trackId:string):Promise<{status:string;amount?:number;orderId?:string}>{
  const response=await fetch("https://api.oxapay.com/v1/payment/"+encodeURIComponent(trackId),{headers:{...JSON_HEADERS,merchant_api_key:apiKey}});
  const data=await readJson(response);const d=data.data||data;
  return {status:String(d.status||""),amount:d.amount===undefined?undefined:Number(d.amount),orderId:d.order_id?String(d.order_id):undefined};
}
export async function createNowPayment(apiKey:string,amountUsd:number,orderId:string,currency:string,description:string):Promise<NowPayment>{
  const payCurrency=currency.trim().toLowerCase();
  if(!/^[a-z0-9]+$/.test(payCurrency))throw new Error("NOWPayments currency must be one alphanumeric currency/network code");
  const response=await fetch("https://api.nowpayments.io/v1/payment",{
    method:"POST",headers:{...JSON_HEADERS,"x-api-key":apiKey},
    body:JSON.stringify({price_amount:amountUsd,price_currency:"usd",pay_currency:payCurrency,order_id:orderId,order_description:description.slice(0,120)})
  });
  const data=await readJson(response);
  if(!data.payment_id||!data.pay_address||data.pay_amount===undefined)throw new Error("NOWPayments response is missing payment details");
  return {paymentId:String(data.payment_id),payAddress:String(data.pay_address),payAmount:data.pay_amount,payCurrency:String(data.pay_currency||payCurrency)};
}
export async function checkNowStatus(apiKey:string,paymentId:string):Promise<{status:string;priceAmount?:number;orderId?:string}>{
  const response=await fetch("https://api.nowpayments.io/v1/payment/"+encodeURIComponent(paymentId),{headers:{"x-api-key":apiKey}});
  const data=await readJson(response);
  return {status:String(data.payment_status||""),priceAmount:Number(data.price_amount),orderId:data.order_id?String(data.order_id):undefined};
}
export async function getLiveUsdtTomanRate(db:D1Database):Promise<number>{
  const cached=await db.prepare("SELECT rate,fetched_at FROM exchange_rates WHERE base_currency='USDT' AND quote_currency='TOMAN' ORDER BY fetched_at DESC LIMIT 1").first<{rate:number;fetched_at:number}>();
  try{
    const response=await fetch("https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=irr");
    if(!response.ok)throw new Error("rate_source_unavailable");
    const data=await response.json() as {tether?:{irr?:number}};
    const irr=Number(data.tether?.irr),toman=irr/10;
    if(!Number.isFinite(toman)||toman<=0)throw new Error("invalid_usdt_rate");
    await db.prepare("INSERT INTO exchange_rates(base_currency,quote_currency,rate,source) VALUES('USDT','TOMAN',?,'CoinGecko Tether/IRR')").bind(toman).run();
    return toman;
  }catch(error){
    if(cached&&Math.floor(Date.now()/1000)-cached.fetched_at<=900)return cached.rate;
    throw error;
  }
}
export async function createZarinpalRequest(merchantId:string,amountToman:number,callbackUrl:string,description:string,sandbox=false):Promise<{authority:string;paymentUrl:string;amountRial:number}>{
  const base=sandbox?"https://sandbox.zarinpal.com/pg/v4/payment":"https://payment.zarinpal.com/pg/v4/payment";
  const amountRial=Math.round(amountToman*10);
  const response=await fetch(base+"/request.json",{method:"POST",headers:JSON_HEADERS,body:JSON.stringify({
    merchant_id:merchantId,amount:amountRial,currency:"IRR",callback_url:callbackUrl,description:description.slice(0,250)
  })});
  const data=await readJson(response);const d=data.data||{};
  if(Number(d.code)!==100||!d.authority)throw new Error(String(data.errors?.[0]?.message||"Zarinpal request failed"));
  const start=sandbox?"https://sandbox.zarinpal.com/pg/StartPay/":"https://www.zarinpal.com/pg/StartPay/";
  return {authority:String(d.authority),paymentUrl:start+String(d.authority),amountRial};
}
export async function verifyZarinpal(merchantId:string,authority:string,amountRial:number,sandbox=false):Promise<{code:number;refId?:string|number}>{
  const base=sandbox?"https://sandbox.zarinpal.com/pg/v4/payment":"https://payment.zarinpal.com/pg/v4/payment";
  const response=await fetch(base+"/verify.json",{method:"POST",headers:JSON_HEADERS,body:JSON.stringify({merchant_id:merchantId,amount:amountRial,authority})});
  const data=await readJson(response);const d=data.data||{};
  return {code:Number(d.code),refId:d.ref_id};
}