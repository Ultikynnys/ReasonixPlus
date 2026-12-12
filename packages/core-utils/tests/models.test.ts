import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_MODELS,
  GEMINI_MODELS,
  GPT56_MODELS,
  hideInternalSuffix,
  KNOWN_MODELS,
  MIMO_MODELS,
  MODEL_DISPLAY_NAMES,
  OPENAI_MODELS,
  OPENCODE_MODELS,
  SUPPORTED_OFFICIAL_MODELS,
  ZAI_MODELS,
  modelAcceptsAudioVideo,
  modelAcceptsImages,
  modelDisplayLabel,
  modelDisplayName,
  modelOwnerProvider,
  modelProviderTag,
  modelWireName,
  parseModelRef,
  providerStaticModelClaims,
  qualifyModelRef,
  stripProviderQualifier,
} from "../src/models.js";
import { type ProviderID, requireProviderSpec } from "../src/provider-registry.js";

/** Newest Antigravity wire ids; the predicate, catalog and picker must agree on them. */
const NEWEST_ANTIGRAVITY_MODELS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen-sonar",
  "gemini-4-argon",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
] as const;

describe("current OpenAI models", () => {
  it("routes recent text models to OpenAI", () => {
    for (const model of [
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6-cyber",
      "gpt-5.6-cyber",
      "gpt-5.5",
      "gpt-5.5-pro",
      "gpt-5.4",
      "gpt-5.4-pro",
      "gpt-5.4-mini",
      "gpt-5.2",
      "gpt-5.2-pro",
    ]) {
      expect(OPENAI_MODELS).toContain(model);
      expect(modelOwnerProvider(model)).toBe("openai");
    }
  });
});

describe("modelAcceptsImages", () => {
  it("accepts OpenAI models including GPT-6 family and GPT-5.6 family", () => {
    expect(modelAcceptsImages("gpt-6-astra")).toBe(true);
    expect(modelAcceptsImages("gpt-6-sol")).toBe(true);
    expect(modelAcceptsImages("gpt-6-luna")).toBe(true);
    expect(modelAcceptsImages("gpt-6.1-terra")).toBe(true);
    expect(modelAcceptsImages("gpt-5.6-sol")).toBe(true);
    expect(modelAcceptsImages("gpt-5.6-terra")).toBe(true);
    expect(modelAcceptsImages("gpt-5.6-luna")).toBe(true);
  });

  it("accepts Ollama-hosted DeepSeek V4.1 Flash copies regardless of the runtime probe", () => {
    expect(modelAcceptsImages("ollama/deepseek-v4.1-flash")).toBe(true);
    expect(modelAcceptsImages("ollama/deepseek-v4.1-flash:cloud")).toBe(true);
    expect(modelAcceptsImages("ollama/deepseek-v4.1-flash:q4_K_M")).toBe(true);
    // Probe-set membership still applies to non-DeepSeek ids.
    expect(modelAcceptsImages("ollama/llava", new Set(["ollama/llava"]))).toBe(true);
    // The static override never marks a text-only model vision.
    expect(modelAcceptsImages("ollama/deepseek-v4-pro")).toBe(false);
    expect(modelAcceptsImages("ollama/llama3.1:latest")).toBe(false);
  });

  it("accepts DeepSeek, Z.AI, and OpenCode vision models", () => {
    expect(modelAcceptsImages("deepseek-flash")).toBe(true);
    expect(modelAcceptsImages("deepseek-v4-flash")).toBe(true);
    expect(modelAcceptsImages("deepseek-v4-flash-vision-exp")).toBe(true);
    expect(modelAcceptsImages("glm-5.3-flash")).toBe(true);
    expect(modelAcceptsImages("glm-4.6v")).toBe(true);
    expect(modelAcceptsImages("glm-5.3")).toBe(false);
    expect(modelAcceptsImages("mimo-v2.5-free")).toBe(true);
    expect(modelAcceptsImages("muse-spark-1.3-contributor-free")).toBe(true);
    expect(modelAcceptsImages("big-pickle")).toBe(false);
  });

  it("carries DeepSeek's vision to an alias or variant of the same build", () => {
    // A gateway resells the multimodal Flash build under suffixed ids; naming the
    // family instead of each id is what keeps the next alias from losing images.
    expect(modelAcceptsImages("deepseek-v4.1-flash-1017")).toBe(true);
    expect(modelAcceptsImages("deepseek-v4.1-flash-ultraspeed")).toBe(true);
    expect(modelAcceptsImages("experiential/deepseek-v4.1-flash-1017")).toBe(true);
    expect(modelAcceptsImages("ollama/deepseek-v4.1-flash-turbo:cloud")).toBe(true);
    // A near miss is not the family: the Pro and retired text lines stay text-only.
    expect(modelAcceptsImages("deepseek-v4-pro")).toBe(false);
    expect(modelAcceptsImages("deepseek-chat")).toBe(false);
    expect(modelAcceptsImages("deepseek-reasoner")).toBe(false);
    expect(modelAcceptsImages("deepseek-v4-flashlite")).toBe(false);
  });

  it("accepts MiMo's V2.6 multimodal models and rejects its text-only ids", () => {
    expect(modelAcceptsImages("mimo-v2.6-pro")).toBe(true);
    expect(modelAcceptsImages("mimo-v2.6-flash")).toBe(true);
    expect(modelAcceptsImages("mimo-v2.5-pro")).toBe(false);
    expect(modelAcceptsImages("mimo-v2.5")).toBe(false);
  });

  it("accepts every Antigravity model exposed by the unified gateway", () => {
    for (const model of ANTIGRAVITY_MODELS) {
      expect(modelAcceptsImages(model)).toBe(true);
    }
  });

  it("recognizes live Antigravity model ids and rejects internal chat/tab IDs", async () => {
    const { isAntigravityModel } = await import("../src/models.js");
    expect(isAntigravityModel("gemini-3.7-flash")).toBe(true);
    expect(isAntigravityModel("gemini-3.7-flash-tiered")).toBe(true);
    expect(isAntigravityModel("gemini-3.8-flash")).toBe(true);
    expect(isAntigravityModel("gemini-3.8-flash-tiered")).toBe(true);
    for (const model of NEWEST_ANTIGRAVITY_MODELS) expect(isAntigravityModel(model)).toBe(true);
    for (const model of ANTIGRAVITY_MODELS) expect(isAntigravityModel(model)).toBe(true);
    expect(isAntigravityModel("claude-sonnet-4-6")).toBe(true);
    expect(isAntigravityModel("gpt-oss-120b-medium")).toBe(true);
    expect(isAntigravityModel("chat_20706")).toBe(false);
    expect(isAntigravityModel("tab_flash_lite_preview")).toBe(false);
  });

  it("keeps Antigravity models out of the Gemini API catalog", () => {
    const api = requireProviderSpec("gemini-api", "test");
    expect(api.models).not.toContain("gemini-3.8-flash");
    // The wire id keeps the suffix Antigravity requires; the UI hides it.
    expect(modelOwnerProvider("gemini-3.8-flash-tiered")).toBe("gemini");
    expect(modelDisplayName("gemini-3.8-flash-tiered")).toBe("gemini-3.8-flash");
    // The API keeps the ids it actually serves.
    expect(modelOwnerProvider("gemini-2.5-pro")).toBe("gemini-api");
  });

  it("rejects text-only DeepSeek, Ollama, and unknown ids", () => {
    expect(modelAcceptsImages("deepseek-v4-pro")).toBe(false);
    expect(modelAcceptsImages("ollama/llama3.1:latest")).toBe(false);
    expect(modelAcceptsImages("made-up")).toBe(false);
  });

  it("rejects null / undefined", () => {
    expect(modelAcceptsImages(null)).toBe(false);
    expect(modelAcceptsImages(undefined)).toBe(false);
  });

  it("accepts an Ollama model confirmed vision-capable", () => {
    const vision = new Set(["ollama/llava", "ollama/qwen2.5-vl"]);
    expect(modelAcceptsImages("ollama/llava", vision)).toBe(true);
    expect(modelAcceptsImages("ollama/qwen2.5-vl", vision)).toBe(true);
  });

  it("rejects an Ollama model not in the vision set", () => {
    const vision = new Set(["ollama/llava"]);
    expect(modelAcceptsImages("ollama/llama3.1:latest", vision)).toBe(false);
  });

  it("treats Ollama models as non-vision when the set is omitted", () => {
    expect(modelAcceptsImages("ollama/llava")).toBe(false);
    expect(modelAcceptsImages("ollama/llava", undefined)).toBe(false);
    expect(modelAcceptsImages("ollama/llava", null)).toBe(false);
  });

  it("ignores the Ollama vision set for non-Ollama ids", () => {
    const vision = new Set(["ollama/llava", "gpt-5.6-sol"]);
    expect(modelAcceptsImages("gpt-5.6-sol", vision)).toBe(true);
    expect(modelAcceptsImages("deepseek-v4-flash-vision-exp", vision)).toBe(true);
  });
});

describe("KNOWN_MODELS", () => {
  it("offers DeepSeek's official line including the vision model", () => {
    expect(KNOWN_MODELS).toContain("deepseek-flash");
    expect(KNOWN_MODELS).toContain("deepseek-v4-flash");
    expect(KNOWN_MODELS).toContain("deepseek-v4-pro");
    expect(KNOWN_MODELS).toContain("deepseek-v4-flash-vision-exp");
  });

  it("offers the OpenAI models including GPT-6 family and the GPT-5.6 family", () => {
    expect(KNOWN_MODELS).toContain("gpt-6.1-sol");
    expect(KNOWN_MODELS).toContain("gpt-6.1-terra");
    expect(KNOWN_MODELS).toContain("gpt-6-astra");
    expect(KNOWN_MODELS).toContain("gpt-6-sol");
    expect(KNOWN_MODELS).toContain("gpt-6-luna");
    expect(KNOWN_MODELS).toContain("gpt-5.6-sol");
    expect(KNOWN_MODELS).toContain("gpt-5.6-terra");
    expect(KNOWN_MODELS).toContain("gpt-5.6-luna");
    expect(OPENAI_MODELS).toContain("gpt-6.1-sol");
    expect(OPENAI_MODELS).toContain("gpt-6.1-terra");
    expect(OPENAI_MODELS).toContain("gpt-6-astra");
    expect(OPENAI_MODELS).toContain("gpt-6-sol");
    expect(OPENAI_MODELS).toContain("gpt-6-luna");
  });

  it("offers every Gemini model available through Antigravity", () => {
    expect(GEMINI_MODELS.length).toBeGreaterThan(0);
    for (const model of GEMINI_MODELS) expect(KNOWN_MODELS).toContain(model);
  });

  it("offers the newest Antigravity models", () => {
    for (const model of NEWEST_ANTIGRAVITY_MODELS) {
      expect(ANTIGRAVITY_MODELS).toContain(model);
      expect(KNOWN_MODELS).toContain(model);
    }
  });

  it("keeps the Antigravity default model inside its catalog", () => {
    const spec = requireProviderSpec("gemini");
    expect(spec.defaultModel).not.toBeNull();
    expect(spec.models).toContain(spec.defaultModel);
  });

  it("offers free OpenCode models", () => {
    expect(KNOWN_MODELS).toContain("big-pickle");
    expect(KNOWN_MODELS).toContain("nemotron-3-ultra-free");
    expect(KNOWN_MODELS).toContain("mimo-v2.5-free");
  });

  it("is exactly the combined built-in provider catalog", () => {
    expect(KNOWN_MODELS).toEqual([
      ...SUPPORTED_OFFICIAL_MODELS,
      ...GPT56_MODELS,
      ...ZAI_MODELS,
      ...MIMO_MODELS,
      ...OPENCODE_MODELS,
      ...ANTIGRAVITY_MODELS,
      // Synthetic and the separate Gemini API provider are last in display
      // order, so their catalogs close the list.
      ...requireProviderSpec("synthetic").models,
      ...requireProviderSpec("gemini-api").models,
    ]);
  });
});

describe("modelAcceptsAudioVideo", () => {
  it("accepts the MiMo V2.6 family and rejects everything else", () => {
    expect(modelAcceptsAudioVideo("mimo-v2.6-pro")).toBe(true);
    expect(modelAcceptsAudioVideo("mimo-v2.6-pro-ultraspeed")).toBe(true);
    expect(modelAcceptsAudioVideo("mimo-v2.5")).toBe(false);
    expect(modelAcceptsAudioVideo("gpt-6-sol")).toBe(false);
    expect(modelAcceptsAudioVideo(undefined)).toBe(false);
  });
});

describe("modelDisplayName", () => {
  it("maps gemini-pro-agent to gemini-3.5-pro", () => {
    expect(modelDisplayName("gemini-pro-agent")).toBe("gemini-3.5-pro");
    expect(MODEL_DISPLAY_NAMES["gemini-pro-agent"]).toBe("gemini-3.5-pro");
  });

  it("falls back to the raw model ID when unmapped", () => {
    expect(modelDisplayName("deepseek-v4-flash")).toBe("deepseek-v4-flash");
    expect(modelDisplayName("gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });

  it("hides the internal routing suffix the endpoint requires", () => {
    expect(modelDisplayName("gemini-3.8-flash-tiered")).toBe("gemini-3.8-flash");
    expect(hideInternalSuffix("gemini-3.8-flash-tiered")).toBe("gemini-3.8-flash");
    expect(hideInternalSuffix("gemini-3.8-flash")).toBe("gemini-3.8-flash");
  });

  it("handles null, undefined, and empty string gracefully", () => {
    expect(modelDisplayName(null)).toBe("");
    expect(modelDisplayName(undefined)).toBe("");
    expect(modelDisplayName("")).toBe("");
  });
});

describe("modelOwnerProvider", () => {
  it("names the provider that owns a bare catalog id", () => {
    expect(modelOwnerProvider("deepseek-v4-flash")).toBe("deepseek");
    expect(modelOwnerProvider("glm-5.3-flash")).toBe("zai");
    expect(modelOwnerProvider("mimo-v2.6-pro")).toBe("mimo");
    expect(modelOwnerProvider("big-pickle")).toBe("opencode");
    expect(modelOwnerProvider("gemini-3.8-flash-tiered")).toBe("gemini");
  });

  it("keeps a native id with its own provider when a reseller also serves it", () => {
    expect(modelOwnerProvider("deepseek-v4-flash")).toBe("deepseek");
    expect(modelOwnerProvider("opencode/deepseek-v4-flash")).toBe("opencode");
  });

  it("reads a declared id scheme as its provider", () => {
    expect(modelOwnerProvider("ollama/llama3.1:latest")).toBe("ollama");
  });

  it("needs a hint for an id only a live catalog lists", () => {
    expect(modelOwnerProvider("brand-new-free")).toBeNull();
    expect(modelOwnerProvider("brand-new-free", { opencode: ["brand-new-free"] })).toBe("opencode");
  });

  it("returns null for an id no provider claims", () => {
    expect(modelOwnerProvider("my-private-gateway-id")).toBeNull();
    expect(modelOwnerProvider("")).toBeNull();
    expect(modelOwnerProvider(undefined)).toBeNull();
  });
});

describe("providerStaticModelClaims", () => {
  it("covers the declared catalog and the tier list a provider also routes", () => {
    // Derived from the declaration: whatever `providers.json` lists, both lists
    // place a bare id, so both attribute it.
    const spec = requireProviderSpec("opencode");
    const claims = providerStaticModelClaims("opencode");
    for (const id of spec.models) expect(claims.has(id)).toBe(true);
    for (const id of spec.goModels) expect(claims.has(id)).toBe(true);
    expect(claims.has("no-such-model-declared")).toBe(false);
  });

  it("claims nothing for a provider that declares no catalog", () => {
    expect(providerStaticModelClaims("custom" as ProviderID).size).toBe(0);
  });
});

describe("modelWireName", () => {
  it("drops the provider prefix a label names separately", () => {
    expect(modelWireName("ollama/beam")).toBe("beam");
    expect(modelWireName("ollama/clef:27b")).toBe("clef:27b");
    expect(modelWireName("opencode/mimo-v2.6-pro")).toBe("mimo-v2.6-pro");
  });

  it("leaves a bare id and an unrecognized prefix alone", () => {
    expect(modelWireName("deepseek-v4-flash")).toBe("deepseek-v4-flash");
    // No provider owns it, so no display rule applies and the id keeps its slash.
    expect(modelWireName("foo/bar")).toBe("foo/bar");
  });

  it("applies the owning provider's declared display rule", () => {
    // Synthetic's ids carry a scheme marker and, for hub models, an owner segment;
    // neither belongs in a label the caller already sees under "Synthetic".
    expect(modelWireName("hf:Qwen/Qwen3.8-27B")).toBe("Qwen3.8-27B");
    expect(modelWireName("hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(
      "DeepSeek-V4.1-Flash-1017",
    );
    // An alias reads as its declared label, not as an id fragment.
    expect(modelWireName("syn:large:text")).toBe("Large (text)");
    expect(modelWireName("syn:small:vision")).toBe("Small (vision)");
    // The Antigravity gateway needs the routing suffix; the card does not.
    expect(modelWireName("gemini-4-hydrogen-sonar")).toBe("gemini-4-hydrogen");
    // An alias the provider has not labelled stays whole rather than half-stripped.
    expect(modelWireName("syn:future:tier")).toBe("syn:future:tier");
    // A provider that declares no rule keeps its ids verbatim.
    expect(modelWireName("glm-5.3-flash")).toBe("glm-5.3-flash");
  });

  it("returns an empty string for no model", () => {
    expect(modelWireName(" ")).toBe("");
    expect(modelWireName("")).toBe("");
    expect(modelWireName(null)).toBe("");
    expect(modelWireName(undefined)).toBe("");
  });
});

describe("modelDisplayLabel", () => {
  it("prefixes the model id with its provider tag", () => {
    expect(modelDisplayLabel("deepseek-v4-flash")).toBe("DS · deepseek-v4-flash");
    expect(modelDisplayLabel("glm-5.3-flash")).toBe("ZAI · glm-5.3-flash");
  });

  it("drops the qualifier the tag already names", () => {
    expect(modelDisplayLabel("opencode/big-pickle")).toBe("OC · big-pickle");
    expect(modelDisplayLabel("ollama/llava")).toBe("OLL · llava");
    expect(modelDisplayLabel("ollama/llama3.1:latest")).toBe("OLL · llama3.1:latest");
    expect(modelDisplayLabel("gemini-4-hydrogen-sonar")).toBe("ANTI · gemini-4-hydrogen");
  });

  it("keeps a resold id's two owners apart by tag, not by id", () => {
    // Same wire id, two providers: the tag is what distinguishes the rows.
    expect(modelDisplayLabel("deepseek-v4-flash")).toBe("DS · deepseek-v4-flash");
    expect(modelDisplayLabel("opencode/deepseek-v4-flash")).toBe("OC · deepseek-v4-flash");
  });

  it("keeps an unrecognized prefix that no provider owns", () => {
    expect(modelDisplayLabel("foo/bar")).toBe("foo/bar");
  });

  it("prefixes ids whose shape carries a colon", () => {
    expect(modelProviderTag("syn:large:text")).toBe("SYN");
    expect(modelDisplayLabel("syn:large:text")).toBe("SYN · Large (text)");
  });

  it("leaves an unattributed id unprefixed rather than guessing", () => {
    expect(modelProviderTag("my-private-gateway-id")).toBe("");
    expect(modelDisplayLabel("my-private-gateway-id")).toBe("my-private-gateway-id");
    expect(modelDisplayLabel("")).toBe("");
    expect(modelDisplayLabel(null)).toBe("");
  });
});

describe("parseModelRef", () => {
  it("parses a provider-qualified reference", () => {
    expect(parseModelRef("opencode/mimo-v2.6-pro")).toEqual({
      provider: "opencode",
      id: "mimo-v2.6-pro",
    });
    expect(parseModelRef("ollama/llama3.1:latest")).toEqual({
      provider: "ollama",
      id: "llama3.1:latest",
    });
  });

  it("treats a bare id as unqualified", () => {
    expect(parseModelRef("mimo-v2.6-pro")).toEqual({ provider: null, id: "mimo-v2.6-pro" });
  });

  it("keeps an unrecognized prefix as part of the id", () => {
    expect(parseModelRef("foo/bar")).toEqual({ provider: null, id: "foo/bar" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseModelRef("  mimo/mimo-v2.6-pro ")).toEqual({
      provider: "mimo",
      id: "mimo-v2.6-pro",
    });
  });
});

describe("qualifyModelRef", () => {
  it("prefixes the wire id with the provider", () => {
    expect(qualifyModelRef("opencode", "mimo-v2.6-pro")).toBe("opencode/mimo-v2.6-pro");
  });

  it("rewrites an existing qualifier instead of stacking", () => {
    expect(qualifyModelRef("mimo", "opencode/mimo-v2.6-pro")).toBe("mimo/mimo-v2.6-pro");
  });
});

describe("stripProviderQualifier", () => {
  it("strips a recognized provider prefix", () => {
    expect(stripProviderQualifier("opencode/mimo-v2.6-pro")).toBe("mimo-v2.6-pro");
    expect(stripProviderQualifier("ollama/deepseek-v4.1-flash:cloud")).toBe(
      "deepseek-v4.1-flash:cloud",
    );
  });

  it("leaves bare ids and unrecognized prefixes untouched", () => {
    expect(stripProviderQualifier("mimo-v2.6-pro")).toBe("mimo-v2.6-pro");
    expect(stripProviderQualifier("foo/bar")).toBe("foo/bar");
  });
});

describe("capability predicates on qualified references", () => {
  it("modelAcceptsImages matches catalog membership of the wire id", () => {
    expect(modelAcceptsImages("opencode/mimo-v2.6-pro")).toBe(true);
    expect(modelAcceptsImages("opencode/mimo-v2.5-free")).toBe(true);
    expect(modelAcceptsImages("mimo/mimo-v2.6-pro")).toBe(true);
    expect(modelAcceptsImages("opencode/big-pickle")).toBe(false);
  });

  it("modelAcceptsAudioVideo matches the wire id", () => {
    expect(modelAcceptsAudioVideo("opencode/mimo-v2.6-pro")).toBe(true);
    expect(modelAcceptsAudioVideo("opencode/mimo-v2.5")).toBe(false);
  });

  it("keeps ollama vision probe sets keyed on the full prefixed id", () => {
    const vision = new Set(["ollama/llava"]);
    expect(modelAcceptsImages("ollama/llava", vision)).toBe(true);
    expect(modelAcceptsImages("ollama/llava")).toBe(false);
  });

  it("takes image capability from a provider catalog's own modality field", () => {
    // OpenRouter publishes `architecture.input_modalities`, so a resold
    // `vendor/model` id that JSON cannot list still earns the affordance.
    const discovered = new Set(["openai/gpt-4o", "dots-studio/dots-3-note-preview:free"]);
    expect(modelAcceptsImages("openrouter/openai/gpt-4o", null, null, discovered)).toBe(true);
    expect(
      modelAcceptsImages("dots-studio/dots-3-note-preview:free", null, null, discovered),
    ).toBe(true);
    // Without the catalog the same qualified row is refused: OpenAI's `^gpt-`
    // rule never sees an id that starts with a vendor segment.
    expect(modelAcceptsImages("openrouter/openai/gpt-4o")).toBe(false);
    expect(modelAcceptsImages("vendor/text-only:free", null, null, discovered)).toBe(false);
    expect(modelAcceptsImages("vendor/text-only:free")).toBe(false);
  });
});
