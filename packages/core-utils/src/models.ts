/** Built-in model catalog and capability predicates, derived from providers.json. */

import {
  PROVIDER_IDS,
  PROVIDER_MODEL_PRECEDENCE,
  type ProviderID,
  type ProviderSpec,
  providerShortLabel,
  providerSpec,
  providerSpecsInOrder,
  providerVisionSpec,
} from "./provider-registry.js";

export { PROVIDER_MODEL_PRECEDENCE };

/** The install's default model; a registry test pins it to DeepSeek's default. */
export const DEFAULT_MODEL = "deepseek-flash";

function catalogOf(id: string): readonly string[] {
  return providerSpec(id)?.models ?? [];
}

function tierCatalogOf(id: string): readonly string[] {
  return providerSpec(id)?.goModels ?? [];
}

function setOf(ids: readonly string[]): ReadonlySet<string> {
  return new Set(ids);
}

/** Models accepted by the official DeepSeek endpoint. Retired ids stay routable:
 *  the API forwards them to the current Flash build and bills at its price. */
export const SUPPORTED_OFFICIAL_MODELS: readonly string[] = catalogOf("deepseek");

/** OpenAI models accepted by the official OpenAI endpoint. */
export const OPENAI_MODELS: readonly string[] = catalogOf("openai");

/** Alias for backwards compatibility with consumers expecting the GPT-5.6 list. */
export const GPT56_MODELS: readonly string[] = OPENAI_MODELS;

/** Models accepted by Z.AI's general API endpoint. */
export const ZAI_MODELS: readonly string[] = catalogOf("zai");

/** Conversational models served by Xiaomi MiMo's OpenAI-compatible endpoint.
 *  Offline fallback only: the live catalog comes from GET /v1/models. */
export const MIMO_MODELS: readonly string[] = catalogOf("mimo");

/** MiMo speech-only ids (ASR/TTS), never offered as chat models. */
export const MIMO_SPEECH_MODELS: ReadonlySet<string> = setOf(
  providerSpec("mimo")?.speechModels ?? [],
);

/** MiMo's V2.6 conversational models accept images (and audio/video). */
export const MIMO_VISION_MODELS: ReadonlySet<string> = setOf(
  providerVisionSpec("mimo").models ?? [],
);

/** MiMo's V2.6 conversational models accept audio and video input, not just images. */
export function modelAcceptsAudioVideo(model: string | undefined | null): boolean {
  return typeof model === "string" && MIMO_VISION_MODELS.has(stripProviderQualifier(model));
}

/** Free models served through OpenCode Zen. */
export const OPENCODE_MODELS: readonly string[] = catalogOf("opencode");

/** OpenCode Go subscription models on the dedicated Go endpoint. Offline
 *  fallback only — the live catalog is synced from models.dev. */
export const OPENCODE_GO_MODELS: readonly string[] = tierCatalogOf("opencode");

/** Conversational model slugs served by the Experiential Labs gateway. Offline
 *  fallback only; a bare id that another catalog also serves keeps routing there. */
export const EXPERIENTIAL_MODELS: readonly string[] = catalogOf("experiential");

/** Model ids offered by the default endpoints and desktop model pickers: every
 *  provider whose registry entry opts into `knownCatalog`, in display order. */
export const KNOWN_MODELS: readonly string[] = providerSpecsInOrder()
  .filter((spec) => spec.knownCatalog)
  .flatMap((spec) => spec.models);

/** Friendly display labels for ambiguous or internal model IDs. */
export const MODEL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "gemini-pro-agent": "gemini-3.5-pro",
};

/** Wire suffixes the endpoint requires but the UI never shows. */
const HIDDEN_ID_SUFFIXES: readonly string[] = ["-tiered"];

/** Drops internal routing suffixes from a label; never touches the wire id. */
export function hideInternalSuffix(id: string): string {
  for (const suffix of HIDDEN_ID_SUFFIXES) {
    if (id.endsWith(suffix)) return id.slice(0, -suffix.length);
  }
  return id;
}

/** Returns the display label for a model id, applying friendly UI mappings. */
export function modelDisplayName(model: string | undefined | null): string {
  if (!model) return "";
  return hideInternalSuffix(MODEL_DISPLAY_NAMES[model] ?? model);
}

/** Live model ids a caller already holds, keyed by provider id (a discovery
 *  sync): used only to attribute an id no static catalog lists. */
export type ModelOwnerHints = Readonly<Record<string, readonly string[] | undefined>>;

/** Providers that own a model-id scheme (`ollama/`), straight from the registry. */
const SCHEME_OWNERS: readonly { scheme: string; provider: ProviderID }[] =
  providerSpecsInOrder().flatMap((spec): { scheme: string; provider: ProviderID }[] => {
    const scheme = spec.routing.modelScheme;
    return spec.providerId && scheme ? [{ scheme, provider: spec.providerId }] : [];
  });

/** Bare-id ownership order: ranked providers first, then any that take none. */
const OWNER_ORDER: readonly ProviderID[] = [
  ...PROVIDER_MODEL_PRECEDENCE,
  ...PROVIDER_IDS.filter((id) => !PROVIDER_MODEL_PRECEDENCE.includes(id)),
];

/** Static ids each provider claims for a bare id, compiled once: its declared
 *  catalog plus its tier list (`goModels`), which routes ids the catalog omits. */
const STATIC_MODEL_CLAIMS: ReadonlyMap<ProviderID, ReadonlySet<string>> = new Map(
  providerSpecsInOrder().flatMap((spec) =>
    spec.providerId
      ? [[spec.providerId, setOf([...spec.models, ...spec.goModels])] as const]
      : [],
  ),
);

const NO_MODEL_CLAIMS: ReadonlySet<string> = new Set();

/** Static ids a provider claims for a bare id, tier list included. Bare-id
 *  ownership reads this one set, so the desktop picker (which decides whether a
 *  row keeps its bare value) and the tag resolver cannot disagree. */
export function providerStaticModelClaims(provider: ProviderID): ReadonlySet<string> {
  return STATIC_MODEL_CLAIMS.get(provider) ?? NO_MODEL_CLAIMS;
}

/** The provider a model id belongs to, from the registry alone: a `<provider>/`
 *  qualifier, then an id scheme, then the catalogs in precedence order. Display
 *  attribution only — send paths route through `providerForModel`. */
export function modelOwnerProvider(
  model: string | undefined | null,
  hints?: ModelOwnerHints,
): ProviderID | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const ref = parseModelRef(trimmed);
  if (ref.provider) return ref.provider;
  for (const { scheme, provider } of SCHEME_OWNERS) {
    if (trimmed.startsWith(scheme)) return provider;
  }
  for (const provider of OWNER_ORDER) {
    if (hints?.[provider]?.includes(trimmed)) return provider;
    if (providerStaticModelClaims(provider).has(ref.id)) return provider;
  }
  return null;
}

/** A model's provider tag (`DS`), or "" when no provider claims the id. */
export function modelProviderTag(
  model: string | undefined | null,
  hints?: ModelOwnerHints,
): string {
  const provider = modelOwnerProvider(model, hints);
  return provider ? providerShortLabel(provider) : "";
}

/** The readable part of a wire id: an exact label the provider declares for an
 *  alias, else its display rules applied (a scheme marker, a hub `<owner>/`
 *  segment), else the id unchanged. */
function readableModelName(wire: string, spec: ProviderSpec | undefined): string {
  const rule = spec?.modelId;
  if (!rule) return wire;
  const labelled = rule.labels[wire];
  if (labelled) return labelled;
  let name = wire;
  for (const prefix of rule.stripPrefixes) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length);
      break;
    }
  }
  if (rule.stripOwner) {
    const slash = name.indexOf("/");
    if (slash > 0) name = name.slice(slash + 1);
  }
  return name || wire;
}

/** A model's own name, with the qualifier and any provider decoration dropped:
 *  user-facing surfaces name the provider separately (a tag, a card header, a
 *  group), so repeating it inside the id is noise. `ollama/beam` → `beam`,
 *  `hf:Qwen/Qwen3.8-27B` → `Qwen3.8-27B`. */
export function modelWireName(
  model: string | undefined | null,
  hints?: ModelOwnerHints,
): string {
  if (typeof model !== "string" || !model) return "";
  const owner = modelOwnerProvider(model, hints);
  const spec = owner ? providerSpec(owner) : undefined;
  return modelDisplayName(readableModelName(stripProviderQualifier(model), spec));
}

/** The label a model pill, picker row or model list shows: `DS · deepseek-v4-flash`.
 *  A provider-less id keeps its own display name, qualifier and all. */
export function modelDisplayLabel(
  model: string | undefined | null,
  hints?: ModelOwnerHints,
): string {
  const raw = modelDisplayName(model);
  const tag = modelProviderTag(model, hints);
  if (!tag || typeof model !== "string") return raw;
  return `${tag} · ${hideInternalSuffix(modelWireName(model, hints)) || raw}`;
}

/** Static OpenCode vision catalog; a models.dev sync overrides it at runtime. */
export const OPENCODE_VISION_MODELS: ReadonlySet<string> = setOf(
  providerVisionSpec("opencode").models ?? [],
);

/** DeepSeek's native vision line. The official build is multimodal regardless of
 *  hosting, so an Ollama tag inherits image support (see `isOllamaDeepSeekVisionModel`). */
export const DEEPSEEK_FLASH_VISION_MODELS: ReadonlySet<string> = setOf(
  providerVisionSpec("deepseek").models ?? [],
);

/** Strips the `ollama/` scheme and any `:tag` quantization suffix —
 *  `ollama/deepseek-v4.1-flash:cloud` → `deepseek-v4.1-flash`. */
export function stripOllamaSchemeAndTag(model: string): string {
  return model.replace(/^ollama\//, "").replace(/:[^/]*$/, "");
}

/** True when `model` is an `ollama/`-prefixed copy of a natively multimodal
 *  DeepSeek id, which keeps image support even when the daemon's runtime probe
 *  was inconclusive. */
export function isOllamaDeepSeekVisionModel(model: string): boolean {
  if (!model.startsWith("ollama/")) return false;
  return DEEPSEEK_FLASH_VISION_MODELS.has(stripOllamaSchemeAndTag(model));
}

/** Providers that can appear in a `<provider>/<id>` model reference — every
 *  provider id; `ollama/` predates this scheme and shares it. */
const QUALIFIER_PROVIDERS: ReadonlySet<string> = new Set<ProviderID>(PROVIDER_IDS);

export interface ParsedModelRef {
  /** Qualifying provider, or null when the reference is a bare id. */
  provider: ProviderID | null;
  /** Wire id with any qualifier stripped. */
  id: string;
}

/** Splits `<provider>/<id>` into its parts. An unrecognized prefix is not a
 *  qualifier (only provider ids count): `foo/bar` stays one bare id. */
export function parseModelRef(model: string): ParsedModelRef {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return { provider: null, id: trimmed };
  const prefix = trimmed.slice(0, slash);
  if (QUALIFIER_PROVIDERS.has(prefix)) {
    return { provider: prefix as ProviderID, id: trimmed.slice(slash + 1) };
  }
  return { provider: null, id: trimmed };
}

/** Prefixes a wire id with its provider:
 *  `qualifyModelRef("opencode", "mimo-v2.6-pro")` → `opencode/mimo-v2.6-pro`.
 *  An already-qualified id is rewritten, never stacked. */
export function qualifyModelRef(provider: string, model: string): string {
  return `${provider}/${parseModelRef(model).id}`;
}

/** The wire id: strips a recognized `<provider>/` qualifier. An unrecognized
 *  prefix belongs to the id and survives untouched. */
export function stripProviderQualifier(model: string): string {
  return parseModelRef(model).id;
}

interface VisionRule {
  providerId: ProviderID;
  models: ReadonlySet<string>;
  patterns: readonly RegExp[];
  textOnlyModels: ReadonlySet<string>;
  textOnlyPatterns: readonly RegExp[];
  stripSchemeAndTag: boolean;
  /** A runtime sync may replace this catalog, so a caller-provided set wins. */
  refreshable: boolean;
}

/** Vision rules in display order, compiled once. */
const VISION_RULES: readonly VisionRule[] = providerSpecsInOrder()
  .filter((spec) => spec.providerId !== null)
  .map((spec) => {
    const providerId = spec.providerId as ProviderID;
    const rule = providerVisionSpec(providerId);
    return {
      providerId,
      models: setOf(rule.models ?? []),
      patterns: (rule.patterns ?? []).map((pattern) => new RegExp(pattern)),
      textOnlyModels: setOf(rule.textOnlyModels ?? []),
      textOnlyPatterns: (rule.textOnlyPatterns ?? []).map((pattern) => new RegExp(pattern)),
      stripSchemeAndTag: rule.stripSchemeAndTag === true,
      refreshable: rule.refreshable === true,
    };
  });

const VISION_RULE_BY_PROVIDER: ReadonlyMap<ProviderID, VisionRule> = new Map(
  VISION_RULES.map((rule) => [rule.providerId, rule]),
);

/** Model-id schemes that route to a provider (`ollama/`), data-declared. */
const MODEL_SCHEME_PREFIXES: readonly string[] = providerSpecsInOrder().flatMap((spec) =>
  spec.routing.modelScheme ? [spec.routing.modelScheme] : [],
);

/** Explicit text-only evidence accepted by `modelAcceptsImages`. */
export interface ModelImageEvidence {
  /** Wire ids a provider's own published catalog reported text-only, keyed by provider. */
  textOnlyByProvider?: Partial<Record<ProviderID, ReadonlySet<string>>> | null;
  /** Live catalog ids per provider, so a bare discovered-only id resolves to its owner. */
  ownerHints?: ModelOwnerHints | null;
  /** Raw `ollama/`-prefixed ids a runtime probe confirmed image-capable. */
  ollamaVision?: ReadonlySet<string> | null;
  /** Raw `ollama/`-prefixed ids a runtime probe confirmed text-only. */
  ollamaTextOnly?: ReadonlySet<string> | null;
}

/** One provider's live discovery catalog, as image capability reads it. */
export interface ProviderImageCatalog {
  models?: readonly string[];
  visionModels?: readonly string[];
  textOnlyModels?: readonly string[];
}

export interface ModelImageEvidenceSources {
  /** Discovery catalogs keyed by the provider id that owns them. */
  providerCatalogs?: Partial<Record<ProviderID, ProviderImageCatalog>> | null;
  /** OpenCode's synced catalog ids and its explicitly text-only subset. */
  opencodeModels?: readonly string[] | null;
  opencodeTextOnly?: ReadonlySet<string> | null;
  /** Runtime-probed Ollama ids, prefixed with `ollama/`. */
  ollamaVision?: ReadonlySet<string> | null;
  ollamaTextOnly?: ReadonlySet<string> | null;
}

/** Image-capable ids every published catalog reported, unioned. Capability belongs
 *  to a model name, so one catalog's evidence stands for the id everywhere. */
export function catalogVisionModelIds(
  catalogs: Partial<Record<ProviderID, ProviderImageCatalog>> | null | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const catalog of Object.values(catalogs ?? {})) {
    for (const id of catalog?.visionModels ?? []) ids.add(id);
  }
  return ids;
}

/** Assemble the evidence object every surface passes to `modelAcceptsImages`, so
 *  daemon gates and renderer affordances cannot drift apart. */
export function modelImageEvidenceFromCatalogs(
  sources: ModelImageEvidenceSources = {},
): ModelImageEvidence {
  const textOnlyByProvider: Partial<Record<ProviderID, ReadonlySet<string>>> = {};
  const ownerHints: Record<string, readonly string[]> = {};
  for (const [catalogId, catalog] of Object.entries(sources.providerCatalogs ?? {})) {
    if (!catalog) continue;
    const provider = providerSpec(catalogId)?.providerId ?? null;
    if (!provider) continue;
    const models = new Set(catalog.models ?? []);
    for (const id of catalog.textOnlyModels ?? []) models.add(id);
    if (models.size > 0) ownerHints[provider] = [...models];
    if (catalog.textOnlyModels && catalog.textOnlyModels.length > 0) {
      textOnlyByProvider[provider] = new Set(catalog.textOnlyModels);
    }
  }
  const opencodeIds = new Set([
    ...(sources.opencodeModels ?? []),
    ...(sources.opencodeTextOnly ?? []),
  ]);
  if (opencodeIds.size > 0) ownerHints.opencode = [...opencodeIds];
  if (sources.opencodeTextOnly && sources.opencodeTextOnly.size > 0) {
    textOnlyByProvider.opencode = sources.opencodeTextOnly;
  }
  return {
    textOnlyByProvider,
    ownerHints,
    ollamaVision: sources.ollamaVision,
    ollamaTextOnly: sources.ollamaTextOnly,
  };
}

/** True when a model can receive image attachments. Modern models are assumed
 *  image-capable; only explicit provider declarations and modality fields can
 *  refuse them. Drives the composer affordance, the @-mention conversion, the
 *  tool exposure gate and the images hard gate. */
export function modelAcceptsImages(
  model: string | undefined | null,
  evidence: ModelImageEvidence = {},
): boolean {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  const owner = modelOwnerProvider(trimmed, evidence.ownerHints ?? undefined);
  // A runtime probe is direct evidence for the hosted copy and overrides
  // static rules inherited from a model family.
  if (owner === "ollama") {
    if (evidence.ollamaVision?.has(trimmed)) return true;
    if (evidence.ollamaTextOnly?.has(trimmed)) return false;
  }
  const wireId = stripProviderQualifier(trimmed);
  const ownerRule = owner ? VISION_RULE_BY_PROVIDER.get(owner) : undefined;
  const rules = owner ? (ownerRule ? [ownerRule] : []) : VISION_RULES;
  const candidate = ownerRule?.stripSchemeAndTag ? stripOllamaSchemeAndTag(trimmed) : wireId;
  for (const rule of rules) {
    const ruleCandidate = rule.stripSchemeAndTag ? stripOllamaSchemeAndTag(trimmed) : wireId;
    if (rule.textOnlyModels.has(ruleCandidate)) return false;
    if (rule.textOnlyPatterns.some((pattern) => pattern.test(ruleCandidate))) return false;
  }
  if (owner && evidence.textOnlyByProvider?.[owner]?.has(candidate)) return false;
  return true;
}

/** Positive image-capability evidence, used for the picker's vision badge.
 *  Unlike the gate, an unknown id is not confirmed — the badge names models a
 *  provider actually declared image-capable. */
export function modelConfirmsImages(
  model: string | undefined | null,
  ollamaVision?: ReadonlySet<string> | null,
  opencodeVision?: ReadonlySet<string> | null,
  discoveredVision?: ReadonlySet<string> | null,
): boolean {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  const wireId = stripProviderQualifier(trimmed);
  // A probed Ollama copy overrides static family rules for the badge too.
  if (
    ollamaVision?.has(trimmed) &&
    MODEL_SCHEME_PREFIXES.some((scheme) => trimmed.startsWith(scheme))
  ) {
    return true;
  }
  const owner = modelOwnerProvider(trimmed);
  const ownRule = owner ? VISION_RULE_BY_PROVIDER.get(owner) : undefined;
  if (ownRule) {
    const ownCandidate = ownRule.stripSchemeAndTag ? stripOllamaSchemeAndTag(trimmed) : wireId;
    if (ownRule.textOnlyModels.has(ownCandidate)) return false;
    if (ownRule.textOnlyPatterns.some((pattern) => pattern.test(ownCandidate))) return false;
  }
  for (const rule of VISION_RULES) {
    // A refreshed catalog replaces the static set for the provider allowing it.
    const models = rule.refreshable && opencodeVision ? opencodeVision : rule.models;
    const candidate = rule.stripSchemeAndTag ? stripOllamaSchemeAndTag(trimmed) : wireId;
    if (models.has(candidate)) return true;
    if (rule.patterns.some((pattern) => pattern.test(candidate))) return true;
  }
  // A provider's own published catalogue is evidence too, and it is keyed on the
  // wire id that catalogue listed: a resold `vendor/model` id arrives qualified.
  if (discoveredVision?.has(wireId)) return true;
  return false;
}
