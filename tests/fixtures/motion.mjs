// Scripted replies for the Motion director tests.
export const BUILDER = "fixture/motion";
export const REPAIR = "tencent/hy4-flash";
export const chat = [BUILDER, REPAIR].map(id => ({
  id, capabilities: { vision: true }, context_length: 131072, max_output_tokens: 32768,
  pricing: { prompt: 0.1, completion: 0.2, currency: "USD", unit: "per_million_tokens" },
}));

const fence = (language, text) => ["```" + language, text, "```"].join("\n");
export const diff = (file, before, after) => fence("diff", `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}`);
export const graph = (type, fields) => ({
  v: 1, links: [],
  nodes: [{ id: "result", type, name: "Result", fields: { model: BUILDER, prompt: "Move in an orbit", plan: '{"size":18}', ...fields } }],
});
