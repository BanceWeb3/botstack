import "server-only";
import { z } from "zod";
import type { PrismaClient } from "~/generated/prisma/client";
import { BotPalette, BotShape } from "~/generated/prisma/enums";
import { isNameKeyViolation } from "~/server/bots/_utils/is-name-key-violation";
import { toNameKey } from "~/server/bots/_utils/name-key";
import { allowedCosUrl } from "~/server/cos/cos-api";
import { seal } from "~/server/cos/seal";
import { isOwnProvider, modelIdPattern } from "~/server/cos/models";
import { CosNeedsKeyError } from "~/server/cos/errors";
import { ConflictError } from "~/server/errors";

export const agentBody = z.object({
  workspace: z.object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(200),
    founder: z.string().max(200).default(""),
    timezone: z.string().max(64).default("UTC"),
  }),
  cos: z.object({
    url: z.string().max(300),
    bypass: z.string().max(200).nullish(),
  }),
  agent: z.object({
    name: z.string().min(1).max(40),
    job: z.string().max(40),
    description: z.string().max(500).nullish(),
    instructions: z.string().max(8000).nullish(),
    abilities: z.array(z.string().max(40)).max(20),
    domains: z.array(z.string().max(64)).max(100).optional(),
    shape: z.enum(BotShape),
    palette: z.enum(BotPalette),
    status: z.enum(["active", "paused", "archived"]),
    is_default: z.boolean(),
    model: z.string().max(120).default(""),
  }),
  token: z.string().startsWith("cos_").max(200).optional(),
});

const ownerIdOf = (workspaceId: string) => `cos_ws_${workspaceId}`;

/**
 * Creates or updates the bot that runs a Company OS agent, and the workspace's service owner on first use.
 * A new agent needs its key in the same call; an existing one keeps its sealed key unless a new one comes.
 */
export const upsertCosAgent = async (
  db: PrismaClient,
  input: { agentId: string; body: z.infer<typeof agentBody>; secret: string },
) => {
  const { body, agentId, secret } = input;
  const cosUrl = body.cos.url.replace(/\/+$/, "");
  if (!allowedCosUrl(`${cosUrl}/`))
    throw new ConflictError("That Company OS address isn't allowed.");
  const ownerId = ownerIdOf(body.workspace.id);
  const nameKey = toNameKey(body.agent.name);
  try {
    return await db.$transaction(async (tx) => {
      await tx.user.upsert({
        where: { id: ownerId },
        create: {
          id: ownerId,
          name: body.workspace.name,
          email: `${ownerId}@cos.runtime.invalid`,
          emailVerified: true,
        },
        update: { name: body.workspace.name },
      });
      const workspaceData = {
        name: body.workspace.name,
        founder: body.workspace.founder,
        timezone: body.workspace.timezone,
        cosUrl,
        bypassSealed: body.cos.bypass ? seal(secret, body.cos.bypass) : null,
      };
      await tx.cosWorkspace.upsert({
        where: { id: body.workspace.id },
        create: { id: body.workspace.id, ownerId, ...workspaceData },
        update: workspaceData,
      });
      const existing = await tx.cosAgent.findUnique({ where: { id: agentId } });
      if (existing !== null && existing.workspaceId !== body.workspace.id)
        throw new ConflictError("That agent belongs to another workspace.");
      if (existing === null && body.token === undefined)
        throw new CosNeedsKeyError();
      const isMain = body.agent.is_default && body.agent.status !== "archived";
      // At most one main bot per owner (a partial unique index): clear the old one first.
      if (isMain)
        await tx.bot.updateMany({
          where: {
            ownerId,
            isMain: true,
            ...(existing && { id: { not: existing.botId } }),
          },
          data: { isMain: false },
        });
      const botData = {
        name: body.agent.name,
        nameKey,
        palette: body.agent.palette,
        shape: body.agent.shape,
        isMain,
      };
      const agentData = {
        job: body.agent.job,
        description: body.agent.description ?? "",
        instructions: body.agent.instructions ?? "",
        abilities: body.agent.abilities,
        domains: body.agent.domains ?? [],
        status: body.agent.status,
        model: modelIdPattern.test(body.agent.model) ? body.agent.model : "",
        ...(body.token !== undefined && {
          tokenSealed: seal(secret, body.token),
        }),
      };
      if (existing === null) {
        const bot = await tx.bot.create({ data: { ownerId, ...botData } });
        await tx.cosAgent.create({
          data: {
            id: agentId,
            workspaceId: body.workspace.id,
            botId: bot.id,
            tokenSealed: seal(secret, body.token ?? ""),
            ...agentData,
          },
        });
        return { ok: true, bot_id: bot.id };
      }
      await tx.bot.update({ where: { id: existing.botId }, data: botData });
      await tx.cosAgent.update({ where: { id: agentId }, data: agentData });
      return { ok: true, bot_id: existing.botId };
    });
  } catch (error) {
    if (error instanceof Error && isNameKeyViolation(error))
      throw new ConflictError(
        "Another agent in this workspace already has that name.",
      );
    throw error;
  }
};

/** Removes an archived agent's bot, its conversation and its sealed key. */
export const deleteCosAgent = async (db: PrismaClient, agentId: string) => {
  const agent = await db.cosAgent.findUnique({
    where: { id: agentId },
    select: { botId: true },
  });
  if (agent !== null) await db.bot.delete({ where: { id: agent.botId } });
  return { ok: true };
};

export const modelBody = z.object({
  workspace: agentBody.shape.workspace,
  cos: agentBody.shape.cos,
  model: z.object({
    source: z.enum(["eoss", "own"]),
    provider: z.string().max(40).nullish(),
    model: z.string().max(120),
    // A new key replaces the sealed one; an omitted key keeps it; clear_key removes it.
    key: z.string().min(8).max(400).optional(),
    clear_key: z.boolean().optional(),
  }),
});

/** Sets the model a workspace's agents run on. A workspace without agents yet gets its runtime record here. */
export const setWorkspaceModel = async (
  db: PrismaClient,
  input: {
    workspaceId: string;
    body: z.infer<typeof modelBody>;
    secret: string;
  },
) => {
  const { body, secret } = input;
  if (body.workspace.id !== input.workspaceId)
    throw new ConflictError("That workspace doesn't match.");
  const m = body.model;
  if (m.model !== "" && !modelIdPattern.test(m.model))
    throw new ConflictError("That model name isn't valid.");
  if (m.source === "own" && !isOwnProvider(m.provider))
    throw new ConflictError("Pick a provider for your own key.");
  const cosUrl = body.cos.url.replace(/\/+$/, "");
  if (!allowedCosUrl(`${cosUrl}/`))
    throw new ConflictError("That Company OS address isn't allowed.");
  const ownerId = ownerIdOf(body.workspace.id);
  return db.$transaction(async (tx) => {
    await tx.user.upsert({
      where: { id: ownerId },
      create: {
        id: ownerId,
        name: body.workspace.name,
        email: `${ownerId}@cos.runtime.invalid`,
        emailVerified: true,
      },
      update: { name: body.workspace.name },
    });
    const existing = await tx.cosWorkspace.findUnique({
      where: { id: body.workspace.id },
      select: { modelKeySealed: true, modelProvider: true },
    });
    // A key belongs to its provider: switching provider without a new key drops the old one.
    const keepKey =
      !m.clear_key && existing?.modelProvider === (m.provider ?? null)
        ? (existing?.modelKeySealed ?? null)
        : null;
    const modelKeySealed =
      m.source === "own"
        ? m.key !== undefined
          ? seal(secret, m.key.trim())
          : keepKey
        : m.clear_key
          ? null
          : (existing?.modelKeySealed ?? null);
    if (m.source === "own" && modelKeySealed === null)
      throw new ConflictError("Add your API key to use your own provider.");
    const data = {
      name: body.workspace.name,
      founder: body.workspace.founder,
      timezone: body.workspace.timezone,
      cosUrl,
      modelSource: m.source,
      modelProvider:
        m.source === "own"
          ? (m.provider ?? null)
          : (existing?.modelProvider ?? null),
      model: m.model,
      modelKeySealed,
    };
    await tx.cosWorkspace.upsert({
      where: { id: body.workspace.id },
      create: { id: body.workspace.id, ownerId, ...data },
      update: data,
    });
    return { ok: true, has_key: modelKeySealed !== null };
  });
};
