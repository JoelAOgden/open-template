import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Studio } from "../server/studio.js";
import { Store, paragraph } from "../server/store.js";
import { createHttpServer } from "../server/http.js";
import { SpecValidation } from "../server/spec-validation.js";
import type { CodexCall } from "../server/codex-cli.js";
import type { ValidationView } from "../shared/spec-validation.js";

type ReviewDocument = { id: string; title: string; section: string; path: string };
const validResult = (summary: string) => ({ status: "completed" as const, summary, findings: [], requirements: [] });
const documentIndex = async (call: CodexCall) => JSON.parse(
  await fs.readFile(path.join(call.cwd, "spec", "index.json"), "utf8"),
) as ReviewDocument[];

async function fixture(t: TestContext, run: (call: CodexCall) => Promise<ReturnType<typeof validResult>>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "spec-validation-test-"));
  const studio = new Studio(new Store(root, "folder"), {
    async status() { return { available: true }; },
    run,
  });
  await studio.init();
  await fs.writeFile(path.join(root, "index.txt"), "Dashboard view");
  await fs.writeFile(path.join(root, ".env"), "local fixture value");
  const [features, design] = studio.store.project.documents;
  await studio.store.saveDocument(features.id, { ...features, nodes: [paragraph("Users can export a report.")] });
  await studio.store.saveDocument(design.id, { ...design, nodes: [paragraph("Show a dashboard.")] });
  t.after(async () => { await studio.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, studio, features };
}

async function afterReview(read: () => Promise<ValidationView>) {
  const timeout = AbortSignal.timeout(5000);
  for (;;) {
    const state = await read();
    if (state.status !== "running") return state;
    await delay(15, undefined, { signal: timeout });
  }
}

test("validation reviews saved documents against an isolated read-only source and persists findings", async t => {
  const { root, studio, features } = await fixture(t, async call => {
    assert.equal(call.writable, false);
    assert.equal(call.browser, false);
    assert.equal(call.skipGitRepoCheck, true);
    assert.equal(call.settings.provider, "gemini");
    assert.notEqual(call.cwd, root);
    assert.equal(await fs.readFile(path.join(call.cwd, "source", "index.txt"), "utf8"), "Dashboard view");
    await assert.rejects(fs.access(path.join(call.cwd, "source", ".env")));
    const docs = await documentIndex(call);
    const feature = docs.find(document => document.id === features.id)!;
    assert.match(await fs.readFile(path.join(call.cwd, feature.path), "utf8"), /export a report/);
    return validResult(JSON.stringify({ documents: [
      { documentId: feature.id, findings: [
        { requirement: "Export a report", status: "missing", evidence: "The dashboard has no export action.", files: ["index.txt"] },
        { requirement: "Download a report", status: "implemented", evidence: "There is a download handler.", files: ["missing.ts"] },
      ] },
    ] }));
  });
  await studio.store.saveSettings({ provider: "gemini", model: null, reasoning: null });
  assert.deepEqual(await studio.specValidation.view(), { status: "idle" });
  assert.deepEqual(studio.specValidation.start(), { status: "running" });
  assert.throws(() => studio.specValidation.start(), /already running/);
  const result = await afterReview(() => studio.specValidation.view());
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.stale, false);
  assert.equal(result.report.provider, "gemini");
  const feature = result.report.documents.find(document => document.id === features.id)!;
  assert.deepEqual(feature.findings.map(finding => finding.status), ["missing", "unverified"]);
  assert.deepEqual(feature.findings[0].files, ["index.txt"]);
  assert.deepEqual(feature.findings[1].files, []);
  assert.equal(result.report.documents.find(document => document.section === "Design")?.findings[0].status, "unverified");
  assert.equal(await fs.readFile(path.join(root, "index.txt"), "utf8"), "Dashboard view");
  assert.equal(studio.store.state.appliedSnapshotHash, null);
  const reopened = new SpecValidation(studio.store);
  assert.deepEqual(await reopened.view(), result);
  await fs.writeFile(path.join(root, "index.txt"), "New dashboard");
  const stale = await reopened.view();
  assert.equal(stale.status, "completed");
  assert.equal(stale.stale, true);
});

test("the local API protects validation and marks a report stale when edits arrive during the review", async t => {
  let started!: () => void;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const done = new Promise<void>(resolve => { finish = resolve; });
  const { studio, features, root } = await fixture(t, async call => {
    const [document] = await documentIndex(call);
    started();
    await done;
    return validResult(JSON.stringify({ documents: [{ documentId: document.id, findings: [
      { requirement: "Export reports", status: "missing", evidence: "No report export was found.", files: [] },
    ] }] }));
  });
  t.after(() => finish());
  const app = createHttpServer(studio, root);
  t.after(() => app.close());
  const address = `http://127.0.0.1:${await app.listen(0)}`;
  const endpoint = `${address}/api/spec-validation`;
  assert.equal((await fetch(endpoint)).status, 403);
  const { token } = await (await fetch(`${address}/api/bootstrap`)).json();
  const headers = { "X-Studio-Token": token, "Content-Type": "application/json" };
  const request = async (url: string, method: string, body?: unknown) =>
    fetch(url, { headers, method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const initial = await request(endpoint, "POST", {});
  assert.equal(initial.status, 200);
  await ready;
  try {
    assert.equal((await request(`${address}/api/workflows`, "POST", { fullSpec: false, source: "project" })).status, 409);
    const doc = studio.store.project.documents.find(document => document.id === features.id)!;
    assert.equal((await request(`${address}/api/documents/${doc.id}`, "PUT", { ...doc, nodes: [paragraph("Export CSV.")] })).status, 200);
  } finally { finish(); }
  const result = await afterReview(async () => (await request(endpoint, "GET")).json());
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.stale, true);
});

test("cancelling validation stops the reviewer without recording a report", async t => {
  let started!: (scratch: string) => void;
  const ready = new Promise<string>(resolve => { started = resolve; });
  const { studio } = await fixture(t, async call => {
    started(call.cwd);
    await new Promise<void>(resolve => call.signal.addEventListener("abort", () => resolve(), { once: true }));
    return validResult('{"documents":[]}');
  });
  studio.specValidation.start();
  const scratch = await ready;
  await studio.specValidation.stop();
  assert.deepEqual(await studio.specValidation.view(), { status: "cancelled" });
  await assert.rejects(fs.access(scratch));
  assert.deepEqual(await new SpecValidation(studio.store).view(), { status: "idle" });
});
