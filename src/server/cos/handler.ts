import "server-only";
import { z } from "zod";
import { env } from "~/env";
import type { PrismaClient } from "~/generated/prisma/client";
import type { AgentDeps } from "~/server/agent/agent-deps";
import { disconnectChannel } from "~/server/channels/disconnect-channel";
import { finishSlackConnection } from "~/server/channels/slack/finish-slack-connection";
import { startSlackConnection } from "~/server/channels/slack/start-slack-connection";
import { log } from "~/server/clients/log";
import type { RedisStore } from "~/server/clients/redis";
import { BotstackError } from "~/server/errors";
import {
  channelsOn,
  createMemberLink,
  deleteMemberLink,
  workspaceStatus,
} from "~/server/cos/channels";
import {
  agentBody,
  deleteCosAgent,
  modelBody,
  setWorkspaceModel,
  upsertCosAgent,
} from "~/server/cos/provision";
import {
  chooseModel,
  eossModels,
  languageModelOf,
  ownProviders,
} from "~/server/cos/models";
import { runCosTurn } from "~/server/cos/run-cos-turn";
import { generateText } from "ai";
import { verifyCos } from "~/server/cos/verify";

/** True only for an https address on exactly the workspace's own Company OS origin. */
const sameOrigin = (url: string | undefined, cosUrl: string) =>
  url !== undefined &&
  URL.canParse(url) &&
  new URL(url).origin === new URL(cosUrl).origin;

const storedParts = z.array(
  z.looseObject({ type: z.string().optional(), text: z.string().optional() }),
);
const storedMeta = z.looseObject({
  member: z.object({ id: z.string(), name: z.string() }).optional(),
  failureNote: z.boolean().optional(),
});

export type CosDeps = {
  db: PrismaClient;
  store: Pick<RedisStore, "setIfAbsent">;
  secret: string | undefined;
  agentDeps?: AgentDeps;
  fetcher?: typeof fetch;
  now: () => Date;
};

const json = (status: number, body: unknown) => Response.json(body, { status });
const id = z.string().regex(/^[\w-]{1,64}$/);
const member = z.object({
  id: id,
  name: z.string().min(1).max(200),
  role: z.string().min(1).max(40),
});
const memberOf = (url: URL) => id.parse(url.searchParams.get("member"));

const route = async (
  deps: CosDeps,
  method: string,
  parts: string[],
  url: URL,
  raw: string,
): Promise<Response> => {
  const body: unknown = raw === "" ? {} : JSON.parse(raw);
  const [kind, rawId, sub, subId] = parts;
  if (kind === "agents" && rawId !== undefined) {
    const agentId = id.parse(rawId);
    if (sub === undefined && method === "PUT")
      return json(
        200,
        await upsertCosAgent(deps.db, {
          agentId,
          body: agentBody.parse(body),
          secret: deps.secret ?? "",
        }),
      );
    if (sub === undefined && method === "DELETE")
      return json(200, await deleteCosAgent(deps.db, agentId));
    const agent = await deps.db.cosAgent.findUnique({
      where: { id: agentId },
      select: {
        botId: true,
        bot: { select: { thread: { select: { id: true } } } },
      },
    });
    if (agent === null)
      return json(404, {
        error: "This agent isn't in the runtime yet.",
        code: "needs_key",
      });
    if (sub === "messages" && method === "GET") {
      const threadId = agent.bot.thread?.id;
      const all = url.searchParams.get("all") === "1";
      const rows =
        threadId === undefined
          ? []
          : await deps.db.message.findMany({
              where: {
                threadId,
                ...(all
                  ? { memberId: { not: null } }
                  : { memberId: memberOf(url) }),
              },
              orderBy: { createdAt: "desc" },
              take: 100,
              select: {
                id: true,
                role: true,
                parts: true,
                metadata: true,
                channel: true,
                createdAt: true,
              },
            });
      return json(200, {
        messages: rows.reverse().map((row) => {
          const parts = storedParts.safeParse(row.parts).data ?? [];
          const meta = storedMeta.safeParse(row.metadata ?? {}).data ?? {};
          return {
            id: row.id,
            role: row.role,
            text: parts
              .filter((p) => p.type === "text" && p.text !== undefined)
              .map((p) => p.text)
              .join("\n\n"),
            member: meta.member ?? null,
            failed: meta.failureNote === true,
            channel: row.channel ?? "web",
            at: row.createdAt.toISOString(),
          };
        }),
      });
    }
    if (sub === "chat" && method === "POST") {
      const input = z
        .object({ member, text: z.string().min(1).max(4000) })
        .parse(body);
      const turn = await runCosTurn(
        {
          db: deps.db,
          agentDeps: deps.agentDeps,
          fetcher: deps.fetcher,
          now: deps.now,
        },
        {
          botId: agent.botId,
          member: input.member,
          channel: "web",
          text: input.text,
        },
      );
      return json(200, { reply: turn.text, failed: turn.failed });
    }
  }
  if (kind === "workspaces" && rawId !== undefined) {
    const workspaceId = id.parse(rawId);
    if (sub === "status" && method === "GET")
      return json(
        200,
        await workspaceStatus(deps.db, {
          workspaceId,
          memberId: memberOf(url),
          all: url.searchParams.get("all") === "1",
        }),
      );
    if (sub === "model" && subId === undefined && method === "GET") {
      const ws = await deps.db.cosWorkspace.findUnique({
        where: { id: workspaceId },
      });
      return json(200, {
        source: ws?.modelSource ?? "eoss",
        provider: ws?.modelProvider ?? null,
        model: ws?.model ?? "",
        has_key: Boolean(ws?.modelKeySealed),
        default_model: env.BOTSTACK_DEFAULT_MODEL,
        eoss_models: eossModels,
        providers: Object.entries(ownProviders).map(([key, p]) => ({
          id: key,
          name: p.name,
        })),
      });
    }
    if (sub === "model" && subId === undefined && method === "PUT")
      return json(
        200,
        await setWorkspaceModel(deps.db, {
          workspaceId,
          body: modelBody.parse(body),
          secret: deps.secret ?? "",
        }),
      );
    if (sub === "model" && subId === "test" && method === "POST") {
      const input = z
        .object({ model: z.string().max(120).default("") })
        .parse(body);
      const ws = await deps.db.cosWorkspace.findUnique({
        where: { id: workspaceId },
      });
      if (ws === null)
        return json(409, {
          error: "Save a model first, then test it.",
          code: "no_workspace",
        });
      const choice = chooseModel(ws, { model: input.model });
      const started = Date.now();
      try {
        const result = await generateText({
          model: languageModelOf(choice, ws.modelKeySealed, deps.secret ?? ""),
          prompt: "Reply with exactly: Ready.",
          maxOutputTokens: 200,
          abortSignal: AbortSignal.timeout(30_000),
        });
        return json(200, {
          ok: true,
          model: choice.label,
          reply: result.text.slice(0, 200),
          ms: Date.now() - started,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return json(200, {
          ok: false,
          model: choice.label,
          error: message
            .replace(/(sk|key|Bearer)[-_\w]{6,}/gi, "[hidden]")
            .slice(0, 300),
        });
      }
    }
    if (sub === "links" && subId === undefined && method === "POST") {
      const input = z
        .object({ member, channel: z.enum(["telegram", "slack"]) })
        .parse(body);
      return json(
        200,
        await createMemberLink(deps.db, {
          workspaceId,
          ...input,
          now: deps.now(),
        }),
      );
    }
    if (sub === "links" && subId !== undefined && method === "DELETE")
      return json(
        200,
        await deleteMemberLink(deps.db, {
          workspaceId,
          linkId: id.parse(subId),
          memberId: memberOf(url),
          all: url.searchParams.get("all") === "1",
        }),
      );
    if (sub === "slack" && method === "POST") {
      const input = z
        .object({
          action: z.enum(["start", "finish", "disconnect"]),
          back: z.string().max(500).optional(),
        })
        .parse(body);
      const ws = await deps.db.cosWorkspace.findUnique({
        where: { id: workspaceId },
      });
      if (ws === null)
        return json(409, {
          error: "Create an agent first, then connect Slack.",
          code: "no_workspace",
        });
      const { slack, slackAuthConfigId: authConfigId } = channelsOn();
      if (!slack || authConfigId === undefined)
        return json(409, {
          error: "Slack isn't set up in the runtime yet.",
          code: "slack_off",
        });
      if (input.action === "start") {
        // Composio may only send people back to this workspace's own Company OS.
        const back = sameOrigin(input.back, ws.cosUrl)
          ? (input.back ?? `${ws.cosUrl}/`)
          : `${ws.cosUrl}/`;
        return json(200, {
          redirectUrl: await startSlackConnection({
            ownerId: ws.ownerId,
            authConfigId,
            callbackUrl: back,
          }),
        });
      }
      if (input.action === "finish") {
        await finishSlackConnection(deps.db, {
          ownerId: ws.ownerId,
          authConfigId,
          now: deps.now(),
        });
        return json(200, { ok: true });
      }
      await disconnectChannel(deps.db, {
        ownerId: ws.ownerId,
        channel: "slack",
      });
      return json(200, { ok: true });
    }
  }
  return json(404, { error: "Not found.", code: "not_found" });
};

/** Company OS → Botstack. Every request must carry a fresh, unused Company OS signature. */
export const handleCos = async (
  request: Request,
  deps: CosDeps,
): Promise<Response> => {
  const url = new URL(request.url);
  const parts = url.pathname
    .replace(/^\/api\/cos\/?/, "")
    .split("/")
    .filter(Boolean);
  if (parts.length === 1 && parts[0] === "health" && request.method === "GET")
    return json(200, {
      ok: true,
      cos: deps.secret !== undefined,
      ...channelsOn(),
      telegramUsername: undefined,
    });
  if (deps.secret === undefined)
    return json(503, {
      error: "The Company OS link isn't configured in the runtime.",
      code: "cos_off",
    });
  const raw = await request.text();
  if (raw.length > 64_000)
    return json(413, { error: "Too large.", code: "too_large" });
  const ok = await verifyCos({
    secret: deps.secret,
    method: request.method,
    path: url.pathname + url.search,
    body: raw,
    ts: request.headers.get("x-cos-ts"),
    sig: request.headers.get("x-cos-sig"),
    now: deps.now().getTime(),
    seen: (sig) => deps.store.setIfAbsent(`cos:sig:${sig}`, "1", 120_000),
  });
  if (!ok) return json(401, { error: "Bad signature.", code: "bad_signature" });
  try {
    return await route(deps, request.method, parts, url, raw);
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return json(400, { error: "Invalid request.", code: "bad_request" });
    if (error instanceof BotstackError) {
      const code =
        "code" in error && typeof error.code === "string"
          ? error.code
          : error._tag;
      const status =
        error.trpcCode === "NOT_FOUND"
          ? 404
          : error.trpcCode === "CONFLICT"
            ? 409
            : 502;
      return json(status, { error: error.userMessage, code });
    }
    log.warn("Company OS request failed", {
      errorName: error instanceof Error ? error.name : "NonErrorFailure",
    });
    return json(500, {
      error: "The runtime hit an error.",
      code: "runtime_error",
    });
  }
};
