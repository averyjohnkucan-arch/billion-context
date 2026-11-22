// A Git dependency arrives as source. DSH's pnpm installs the development
// toolchain before prepare, so build the actual package before it gets packed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export function distEntryReady(dir) {
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const entries = [manifest.main, ...Object.values(manifest.bin), ...Object.values(manifest.exports)];
    return entries.every(entry => existsSync(path.resolve(dir, entry)));
}

// A developer's own checkout may defer its first build until after install.
export function selfBuildableCheckout(dir) {
    return existsSync(path.join(dir, ".git"));
}

// npm runs a git dependency's prepare inside its cached clone, which KEEPS
// .git (measured in review on npm 10.9.8/pacote: prepare executes in
// _cacache/tmp/git-clone*, hasGit=true, exit 0, dangling entries) — so the
// .git marker alone cannot catch the npm lane. What separates it from a dev
// checkout is npm_config_local_prefix: npm points it at the CONSUMING
// install's root (the project or the -g prefix), never at the cloned
// package itself (#2471 review F2).
function sameDir(a, b) {
    const norm = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
    return norm(a) === norm(b);
}

export function distReadyVerdict(state) {
    if (state.distReady) return "ready";
    if (state.npmCommand === "pack" || state.npmCommand === "publish") return "missing";
    const isConsumer = state.localPrefix && state.root && !sameDir(state.localPrefix, state.root);
    if (state.selfBuildable && !isConsumer) return "checkout";
    return "build";
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const action = distReadyVerdict({
        distReady: distEntryReady(root),
        selfBuildable: selfBuildableCheckout(root),
        npmCommand: process.env.npm_command,
        localPrefix: process.env.npm_config_local_prefix,
        root,
    });
    if (action === "missing") {
        console.error("dist-ready: packing or publishing requires a complete dist/ — run npm run build first.");
        process.exit(1);
    }
    if (action === "build") {
        console.log("dist-ready: building the Git dependency from source");
        const build = spawnSync("npm run build", { cwd: root, shell: true, stdio: "inherit" });
        if (build.status !== 0) process.exit(build.status ?? 1);
        if (!distEntryReady(root)) {
            console.error("dist-ready: build finished with missing package entries");
            process.exit(1);
        }
    }
}
