import {
  modelDisplayLabel,
  modelOwnerProvider,
  providerDeclared,
  providerSpecsInOrder,
  stripProviderQualifier,
} from "@reasonix/core-utils";
import { describe, expect, it } from "vitest";
import {
  MODEL_CATALOG_GROUP_KEYS,
  MODEL_CATALOG_GROUP_LABELS,
  type ModelCatalogGroupKey,
  deriveModelCatalog,
  modelCatalogGroupLabel,
  modelProviderHints,
  providerForModelGroup,
} from "./model-catalog";

describe("deriveModelCatalog", () => {
  it("omits free OpenCode ids when the host cannot serve them", () => {
    const models = ["deepseek-v4.1-flash-free", "glm-5.3", "mimo-v2.6-pro"];
    const rows = (catalog: ReturnType<typeof deriveModelCatalog>) =>
      catalog.groups.find((group) => group.key === "opencode")?.models ?? [];

    const free = (rows: readonly string[]) =>
      rows.some((row) => row.endsWith("deepseek-v4.1-flash-free"));
    const paid = (rows: readonly string[]) => rows.some((row) => row.endsWith("glm-5.3"));

    expect(free(rows(deriveModelCatalog({ opencodeModels: models, freeTierReady: true })))).toBe(
      true,
    );
    expect(free(rows(deriveModelCatalog({ opencodeModels: models })))).toBe(true);
    const gated = rows(deriveModelCatalog({ opencodeModels: models, freeTierReady: false }));
    expect(free(gated)).toBe(false);
    expect(paid(gated)).toBe(true);
  });

  it("labels exactly the groups a declared provider fills", () => {
    // Derived, not pinned: deleting a provider file drops its group instead of failing.
    const declared = providerSpecsInOrder()
      .filter((spec) => spec.picker)
      .map((spec) => spec.pickerGroup ?? spec.id)
      .sort();
    expect(Object.keys(MODEL_CATALOG_GROUP_LABELS).sort()).toEqual(declared);
  });

  it("labels every declared group and hides a group no provider fills", () => {
    expect(MODEL_CATALOG_GROUP_KEYS.length).toBeGreaterThan(0);
    for (const key of MODEL_CATALOG_GROUP_KEYS) {
      expect(modelCatalogGroupLabel(key)).toBeTruthy();
    }
    // The gate that removes a provider card when its JSON is deleted.
    expect(modelCatalogGroupLabel("custom" as unknown as ModelCatalogGroupKey)).toBeUndefined();
  });

  it("centralizes discovered provider catalogs", () => {
    const catalog = deriveModelCatalog({
      opencodeModels: ["dynamic-free"],
    });

    expect(catalog.groups.find((group) => group.key === "opencode")?.models).toEqual([
      "dynamic-free",
    ]);
    expect(catalog.groups.map((group) => group.key)).not.toContain("custom");
  });

  it("merges provider-discovered models with the fallback catalog", () => {
    const catalog = deriveModelCatalog({
      providerCatalogs: {
        deepseek: { models: ["deepseek-live"], source: "live" },
      },
    });
    expect(catalog.groups.find((group) => group.key === "deepseek")?.models).toContain(
      "deepseek-live",
    );
  });

  it("confirms dynamic OpenCode vision and assumes an unknown model is capable", () => {
    const catalog = deriveModelCatalog({
      opencodeModels: ["dynamic-vision-free"],
      opencodeVisionModels: new Set(["dynamic-vision-free"]),
    });

    expect(catalog.confirmsImages("dynamic-vision-free")).toBe(true);
    expect(catalog.acceptsImages("unknown-model")).toBe(true);
    expect(catalog.confirmsImages("unknown-model")).toBe(false);
  });

  it("accepts a catalog's declared text-only ids too and defaults unknown ids capable", () => {
    const catalog = deriveModelCatalog({
      providerCatalogs: {
        openrouter: {
          models: ["openai/gpt-4o", "vendor/text-only"],
          visionModels: ["openai/gpt-4o"],
          textOnlyModels: ["vendor/text-only"],
          source: "live",
        },
      },
    });

    // The row value is qualified, so the verdict must match the wire id the
    // catalog reported, not the picker value.
    expect(catalog.acceptsImages("openrouter/openai/gpt-4o")).toBe(true);
    expect(catalog.confirmsImages("openrouter/openai/gpt-4o")).toBe(true);
    // An id the same catalog declared text-only is assumed capable as well.
    expect(catalog.acceptsImages("vendor/text-only")).toBe(true);
    expect(catalog.acceptsImages("openrouter/vendor/text-only")).toBe(true);
    expect(catalog.acceptsImages("openrouter/unknown-model")).toBe(true);
    // The badge still requires positive evidence, so the text-only row earns none.
    expect(catalog.confirmsImages("openrouter/vendor/text-only")).toBe(false);
  });

  it("qualifies opencode ids that an earlier provider catalog serves", () => {
    const catalog = deriveModelCatalog({
      // Live-synced OpenCode list including ids other providers serve natively.
      opencodeModels: ["mimo-v2.6-pro", "gpt-6-luna", "glm-5.3", "big-pickle"],
    });

    const opencode = catalog.groups.find((group) => group.key === "opencode")!.models;
    // Colliding rows carry a distinct picker value; the bare id would route to
    // the native provider no matter which row the user clicks.
    expect(opencode).toContain("opencode/mimo-v2.6-pro");
    expect(opencode).toContain("opencode/gpt-6-luna");
    expect(opencode).toContain("opencode/glm-5.3");
    // OpenCode-exclusive ids stay bare.
    expect(opencode).toContain("big-pickle");
    expect(opencode).not.toContain("opencode/big-pickle");
  });

  it.skipIf(!providerDeclared("openrouter"))(
    "keeps a vendor path intact when a reseller row needs a qualifier",
    () => {
      const catalog = deriveModelCatalog({
        providerCatalogs: {
          openrouter: {
            models: [
              "openai/gpt-6-sol",
              "deepseek/deepseek-v4-flash",
              "anthropic/claude-sonnet-4-6",
            ],
            source: "live",
          },
        },
      });

      const rows = catalog.groups.find((group) => group.key === "openrouter")!.models;
      // `openai` and `deepseek` are provider ids, so the bare ids would route to
      // those providers: the qualified row must keep the whole vendor path.
      expect(rows).toContain("openrouter/openai/gpt-6-sol");
      expect(rows).toContain("openrouter/deepseek/deepseek-v4-flash");
      // The wire id is what the endpoint receives, so it must survive stripping.
      expect(stripProviderQualifier("openrouter/openai/gpt-6-sol")).toBe("openai/gpt-6-sol");
      // A vendor no provider claims already routes here, so it stays bare.
      expect(rows).toContain("anthropic/claude-sonnet-4-6");
    },
  );

  it("keeps native catalog ids bare so bare and qualified rows coexist", () => {
    const catalog = deriveModelCatalog({
      opencodeModels: ["mimo-v2.6-pro"],
    });

    // The XIAOMI group's row stays `mimo-v2.6-pro` — the bare id already
    // routes to mimo (catalog precedence) — so both rows are independent picks.
    expect(catalog.groups.find((group) => group.key === "mimo")!.models).toContain("mimo-v2.6-pro");
    expect(catalog.groups.find((group) => group.key === "mimo")!.models).not.toContain(
      "mimo/mimo-v2.6-pro",
    );
  });

  it("gives the two shared-id rows distinct vision verdicts from the wire id", () => {
    const catalog = deriveModelCatalog({
      opencodeModels: ["mimo-v2.6-pro"],
    });

    // Both rows show the vision badge: capability checks strip the qualifier.
    expect(catalog.acceptsImages("mimo-v2.6-pro")).toBe(true);
    expect(catalog.acceptsImages("opencode/mimo-v2.6-pro")).toBe(true);
  });

  it.skipIf(!providerDeclared("experiential"))(
    "qualifies a later group's row when a later group also serves the id",
    () => {
      const catalog = deriveModelCatalog({
        opencodeModels: ["deepseek-v4.1-flash", "space-bunny-free"],
        providerCatalogs: {
          experiential: { models: ["deepseek-v4.1-flash"], source: "live" },
        },
      });

      // OpenCode is reached before the Experiential gateway, so its row keeps the
      // bare id...
      expect(catalog.groups.find((group) => group.key === "opencode")!.models).toContain(
        "deepseek-v4.1-flash",
      );
      // ...and the Experimental Labs row must not reuse that value: the value is
      // also the `enabledModels` key, so a shared one toggled both providers.
      const experiential = catalog.groups.find((group) => group.key === "experiential")!.models;
      expect(experiential).toContain("experiential/deepseek-v4.1-flash");
      expect(experiential).not.toContain("deepseek-v4.1-flash");
    },
  );

  it("never repeats a picker value across groups", () => {
    const catalog = deriveModelCatalog({
      opencodeModels: [
        "mimo-v2.6-pro",
        "deepseek-v4.1-flash",
        "gemini-3.8-flash-tiered",
        "big-pickle",
      ],
      providerCatalogs: {
        experiential: {
          models: ["deepseek-v4.1-flash", "gpt-5.6-luna", "big-pickle"],
          source: "live",
        },
      },
    });

    const values = catalog.groups.flatMap((group) => group.models);
    expect(values).toHaveLength(new Set(values).size);
    // The card a bare id routes to is the one that keeps it.
    expect(catalog.groups.find((group) => group.key === "openai")!.models).toContain(
      "gpt-5.6-luna",
    );
  });

  it("keeps an exclusive discovered model in its provider group", () => {
    const catalog = deriveModelCatalog({ opencodeModels: ["claude-sonnet-4-6", "big-pickle"] });
    const opencode = catalog.groups.find((group) => group.key === "opencode")!.models;
    expect(opencode).toContain("claude-sonnet-4-6");
    expect(opencode).toContain("big-pickle");
  });

  it.skipIf(!providerDeclared("experiential"))(
    "keeps every value unique when resellers and native catalogs overlap",
    () => {
      const catalog = deriveModelCatalog({
        opencodeModels: [
          "gpt-5.6-luna",
          "glm-5.3",
          "mimo-v2.6-pro",
          "deepseek-v4-flash",
          "deepseek-v4.1-flash",
          "claude-sonnet-4-6",
          "big-pickle",
        ],
        providerCatalogs: {
          // OpenCode and the Experiential gateway both resell ids the native
          // providers own, plus one id no native catalog lists.
          experiential: {
            models: ["gpt-5.6-luna", "glm-5.3", "mimo-v2.6-pro", "deepseek-v4.1-flash"],
            source: "live",
          },
        },
      });

      const values = catalog.groups.flatMap((group) => group.models);
      expect(values).toHaveLength(new Set(values).size);
      const models = (key: string) => catalog.groups.find((group) => group.key === key)!.models;
      // The native catalog keeps the bare id...
      expect(models("openai")).toContain("gpt-5.6-luna");
      expect(models("zai")).toContain("glm-5.3");
      expect(models("mimo")).toContain("mimo-v2.6-pro");
      expect(models("deepseek")).toContain("deepseek-v4-flash");
      // ...and each reseller carries its own qualified row.
      expect(models("opencode")).toContain("opencode/gpt-5.6-luna");
      expect(models("opencode")).toContain("opencode/glm-5.3");
      expect(models("opencode")).toContain("opencode/mimo-v2.6-pro");
      expect(models("opencode")).toContain("opencode/deepseek-v4-flash");
      expect(models("opencode")).toContain("claude-sonnet-4-6");
      expect(models("experiential")).toContain("experiential/gpt-5.6-luna");
      // An id no native catalog owns falls to OpenCode, the first reseller checked.
      expect(models("opencode")).toContain("deepseek-v4.1-flash");
      expect(models("experiential")).toContain("experiential/deepseek-v4.1-flash");
      // OpenCode-exclusive ids are untouched.
      expect(models("opencode")).toContain("big-pickle");
    },
  );

  it("keys live catalogs by the provider id the tag resolver reads", () => {
    expect(modelProviderHints({ opencodeModels: ["brand-new-free"] })).toEqual({
      opencode: ["brand-new-free"],
    });
    expect(
      modelProviderHints({ providerCatalogs: { zai: { models: ["glm-x"], source: "cache" } } }),
    ).toEqual({ zai: ["glm-x"] });
    expect(modelProviderHints({ opencodeModels: [] })).toEqual({});
  });

  it("dedupes within a group after qualifying", () => {
    const catalog = deriveModelCatalog({
      opencodeModels: ["mimo-v2.6-pro", "opencode/mimo-v2.6-pro", "mimo-v2.6-pro"],
    });

    const opencode = catalog.groups.find((group) => group.key === "opencode")!.models;
    expect(opencode.filter((id) => id === "opencode/mimo-v2.6-pro")).toHaveLength(1);
  });

  it.skipIf(!providerDeclared("experiential"))(
    "attributes every row to the provider whose group shows it",
    () => {
      // The row values come from `deriveModelCatalog` and the provider tags from
      // `modelOwnerProvider`; this pins the two to the same answer, so a row can
      // never read `OC` under an OpenAI header.
      const sources = {
        opencodeModels: ["mimo-v2.6-pro", "deepseek-v4-flash", "big-pickle"],
        providerCatalogs: {
          experiential: { models: ["gpt-5.6-luna", "glm-5.3", "fable-9"], source: "live" as const },
        },
      };
      const catalog = deriveModelCatalog(sources);
      const hints = modelProviderHints(sources);

      for (const group of catalog.groups) {
        const provider = providerForModelGroup(group.key)?.providerId;
        for (const row of group.models) {
          expect({ row, owner: modelOwnerProvider(row, hints) }).toEqual({ row, owner: provider });
        }
      }
    },
  );

  it.skipIf(!providerDeclared("experiential"))(
    "keeps a gateway row bare only when no tier catalog routes it elsewhere",
    () => {
      // OpenCode's Go tier routes ids its Zen row list omits (models.dev syncs
      // the `-free` Zen ids), so an Experiential row for the same wire id must
      // carry the gateway qualifier instead of reading as an OpenCode model.
      const sources = {
        opencodeModels: ["deepseek-v4.1-flash-free", "space-bunny-free", "big-pickle"],
        providerCatalogs: {
          experiential: {
            models: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"],
            source: "live" as const,
          },
        },
      };
      const catalog = deriveModelCatalog(sources);
      const hints = modelProviderHints(sources);

      const experiential = catalog.groups.find((group) => group.key === "experiential")!.models;
      expect(experiential).toContain("experiential/deepseek-v4.1-flash");
      expect(experiential).not.toContain("deepseek-v4.1-flash");
      expect(modelOwnerProvider("experiential/deepseek-v4.1-flash", hints)).toBe("experiential");
      // An id only the gateway serves keeps its bare, unqualified row.
      expect(experiential).toContain("deepseek-v4.1-flash-1017");
      // What the picker prints for each row: the gateway tag, not OpenCode's.
      expect(modelDisplayLabel("experiential/deepseek-v4.1-flash", hints)).toMatch(/^EXP /);
      expect(modelDisplayLabel("deepseek-v4.1-flash-1017", hints)).toMatch(/^EXP /);
    },
  );
});
