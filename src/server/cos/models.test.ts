import { describe, expect, it } from "vitest";
import { chooseModel } from "~/server/cos/models";

const ws = (over: Partial<Parameters<typeof chooseModel>[0]> = {}) => ({
  modelSource: "eoss",
  modelProvider: null,
  model: "",
  modelKeySealed: null,
  ...over,
});

describe("chooseModel", () => {
  it("uses the runtime default when nothing is chosen", () => {
    const c = chooseModel(ws(), { model: "" });
    expect(c.source).toBe("eoss");
    expect(c.model).toMatch(/\//);
  });
  it("uses the workspace's Eoss model, and the agent's over it", () => {
    expect(
      chooseModel(ws({ model: "anthropic/claude-haiku-5.5" }), { model: "" })
        .model,
    ).toBe("anthropic/claude-haiku-5.5");
    expect(
      chooseModel(ws({ model: "anthropic/claude-haiku-5.5" }), {
        model: "openai/gpt-5-nano",
      }).model,
    ).toBe("openai/gpt-5-nano");
  });
  it("never runs a model outside the Eoss allowlist on Eoss's gateway", () => {
    const c = chooseModel(ws({ model: "openai/gpt-6-astra" }), {
      model: "anthropic/claude-opus-5.5",
    });
    expect(c.model).not.toBe("openai/gpt-6-astra");
    expect(c.model).not.toBe("anthropic/claude-opus-5.5");
  });
  it("runs the workspace's own provider only with a key", () => {
    const own = {
      modelSource: "own",
      modelProvider: "openrouter",
      model: "meta-llama/llama-3.3-70b-instruct:free",
    };
    expect(
      chooseModel(ws({ ...own, modelKeySealed: "x.y.z" }), { model: "" }),
    ).toMatchObject({
      source: "own",
      provider: "openrouter",
      model: "meta-llama/llama-3.3-70b-instruct:free",
    });
    expect(chooseModel(ws(own), { model: "" }).source).toBe("eoss");
    expect(
      chooseModel(ws({ ...own, modelProvider: "evil", modelKeySealed: "x" }), {
        model: "",
      }).source,
    ).toBe("eoss");
  });
});
