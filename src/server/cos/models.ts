import "server-only";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createGateway, type LanguageModel } from "ai";
import { env } from "~/env";
import { unseal } from "~/server/cos/seal";

/**
 * Models a workspace may run on Eoss Labs' AI Gateway. Only these: a workspace can't run up Eoss's bill on a
 * premium model. All of them call tools, which every Company OS agent needs.
 */
export const eossModels = [
  {
    id: "nvidia/nemotron-3.5-lightning-free",
    name: "NVIDIA Nemotron 3.5 Lightning",
    tier: "free",
  },
  {
    id: "google/gemini-2.5-flash-lite",
    name: "Gemini 2.5 Flash Lite",
    tier: "low",
  },
  { id: "openai/gpt-5-nano", name: "GPT-5 nano", tier: "low" },
  { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5", tier: "low" },
  { id: "zai/glm-4.7-flash", name: "GLM 4.7 Flash", tier: "low" },
  { id: "openai/gpt-5-mini", name: "GPT-5 mini", tier: "standard" },
  { id: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash", tier: "standard" },
] as const;

/** Providers a workspace can bring its own key for. Fixed addresses only: a workspace never points the runtime at a host of its choosing. */
export const ownProviders = {
  openai: { name: "OpenAI", baseURL: "https://api.openai.com/v1" },
  anthropic: { name: "Anthropic", baseURL: "https://api.anthropic.com/v1" },
  google: {
    name: "Google Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  openrouter: { name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1" },
  groq: { name: "Groq", baseURL: "https://api.groq.com/openai/v1" },
  deepseek: { name: "DeepSeek", baseURL: "https://api.deepseek.com/v1" },
} as const;
export type OwnProvider = keyof typeof ownProviders;
export const isOwnProvider = (p: string | null | undefined): p is OwnProvider =>
  typeof p === "string" && Object.hasOwn(ownProviders, p);

export const modelIdPattern = /^[\w.:/@-]{1,120}$/;
const isEossModel = (id: string) => eossModels.some((m) => m.id === id);

export type ModelChoice = {
  source: "eoss" | "own";
  provider: OwnProvider | null;
  model: string;
  label: string;
};

/** What a turn runs on: the agent's model, else the workspace's, else the runtime default. Never throws on a bad stored value. */
export const chooseModel = (
  workspace: {
    modelSource: string;
    modelProvider: string | null;
    model: string;
    modelKeySealed: string | null;
  },
  agent: { model: string },
): ModelChoice => {
  const wanted = agent.model || workspace.model;
  if (
    workspace.modelSource === "own" &&
    isOwnProvider(workspace.modelProvider) &&
    workspace.modelKeySealed &&
    modelIdPattern.test(wanted)
  )
    return {
      source: "own",
      provider: workspace.modelProvider,
      model: wanted,
      label: `${ownProviders[workspace.modelProvider].name} · ${wanted}`,
    };
  const model = isEossModel(wanted)
    ? wanted
    : isEossModel(agent.model)
      ? agent.model
      : isEossModel(workspace.model)
        ? workspace.model
        : (env.BOTSTACK_DEFAULT_MODEL ?? eossModels[0].id);
  return { source: "eoss", provider: null, model, label: model };
};

/** The AI SDK model for a choice; an own key is unsealed only here, for the one call. */
export const languageModelOf = (
  choice: ModelChoice,
  sealedKey: string | null,
  secret: string,
): LanguageModel => {
  if (choice.source === "own" && choice.provider !== null && sealedKey) {
    const p = ownProviders[choice.provider];
    return createOpenAICompatible({
      name: choice.provider,
      baseURL: p.baseURL,
      apiKey: unseal(secret, sealedKey),
    }).chatModel(choice.model);
  }
  const gateway = createGateway(
    env.AI_GATEWAY_API_KEY ? { apiKey: env.AI_GATEWAY_API_KEY } : {},
  );
  return gateway(choice.model);
};
