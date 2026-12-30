import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const secret = vi.hoisted(() => {
  const value = "s".repeat(48);
  vi.stubEnv("COS_RUNTIME_SECRET", value);
  vi.stubEnv("PHOTON_API_KEY", "photon-test");
  vi.stubEnv("PHOTON_WEBHOOK_SECRET", "photon-hook");
  vi.stubEnv("PHOTON_TELEGRAM_BOT_USERNAME", "eoss_ops_bot");
  return value;
});

import { handleInbound } from "~/server/channels/handle-inbound";
import { createFakeRedis } from "~/server/testing/fake-redis";
import { createAgentTest } from "~/server/testing/agent-test";
import { claimCosSlackLink } from "~/server/cos/channels";
import { handleCos, type CosDeps } from "~/server/cos/handler";
import { unseal } from "~/server/cos/seal";
import { cosTools } from "~/server/cos/tools";
import { cosSignature } from "~/server/cos/verify";

const agentTest = await createAgentTest();
const { db } = agentTest;
const now = new Date("2026-12-30T10:00:00Z");
const ws = "11111111-2222-3333-4444-555555555555";
const agentId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const token = `cos_${"t".repeat(43)}`;
const kofi = { id: "m-kofi", name: "Kofi", role: "admin" };
const lina = { id: "m-lina", name: "Lina", role: "member" };

type Call = {
  method: string;
  url: string;
  auth: string | null;
  bypass: string | null;
  body: unknown;
};
const cosCalls: Call[] = [];
const snapshotState = { fail: false };
const fetcher: typeof fetch = async (
  input: string | URL | Request,
  init?: RequestInit,
) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  cosCalls.push({
    method: init?.method ?? "GET",
    url,
    auth: headers.get("authorization"),
    bypass: headers.get("x-vercel-protection-bypass"),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  });
  if (url.endsWith("/snapshot")) {
    if (snapshotState.fail)
      return Response.json({ error: "Down for maintenance" }, { status: 503 });
    return Response.json({
      domains: [{ id: "ops", name: "Operations" }],
      queue: [],
    });
  }
  if (url.endsWith("/queue"))
    return Response.json({ item: { id: "q-1", title: "Renew insurance" } });
  return Response.json({ ok: true });
};

const redis = createFakeRedis({ now: now.getTime() });
const depsFor = (
  turns: Parameters<typeof agentTest.setup>[0] = [],
): CosDeps & { model: ReturnType<typeof agentTest.setup>["model"] } => {
  const { deps, model } = agentTest.setup(turns);
  return {
    db,
    store: redis.store,
    secret,
    agentDeps: deps,
    fetcher,
    now: () => now,
    model,
  };
};

const counter = { next: 0 };
const signed = (
  method: string,
  path: string,
  body?: unknown,
  options: { ts?: number; sig?: string } = {},
) => {
  const raw = body === undefined ? "" : JSON.stringify(body);
  // A unique query keeps each signature fresh for the replay check.
  const ts = String(options.ts ?? now.getTime() + counter.next++);
  return new Request(`https://runtime.test${path}`, {
    method,
    headers: {
      "x-cos-ts": ts,
      "x-cos-sig": options.sig ?? cosSignature(secret, ts, method, path, raw),
      ...(raw && { "content-type": "application/json" }),
    },
    body: raw || undefined,
  });
};

const agentPayload = (
  over: Record<string, unknown> = {},
  withToken = true,
) => ({
  workspace: {
    id: ws,
    name: "Lumen Protocol",
    founder: "Bance",
    timezone: "Africa/Lagos",
  },
  cos: { url: "https://cos.test", bypass: "bypass-secret" },
  agent: {
    name: "Intake",
    job: "intake",
    description: "Routes requests",
    instructions: "Keep it short.",
    abilities: ["add_to_queue", "route"],
    shape: "rocket",
    palette: "green",
    status: "active",
    is_default: true,
    ...over,
  },
  ...(withToken && { token }),
});

const provision = async (
  deps: CosDeps,
  id = agentId,
  over: Record<string, unknown> = {},
) => {
  const response = await handleCos(
    signed("PUT", `/api/cos/agents/${id}`, agentPayload(over)),
    deps,
  );
  expect(response.status).toBe(200);
};

beforeEach(async () => {
  await agentTest.seed();
  cosCalls.length = 0;
  snapshotState.fail = false;
});
afterAll(async () => {
  await agentTest.close();
});

describe("signed requests", () => {
  it("refuses a bad signature, an old one and a replay", async () => {
    const deps = depsFor();
    const bad = await handleCos(
      signed(
        "GET",
        `/api/cos/workspaces/${ws}/status?member=m-kofi`,
        undefined,
        { sig: "0".repeat(64) },
      ),
      deps,
    );
    expect(bad.status).toBe(401);
    const old = await handleCos(
      signed(
        "GET",
        `/api/cos/workspaces/${ws}/status?member=m-kofi`,
        undefined,
        { ts: now.getTime() - 120_000 },
      ),
      deps,
    );
    expect(old.status).toBe(401);
    const request = signed(
      "GET",
      `/api/cos/workspaces/${ws}/status?member=m-kofi`,
    );
    const again = request.clone();
    expect((await handleCos(request, deps)).status).toBe(200);
    expect((await handleCos(again, deps)).status).toBe(401);
  });

  it("refuses everything when the runtime has no secret", async () => {
    const response = await handleCos(
      signed("GET", `/api/cos/workspaces/${ws}/status?member=x`),
      { ...depsFor(), secret: undefined },
    );
    expect(response.status).toBe(503);
  });
});

describe("provisioning", () => {
  it("creates the workspace owner and a main bot, keeping the key sealed", async () => {
    const deps = depsFor();
    await provision(deps);
    const agent = await db.cosAgent.findUniqueOrThrow({
      where: { id: agentId },
      include: { bot: true, workspace: true },
    });
    expect(agent.bot).toMatchObject({
      name: "Intake",
      isMain: true,
      shape: "rocket",
      palette: "green",
    });
    expect(agent.workspace.ownerId).toBe(`cos_ws_${ws}`);
    expect(agent.tokenSealed).not.toContain(token);
    expect(unseal(secret, agent.tokenSealed)).toBe(token);
    expect(agent.workspace.bypassSealed).not.toContain("bypass-secret");
  });

  it("asks for a key for a new agent, and keeps the old key on an update without one", async () => {
    const deps = depsFor();
    const missing = await handleCos(
      signed("PUT", `/api/cos/agents/${agentId}`, agentPayload({}, false)),
      deps,
    );
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ code: "needs_key" });
    await provision(deps);
    const update = await handleCos(
      signed(
        "PUT",
        `/api/cos/agents/${agentId}`,
        agentPayload({ name: "Router", status: "paused" }, false),
      ),
      deps,
    );
    expect(update.status).toBe(200);
    const agent = await db.cosAgent.findUniqueOrThrow({
      where: { id: agentId },
      include: { bot: true },
    });
    expect(agent.bot.name).toBe("Router");
    expect(agent.status).toBe("paused");
    expect(unseal(secret, agent.tokenSealed)).toBe(token);
  });

  it("moves the main bot when the default changes, and deletes an archived agent's bot", async () => {
    const deps = depsFor();
    await provision(deps);
    const second = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
    await provision(deps, second, {
      name: "Chaser",
      job: "chaser",
      is_default: true,
    });
    const bots = await db.bot.findMany({
      where: { ownerId: `cos_ws_${ws}` },
      orderBy: { name: "asc" },
    });
    expect(bots.map((b) => [b.name, b.isMain])).toEqual([
      ["Chaser", true],
      ["Intake", false],
    ]);
    const removed = await handleCos(
      signed("DELETE", `/api/cos/agents/${second}`),
      deps,
    );
    expect(removed.status).toBe(200);
    expect(await db.cosAgent.count()).toBe(1);
    expect(await db.bot.count({ where: { ownerId: `cos_ws_${ws}` } })).toBe(1);
  });

  it("refuses a Company OS address that isn't https", async () => {
    const body = {
      ...agentPayload(),
      cos: { url: "http://evil.test", bypass: null },
    };
    const response = await handleCos(
      signed("PUT", `/api/cos/agents/${agentId}`, body),
      depsFor(),
    );
    expect(response.status).toBe(409);
  });
});

describe("chat", () => {
  it("reads a fresh snapshot, acts with the agent's own key and tags both messages with the member", async () => {
    const deps = depsFor([
      {
        toolCall: {
          toolName: "cos_add_to_queue",
          input: JSON.stringify({ title: "Renew insurance" }),
        },
      },
      { text: "Added “Renew insurance” to the Founder Queue." },
    ]);
    await provision(deps);
    const response = await handleCos(
      signed("POST", `/api/cos/agents/${agentId}/chat`, {
        member: kofi,
        text: "Insurance renewal is due",
      }),
      deps,
    );
    expect(await response.json()).toMatchObject({
      reply: "Added “Renew insurance” to the Founder Queue.",
      failed: false,
    });
    expect(cosCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://cos.test/api/v1/agent/snapshot",
      "POST https://cos.test/api/v1/agent/queue",
    ]);
    expect(
      cosCalls.every(
        (c) => c.auth === `Bearer ${token}` && c.bypass === "bypass-secret",
      ),
    ).toBe(true);
    expect(cosCalls[1]?.body).toMatchObject({
      title: "Renew insurance",
      sender: "Kofi",
      source: "agent",
    });
    const messages = await db.message.findMany({
      where: { thread: { bot: { cosAgent: { id: agentId } } } },
    });
    expect(messages).toHaveLength(2);
    expect(messages.every((m) => m.memberId === "m-kofi")).toBe(true);
    const prompt = JSON.stringify(deps.model.doStreamCalls[0]?.prompt);
    expect(prompt).toContain("Operations");
    expect(prompt).toContain("Kofi");
  });

  it("keeps each member's conversation private, unless an Admin asks for all", async () => {
    const deps = depsFor([{ text: "Hi Kofi." }, { text: "Hi Lina." }]);
    await provision(deps);
    await handleCos(
      signed("POST", `/api/cos/agents/${agentId}/chat`, {
        member: kofi,
        text: "Kofi's secret salary question",
      }),
      deps,
    );
    await handleCos(
      signed("POST", `/api/cos/agents/${agentId}/chat`, {
        member: lina,
        text: "What is overdue?",
      }),
      deps,
    );
    // Lina's turn never saw Kofi's message.
    expect(JSON.stringify(deps.model.doStreamCalls[1]?.prompt)).not.toContain(
      "salary",
    );
    const own = await (
      await handleCos(
        signed("GET", `/api/cos/agents/${agentId}/messages?member=m-lina`),
        deps,
      )
    ).json();
    expect(own.messages.map((m: { text: string }) => m.text)).toEqual([
      "What is overdue?",
      "Hi Lina.",
    ]);
    const all = await (
      await handleCos(
        signed(
          "GET",
          `/api/cos/agents/${agentId}/messages?member=m-kofi&all=1`,
        ),
        deps,
      )
    ).json();
    expect(all.messages).toHaveLength(4);
    expect(all.messages[0]).toMatchObject({
      role: "user",
      member: { id: "m-kofi", name: "Kofi" },
      channel: "web",
    });
  });

  it("does nothing when Company OS can't be read", async () => {
    snapshotState.fail = true;
    const deps = depsFor([{ text: "should not run" }]);
    await provision(deps);
    const body = await (
      await handleCos(
        signed("POST", `/api/cos/agents/${agentId}/chat`, {
          member: kofi,
          text: "Route this",
        }),
        deps,
      )
    ).json();
    expect(body.failed).toBe(true);
    expect(body.reply).toContain("couldn't read Company OS");
    expect(deps.model.doStreamCalls).toHaveLength(0);
  });

  it("answers that a paused agent is paused", async () => {
    const deps = depsFor([{ text: "should not run" }]);
    await provision(deps, agentId, { status: "paused" });
    const body = await (
      await handleCos(
        signed("POST", `/api/cos/agents/${agentId}/chat`, {
          member: kofi,
          text: "Hello",
        }),
        deps,
      )
    ).json();
    expect(body.reply).toContain("paused");
    expect(deps.model.doStreamCalls).toHaveLength(0);
  });
});

describe("abilities", () => {
  it("only offers the write tools the agent may use", () => {
    const caller = {
      cosUrl: "https://cos.test",
      tokenSealed: "x",
      bypassSealed: null,
    };
    const readOnly = Object.keys(
      cosTools({ caller, abilities: [], member: kofi }),
    );
    expect(readOnly.sort()).toEqual([
      "cos_find_items",
      "cos_get_item",
      "cos_list_queue",
      "cos_log_note",
      "cos_snapshot",
    ]);
    const full = Object.keys(
      cosTools({
        caller,
        abilities: [
          "add_to_queue",
          "route",
          "draft",
          "escalate",
          "create_items",
          "update_items",
          "import_meetings",
        ],
        member: kofi,
      }),
    );
    expect(full).toContain("cos_route");
    expect(full).toContain("cos_import_meeting");
    expect(full).toHaveLength(12);
  });
});

describe("channels", () => {
  const telegram = (externalId: string, text: string, sent: string[]) => ({
    channel: "telegram" as const,
    externalId,
    ownerId: null,
    text,
    reply: {
      send: async (t: string) => void sent.push(t),
      typing: async () => undefined,
    },
  });

  it("links a member's Telegram with their one-time code and answers them as that member", async () => {
    const deps = depsFor([{ text: "Two items are overdue." }]);
    await provision(deps);
    const link = await (
      await handleCos(
        signed("POST", `/api/cos/workspaces/${ws}/links`, {
          member: lina,
          channel: "telegram",
        }),
        deps,
      )
    ).json();
    expect(link.url).toMatch(
      /^https:\/\/t\.me\/eoss_ops_bot\?start=[\w-]{16}$/,
    );
    const code = new URL(link.url).searchParams.get("start");
    const sent: string[] = [];
    const inbound = {
      db,
      store: redis.store,
      agentDeps: deps.agentDeps,
      fetcher,
      now: () => now,
      appUrl: "https://runtime.test",
    };
    await handleInbound(telegram("tg-lina", `/start ${code}`, sent), inbound);
    expect(sent[0]).toContain("Connected as Lina");
    await handleInbound(telegram("tg-lina", "What's overdue?", sent), inbound);
    expect(sent[1]).toBe("Two items are overdue.");
    const messages = await db.message.findMany({
      where: { channel: "telegram" },
    });
    expect(messages.every((m) => m.memberId === "m-lina")).toBe(true);

    const status = await (
      await handleCos(
        signed("GET", `/api/cos/workspaces/${ws}/status?member=m-kofi`),
        deps,
      )
    ).json();
    expect(status.links).toHaveLength(0);
    const adminView = await (
      await handleCos(
        signed("GET", `/api/cos/workspaces/${ws}/status?member=m-kofi&all=1`),
        deps,
      )
    ).json();
    expect(adminView).toMatchObject({
      telegram: { on: true, username: "eoss_ops_bot" },
    });
    expect(adminView.links).toEqual([
      expect.objectContaining({
        channel: "telegram",
        member_id: "m-lina",
        member_name: "Lina",
      }),
    ]);

    const linkId = adminView.links[0].id;
    const notMine = await handleCos(
      signed(
        "DELETE",
        `/api/cos/workspaces/${ws}/links/${linkId}?member=m-kofi`,
      ),
      deps,
    );
    expect(notMine.status).toBe(404);
    const mine = await handleCos(
      signed(
        "DELETE",
        `/api/cos/workspaces/${ws}/links/${linkId}?member=m-lina`,
      ),
      deps,
    );
    expect(mine.status).toBe(200);
    expect(await db.channelLink.count()).toBe(0);
  });

  it("gives each Slack member a link of their own and leaves the workspace link waiting", async () => {
    const deps = depsFor();
    await provision(deps);
    const ownerId = `cos_ws_${ws}`;
    const details = {
      channel: "slack",
      connectedAccountId: "ca-1",
      triggerId: "tr-1",
      teamId: "T1",
      slackUserId: null,
      botUserId: "B1",
      botName: "eoss",
      teamName: "Lumen",
    };
    await db.channelLink.create({
      data: {
        ownerId,
        channel: "slack",
        externalId: "T1:pending:ca-1",
        details,
      },
    });
    const member = {
      workspaceId: ws,
      memberId: "m-lina",
      memberName: "Lina",
      role: "member",
    };
    const claim = {
      ownerId,
      linkExternalId: "T1:pending:ca-1",
      senderId: "U9",
      senderExternalId: "T1:U9",
    };
    expect(await claimCosSlackLink(db, { ...claim, member })).toContain(
      "as Lina",
    );
    expect(await claimCosSlackLink(db, { ...claim, member: null })).toContain(
      "isn't for anyone",
    );
    const links = await db.channelLink.findMany({
      include: { cosMember: true },
      orderBy: { externalId: "asc" },
    });
    expect(
      links.map((l) => [l.externalId, l.cosMember?.memberId ?? null]),
    ).toEqual([
      ["T1:U9", "m-lina"],
      ["T1:pending:ca-1", null],
    ]);
  });
});
