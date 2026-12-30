import "server-only";
import type { PrismaClient } from "~/generated/prisma/client";
import type { InboundMessage } from "~/modules/channels/types";
import type { AgentDeps } from "~/server/agent/agent-deps";
import { userMessageOf } from "~/server/agent/_utils/user-message-of";
import { answerPendingLink } from "~/server/channels/_utils/answer-pending-link";
import { claimLinkCode } from "~/server/channels/_utils/claim-link-code";
import { replyNotConnected } from "~/server/channels/_utils/reply-not-connected";
import { runChannelTurn } from "~/server/channels/_utils/run-channel-turn";
import { saveLinkAddress } from "~/server/channels/_utils/save-link-address";
import { sendReply } from "~/server/channels/_utils/send-reply";
import { resolveOwner } from "~/server/channels/resolve-owner";
import { resolveTargetBot } from "~/server/channels/resolve-target-bot";
import { log } from "~/server/clients/log";
import type { RedisStore } from "~/server/clients/redis";
import { recordTelegramMember } from "~/server/cos/channels";
import { runCosTurn } from "~/server/cos/run-cos-turn";

/**
 * `agentDeps` undefined means the real agent deps; `appUrl` is where a person signs in.
 * `turnDeadlineMilliseconds` defaults to `channelTurnDeadlineMilliseconds`; tests shorten it.
 */
export type HandleInboundDeps = {
  db: PrismaClient;
  store: RedisStore;
  agentDeps?: AgentDeps;
  now: () => Date;
  appUrl: string;
  turnDeadlineMilliseconds?: number;
  /** How a Company OS agent calls Company OS; tests pass a stand-in. */
  fetcher?: typeof fetch;
};

const startCommand = /^\/start\s+(\S+)$/;
// The code alone, as Settings shows it, in case Telegram drops the start payload.
const bareLinkCode = /^[\w-]{16}$/;

/** What to answer a message with; null when it has been answered already or needs no answer. */
const answerOf = async (
  message: InboundMessage,
  deps: HandleInboundDeps,
): Promise<string | null> => {
  if (message.pending !== undefined) {
    return answerPendingLink(message, message.pending, deps);
  }
  const telegramText =
    message.channel === "telegram" ? message.text.trim() : null;
  const claim = async (code: string) => {
    // Read first: claiming spends the code, and with it which Company OS member it was for.
    const cosCode = await deps.db.cosLinkCode.findUnique({ where: { code } });
    const reply = await claimLinkCode(deps.db, {
      code,
      externalId: message.externalId,
      now: deps.now(),
    });
    if (cosCode === null || !reply.startsWith("Connected")) return reply;
    await recordTelegramMember(deps.db, {
      externalId: message.externalId,
      member: cosCode,
    });
    return `Connected as ${cosCode.memberName}. Message me any time; start with @ and an agent's name to reach a specific agent.`;
  };
  const step = (name: string) =>
    log.info("Channel message", { channel: message.channel, step: name });
  const startCode =
    telegramText === null ? undefined : startCommand.exec(telegramText)?.[1];
  if (startCode !== undefined) {
    step("start code");
    return claim(startCode);
  }
  const owner =
    message.ownerId === null
      ? await resolveOwner(deps.db, message)
      : { ownerId: message.ownerId };
  if ("unlinked" in owner) {
    if (telegramText !== null && bareLinkCode.test(telegramText)) {
      step("bare code");
      return claim(telegramText);
    }
    step("not connected");
    await replyNotConnected(deps.store, message, deps.appUrl);
    return null;
  }
  if ("linkId" in owner) {
    // Bookkeeping: a failed save must not replace the person's reply.
    await saveLinkAddress(deps.db, message, owner).catch((error: unknown) =>
      log.warn("Saving channel address failed", {
        channel: message.channel,
        errorTag: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
  const cosWorkspace = await deps.db.cosWorkspace.findUnique({
    where: { ownerId: owner.ownerId },
    select: { id: true },
  });
  if (cosWorkspace !== null) {
    // A Company OS workspace: the sender is one member, and only their own conversation is used.
    const link = await deps.db.channelLink.findUnique({
      where: {
        channel_externalId: {
          channel: message.channel,
          externalId: message.externalId,
        },
      },
      include: { cosMember: true },
    });
    const member = link?.cosMember ?? null;
    if (member === null) {
      step("cos member unknown");
      return "Link yourself first: in Company OS, open Agents, then Channels.";
    }
    const cosTarget = await resolveTargetBot(deps.db, {
      ownerId: owner.ownerId,
      text: message.text,
    });
    if (cosTarget === null) return "This workspace has no agents yet.";
    step("cos turn");
    await message.reply.typing().catch(() => undefined);
    const turn = await runCosTurn(deps, {
      botId: cosTarget.botId,
      member: {
        id: member.memberId,
        name: member.memberName,
        role: member.role,
      },
      channel: message.channel,
      text: cosTarget.text,
    });
    return turn.text;
  }
  const target = await resolveTargetBot(deps.db, {
    ownerId: owner.ownerId,
    text: message.text,
  });
  if (target === null) {
    step("no bot");
    return `Create a bot first at ${deps.appUrl}.`;
  }
  step("turn");
  await message.reply.typing().catch(() => undefined);
  return runChannelTurn(deps, {
    botId: target.botId,
    channel: message.channel,
    text: target.text,
  });
};

/**
 * A verified channel message, after the webhook was acknowledged: links Telegram or Slack, resolves the owner and bot,
 * runs the turn and sends one reply. Every failure ends as a reply, and a failed send is only logged.
 */
export const handleInbound = async (
  message: InboundMessage,
  deps: HandleInboundDeps,
) => {
  const text = await answerOf(message, deps).catch((error: unknown) => {
    log.warn("Channel message failed", {
      channel: message.channel,
      errorTag: error instanceof Error ? error.name : typeof error,
    });
    return userMessageOf(error);
  });
  if (text !== null) await sendReply(message, text);
};
