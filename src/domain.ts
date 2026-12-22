export function usd(cents: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}
export function parseTelegramId(value: unknown): string {
  const id = String(value ?? "").trim();
  if (!/^\d{3,20}$/.test(id)) throw new Error("Invalid Telegram user ID");
  return id;
}
export function assertPositiveInteger(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive integer`);
  return n;
}
export function safeJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}