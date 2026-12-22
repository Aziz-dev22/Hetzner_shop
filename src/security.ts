const enc = new TextEncoder();

export async function encryptSecret(plain: string, keyMaterial: string): Promise<string> {
  if (!keyMaterial || keyMaterial.length < 32) throw new Error("ENCRYPTION_KEY must be at least 32 characters");
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(keyMaterial));
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain));
  return [toB64(iv), toB64(new Uint8Array(cipher))].join(".");
}

export async function decryptSecret(value: string, keyMaterial: string): Promise<string> {
  const [ivText, cipherText] = value.split(".");
  if (!ivText || !cipherText) throw new Error("Invalid encrypted secret");
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(keyMaterial));
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(ivText) }, key, fromB64(cipherText));
  return new TextDecoder().decode(plain);
}
function toB64(data: Uint8Array): string {
  let s = ""; for (const b of data) s += String.fromCharCode(b);
  return btoa(s);
}
function fromB64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}