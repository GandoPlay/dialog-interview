import { createHash } from "node:crypto";

export function normalizeForHash(content: string): string {
  return content.toLowerCase().normalize("NFC").replace(/\s+/g, " ").trim();
}

export function contentHash(content: string): string {
  return createHash("sha256").update(normalizeForHash(content)).digest("hex");
}
