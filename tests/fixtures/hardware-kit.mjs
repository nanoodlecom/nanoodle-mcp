// Script the SDK's external kit protocol. The code in a job is only text.
import { readFileSync } from "node:fs";
import { animatedMesh } from "./patchling.mjs";

const job = JSON.parse(readFileSync(0, "utf8"));
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// Empty archive. The executor adds report.txt with its own verdict.
const files = "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==";
function answer() {
  if (job.do === "hello") {
    if (job.step === "case" && process.env.FIXTURE_FLAT_KIT === "1")
      return { error: { code: "missing-tool", message: "PRIVATE 3D failure" } };
    return {};
  }
  if (job.do === "contract") return { text: "Fixture " + job.step + " contract" };
  if (job.do === "circuit" || job.do === "case") {
    const ok = !job.code.includes("missing LED");
    const outputs = { model: animatedMesh(), ...(ok && { files }) };
    if (job.do === "case") {
      if (!JSON.parse(job.circuit).board || !job.mesh) throw Error("expected a board and mesh");
      outputs.image = image;
    } else {
      const circuit = JSON.stringify({ format: "nanoodle-circuit/1", code: job.code, board: { width: 20, height: 10 },
        status: ok ? "passed" : "failed", parts: [], nets: [] });
      Object.assign(outputs, { board: image, schematic: image, circuit, parts: "LED D1", netlist: "D1.anode" });
    }
    return { checks: { lamp: { ok, why: ok ? "LED found" : "LED missing" } }, outputs, report: "Kit report" };
  }
  throw Error("unexpected kit operation");
}
process.stdout.write(JSON.stringify({ api: 1, ...answer() }));
