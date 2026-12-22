const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyTelegramInitData(
  initData: string,
  botToken: string,
  maxAgeSeconds = 86400,
): Promise<{ ok: true; user: Record<string, unknown> } | { ok: false; reason: string }> {
  if (!initData || !botToken) return { ok: false, reason: "missing_data" };

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return { ok: false, reason: "missing_hash" };
  params.delete("hash");

  const authDate = Number(params.get("auth_date") || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate <= 0 || authDate > now + 60 || now - authDate > maxAgeSeconds) {
    return { ok: false, reason: "expired_auth_data" };
  }

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));
  const signingKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const calculated = hex(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(dataCheckString)));

  const a = encoder.encode(calculated);
  const b = encoder.encode(receivedHash.toLowerCase());
  if (a.length !== b.length) return { ok: false, reason: "invalid_signature" };
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i] ^ b[i];
  if (mismatch !== 0) return { ok: false, reason: "invalid_signature" };

  try {
    const rawUser = params.get("user");
    if (!rawUser) return { ok: false, reason: "missing_user" };
    const user = JSON.parse(rawUser) as Record<string, unknown>;
    if (!user.id) return { ok: false, reason: "invalid_user" };
    return { ok: true, user };
  } catch {
    return { ok: false, reason: "invalid_user_json" };
  }
}