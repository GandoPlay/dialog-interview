import { z } from "zod";
import type { ListCursor } from "../feedback/repository";

const CursorPayload = z.object({ createdAt: z.iso.datetime(), id: z.uuid() });

export function encodeCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify({ createdAt: cursor.createdAt.toISOString(), id: cursor.id })).toString("base64url");
}

export function decodeCursor(value: string): ListCursor | undefined {
  try {
    const payload = CursorPayload.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    return { createdAt: new Date(payload.createdAt), id: payload.id };
  } catch {
    return undefined;
  }
}
