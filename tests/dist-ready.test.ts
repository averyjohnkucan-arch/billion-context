// Install-gate tests (scripts/check-dist-ready.mjs): the dist × checkout
// matrix, the unconditional pack/publish requirement, and the filesystem
// markers the verdict reads (#2471).

import { test } from "node:test";
import assert from "node:assert/strict";
const gateSpec = "../scripts/check-dist-ready.mjs";
const { distEntryReady, selfBuildableCheckout, distReadyVerdict } = await import(gateSpec) as {
    distEntryReady: (dir: string) => boolean;
    selfBuildableCheckout: (dir: string) => boolean;
    distReadyVerdict: (state: { distReady: boolean; selfBuildable: boolean; npmCommand?: string; localPrefix?: string; root?: string }) => "ready" | "missing" | "checkout" | "build";
};
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmrf } from "./tmp-rm.ts";

test("matrix: dist present passes in every context, pack included", () => {
    assert.equal(distReadyVerdict({ distReady: true, selfBuildable: false, npmCommand: undefined }), "ready");
    assert.equal(distReadyVerdict({ distReady: true, selfBuildable: false, npmCommand: "pack" }), "ready");
});

test("matrix: dist missing + dev checkout passes install-time prepare", () => {
    assert.equal(distReadyVerdict({ distReady: false, selfBuildable: true, npmCommand: "install" }), "checkout");
});

test("matrix: dist missing + fetched source copy builds for the consumer", () => {
    const verdict = distReadyVerdict({ distReady: false, selfBuildable: false, npmCommand: undefined });
    assert.equal(verdict, "build");
});

test("pack/publish requires dist unconditionally, dev checkout included", () => {
    assert.equal(distReadyVerdict({ distReady: false, selfBuildable: true, npmCommand: "pack" }), "missing");
    assert.equal(distReadyVerdict({ distReady: false, selfBuildable: true, npmCommand: "publish" }), "missing");
});

test("npm lane: .git present but consuming prefix differs from root builds the dependency (#2471 F2)", () => {
    const consumer = mkdtempSync(path.join(tmpdir(), "bc-npmlane-consumer-"));
    const cloneRoot = mkdtempSync(path.join(tmpdir(), "bc-npmlane-clone-"));
    try {
        const verdict = distReadyVerdict({ distReady: false, selfBuildable: true, npmCommand: "install", localPrefix: consumer, root: cloneRoot });
        assert.equal(verdict, "build");
    } finally {
        rmrf(consumer);
        rmrf(cloneRoot);
    }
});

test("npm lane: prefix equal to root passes (dev/CI root install)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bc-npmlane-root-"));
    try {
        const verdict = distReadyVerdict({ distReady: false, selfBuildable: true, npmCommand: "install", localPrefix: root, root });
        assert.equal(verdict, "checkout");
    } finally {
        rmrf(root);
    }
});

test("prefix absent leaves the verdict unchanged in both directions", () => {
    assert.equal(distReadyVerdict({ distReady: false, selfBuildable: true, npmCommand: "install", localPrefix: undefined, root: undefined }), "checkout");
    assert.equal(distReadyVerdict({ distReady: false, selfBuildable: false, npmCommand: undefined, localPrefix: undefined, root: undefined }), "build");
});

test("require the client and server exports along with the CLI before accepting a build", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bc-distready-"));
    try {
        writeFileSync(path.join(root, "package.json"), JSON.stringify({
            main: "dist/index.js", bin: { bili: "dist/index.js" },
            exports: { ".": "./dist/agent/dsh-native.js", "./client": "./dist/agent/dsh-native-client.js" }
        }));
        assert.equal(distEntryReady(root), false);
        assert.equal(selfBuildableCheckout(root), false);
        mkdirSync(path.join(root, "dist"));
        writeFileSync(path.join(root, "dist", "index.js"), "");
        mkdirSync(path.join(root, "dist", "agent"));
        writeFileSync(path.join(root, "dist", "agent", "dsh-native.js"), "");
        assert.equal(distEntryReady(root), false);
        writeFileSync(path.join(root, "dist", "agent", "dsh-native-client.js"), "");
        assert.equal(distEntryReady(root), true);
        mkdirSync(path.join(root, ".git"));
        assert.equal(selfBuildableCheckout(root), true);
    } finally {
        rmrf(root);
    }
});

test("prepare builds a fetched dependency and rejects an incomplete build", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bc-source-prepare-"));
    try {
        mkdirSync(path.join(root, "scripts"));
        const gate = path.join(root, "scripts", "check-dist-ready.mjs");
        copyFileSync(new URL(gateSpec, import.meta.url), gate);
        writeFileSync(path.join(root, "package.json"), JSON.stringify({
            main: "entry.js",
            bin: { bili: "entry.js" },
            exports: { "./client": "./client.js" },
            scripts: { build: "node build.cjs" },
        }));
        const run = () => spawnSync(process.execPath, [gate], {
            cwd: root, encoding: "utf8", env: { ...process.env, npm_command: "install" },
        });
        const build = path.join(root, "build.cjs");
        writeFileSync(build, 'require("node:fs").writeFileSync("entry.js", "");');
        const incomplete = run();
        assert.equal(incomplete.status, 1);
        assert.match(incomplete.stderr, /missing package entries/);
        writeFileSync(build, 'require("node:fs").writeFileSync("client.js", "");');
        const complete = run();
        assert.equal(complete.status, 0, complete.stderr);
        assert.equal(distEntryReady(root), true);
    } finally {
        rmrf(root);
    }
});
