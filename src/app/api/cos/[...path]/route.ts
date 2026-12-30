import { handleCosRequest } from "~/server/cos/handle-request";

// A chat turn can take a while; the same ceiling as the channel webhooks.
export const maxDuration = 300;

export const GET = handleCosRequest;
export const PUT = handleCosRequest;
export const POST = handleCosRequest;
export const DELETE = handleCosRequest;
