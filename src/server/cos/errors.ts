import { ConflictError } from "~/server/errors";

/** A new Company OS agent arrived without its key; Company OS answers by sending a fresh one. */
export class CosNeedsKeyError extends ConflictError {
  readonly code = "needs_key";
  constructor() {
    super("needs key");
  }
}
