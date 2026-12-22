type PriceRecord = {
  location?: string;
  price_monthly?: { gross?: string | number; net?: string | number };
  available?: boolean;
};
type ServerTypeRecord = { name?: string; prices?: PriceRecord[] };

export async function getEurUsdRate(db: D1Database): Promise<number> {
  const cached = await db.prepare("SELECT rate,fetched_at FROM exchange_rates WHERE base_currency='EUR' AND quote_currency='USD' ORDER BY fetched_at DESC LIMIT 1")
    .first<{rate:number;fetched_at:number}>();
  if (cached && Math.floor(Date.now()/1000)-cached.fetched_at < 3600) return cached.rate;

  const response = await fetch("https://api.frankfurter.app/latest?from=EUR&to=USD");
  if (!response.ok) throw new Error("Unable to retrieve live EUR/USD exchange rate");
  const data = await response.json() as { rates?: { USD?: number } };
  const rate = Number(data.rates?.USD);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("Invalid EUR/USD exchange rate response");
  await db.prepare("INSERT INTO exchange_rates(base_currency,quote_currency,rate,source) VALUES('EUR','USD',?,'Frankfurter')").bind(rate).run();
  return rate;
}

export async function calculateMonthlyPriceUsdCents(
  db: D1Database,
  serverType: ServerTypeRecord,
  location: string,
  marginPercent: number,
): Promise<{ amountUsdCents:number; baseEur:number; eurUsd:number }> {
  const price = (serverType.prices || []).find(p => p.location === location);
  if (!price || price.available === false) throw new Error("server_type_unavailable_in_location");
  const baseEur = Number(price.price_monthly?.gross ?? price.price_monthly?.net);
  if (!Number.isFinite(baseEur) || baseEur <= 0) throw new Error("Hetzner monthly price unavailable");
  if (!Number.isFinite(marginPercent) || marginPercent < 0 || marginPercent > 500) throw new Error("Invalid plan margin");
  const eurUsd = await getEurUsdRate(db);
  const amountUsdCents = Math.ceil(baseEur * eurUsd * (1 + marginPercent / 100) * 100);
  return { amountUsdCents, baseEur, eurUsd };
}