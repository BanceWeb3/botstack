import { redis } from "~/server/clients/redis";
import { db } from "~/server/db";
import { env } from "~/server/cos/env";
import { handleCos } from "~/server/cos/handler";

// A chat turn can take a while; the same ceiling as the channel webhooks.
export const maxDuration = 300;

const handle = (request: Request) =>
  handleCos(request, {
    db,
    store: redis,
    secret: env.COS_RUNTIME_SECRET,
    now: () => new Date(),
  });

export const GET = handle;
export const PUT = handle;
export const POST = handle;
export const DELETE = handle;
