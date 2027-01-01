import "server-only";
import { generateId, validateUIMessages, type UIMessage } from "ai";
import { z } from "zod";
import { env } from "~/env";
import type { PrismaClient } from "~/generated/prisma/client";
import type { ChannelId } from "~/modules/channels/types";
import type { AgentDeps } from "~/server/agent/agent-deps";
import { userMessageOf } from "~/server/agent/_utils/user-message-of";
import {
  messageMetadataSchema,
  type MessageMetadata,
} from "~/server/agent/message-metadata.schema";
import { modelInputMessageLimit } from "~/server/agent/model-input";
import { persistMessages } from "~/server/agent/persist-messages";
import { runBotTurn } from "~/server/agent/run-bot-turn";
import { channelTurnDeadlineMilliseconds } from "~/server/clients/turn-limits";
import { defaultAgentDeps } from "~/server/agent/agent-deps";
import { cosApi } from "~/server/cos/cos-api";
import { chooseModel, languageModelOf } from "~/server/cos/models";
import { cosPrompt } from "~/server/cos/prompt";
import { cosTools } from "~/server/cos/tools";
import { NotFoundError } from "~/server/errors";

export type CosMember = { id: string; name: string; role: string };

const partsSchema = z.array(
  z.object({ type: z.string(), text: z.string().optional() }),
);

/** One member's recent messages with this bot, oldest first: nobody else's conversation reaches the model. */
const loadMemberMessages = async (
  db: PrismaClient,
  threadId: string,
  memberId: string,
): Promise<UIMessage<MessageMetadata>[]> => {
  const newestFirst = await db.message.findMany({
    where: { threadId, memberId },
    orderBy: { createdAt: "desc" },
    take: modelInputMessageLimit,
    select: { id: true, role: true, parts: true, metadata: true },
  });
  if (newestFirst.length === 0) return [];
  return validateUIMessages<UIMessage<MessageMetadata>>({
    messages: newestFirst.reverse().map(({ metadata, ...message }) => ({
      ...message,
      metadata: metadata ?? undefined,
    })),
    metadataSchema: messageMetadataSchema.optional(),
  });
};

const saveNote = async (
  db: PrismaClient,
  input: {
    threadId: string;
    botId: string;
    member: CosMember;
    text: string;
    channel: ChannelId | null;
  },
) => {
  await persistMessages(db, {
    threadId: input.threadId,
    channel: input.channel,
    speakerBotId: input.botId,
    memberId: input.member.id,
    messages: [
      {
        id: generateId(),
        role: "assistant",
        parts: [{ type: "text", text: input.text }],
        metadata: {
          failureNote: true,
          createdAt: new Date().toISOString(),
          member: { id: input.member.id, name: input.member.name },
        },
      },
    ],
  });
};

/**
 * A Company OS agent's turn, from web chat or a channel: saves the member's message, reads a fresh Company OS
 * snapshot (no snapshot, no turn), runs the bot with Company OS tools and returns the reply as saved.
 */
export const runCosTurn = async (
  deps: {
    db: PrismaClient;
    agentDeps?: AgentDeps;
    secret?: string;
    turnDeadlineMilliseconds?: number;
    fetcher?: typeof fetch;
    now?: () => Date;
  },
  input: {
    botId: string;
    member: CosMember;
    channel: ChannelId | "web";
    text: string;
  },
): Promise<{ text: string; failed: boolean }> => {
  const { db } = deps;
  const agent = await db.cosAgent.findUnique({
    where: { botId: input.botId },
    include: { workspace: true, bot: { select: { name: true } } },
  });
  if (agent === null) throw new NotFoundError("agent");
  const channel = input.channel === "web" ? null : input.channel;
  if (agent.status !== "active")
    return {
      text: `${agent.bot.name} is paused. An Admin can resume it in Company OS.`,
      failed: true,
    };

  const thread = await db.thread.upsert({
    where: { botId: input.botId },
    create: { botId: input.botId },
    update: {},
    select: { id: true },
  });
  const memberTag = { id: input.member.id, name: input.member.name };
  await persistMessages(db, {
    threadId: thread.id,
    channel,
    speakerBotId: input.botId,
    memberId: input.member.id,
    messages: [
      {
        id: generateId(),
        role: "user",
        parts: [{ type: "text", text: input.text }],
        metadata: { createdAt: new Date().toISOString(), member: memberTag },
      },
    ],
  });

  const caller = {
    cosUrl: agent.workspace.cosUrl,
    tokenSealed: agent.tokenSealed,
    bypassSealed: agent.workspace.bypassSealed,
  };
  const snapshot = await cosApi(
    caller,
    "GET",
    "snapshot",
    undefined,
    deps.fetcher,
  );
  if (!snapshot.ok) {
    const text = `I couldn't read Company OS just now (${snapshot.error}), so I haven't done anything. Try again in a minute.`;
    await saveNote(db, {
      threadId: thread.id,
      botId: input.botId,
      member: input.member,
      text,
      channel,
    });
    return { text, failed: true };
  }
  const messages = await loadMemberMessages(db, thread.id, input.member.id);
  const instructions = cosPrompt({
    agent: {
      name: agent.bot.name,
      job: agent.job,
      description: agent.description,
      instructions: agent.instructions,
      abilities: agent.abilities,
    },
    workspace: agent.workspace,
    member: input.member,
    channel: input.channel === "web" ? "Company OS chat" : input.channel,
    snapshot: snapshot.data,
    now: deps.now?.() ?? new Date(),
  });
  const tools = cosTools({
    caller,
    abilities: agent.abilities,
    member: input.member,
    fetcher: deps.fetcher,
  });
  // The workspace's chosen model (or the agent's own); tests pass their own deps and keep their fake model.
  const agentDeps =
    deps.agentDeps ??
    (await (async () => {
      const base = await defaultAgentDeps();
      const choice = chooseModel(agent.workspace, agent);
      return {
        ...base,
        model: languageModelOf(
          choice,
          agent.workspace.modelKeySealed,
          deps.secret ?? env.COS_RUNTIME_SECRET ?? "",
        ),
      };
    })());
  const turn = await runBotTurn(
    {
      botId: input.botId,
      messages,
      source: { kind: "chat", threadId: thread.id, channel: input.channel },
      abortSignal: AbortSignal.timeout(
        deps.turnDeadlineMilliseconds ?? channelTurnDeadlineMilliseconds,
      ),
      cos: { instructions, tools, memberId: input.member.id },
    },
    agentDeps,
  ).catch(async (error: unknown) => {
    const text = userMessageOf(error);
    await saveNote(db, {
      threadId: thread.id,
      botId: input.botId,
      member: input.member,
      text,
      channel,
    });
    return { failure: text };
  });
  if ("failure" in turn) return { text: turn.failure, failed: true };
  await turn.finished;
  const failureMessage = await turn.failureMessage;
  const saved = await db.message.findUnique({
    where: { id: turn.runId },
    select: { parts: true, metadata: true },
  });
  if (saved !== null)
    await db.message.update({
      where: { id: turn.runId },
      data: {
        memberId: input.member.id,
        metadata: {
          ...(typeof saved.metadata === "object" && saved.metadata !== null
            ? saved.metadata
            : {}),
          member: memberTag,
        },
      },
    });
  const parts = partsSchema.safeParse(saved?.parts);
  const text = parts.success
    ? parts.data
        .flatMap((part) =>
          part.type === "text" && part.text !== undefined ? [part.text] : [],
        )
        .join("\n\n")
    : "";
  return {
    text: text === "" ? (failureMessage ?? "Done.") : text,
    failed: failureMessage !== null,
  };
};
