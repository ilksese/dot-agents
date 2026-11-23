/**
 * Assigns a model-level AI SDK to models on the global `magpie` provider.
 *
 * A model that already has a package keeps it. Otherwise the first matching
 * rule wins. Rules are ordered by SDK priority: Anthropic, Google, then
 * OpenAI. Matching is a case-insensitive substring of the raw model id.
 */
const PROVIDER_ID = "magpie"
const SDK_RULES = [
  { packageName: "aisdk:@ai-sdk/anthropic", keywords: ["claude"] },
  { packageName: "aisdk:@ai-sdk/google", keywords: ["google", "gemini"] },
  {
    packageName: "aisdk:@ai-sdk/openai",
    keywords: ["gpt", "codex", "grok", "deepseek", "qwen", "kimi", "glm", "tencent"],
  },
]

export function magpieModelPackage(modelID: string, currentPackage?: string): string | undefined {
  if (currentPackage) return undefined
  const id = modelID.toLowerCase()
  return SDK_RULES.find((rule) => rule.keywords.some((keyword) => id.includes(keyword)))?.packageName
}

interface MagpieModelDraft {
  package?: string
}

interface MagpieModelEditor {
  list(providerID?: string): Array<{ providerID: string; id: string; package?: string }>
  update(providerID: string, modelID: string, update: (model: MagpieModelDraft) => void): void
}

export interface MagpieContext {
  model: {
    transform(callback: (editor: MagpieModelEditor) => void): Promise<unknown>
  }
}

export default {
  id: "magpie",
  async setup(ctx: MagpieContext) {
    await ctx.model.transform((editor) => {
      for (const model of editor.list(PROVIDER_ID)) {
        const packageName = magpieModelPackage(model.id, model.package)
        if (!packageName) continue
        editor.update(model.providerID, model.id, (draft) => {
          if (!draft.package) draft.package = packageName
        })
      }
    })
  },
}
