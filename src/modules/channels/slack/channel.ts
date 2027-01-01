import "server-only";
import { z } from "zod";
import type { PrismaClient } from "~/generated/prisma/client";
import { findSlackLink } from "~/modules/channels/slack/_utils/find-slack-link";
import { sendSlackDirect } from "~/modules/channels/slack/_utils/send-slack-direct";
import { sendSlackReply } from "~/modules/channels/slack/_utils/send-slack-reply";
import { env } from "~/modules/channels/slack/env";
import type { ChannelModule } from "~/modules/channels/types";
import { channelLinkDetails } from "~/server/channels/channel-link-details.schema";
import {
  ChannelNotSetUpError,
  ChannelSendFailedError,
} from "~/server/channels/errors";
import { finishSlackConnection } from "~/server/channels/slack/finish-slack-connection";
import { startSlackConnection } from "~/server/channels/slack/start-slack-connection";

const authConfigId = () => {
  if (!env.COMPOSIO_SLACK_AUTH_CONFIG_ID)
    throw new ChannelNotSetUpError("slack");
  return env.COMPOSIO_SLACK_AUTH_CONFIG_ID;
};

const channelMessageTrigger = "SLACKBOT_CHANNEL_MESSAGE_RECEIVED";

const slackChannelMessage = z.object({
  userId: z.string().min(1),
  metadata: z.object({
    triggerSlug: z.literal(channelMessageTrigger),
    connectedAccount: z.object({ id: z.string().min(1) }),
  }),
  payload: z.object({
    channel: z.string().min(1),
    text: z.string(),
    ts: z.string().min(1),
    thread_ts: z.string().nullish(),
    user: z.string().nullish(),
    bot_id: z.string().nullish(),
  }),
});

export const slackChannel: ChannelModule = {
  id: "slack",
  source: "composio",
  connectHint: "connect Slack in Settings",
  connect: {
    kind: "link",
    createLink: ({ ownerId }) =>
      startSlackConnection({
        ownerId,
        authConfigId: authConfigId(),
      }),
    finishLink: ({ db, ownerId, now }) =>
      finishSlackConnection(db, {
        ownerId,
        now,
        authConfigId: authConfigId(),
      }),
  },
  send: async ({ link, text }) => {
    const details = channelLinkDetails.safeParse(link.details);
    // A link still waiting for its code has no Slack user to message yet.
    if (
      !details.success ||
      details.data.channel !== "slack" ||
      details.data.slackUserId === null
    ) {
      throw new ChannelSendFailedError("slack");
    }
    await sendSlackDirect({
      ownerId: link.ownerId,
      connectedAccountId: details.data.connectedAccountId,
      slackUserId: details.data.slackUserId,
      text,
    });
  },
  parse: async (event, { db }) => {
    const parsed = slackChannelMessage.safeParse(event);
    if (!parsed.success || parsed.data.payload.bot_id) return null;
    const message = parsed.data.payload;
    const ownerId = parsed.data.userId;
    const connectedAccountId = parsed.data.metadata.connectedAccount.id;
    const cos = await db.cosWorkspace.findUnique({
      where: { ownerId },
      select: { id: true },
    });
    const link = await findSlackLink(db, {
      ownerId,
      connectedAccountId,
      // A Company OS workspace's own link (the one holding the trigger) always waits; members get links of their own.
      waitingOnly: cos !== null,
    });
    if (link === null || !message.user) return null;
    const sender = await slackSender(db, {
      cos: cos !== null,
      ownerId,
      link,
      slackUser: message.user,
    });
    if (sender === null) return null;
    const { externalId, waiting } = sender;
    const mention = `<@${link.details.botUserId}>`;
    const mentioned = message.text.includes(mention);
    // A waiting link sees unmentioned posts too, so a link code posted without a mention is spent, not left live.
    if (!mentioned && !waiting) return null;
    const text = message.text.replaceAll(mention, "").trim();
    if (text.length === 0) return null;

    const thread = {
      ownerId,
      connectedAccountId,
      channel: message.channel,
      threadTs: message.thread_ts ?? message.ts,
    };
    return {
      channel: "slack",
      externalId,
      ownerId,
      text,
      ...(waiting && {
        pending: {
          senderId: message.user,
          senderExternalId: `${link.details.teamId}:${message.user}`,
          thread: `${message.channel}:${thread.threadTs}`,
          mentioned,
        },
      }),
      reply: {
        send: (reply) => sendSlackReply({ ...thread, text: reply }),
        // Composio's Slack bot has no typing indicator.
        typing: async () => undefined,
      },
    };
  },
};

/** Which link a Slack message belongs to, and whether it's from someone not linked yet; null when it isn't for this bot. */
const slackSender = async (
  db: PrismaClient,
  input: {
    cos: boolean;
    ownerId: string;
    link: {
      externalId: string;
      details: { teamId: string; slackUserId: string | null };
    };
    slackUser: string;
  },
): Promise<{ externalId: string; waiting: boolean } | null> => {
  const { link } = input;
  if (input.cos) {
    // A Company OS workspace link always waits; each member who claimed a code has a link of their own.
    const own = await db.channelLink.findUnique({
      where: {
        channel_externalId: {
          channel: "slack",
          externalId: `${link.details.teamId}:${input.slackUser}`,
        },
      },
      select: { ownerId: true, externalId: true },
    });
    return own !== null && own.ownerId === input.ownerId
      ? { externalId: own.externalId, waiting: false }
      : { externalId: link.externalId, waiting: true };
  }
  if (link.details.slackUserId === null)
    return { externalId: link.externalId, waiting: true };
  // Every connected person's trigger sees each channel message: answer only the sender's own bot.
  return input.slackUser === link.details.slackUserId
    ? { externalId: link.externalId, waiting: false }
    : null;
};
