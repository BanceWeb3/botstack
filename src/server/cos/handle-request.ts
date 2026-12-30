import "server-only";
import { env } from "~/env";
import { redis } from "~/server/clients/redis";
import { handleCos } from "~/server/cos/handler";
import { db } from "~/server/db";

/** Answers one signed request from Company OS with the live database and Redis. */
export const handleCosRequest = (request: Request) =>
  handleCos(request, {
    db,
    store: redis,
    secret: env.COS_RUNTIME_SECRET,
    now: () => new Date(),
  });
