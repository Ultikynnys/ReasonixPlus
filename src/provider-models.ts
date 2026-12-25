import { join } from "node:path";
import {
  type ProviderID,
  type ProviderSpec,
  providerSpec,
  providerSpecsInOrder,
} from "@reasonix/core-utils";
import { credentialFingerprint } from "@reasonix/core-utils/fingerprint";
import { readJsonFileSilently, writeJsonFileSilently } from "./core/json-file.js";
import { modelWindowsPath, recordModelWindow } from "./model-windows.js";
import { reasonixHome } from "./reasonix-home.js";

/** A provider whose endpoint never authenticates declares so; every other provider
 *  needs a key before its catalog is worth requesting. */
function keylessDiscovery(spec: ProviderSpec | undefined): boolean {
  return Boolean(spec && (spec.usable.keylessLocal || spec.usable.baseUrl));
}

export type CatalogProvider = ProviderID;

/** Providers that publish a discovery catalog, read from their declared
 *  `discovery.strategy` so a new provider needs no second list. */
export const CATALOG_PROVIDER_IDS: readonly CatalogProvider[] = providerSpecsInOrder()
  .filter((spec) => spec.discovery.strategy === "models-endpoint")
  .map((spec) => spec.id as CatalogProvider);

const CATALOG_PROVIDER_SET: ReadonlySet<string> = new Set(CATALOG_PROVIDER_IDS);

export function isCatalogProvider(value: string): value is CatalogProvider {
  return CATALOG_PROVIDER_SET.has(value);
}
export interface ProviderCatalog {
  provider: CatalogProvider;
  models: string[];
  /** Ids whose declared `discovery.visionField` lists `image`. */
  visionModels: string[];
  /** Ids whose declared `discovery.visionField` exists and omits `image`. */
  textOnlyModels: string[];
  source: "live" | "cache" | "fallback";
  error?: string;
}
interface CacheEntry {
  models: string[];
  visionModels?: string[];
  textOnlyModels?: string[];
  checkedAt: number;
}
const pending = new Map<string, Promise<ProviderCatalog>>();
function validCache(value: unknown): value is CacheEntry {
  const entry = value as CacheEntry | null;
  return Boolean(
    entry &&
      Array.isArray(entry.models) &&
      entry.models.every((id) => typeof id === "string") &&
      (entry.visionModels === undefined ||
        (Array.isArray(entry.visionModels) &&
          entry.visionModels.every((id) => typeof id === "string"))) &&
      (entry.textOnlyModels === undefined ||
        (Array.isArray(entry.textOnlyModels) &&
          entry.textOnlyModels.every((id) => typeof id === "string"))) &&
      typeof entry.checkedAt === "number",
  );
}
export function catalogScope(provider: CatalogProvider, baseUrl: string, apiKey?: string): string {
  return credentialFingerprint({ provider, baseUrl, apiKey }, 64);
}
function cachePath(scope: string, homeDir?: string): string {
  return join(reasonixHome(homeDir), "provider-models", `${scope}.json`);
}
export function discoveredProviderModels(
  provider: CatalogProvider,
  baseUrl: string,
  apiKey?: string,
  homeDir?: string,
): string[] | undefined {
  return readJsonFileSilently(
    cachePath(catalogScope(provider, baseUrl, apiKey), homeDir),
    validCache,
  )?.models;
}
/** Reads a dotted field (`architecture.input_modalities`) off one catalog entry. */
function fieldAt(value: unknown, dotted: string): unknown {
  let cursor: unknown = value;
  for (const key of dotted.split(".")) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

/** Records the window a context-owning server advertises in its own catalog, so the cap
 *  follows the server rather than a hand-entered setting. The dotted field is declared
 *  per provider (`discovery.contextField`): the window is the server's launch flag. */
function recordServedWindows(
  spec: ProviderSpec | undefined,
  entries: readonly unknown[],
  idField: string,
  homeDir?: string,
): void {
  if (!spec?.context || !spec.discovery.contextField) return;
  // No explicit path means the user's store, which `recordModelWindow` refuses to
  // write under test.
  const path = homeDir === undefined ? undefined : modelWindowsPath(homeDir);
  for (const entry of entries) {
    const model = entry as Record<string, unknown> | null;
    const id = model?.[idField];
    const reported = fieldAt(model, spec.discovery.contextField);
    if (typeof id !== "string" || !id.trim() || typeof reported !== "number") continue;
    const wire = id.trim();
    // Keyed by the ref resolution asks for, so a bare wire id cannot shadow another
    // provider's model of the same name.
    const ref = wire.startsWith(`${spec.id}/`) ? wire : `${spec.id}/${wire}`;
    recordModelWindow(ref, reported, path === undefined ? {} : { path });
  }
}

/** Splits the declared modality field into ids that list `image` and ids whose
 *  modality list explicitly omits it. Empty both when the provider declares no
 *  field, leaving the JSON capability rules as the only evidence. */
function modalityIdsOf(
  entries: readonly unknown[],
  idField: string,
  visionField: string | null,
): { visionModels: string[]; textOnlyModels: string[] } {
  if (!visionField) return { visionModels: [], textOnlyModels: [] };
  const vision = new Set<string>();
  const textOnly = new Set<string>();
  for (const entry of entries) {
    const model = entry as Record<string, unknown> | null;
    const id = model?.[idField];
    const modalities = fieldAt(model, visionField);
    if (typeof id !== "string" || !id.trim() || !Array.isArray(modalities)) continue;
    if (modalities.includes("image")) vision.add(id.trim());
    else textOnly.add(id.trim());
  }
  return { visionModels: [...vision], textOnlyModels: [...textOnly] };
}

export async function fetchProviderModels(options: {
  provider: CatalogProvider;
  baseUrl: string;
  apiKey?: string;
  fallback: readonly string[];
  /** Model ids to drop from the discovered catalog. `discovery.excludeSpeech`
   *  adds the provider's speech-only ids automatically. */
  exclude?: ReadonlySet<string>;
  force?: boolean;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ProviderCatalog> {
  const { provider, baseUrl, apiKey } = options;
  const scope = catalogScope(provider, baseUrl, apiKey);
  const path = cachePath(scope, options.homeDir);
  const cached = readJsonFileSilently(path, validCache);
  if (!options.force && cached && Date.now() - cached.checkedAt < 3_600_000) {
    return {
      provider,
      models: cached.models,
      source: "cache",
      visionModels: cached.visionModels ?? [],
      textOnlyModels: cached.textOnlyModels ?? [],
    };
  }
  const pendingKey = `${path}:${scope}`;
  const existing = pending.get(pendingKey);
  if (existing) return existing;
  const request = (async (): Promise<ProviderCatalog> => {
    try {
      const spec = providerSpec(provider);
      if (!apiKey && !keylessDiscovery(spec))
        throw new Error("Model discovery requires an API key; using the fallback catalog");
      const response = await (options.fetchImpl ?? fetch)(`${baseUrl.replace(/\/$/, "")}/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      });
      if (!response.ok) throw new Error(`Model discovery returned HTTP ${response.status}`);
      const body = (await response.json()) as { data?: unknown; models?: unknown };
      const listField = spec?.discovery.listField ?? "data";
      const idField = spec?.discovery.idField ?? "id";
      const entries = (body as Record<string, unknown>)[listField];
      if (!Array.isArray(entries)) throw new Error("Provider returned a malformed model catalog");
      const excluded = new Set<string>([
        ...(options.exclude ?? []),
        ...(spec?.discovery.excludeSpeech ? spec.speechModels : []),
      ]);
      const models = [
        ...new Set(
          entries.map((entry: unknown) => {
            const model = entry as Record<string, unknown> | null;
            const id = model?.[idField];
            if (typeof id !== "string" || !id.trim())
              throw new Error("Provider returned a malformed model id");
            return id.trim();
          }),
        ),
      ]
        .filter((id) => !excluded.has(id))
        .sort();
      const modalities = modalityIdsOf(entries, idField, spec?.discovery.visionField ?? null);
      const visionModels = modalities.visionModels.filter((id) => !excluded.has(id)).sort();
      const textOnlyModels = modalities.textOnlyModels.filter((id) => !excluded.has(id)).sort();
      recordServedWindows(spec, entries, idField, options.homeDir);
      writeJsonFileSilently(path, {
        models,
        visionModels,
        textOnlyModels,
        checkedAt: Date.now(),
      });
      return { provider, models, visionModels, textOnlyModels, source: "live" };
    } catch (error) {
      return {
        provider,
        models: cached?.models ?? [...options.fallback],
        visionModels: cached?.visionModels ?? [],
        textOnlyModels: cached?.textOnlyModels ?? [],
        source: cached ? "cache" : "fallback",
        error: error instanceof Error ? error.message : "Model discovery failed",
      };
    }
  })();
  pending.set(pendingKey, request);
  try {
    return await request;
  } finally {
    pending.delete(pendingKey);
  }
}
