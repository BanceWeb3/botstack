import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const windowMilliseconds = 60_000;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** The signature Company OS sends: HMAC-SHA256 over `ts.METHOD.path?query.sha256(body)`. */
export const cosSignature = (
  secret: string,
  ts: string,
  method: string,
  path: string,
  body: string,
) =>
  createHmac("sha256", secret)
    .update(`${ts}.${method}.${path}.${sha(body)}`)
    .digest("hex");

/**
 * Whether a request came from Company OS within the last minute. `seen` records the signature so a captured
 * request can't be replayed; it returns false when that signature was already used.
 */
export const verifyCos = async (input: {
  secret: string;
  method: string;
  path: string;
  body: string;
  ts: string | null;
  sig: string | null;
  now: number;
  seen: (sig: string) => Promise<boolean>;
}): Promise<boolean> => {
  const { ts, sig } = input;
  if (
    ts === null ||
    sig === null ||
    !/^\d{10,16}$/.test(ts) ||
    !/^[0-9a-f]{64}$/.test(sig)
  )
    return false;
  if (Math.abs(input.now - Number(ts)) > windowMilliseconds) return false;
  const want = Buffer.from(
    cosSignature(input.secret, ts, input.method, input.path, input.body),
    "hex",
  );
  const got = Buffer.from(sig, "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
  return input.seen(sig);
};
