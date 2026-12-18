import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Projects } from "../server/projects.js";
import { Store } from "../server/store.js";
import { Studio } from "../server/studio.js";
import { createHttpServer } from "../server/http.js";
import { launcher } from "../server/launcher.js";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "studio-browser-"));
const projects = new Projects(root); await projects.init();
const studio = new Studio(new Store(path.join(root,"projects","fixture"),"folder"), {
  async status() { return { available: true }; },
  async run(call) {
    if (call.prompt.startsWith("Validate the current project against its specification")) {
      const documents = JSON.parse(await fs.readFile(path.join(call.cwd, "spec", "index.json"), "utf8"));
      const document = documents.find((item: { section: string }) => item.section === "Features");
      const spec = await fs.readFile(path.join(call.cwd, document.path), "utf8");
      const requirement = spec.includes("Export saved reports as CSV.") ? "Export saved reports as CSV" : "Review the saved requirements";
      return { status: "completed", summary: JSON.stringify({ documents: documents.map((item: { id: string }) => ({ documentId: item.id, findings: item.id === document.id ? [
        { requirement, status: "missing", requiredChange: "Add an Export CSV action.", evidence: "No CSV export was found in the project source.", files: [] },
        { requirement: "Launch from the project folder", status: "partial", requiredChange: "Implement the project launcher.", evidence: "The project still uses its starter launcher.", files: [launcher().filename] },
        { requirement: "Provide a launcher file", status: "implemented", requiredChange: null, evidence: "The launcher exists in the project root.", files: [launcher().filename] },
      ] : [] })) }), requirements: [], findings: [] };
    }
    if (call.prompt.startsWith("Help the user write one specification")) {
      const context = JSON.parse(await fs.readFile(path.join(call.cwd, "context.json"), "utf8"));
      const type = context.block?.type ?? "image";
      if (type === "image") {
        await fs.writeFile(path.join(call.cwd, "generated-image.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=", "base64"));
        return { status: "completed", summary: JSON.stringify({ imagePath: "generated-image.png", alt: "AI blue circle" }), requirements: [], findings: [] };
      }
      const content = type === "list" ? { items: ["Generated first item", "Generated second item"] }
        : type === "table" ? { rows: [["Name", "Purpose"], ["Generated row", "Example"]] }
        : { text: "AI revised specification content" };
      return { status: "completed", summary: JSON.stringify(content), requirements: [], findings: [] };
    }
    call.onSession(call.sessionId ?? (await import("node:crypto")).randomUUID());
    call.onEvent(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"I’m arranging the navigation."}}));
    await new Promise(resolve => setTimeout(resolve, 100));
    call.signal.throwIfAborted();
    if (call.writable) await fs.writeFile(path.join(call.cwd, "index.txt"), "Browser fixture output");
    return { status: "completed", summary: "Fixture stage complete", requirements: [], findings: [], skippedChecks: call.prompt.startsWith("Implement the changes described") ? [{ check: "Browser visuals", command: "npm run test:e2e", reason: "sandbox-restriction", evidence: "Fixture browser launch permission denied before execution" }] : [] };
  }
});
await studio.init(); await projects.opened(studio.store);
const app = createHttpServer(studio, process.cwd(), { dev: process.argv.includes("--dev"), projects });
await app.listen(4319);
console.log("Browser test workspace at http://127.0.0.1:4319");
async function close() {
 await app.close(); await fs.rm(root, { recursive: true, force: true }); process.exit();
}
process.on("SIGINT", close); process.on("SIGTERM", close);
