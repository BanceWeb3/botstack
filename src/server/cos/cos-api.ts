import "server-only";
import { z } from "zod";
import { env } from "~/env";
import { unseal } from "~/server/cos/seal";

export type CosCaller = {
  cosUrl: string;
  tokenSealed: string;
  bypassSealed: string | null;
};

/** A Company OS answer a tool hands back to the model: never thrown, so the agent can explain what went wrong. */
export type CosResult =
  { ok: true; data: unknown } | { ok: false; status: number; error: string };

const errorBody = z.object({ error: z.unknown() });

/** A readable reason from an error body: Company OS sends a string, Vercel's edge sends { code, message }. */
const readError = (error: unknown, status: number): string => {
  if (typeof error === "string") return error;
  const detail = z
    .object({ message: z.string().optional(), code: z.string().optional() })
    .safeParse(error);
  if (detail.success && (detail.data.message || detail.data.code))
    return `${detail.data.message ?? detail.data.code} (${status})`;
  return `Company OS answered ${status}.`;
};

/** Calls Company OS's agent API as this agent, with its own scoped key. */
export const cosApi = async (
  caller: CosCaller,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
  fetcher: typeof fetch = fetch,
): Promise<CosResult> => {
  const secret = env.COS_RUNTIME_SECRET;
  if (secret === undefined)
    return {
      ok: false,
      status: 503,
      error: "The Company OS link is not configured.",
    };
  const headers: Record<string, string> = {
    authorization: `Bearer ${unseal(secret, caller.tokenSealed)}`,
    accept: "application/json",
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (caller.bypassSealed !== null)
    headers["x-vercel-protection-bypass"] = unseal(secret, caller.bypassSealed);
  try {
    const response = await fetcher(`${caller.cosUrl}/api/v1/agent/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
    const json: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const parsed = errorBody.safeParse(json);
      const error = parsed.success
        ? readError(parsed.data.error, response.status)
        : `Company OS answered ${response.status}.`;
      return { ok: false, status: response.status, error: error.slice(0, 300) };
    }
    return { ok: true, data: json };
  } catch (error) {
    return {
      ok: false,
      status: 502,
      error:
        error instanceof Error && error.name === "TimeoutError"
          ? "Company OS took too long to answer."
          : "Couldn't reach Company OS.",
    };
  }
};

/** Whether `url` is an allowed Company OS origin (https only, unless it's localhost for development). */
export const allowedCosUrl = (url: string): boolean => {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed === null) return false;
  const local =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))
    return false;
  if (parsed.pathname !== "/" || parsed.search || parsed.username) return false;
  const allowed = (env.COS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.some((origin) =>
    origin.startsWith("*.")
      ? parsed.hostname.endsWith(origin.slice(1))
      : parsed.origin === origin.replace(/\/+$/, ""),
  );
};
