import "server-only";
import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

/** The Company OS link: off until COS_RUNTIME_SECRET (the same value Company OS signs with) is set. */
export const env = createEnv({
  server: {
    COS_RUNTIME_SECRET: z
      .string()
      .min(32, {
        error: "COS_RUNTIME_SECRET must be at least 32 characters, the same value as in Company OS",
      })
      .optional(),
    /** Company OS origins agents may call, comma separated; a workspace's URL must start with one of them. */
    COS_ALLOWED_ORIGINS: z.string().optional(),
  },
  runtimeEnv: {
    COS_RUNTIME_SECRET: process.env.COS_RUNTIME_SECRET,
    COS_ALLOWED_ORIGINS: process.env.COS_ALLOWED_ORIGINS,
  },
  skipValidation: Boolean(process.env.SKIP_ENV_VALIDATION),
  emptyStringAsUndefined: true,
});
