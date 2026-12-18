import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { allowedEntry, AppError, changes, checkedPath, hash, manifest, manifestHash, relativeParts, type Manifest } from "../files.js";
import { cleanEnv } from "../processes.js";
import type { Workflow } from "../../shared/workflow.js";

type GitRun = NonNullable<Workflow["git"]>;
type TreeEntry = { mode: string; type: string; object: string };
const exec = promisify(execFile);
const managed = (file: string) => [".project-studio", ".agents", "agents.md", ".studio-tmp"].includes(file.split("/")[0].toLowerCase());
const sourcePath = (file: string) => !managed(file) && file.split("/").every(allowedEntry);
const untrackedLocalFile = (status: string, file: string) => status === "??" && !sourcePath(file);

function initiallyIgnored(run: GitRun, file: string) {
  const relative = file.replace(/\/$/, "");
  return run.ignored.some(entry => {
    const ignored = entry.replace(/\/$/, "");
    return relative === ignored || relative.startsWith(ignored + "/");
  });
}

class GitCommandError extends AppError {
  constructor(message: string, readonly exitCode?: number | string) { super(message, 409); }
}

export class GitWorkspace {
  constructor(private root: string, private gitDir?: string) {}

  private async git(...args: string[]): Promise<Buffer> {
    try {
      const location = this.gitDir ? [`--git-dir=${this.gitDir}`, `--work-tree=${this.root}`] : [];
      const { stdout } = await exec("git", [...location, "--literal-pathspecs", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        "-c", "commit.gpgSign=false", "-c", "user.name=open-template", "-c", "user.email=open-template@localhost", ...args], {
        cwd: this.root, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0" }, encoding: "buffer",
        maxBuffer: 24 * 1024 * 1024, windowsHide: true,
      });
      return stdout;
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stderr?: Buffer };
      if (e.code === "ENOENT") throw new AppError("Git is required for direct editing. Install Git and restart open-template.", 409);
      throw new GitCommandError(e.stderr?.toString().trim() || e.message, e.code);
    }
  }

  private async value(...args: string[]) { return (await this.git(...args)).toString().trimEnd(); }

  private async entries() {
    const raw = await this.git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none");
    const text = raw.toString();
    if (!Buffer.from(text).equals(raw)) throw new AppError("Git paths must be valid UTF-8.", 409);
    return text.split("\0").filter(Boolean).map(entry => ({ status: entry.slice(0, 2), file: entry.slice(3) }));
  }

  private async position() {
    const base = await this.value("rev-parse", "--verify", "HEAD").catch(() => {
      throw new AppError("Create an initial Git commit before building.", 409);
    });
    const branch = await this.value("symbolic-ref", "--quiet", "HEAD").catch(() => {
      throw new AppError("Check out a local Git branch before building.", 409);
    });
    return { base, branch };
  }

  async begin(source: Manifest): Promise<GitRun> {
    const dotGit = path.join(this.root, ".git");
    const entry = await fs.lstat(dotGit).catch(e => { if (e.code === "ENOENT") return null; throw e; });
    if (!entry) return this.initialize(source, dotGit);
    if (entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) {
      throw new AppError("The project has an unsafe .git entry.", 409);
    }
    return this.checkedBaseline(source);
  }

  private async initialize(source: Manifest, dotGit: string) {
    const scratchRoot = await checkedPath(this.root, ".studio-tmp");
    await fs.mkdir(scratchRoot, { recursive: true });
    const scratch = await fs.mkdtemp(path.join(scratchRoot, "git-init-"));
    const repository = path.join(scratch, "repository");
    const provisional = new GitWorkspace(this.root, repository);
    try {
      // Build and verify the initial commit before installing .git so a failed setup can be retried.
      await provisional.git("init", "--initial-branch=main");
      await provisional.excludeStudioFiles(await this.excludedPaths());
      const files = (await provisional.entries()).filter(({ status, file }) => status === "??" && sourcePath(file)).map(({ file }) => file);
      if (files.some(file => !Object.hasOwn(source, file)))
        throw new AppError("Git found unexpected source paths while initializing the project. Check the project folder and retry.", 409);
      await provisional.batches(["add"], files);
      const tree = await provisional.tree(await provisional.value("write-tree"));
      if (tree.size !== files.length)
        throw new AppError("Git staged unexpected files while initializing the project.", 409);
      await provisional.verifyTree(tree, files, source, file => `Git could not stage ${file} for the starting commit.`);
      await provisional.git("commit", "--allow-empty", "--no-gpg-sign", "-m", "open-template: Initialize project");
      const baseline = await provisional.checkedBaseline(source);
      if (manifestHash(await manifest(this.root, ["AGENTS.md"])) !== manifestHash(source))
        throw new AppError("Project files changed while initializing Git. Retry the build.", 409);
      const appeared = await fs.lstat(dotGit).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (appeared) throw new AppError("A Git repository appeared during setup. Retry the build to use it.", 409);
      await fs.rename(repository, dotGit);
      return baseline;
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  private async excludedPaths(dir = ""): Promise<string[]> {
    const excluded: string[] = [];
    for (const entry of await fs.readdir(path.join(this.root, dir), { withFileTypes: true })) {
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (managed(file) || entry.name === ".git") continue;
      if (!allowedEntry(entry.name)) {
        if (!/[\r\n]/.test(file)) excluded.push("/" + file.replace(/[\\*?\[\] ]/g, "\\$&"));
      } else if (entry.isDirectory()) {
        excluded.push(...await this.excludedPaths(file));
      }
    }
    return excluded;
  }

  private async checkedBaseline(source: Manifest): Promise<GitRun> {
    const top = await this.value("rev-parse", "--show-toplevel");
    if (await fs.realpath(top) !== await fs.realpath(this.root))
      throw new AppError("Open the Git repository root before building.", 409);
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"]) {
      const gitPath = await this.value("rev-parse", "--git-path", marker);
      if (await fs.lstat(path.resolve(this.root, gitPath)).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; }))
        throw new AppError("Finish the current Git operation before building.", 409);
    }
    const position = await this.position();
    const entries = await this.entries();
    if (entries.some(({ status, file }) => status !== "!!" && !untrackedLocalFile(status, file)))
      throw new AppError("Commit or stash your existing Git changes before building with Codex.", 409);
    const baseline = await this.tree(position.base);
    await this.verifyTree(baseline, this.trackedSource(baseline), source, file =>
      `Commit or stash your existing Git changes before building with Codex. The Git baseline differs from ${file}.`);
    await this.excludeStudioFiles();
    return { ...position, ignored: entries.filter(({ status, file }) => !managed(file) && (status === "!!" || untrackedLocalFile(status, file))).map(e => e.file) };
  }

  private async excludeStudioFiles(additional: string[] = []) {
    const common = await fs.realpath(path.resolve(this.root, await this.value("rev-parse", "--git-common-dir")));
    const file = await checkedPath(common, "info/exclude");
    const previous = await fs.readFile(file, "utf8").catch(e => { if (e.code === "ENOENT") return ""; throw e; });
    const entries = ["/.project-studio/", "/.agents/", "/.studio-tmp/", "/AGENTS.md", ...additional];
    const missing = entries.filter(entry => !previous.split(/\r?\n/).includes(entry));
    if (!missing.length) return;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `\n# Files excluded from open-template source\n${missing.join("\n")}\n`);
  }

  async head(run: GitRun) {
    const { base, branch } = await this.position();
    if (branch !== run.branch) throw new AppError("The Git branch changed during the run. Check out the starting branch to continue.", 409);
    return base;
  }

  async assertHead(run: GitRun, expected: string) {
    if (await this.head(run) !== expected) throw new AppError("Git HEAD changed since this run started. The app left your changes in place.", 409);
  }

  async containsCommit(head: string, commit: string) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return false;
    try {
      await this.git("rev-parse", "--verify", "--quiet", `${commit}^{commit}`);
      await this.git("merge-base", "--is-ancestor", commit, head);
      return true;
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return false;
      throw error;
    }
  }

  private async tree(ref: string) {
    const entries = await this.git("ls-tree", "-r", "-z", ref);
    return new Map(entries.toString().split("\0").filter(Boolean).map(entry => {
      const tab = entry.indexOf("\t");
      const [mode, type, object] = entry.slice(0, tab).split(" ");
      return [entry.slice(tab + 1), { mode, type, object }];
    }));
  }

  private trackedSource(tree: Map<string, TreeEntry>) {
    return [...tree].filter(([file, entry]) => entry.type === "blob" && sourcePath(file)).map(([file]) => file);
  }

  private async verifyTree(tree: Map<string, TreeEntry>, files: string[], source: Manifest, message: (file: string) => string) {
    const present = files.filter(file => Object.hasOwn(source, file));
    // Hash through Git so e.g. an end-of-line filter is treated the same as in git add.
    const hashes = (await this.batches(["hash-object"], present)).toString().split("\n");
    const objects = new Map(present.map((file, i) => [file, hashes[i]?.trim()]));
    const checkMode = process.platform !== "win32" &&
      await this.value("config", "--type=bool", "--default=true", "--get", "core.filemode") === "true";
    for (const file of files) {
      const entry = tree.get(file);
      if (!objects.has(file)) {
        if (entry) throw new AppError(message(file), 409);
        continue;
      }
      if (entry?.type !== "blob" || entry.object !== objects.get(file)) throw new AppError(message(file), 409);
      if (checkMode) {
        const stat = await fs.lstat(await checkedPath(this.root, file, true));
        if (entry.mode !== ((stat.mode & 0o100) ? "100755" : "100644")) throw new AppError(message(file), 409);
      }
    }
  }

  async fingerprint(source: Manifest) {
    const modes = process.platform === "win32" ? [] : await Promise.all(Object.keys(source).sort().map(async file =>
      (await fs.lstat(await checkedPath(this.root, file, true))).mode & 0o100));
    return hash(JSON.stringify([manifestHash(source), modes]));
  }

  async changes(run: GitRun, source: Manifest) {
    const old: Manifest = {}, current: Manifest = {};
    for (const { status, file } of await this.entries()) {
      if (!sourcePath(file) || status === "!!" || initiallyIgnored(run, file)) continue;
      if (status !== "??" && !status.includes("A")) old[file] = await this.git("show", `${run.base}:${file}`);
      if (source[file]) current[file] = source[file];
    }
    return changes(old, current);
  }

  private async batches(args: string[], files: string[]) {
    const output: Buffer[] = [];
    let batch: string[] = [], length = 0;
    for (const file of files) {
      if (length + file.length > 7000 && batch.length) {
        output.push(await this.git(...args, "--", ...batch));
        batch = []; length = 0;
      }
      batch.push(file); length += file.length + 3;
    }
    if (batch.length) output.push(await this.git(...args, "--", ...batch));
    return Buffer.concat(output);
  }

  async prepareCommit(run: GitRun, source: Manifest, message: string, details: string) {
    await this.assertHead(run, run.base);
    const paths = (await this.entries()).filter(({ status, file }) =>
      status !== "!!" && !(status === "??" && (managed(file) || initiallyIgnored(run, file))));
    for (const { file } of paths) {
      if (!sourcePath(file) || initiallyIgnored(run, file) || !relativeParts(file).every(allowedEntry))
        throw new AppError(`The run changed a file outside the managed source: ${file}.`, 409);
    }
    const files = paths.map(e => e.file);
    const base = await this.tree(run.base);
    await this.batches(["add", "-A"], files);
    const tree = await this.value("write-tree");
    const staged = await this.tree(tree);
    const permitted = new Set([...this.trackedSource(base), ...files]);
    for (const file of new Set([...base.keys(), ...staged.keys()])) {
      if (!permitted.has(file) && (base.get(file)?.object !== staged.get(file)?.object || base.get(file)?.mode !== staged.get(file)?.mode))
        throw new AppError(`Git staged a file outside the managed source: ${file}.`, 409);
    }
    await this.verifyTree(staged, [...permitted], source, file =>
      `Git did not stage the working tree contents of ${file}. Check its Git index flags, then retry committing.`);
    return this.value("commit-tree", tree, "-p", run.base, "-m", message, "-m", details);
  }

  async publish(run: GitRun, commit: string) {
    await this.assertHead(run, run.base);
    await this.git("update-ref", "-m", "open-template: complete run", run.branch, commit, run.base);
  }

  async cancel(run: GitRun) {
    await this.assertHead(run, run.base);
    const cleanable = (file: string) => {
      if (managed(file)) return false;
      const relative = relativeParts(file.replace(/\/$/, "")).join("/");
      return !initiallyIgnored(run, relative) &&
        !run.ignored.some(file => file.startsWith(relative + "/"));
    };
    // Collect paths before reset because the run may have changed ignore rules.
    const files = async () => (await this.entries()).filter(e => (e.status === "??" || e.status === "!!") && cleanable(e.file)).map(e => e.file.replace(/\/$/, ""));
    const before = await files();
    await this.git("reset", "--hard", "--no-recurse-submodules", run.base);
    await this.batches(["clean", "-f", "-d", "-x"], [...new Set([...before, ...await files()])]);
  }

  private async assertRestorable(run: GitRun) {
    if (await this.head(run) !== run.commit || (await this.entries()).some(({ status, file }) =>
      status !== "!!" && !(status === "??" && (managed(file) || initiallyIgnored(run, file)))))
      throw new AppError("Project changed after this run. Restore would overwrite newer work.", 409);
  }

  async prepareRestore(run: GitRun) {
    await this.assertRestorable(run);
    const tree = await this.value("rev-parse", `${run.base}^{tree}`);
    return this.value("commit-tree", tree, "-p", run.commit!, "-m", "open-template: Restore previous version", "-m", `Reverts ${run.commit}`);
  }

  async restore(run: GitRun) {
    await this.assertRestorable(run);
    await this.git("reset", "--hard", "--no-recurse-submodules", run.restoreCommit!);
  }
}
