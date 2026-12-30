import "server-only";
import type { PrismaClient } from "~/generated/prisma/client";
import { uniqueViolation } from "~/server/bots/_utils/unique-violation";
import { channelLinkDetails } from "~/server/channels/channel-link-details.schema";
import { createLinkCode } from "~/server/channels/create-link-code";
import { ChannelTakenError } from "~/server/channels/errors";
import { env } from "~/env";
import { ConflictError, NotFoundError } from "~/server/errors";

export type CosMemberRef = { id: string; name: string; role: string };

const slackOf = (details: unknown) => {
  const parsed = channelLinkDetails.safeParse(details);
  return parsed.success && parsed.data.channel === "slack" ? parsed.data : null;
};

/** Whether the deployment has Telegram (Photon) and Slack (Composio) set up; read raw so a missing one never throws. */
export const channelsOn = () => ({
  telegram: Boolean(
    env.PHOTON_API_KEY &&
    env.PHOTON_WEBHOOK_SECRET &&
    env.COS_TELEGRAM_BOT_USERNAME,
  ),
  telegramUsername: env.COS_TELEGRAM_BOT_USERNAME,
  slack: Boolean(env.COS_SLACK_AUTH_CONFIG_ID && env.COMPOSIO_WEBHOOK_SECRET),
  slackAuthConfigId: env.COS_SLACK_AUTH_CONFIG_ID,
});

const workspaceOwner = async (db: PrismaClient, workspaceId: string) => {
  const ws = await db.cosWorkspace.findUnique({
    where: { id: workspaceId },
    select: { ownerId: true },
  });
  if (ws === null) throw new NotFoundError("workspace");
  return ws.ownerId;
};

/** What the Channels tab shows: which channels are set up, the Slack workspace and everyone's links. */
export const workspaceStatus = async (
  db: PrismaClient,
  input: { workspaceId: string; memberId: string; all: boolean },
) => {
  const on = channelsOn();
  const ws = await db.cosWorkspace.findUnique({
    where: { id: input.workspaceId },
    select: { ownerId: true },
  });
  const links =
    ws === null
      ? []
      : await db.channelLink.findMany({
          where: { ownerId: ws.ownerId },
          include: { cosMember: true },
          orderBy: { linkedAt: "asc" },
        });
  const workspaceSlack = links
    .map((link) => slackOf(link.details))
    .find((details) => details !== null && details.slackUserId === null);
  const people = links
    .filter((link) => link.cosMember !== null)
    .filter((link) => input.all || link.cosMember?.memberId === input.memberId)
    .map((link) => ({
      id: link.id,
      channel: link.channel,
      member_id: link.cosMember?.memberId ?? null,
      member_name: link.cosMember?.memberName ?? null,
      label: link.channel === "telegram" ? "Linked" : "Linked to Slack",
      pending: false,
      linked_at: link.linkedAt.toISOString(),
    }));
  return {
    on: true,
    telegram: { on: on.telegram, username: on.telegramUsername },
    slack: {
      on: on.slack,
      connected:
        workspaceSlack == null
          ? null
          : {
              botName: workspaceSlack.botName ?? null,
              teamName: workspaceSlack.teamName,
            },
    },
    links: people,
  };
};

/** A one-time code for this member: Telegram gets a t.me link, Slack a code to post as `@bot link <code>`. */
export const createMemberLink = async (
  db: PrismaClient,
  input: {
    workspaceId: string;
    member: CosMemberRef;
    channel: "telegram" | "slack";
    now: Date;
  },
) => {
  const ownerId = await workspaceOwner(db, input.workspaceId);
  const on = channelsOn();
  if (input.channel === "telegram" && !on.telegram)
    throw new ConflictError("Telegram isn't set up in the runtime yet.");
  if (input.channel === "slack" && !on.slack)
    throw new ConflictError("Slack isn't set up in the runtime yet.");
  // Only this member's earlier codes for the channel stop working.
  await db.linkCode.deleteMany({
    where: {
      ownerId,
      channel: input.channel,
      cosMember: { workspaceId: input.workspaceId, memberId: input.member.id },
    },
  });
  const code = await createLinkCode({
    db,
    ownerId,
    channel: input.channel,
    now: input.now,
  });
  await db.cosLinkCode.create({
    data: {
      code,
      workspaceId: input.workspaceId,
      memberId: input.member.id,
      memberName: input.member.name.slice(0, 200),
      role: input.member.role,
    },
  });
  if (input.channel === "telegram")
    return { url: `https://t.me/${on.telegramUsername}?start=${code}` };
  return { code };
};

/** Removes a member's link; only their own unless `all` (an Admin). */
export const deleteMemberLink = async (
  db: PrismaClient,
  input: {
    workspaceId: string;
    linkId: string;
    memberId: string;
    all: boolean;
  },
) => {
  const ownerId = await workspaceOwner(db, input.workspaceId);
  const link = await db.channelLink.findFirst({
    where: { id: input.linkId, ownerId },
    include: { cosMember: true },
  });
  if (link === null || link.cosMember === null) throw new NotFoundError("link");
  if (!input.all && link.cosMember.memberId !== input.memberId)
    throw new NotFoundError("link");
  await db.channelLink.delete({ where: { id: link.id } });
  return { ok: true };
};

/** Records which member a just-claimed Telegram link belongs to. */
export const recordTelegramMember = async (
  db: PrismaClient,
  input: {
    externalId: string;
    member: {
      workspaceId: string;
      memberId: string;
      memberName: string;
      role: string;
    };
  },
) => {
  const link = await db.channelLink.findUnique({
    where: {
      channel_externalId: { channel: "telegram", externalId: input.externalId },
    },
    select: { id: true },
  });
  if (link === null) return;
  const { workspaceId, memberId, memberName, role } = input.member;
  await db.cosMemberLink.upsert({
    where: { linkId: link.id },
    create: { linkId: link.id, workspaceId, memberId, memberName, role },
    update: { workspaceId, memberId, memberName, role },
  });
};

/**
 * A Company OS member's `@bot link <code>` in Slack: gives them a link of their own (the workspace's link keeps
 * waiting, so the next person can link too) and records who they are.
 */
export const claimCosSlackLink = async (
  db: PrismaClient,
  input: {
    ownerId: string;
    linkExternalId: string;
    senderId: string;
    senderExternalId: string;
    member: {
      workspaceId: string;
      memberId: string;
      memberName: string;
      role: string;
    } | null;
  },
): Promise<string> => {
  const { member } = input;
  if (member === null)
    return "That code isn't for anyone in Company OS. Open Company OS, go to Agents → Channels and choose Get my Slack code.";
  try {
    return await db.$transaction(async (tx) => {
      const workspaceLink = await tx.channelLink.findUnique({
        where: {
          channel_externalId: {
            channel: "slack",
            externalId: input.linkExternalId,
          },
        },
      });
      const details = slackOf(workspaceLink?.details);
      if (
        workspaceLink === null ||
        workspaceLink.ownerId !== input.ownerId ||
        details === null
      )
        return "Slack was disconnected meanwhile. Ask an Admin to connect it again in Company OS.";
      const link = await tx.channelLink.upsert({
        where: {
          channel_externalId: {
            channel: "slack",
            externalId: input.senderExternalId,
          },
        },
        create: {
          ownerId: input.ownerId,
          channel: "slack",
          externalId: input.senderExternalId,
          details: {
            ...details,
            slackUserId: input.senderId,
            userName: member.memberName,
          },
        },
        update: {},
      });
      if (link.ownerId !== input.ownerId) throw new ChannelTakenError("slack");
      const { workspaceId, memberId, memberName, role } = member;
      await tx.cosMemberLink.upsert({
        where: { linkId: link.id },
        create: { linkId: link.id, workspaceId, memberId, memberName, role },
        update: { workspaceId, memberId, memberName, role },
      });
      return `Connected to <@${input.senderId}> as ${memberName}. Mention me any time; start with @agent-name to reach a specific agent.`;
    });
  } catch (error) {
    if (error instanceof ChannelTakenError) return error.userMessage;
    if (error instanceof Error && uniqueViolation(error) !== null)
      return new ChannelTakenError("slack").userMessage;
    throw error;
  }
};
