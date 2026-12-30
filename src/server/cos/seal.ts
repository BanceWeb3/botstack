import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

const keyOf = (secret: string) =>
  createHash("sha256").update(`cos-seal:${secret}`).digest();

/** AES-256-GCM with a key derived from the shared secret: a database leak alone never yields an agent's key. */
export const seal = (secret: string, plain: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64url"))
    .join(".");
};

export const unseal = (secret: string, sealed: string): string => {
  const [iv, tag, body] = sealed.split(".");
  if (!iv || !tag || body === undefined)
    throw new Error("sealed value is malformed");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    keyOf(secret),
    Buffer.from(iv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(body, "base64url")),
    decipher.final(),
  ]).toString("utf8");
};
