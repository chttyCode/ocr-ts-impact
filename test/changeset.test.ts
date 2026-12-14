import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { loadChangeset, parseZeroContextPatch } from "../src/changeset";
import { commitAll, createRepo, git, removeFiles, writeFiles } from "./helpers";

function cleanup(root: string): () => void {
  return () => fs.rmSync(root, { recursive: true, force: true });
}

describe("changeset", () => {
  test("parses the added line ranges of a zero-context patch", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 111..222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,0 +2,3 @@",
      "+x",
      "+y",
      "+z",
      "@@ -10 +14 @@",
      "-q",
      "+r",
      "",
    ].join("\n");
    assert.deepEqual(parseZeroContextPatch(patch).get("src/a.ts"), [
      [2, 4],
      [14, 14],
    ]);
  });

  test("ignores hunks of a deleted file and of binary changes", () => {
    const patch = [
      "diff --git a/old.ts b/old.ts",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "diff --git a/logo.png b/logo.png",
      "--- a/logo.png",
      "+++ b/logo.png",
      "Binary files a/logo.png and b/logo.png differ",
      "",
    ].join("\n");
    assert.deepEqual([...parseZeroContextPatch(patch).keys()], []);
  });

  test("describes modified, staged, deleted and untracked files against HEAD", async (t) => {
    const root = createRepo("changeset", { "a.ts": "1\n2\n3\n", "b.ts": "b\n", "keep.ts": "k\n" });
    t.after(cleanup(root));
    writeFiles(root, { "a.ts": "1\nnew\n2\n3\n" });
    removeFiles(root, ["b.ts"]);
    writeFiles(root, { "c.ts": "c\n", "d.ts": "d\n", "notes.txt": "x\n" });
    git(root, "add", "c.ts");

    const changeset = await loadChangeset(root, {});

    const byPath = Object.fromEntries(changeset.files.map((file) => [file.path, file]));
    assert.deepEqual(byPath["a.ts"], { path: "a.ts", status: "M", addedRanges: [[2, 2]] });
    assert.equal(byPath["b.ts"].status, "D");
    assert.deepEqual(byPath["c.ts"], { path: "c.ts", status: "A", addedRanges: [[1, 1]] });
    assert.deepEqual(byPath["d.ts"], { path: "d.ts", status: "A", addedRanges: null });
    assert.equal(byPath["notes.txt"].status, "A");
    assert.equal(byPath["keep.ts"], undefined);
    assert.equal(changeset.description, `working tree (staged, unstaged and untracked files) vs ${changeset.baseSha.slice(0, 7)}`);
  });

  test("committed range mode compares two revisions and reports a drifted working tree", async (t) => {
    const root = createRepo("range", { "a.ts": "a\n" });
    t.after(cleanup(root));
    writeFiles(root, { "a.ts": "a\nb\n" });
    const head = commitAll(root);
    const base = git(root, "rev-parse", "HEAD~1").trim();

    const changeset = await loadChangeset(root, { base, head });
    assert.equal(changeset.baseSha, base);
    assert.equal(changeset.headSha, head);
    assert.deepEqual(changeset.files.map((file) => [file.path, file.status, file.addedRanges]), [["a.ts", "M", [[2, 2]]]]);
    assert.deepEqual(changeset.driftedFiles, []);
    assert.equal(changeset.description, `committed range ${base.slice(0, 7)}..${head.slice(0, 7)}`);

    writeFiles(root, { "a.ts": "a\nb\nc\n" });
    assert.deepEqual((await loadChangeset(root, { base, head })).driftedFiles, ["a.ts"]);
  });

  test("TS_IMPACT_BASE and TS_IMPACT_HEAD name the revisions", async (t) => {
    const root = createRepo("env", { "a.ts": "a\n" });
    t.after(cleanup(root));
    writeFiles(root, { "a.ts": "a\nb\n" });
    const head = commitAll(root);
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const previous = { base: process.env.TS_IMPACT_BASE, head: process.env.TS_IMPACT_HEAD };
    process.env.TS_IMPACT_BASE = base;
    process.env.TS_IMPACT_HEAD = head;
    t.after(() => {
      for (const name of ["TS_IMPACT_BASE", "TS_IMPACT_HEAD"]) {
        const value = previous[name === "TS_IMPACT_BASE" ? "base" : "head"];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    const changeset = await loadChangeset(root, {});
    assert.equal(changeset.baseSha, base);
    assert.equal(changeset.headSha, head);
  });

  test("a repository without commits compares against the empty tree", async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tsi-unborn-")));
    t.after(cleanup(root));
    git(root, "init", "-q");
    writeFiles(root, { "a.ts": "a\n", "b.ts": "b\n" });
    git(root, "add", "a.ts");

    const changeset = await loadChangeset(root, {});
    assert.match(changeset.description, /vs the empty tree$/);
    assert.deepEqual(changeset.files, [
      { path: "a.ts", status: "A", addedRanges: [[1, 1]] },
      { path: "b.ts", status: "A", addedRanges: null },
    ]);
  });

  test("an unknown base revision is rejected", async (t) => {
    const root = createRepo("bad-base", { "a.ts": "a\n" });
    t.after(cleanup(root));
    await assert.rejects(loadChangeset(root, { base: "no-such-revision" }), /The base revision "no-such-revision" was not found/);
  });

  test("a directory outside any repository is rejected", async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tsi-nogit-")));
    t.after(cleanup(root));
    await assert.rejects(loadChangeset(root, {}), /is not inside a Git repository/);
  });
});
