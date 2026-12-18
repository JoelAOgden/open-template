import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Store } from "../server/store.js";
import { Studio } from "../server/studio.js";
import { codexArguments, type CodexCall } from "../server/codex-cli.js";
import { GitWorkspace } from "../server/workflow/git-workspace.js";

const exec = promisify(execFile);
const options = { fullSpec: false, source: "project" as const };
const completed = { status: "completed" as const, summary: "Implement the requested behavior", requirements: [], findings: [] };

async function fixture(t: TestContext, run: (call: CodexCall) => Promise<void>, existing = true) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "studio-git-run-")));
  const git = async (...args: string[]) => (await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args], { cwd: root })).stdout.trim();
  const studio = new Studio(new Store(root, "folder"), {
    async status() { return { available: true }; },
    async run(call) { await run(call); call.signal.throwIfAborted(); return completed; },
  });
  t.after(async () => { await studio.close(); await fs.rm(root, { recursive: true, force: true }); });
  if (existing) {
    await git("init", "--initial-branch=main");
    await fs.writeFile(path.join(root, ".gitignore"), "/cache/\n");
    await fs.writeFile(path.join(root, "AGENTS.md"), "Existing repository instructions\n");
    await fs.writeFile(path.join(root, "helper.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.writeFile(path.join(root, "app.txt"), "before");
    await fs.writeFile(path.join(root, "retired.txt"), "remove");
    await git("add", "--", ".gitignore", "AGENTS.md", "helper.sh", "app.txt", "retired.txt");
    await git("commit", "--no-gpg-sign", "-m", "Original project history");
  }
  await studio.init();
  return { root, studio, git };
}

test("Codex edits the live Git tree, can read its history and leaves one local commit", async t => {
  const { studio, root, git } = await fixture(t, async call => {
    assert.equal(call.cwd, root);
    assert.match(await git("log", "-1", "--format=%s"), /Original project history/);
    assert.match(call.prompt, /frozen project guidance/);
    const args = codexArguments(call).join(" ");
    assert.match(args, /\.project-studio"="read"/);
    assert.doesNotMatch(args, /sandbox_mode=/);
    await fs.writeFile(path.join(root, "app.txt"), "after");
    await fs.rm(path.join(root, "retired.txt"), { force: true });
    await fs.writeFile(path.join(root, "new.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  });
  const original = await fs.stat(path.join(root, "helper.sh"));
  const start = await git("rev-parse", "HEAD");
  const run = await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  const saved = studio.workflows.active!;
  assert.equal(run.direct, true);
  assert.equal(saved.status, "accepted", saved.error);
  assert.equal(studio.store.state.appliedGitCommit, saved.git?.commit);
  assert.deepEqual(studio.store.state.revisions?.map(({ n, hash, workflowId }) => ({ n, hash, workflowId })), [
    { n: 1, hash: saved.snapshot.hash, workflowId: run.id },
  ]);
  assert.equal(await git("rev-parse", "HEAD^"), start);
  assert.equal(await git("show", "HEAD:app.txt"), "after");
  assert.equal(await git("show", "HEAD:AGENTS.md"), "Existing repository instructions");
  assert.match(await git("ls-tree", "HEAD", "new.sh"), process.platform === "win32" ? /100644/ : /100755/);
  await assert.rejects(fs.access(path.join(root, "retired.txt")));
  assert.match(await git("log", "-1", "--format=%B"), /Implement the requested behavior/);
  assert.equal(await git("status", "--porcelain"), "");
  const after = await fs.stat(path.join(root, "helper.sh"));
  assert.equal(after.ino, original.ino);
  assert.equal(after.mode, original.mode);
  await assert.rejects(fs.access(path.join(studio.store.dataDir, "workflows", run.id, "project", "output")));
  await studio.workflows.rollback(run.id);
  assert.equal(await git("rev-parse", "HEAD^"), saved.git!.commit);
  assert.equal(await git("show", "HEAD:app.txt"), "before");
  assert.equal(await git("show", "HEAD:retired.txt"), "remove");
  await assert.rejects(fs.access(path.join(root, "new.sh")));
  assert.equal(studio.store.state.appliedSnapshotHash, null);
  assert.equal(studio.store.state.revisions?.length ?? 0, 0);
});

test("Cancel stops the live run, restores tracked files and removes new untracked files", async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { studio, root, git } = await fixture(t, async call => {
    await fs.writeFile(path.join(root, "app.txt"), "partial");
    await fs.writeFile(path.join(root, "new.txt"), "uncommitted");
    await fs.writeFile(path.join(root, ".gitignore"), "/generated/\n");
    await fs.mkdir(path.join(root, "generated"));
    await fs.writeFile(path.join(root, "generated", "temporary.txt"), "ignored during run");
    await fs.writeFile(path.join(root, "cache", "addition.txt"), "new in a pre-existing ignored folder");
    started();
    await new Promise<void>(resolve => call.signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  await fs.mkdir(path.join(root, "cache"));
  await fs.writeFile(path.join(root, "cache", "keep.txt"), "pre-existing");
  const start = await git("rev-parse", "HEAD");
  const run = await studio.workflows.create(options);
  await ready;
  assert.equal(await fs.readFile(path.join(root, "app.txt"), "utf8"), "partial");
  await studio.workflows.cancel(run.id);
  assert.equal(studio.workflows.active!.cancelled, true);
  assert.equal(await git("rev-parse", "HEAD"), start);
  assert.equal(await fs.readFile(path.join(root, "app.txt"), "utf8"), "before");
  await assert.rejects(fs.access(path.join(root, "new.txt")));
  await assert.rejects(fs.access(path.join(root, "generated", "temporary.txt")));
  assert.equal(await fs.readFile(path.join(root, "cache", "keep.txt"), "utf8"), "pre-existing");
  assert.equal(await git("status", "--porcelain"), "");
  assert.equal(studio.store.state.appliedSnapshotHash, null);
});

test("dirty source blocks direct editing before the agent runs", async t => {
  const { studio, root } = await fixture(t, async () => assert.fail("Agent should not run"));
  await fs.writeFile(path.join(root, "app.txt"), "user edits");
  await assert.rejects(studio.workflows.create(options), /Commit or stash/);
  assert.equal(await fs.readFile(path.join(root, "app.txt"), "utf8"), "user edits");
});

test("editing .gitignore never commits local files or directories ignored at the start", async t => {
  const { studio, root, git } = await fixture(t, async () => {
    await fs.writeFile(path.join(root, ".gitignore"), "/build/\n");
    await fs.writeFile(path.join(root, "app.txt"), "after");
    await fs.writeFile(path.join(root, "new.txt"), "new source");
  });
  await fs.writeFile(path.join(root, ".gitignore"), "/cache/\n/local-config.json\n");
  await git("add", ".gitignore");
  await git("commit", "--no-gpg-sign", "-m", "Ignore local configuration");
  await fs.writeFile(path.join(root, "local-config.json"), '{"local":true}');
  await fs.mkdir(path.join(root, "cache"));
  await fs.writeFile(path.join(root, "cache", "local.txt"), "local-only");
  await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  const run = studio.workflows.active!;
  assert.equal(run.status, "accepted", run.error);
  assert.equal(await git("show", "HEAD:new.txt"), "new source");
  assert.equal(await git("ls-tree", "-r", "--name-only", "HEAD", "cache", "local-config.json"), "");
  assert.ok(!run.changedFiles.some(change => /^(cache\/|local-config\.json$)/.test(change.path)));
  assert.equal(await fs.readFile(path.join(root, "local-config.json"), "utf8"), '{"local":true}');
});

test("an assume-unchanged edit cannot advance the specification without entering the Git commit", async t => {
  let calls = 0;
  const { studio, root, git } = await fixture(t, async () => {
    calls++;
    await fs.writeFile(path.join(root, "app.txt"), "after");
  });
  const start = await git("rev-parse", "HEAD");
  await git("update-index", "--assume-unchanged", "app.txt");
  const run = await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  const attempts = calls;
  assert.equal(studio.workflows.active!.status, "failed");
  assert.match(studio.workflows.active!.error!, /app\.txt/);
  assert.equal(await git("rev-parse", "HEAD"), start);
  assert.equal(studio.store.state.appliedSnapshotHash, null);
  assert.equal(await fs.readFile(path.join(root, "app.txt"), "utf8"), "after");
  await git("update-index", "--no-assume-unchanged", "app.txt");
  await studio.workflows.retryApply(run.id);
  assert.equal(calls, attempts);
  assert.equal(await git("show", "HEAD:app.txt"), "after");
  assert.equal(studio.workflows.active!.status, "accepted");
});

test("a Git branch without the applied build starts from the full specification", async t => {
  const { studio, root, git } = await fixture(t, async () => {
    await fs.writeFile(path.join(root, "app.txt"), "built");
  });
  await git("branch", "before-studio-build");
  await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  assert.equal(studio.workflows.active!.status, "accepted", studio.workflows.active!.error);
  // Saved direct runs can predate the appliedGitCommit field.
  delete studio.store.state.appliedGitCommit;
  await git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Follow-up commit");
  await assert.rejects(studio.workflows.create(options), /No definition changes/);
  await git("switch", "before-studio-build");
  assert.equal(await git("show", "HEAD:app.txt"), "before");
  const run = await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  assert.equal(run.pipelineMode, "first-project");
  assert.equal(studio.workflows.active!.status, "accepted", studio.workflows.active!.error);
  assert.equal(await git("show", "HEAD:app.txt"), "built");
});

test("building a new project initializes its local baseline on explicit Build", async t => {
  const { studio, root, git } = await fixture(t, async () => {
    await fs.writeFile(path.join(root, "app.txt"), "new project");
  }, false);
  await assert.rejects(fs.access(path.join(root, ".git")));
  await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  assert.equal(studio.workflows.active!.status, "accepted", studio.workflows.active!.error);
  assert.equal(await git("log", "-1", "HEAD^", "--format=%s"), "open-template: Initialize project");
  assert.equal(await git("show", "HEAD:app.txt"), "new project");
});

test("an older project gets a local source commit that Cancel can restore", async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { studio, root, git } = await fixture(t, async call => {
    assert.equal(call.cwd, root);
    assert.equal(await git("show", "HEAD:app.txt"), "original code");
    const tracked = (await git("ls-files")).split("\n");
    assert.ok(tracked.includes(".gitignore"));
    assert.ok(tracked.includes("app.txt"));
    assert.ok(!tracked.some(file => /^(?:\.env|\.project-studio|\.agents|AGENTS\.md|node_modules|local-config\.json)/.test(file)));
    await fs.writeFile(path.join(root, "app.txt"), "partial edit");
    await fs.writeFile(path.join(root, "new.txt"), "partial addition");
    started();
    await new Promise<void>(resolve => call.signal.addEventListener("abort", () => resolve(), { once: true }));
  }, false);
  await fs.writeFile(path.join(root, "app.txt"), "original code");
  await fs.writeFile(path.join(root, ".gitignore"), "/local-config.json\n!/.env.example\n");
  await fs.writeFile(path.join(root, "local-config.json"), "local settings");
  await fs.writeFile(path.join(root, ".env"), "local value");
  await fs.writeFile(path.join(root, ".env.example"), "example value");
  await fs.mkdir(path.join(root, "node_modules"));
  await fs.writeFile(path.join(root, "node_modules", "dependency.js"), "dependency");
  const applied = await studio.store.snapshot();
  await studio.store.saveAppliedSnapshot(applied);
  studio.store.state.appliedSnapshotHash = applied.hash;
  await studio.store.saveState();

  const run = await studio.workflows.create(options);
  await Promise.race([ready, studio.workflows.waitForIdle().then(() => assert.fail(studio.workflows.active?.error))]);
  assert.equal(run.direct, true);
  assert.equal(await git("remote"), "");
  await studio.workflows.cancel(run.id);
  assert.equal(await git("rev-list", "--count", "HEAD"), "1");
  assert.equal(await fs.readFile(path.join(root, "app.txt"), "utf8"), "original code");
  assert.equal(await fs.readFile(path.join(root, "local-config.json"), "utf8"), "local settings");
  assert.equal(await fs.readFile(path.join(root, ".env"), "utf8"), "local value");
  assert.equal(await fs.readFile(path.join(root, ".env.example"), "utf8"), "example value");
  await assert.rejects(fs.access(path.join(root, "new.txt")));
  assert.equal(studio.store.state.appliedSnapshotHash, applied.hash);
});

test("an interrupted initial snapshot leaves an older project ready to retry", async t => {
  const { studio, root, git } = await fixture(t, async () => {}, false);
  await fs.writeFile(path.join(root, "app.txt"), "original code");
  const initialSource = await studio.store.projectManifest();
  await fs.writeFile(path.join(root, "app.txt"), "newer code");
  const workspace = new GitWorkspace(root);
  await assert.rejects(workspace.begin(initialSource), /changed while initializing Git/);
  await assert.rejects(fs.access(path.join(root, ".git")));
  await workspace.begin(await studio.store.projectManifest());
  assert.equal(await git("show", "HEAD:app.txt"), "newer code");
});

test("restart finalizes a published Git commit without creating a second commit", async t => {
  const { studio, root, git } = await fixture(t, async () => {
    await fs.writeFile(path.join(root, "app.txt"), "ready");
  });
  studio.store.saveAppliedSnapshot = async () => { throw new Error("Interrupted after publishing Git commit"); };
  await studio.workflows.create(options);
  await studio.workflows.waitForIdle();
  assert.equal(studio.workflows.active!.status, "failed");
  const commit = await git("rev-parse", "HEAD");
  assert.equal(commit, studio.workflows.active!.git!.commit);
  const reopened = new Studio(new Store(root, "folder"), {
    async status() { return { available: true }; },
    async run() { throw new Error("Agent should not be called again"); },
  });
  t.after(() => reopened.close());
  await reopened.init();
  assert.equal(reopened.workflows.active!.status, "accepted");
  assert.equal(reopened.store.state.appliedSnapshotHash, reopened.workflows.active!.snapshot.hash);
  assert.equal(reopened.store.state.revisions?.length, 1);
  assert.equal(await git("rev-parse", "HEAD"), commit);
});

test("Cancel preserves newer commits and working tree changes if HEAD moves", async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { studio, root, git } = await fixture(t, async call => {
    await fs.writeFile(path.join(root, "app.txt"), "partial");
    started();
    await new Promise<void>(resolve => call.signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const run = await studio.workflows.create(options);
  await ready;
  await git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Newer user commit");
  const newer = await git("rev-parse", "HEAD");
  await assert.rejects(studio.workflows.cancel(run.id), /Git HEAD changed/);
  assert.equal(await git("rev-parse", "HEAD"), newer);
  assert.equal(await fs.readFile(path.join(root, "app.txt"), "utf8"), "partial");
});

test("a refused cancellation can be closed without resetting Git or consuming the specification", async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let pause = true;
  const { studio, root, git } = await fixture(t, async call => {
    if (!pause) return;
    await fs.writeFile(path.join(root, "app.txt"), "committed by the user");
    started();
    await new Promise<void>(resolve => call.signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const run = await studio.workflows.create(options);
  await ready;
  await git("add", "app.txt");
  await git("commit", "--no-gpg-sign", "-m", "Keep current work");
  const newer = await git("rev-parse", "HEAD");
  await assert.rejects(studio.workflows.cancel(run.id), /Git HEAD changed/);
  const reopened = new Studio(new Store(root, "folder"), studio.agent);
  t.after(() => reopened.close());
  await reopened.init();
  await reopened.workflows.dismiss(run.id);
  assert.equal(reopened.workflows.active!.status, "dismissed");
  assert.equal(reopened.store.state.appliedSnapshotHash, null);
  assert.equal(await git("rev-parse", "HEAD"), newer);
  assert.equal(await git("show", "HEAD:app.txt"), "committed by the user");
  pause = false;
  await reopened.workflows.create(options);
  await reopened.workflows.waitForIdle();
  assert.equal(reopened.workflows.active!.status, "accepted", reopened.workflows.active!.error);
});
