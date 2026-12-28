// Use the executor's own port names and parsers. In particular, "no" and
// "yes" are ordinary Split outputs, and are gates only on Compare or Decide.
import { topoSort } from "nanoodle";

const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [
  { splitNames, splitText, checkNames }, { checkCompareValue, compareText },
  { broughtTo, sureText }, { endpointOutPort },
] = await Promise.all(["split-text", "compare", "planned-settings", "endpoint"].map(sdk));

/** A dynamic port has one specific type for the duration of a hosted run.
 * The settings that declare its name and type are literal, never wires. */
export function hostedOutputType(source, port) {
  if (source.type === "split") return splitNames(source.fields).includes(port) ? "text" : null;
  if (source.type === "endpoint") {
    try {
      const out = endpointOutPort(source);
      return port === out.name ? out.type : null;
    } catch { return null; } // The endpoint admission check explains the invalid route.
  }
  return undefined;
}

/** Preflight known inputs before any model call. Leave generated answers
 * pending. A compare may route either way, so never substitute the answer
 * of a dead branch as the input to another step. */
export function inspectHostedLogic(graph, unresolved = new Set(), order = topoSort(graph)) {
  const problems = [];
  const known = new Map();
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const incoming = new Map(graph.nodes.map(n => [n.id, []]));
  for (const link of graph.links) incoming.get(link.to.node)?.push(link);
  const textOf = ({ from }) => {
    const source = byId.get(from.node);
    if (!source || unresolved.has(source.id)) return undefined;
    if (source.type === "split") return known.get(source.id)?.[from.port];
    return sureText(source, from.port, source.fields, incoming.get(source.id).length > 0);
  };
  for (const n of order) {
    if (n.type !== "split" && n.type !== "compare") continue;
    try {
      const links = incoming.get(n.id);
      const input = broughtTo("text", links, textOf);
      if (n.type === "split") {
        checkNames(n.fields);
        if (input !== undefined) known.set(n.id, splitText(n.fields, input ?? ""));
      } else {
        if (!links.some(l => l.to.port === "text")) throw new Error("Wire the text to compare into the text port.");
        // A wired threshold can come from a known input, another Split,
        // or a generated answer. An omitted optional wire leaves the field alone.
        const threshold = broughtTo("value", links, textOf);
        if (threshold === undefined) continue;
        const fields = threshold === null ? n.fields : { ...n.fields, value: threshold };
        checkCompareValue(fields);
        if (input !== undefined) compareText(fields, input ?? "");
      }
    } catch (error) {
      problems.push({ nodeId: n.id, type: n.type, code: "CANNOT_RUN", message: error.message });
    }
  }
  return { problems, splitOutputs: known };
}
