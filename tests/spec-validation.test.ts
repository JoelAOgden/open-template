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
    const marker = `[[reviewed:${feature.id}]]`;
    const message = (content: string, role = "assistant") => call.onEvent(JSON.stringify({ type: "message", role, content, delta: true }));
    call.onEvent(JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: marker } }));
    message(marker, "user");
    message("[[reviewed:00000000-0000-4000-8000-000000000000]]");
    message(marker.slice(0, 21));
    assert.deepEqual(await studio.specValidation.view(), { status: "running" });
    message(marker.slice(21));
    message(marker);
    assert.deepEqual(await studio.specValidation.view(), { status: "running", progress: { reviewed: 1, total: docs.length } });
    // A streamed CLI can return the interim messages before the final JSON.
    return validResult(marker + JSON.stringify({ documents: docs.map(document => ({
      documentId: document.id,
      findings: document.id === feature.id
        ? [{ requirement: "Export a report", status: "missing", requiredChange: "Add an export action to the dashboard.", evidence: "The dashboard has no export action.", files: ["index.txt"] }]
        : [{ requirement: "Show a dashboard", status: "implemented", requiredChange: null, evidence: "The dashboard view is present.", files: ["index.txt"] }],
    })) }));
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
  assert.deepEqual(feature.findings.map(finding => finding.status), ["missing"]);
  assert.deepEqual(feature.findings[0].files, ["index.txt"]);
  assert.equal(feature.findings[0].requiredChange, "Add an export action to the dashboard.");
  assert.equal(result.report.documents.find(document => document.section === "Design")?.findings[0].status, "implemented");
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
    const documents = await documentIndex(call);
    started();
    await done;
    return validResult(JSON.stringify({ documents: documents.map((document, index) => ({ documentId: document.id, findings: index === 0 ? [
      { requirement: "Export reports", status: "missing", requiredChange: "Add report export.", evidence: "No report export was found.", files: [] },
    ] : [] })) }));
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
  const fix = await request(`${endpoint}/fix`, "POST", { checkedAt: result.report.checkedAt });
  assert.equal(fix.status, 409);
  assert.match(await fix.text(), /changed after the review/);
  assert.equal(studio.workflows.active, null);
});

test("an incomplete or unsupported review cannot finish as an implementation verdict", async t => {
  let omitted = true;
  const { studio } = await fixture(t, async call => {
    const documents = await documentIndex(call);
    const findings = [{ requirement: "Report export", status: "implemented", requiredChange: null, evidence: "An export handler exists.", files: ["missing.ts"] }];
    return validResult(JSON.stringify({ documents: (omitted ? documents.slice(0, 1) : documents).map(document => ({ documentId: document.id, findings })) }));
  });
  studio.specValidation.start();
  const incomplete = await afterReview(() => studio.specValidation.view());
  assert.equal(incomplete.status, "failed");
  assert.match(incomplete.error, /every specification document/);
  omitted = false;
  studio.specValidation.start();
  const unsupported = await afterReview(() => studio.specValidation.view());
  assert.equal(unsupported.status, "failed");
  assert.match(unsupported.error, /valid source reference/);
});

test("fix findings initializes Git and starts one focused implementation run on an older project", async t => {
  let implementationCalls = 0;
  const { studio, root } = await fixture(t, async call => {
    if (call.writable) {
      implementationCalls++;
      assert.equal(call.browser, false);
      assert.equal(call.directGit, true);
      const reference = call.prompt.match(/address the required changes in (".*?validation-fixes\.json")/)?.[1];
      assert.ok(reference);
      const { documents } = JSON.parse(await fs.readFile(JSON.parse(reference), "utf8"));
      assert.equal(documents.length, 1);
      assert.equal(documents[0].findings[0].requiredChange, "Add CSV export.");
      await fs.writeFile(path.join(call.cwd, "index.txt"), "Dashboard with CSV export");
      return validResult("Added CSV export.");
    }
    const documents = await documentIndex(call);
    return validResult(JSON.stringify({ documents: documents.map((document, index) => ({
      documentId: document.id,
      findings: index === 0
        ? [{ requirement: "Export reports", status: "partial", requiredChange: "Add CSV export.", evidence: "The report view exists without an export action.", files: ["index.txt"] }]
        : [{ requirement: "Show a dashboard", status: "implemented", requiredChange: null, evidence: "The dashboard view is present.", files: ["index.txt"] }],
    })) }));
  });
  const snapshot = await studio.store.snapshot();
  await studio.store.saveAppliedSnapshot(snapshot);
  studio.store.state.appliedSnapshotHash = snapshot.hash;
  studio.specValidation.start();
  const result = await afterReview(() => studio.specValidation.view());
  assert.equal(result.status, "completed", JSON.stringify(result));

  const app = createHttpServer(studio, root);
  t.after(() => app.close());
  const address = `http://127.0.0.1:${await app.listen(0)}`;
  const { token } = await (await fetch(`${address}/api/bootstrap`)).json();
  const response = await fetch(`${address}/api/spec-validation/fix`, {
    method: "POST", headers: { "X-Studio-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ checkedAt: result.report.checkedAt }),
  });
  assert.equal(response.status, 200, await response.text());
  await studio.workflows.waitForIdle();
  assert.equal(studio.workflows.active?.status, "accepted", studio.workflows.active?.error);
  assert.ok(studio.workflows.active?.git?.commit);
  assert.equal(implementationCalls, 1);
  assert.equal(await fs.readFile(path.join(root, "index.txt"), "utf8"), "Dashboard with CSV export");
  const previous = await studio.specValidation.view();
  assert.equal(previous.status, "completed");
  assert.equal(previous.stale, true);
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
