# Restore and maintain the DSH retention fork

The 0.1.218-retention.2 release integrates upstream Billion Context 0.1.218 and its bundled acp-kernel 0.0.216. The package includes the DSH server plugin, browser component, compaction gate and compiled engine. The release tarball is ready to install without local TypeScript compilation.

## Fresh install

1. Install Node 24.9 or newer in the Node 24 series. Install the verified Harness with `npm install --global @deepseek-ai/dsh@0.2.2-rc.5`, then run `dsh web`.
2. In **Plugins → Add plugin**, paste `https://github.com/averyjohnkucan-arch/billion-context`. Choose **Enable now**, then restart DSH. The repository carries the compiled runtime alongside its source. The bare URL follows the default branch. For a fixed version or a slower connection, use the smaller release archive below. Full Git clones include the benchmark corpus and tests.
3. With DSH stopped, an alternative is to install the prebuilt package using the command below. On opening DSH, enable **billion-context** under **Installed plugins**. A CLI package install alone can leave the plugin disabled.
4. Select a model in DSH. For promptless continuation, use the official DeepSeek provider and enter your own API key through DSH. The hosted Flash API has no local weights. Local inference engines and their weights belong to the provider plugins in the [private instance restore repository](https://github.com/averyjohnkucan-arch/dsh-restore).

```sh
dsh plugin --profile web add https://github.com/averyjohnkucan-arch/billion-context/releases/download/v0.1.218-retention.2/billion-context-0.1.218-retention.2.tgz
```

Keep one automatic context manager active. The [separate context manager](https://github.com/averyjohnkucan-arch/dsh-context-manager) is an optional alternative. After restart, run `dsh web --dump-config` and check for the `bili-native` and `bili-compaction-gate` rows. In an existing conversation, hold Shift and click empty Send for additional output. Stop pauses generation. A process restart uses the last saved history and requires known tool outcomes.

## Fork behavior

- Ordinary compression keeps at least 16 eligible messages and walks backward through whole messages until the retained tail contains at least 32,768 estimated tokens. The boundary message can take the total above the target. The model chooses when to fold eligible older history. Emergency context-limit recovery can relax retention.
- In an official DeepSeek conversation, the stream handler resumes from an exact assistant prefix after an output limit or a recoverable disconnect. It sends no additional user message. Interrupted tool arguments are discarded before execution and the original tool-enabled request is retried. The manual command is `/bili-continue`.
- The captured DSH installation used the default fork settings, with `{"providers":{}}` in the Billion Context config. Installing the package recreates those defaults. An empty machine begins with new conversations. Saved chats, compression databases and local credentials have their own recovery requirements.

## Test a new Harness or upstream engine

```sh
git clone https://github.com/averyjohnkucan-arch/billion-context
cd billion-context
git checkout v0.1.218-retention.2
bash scripts/verify-fork-dsh.sh latest
```

The [fork compatibility workflow](https://github.com/averyjohnkucan-arch/billion-context/actions/workflows/retention-dsh-compatibility.yml) runs the same latest-channel check weekly and on manual dispatch. It tests new Harness releases without changing the pinned restoration baseline.

Use `0.2.2-rc.5` for the pinned baseline or `alpha` for an early compatibility check. These checks run a real headless DSH and a deterministic local model fixture. They cover tool registration, tool execution, a real history fold, retention defaults and continuation regression cases. The external-Docker attach test and the optional auto-review case have separate prerequisites. The command does not require an API key. The release notes record the additional browser and live Flash checks.

For an upstream upgrade, merge the published Billion Context tag into a branch of this fork. Preserve the recent-context defaults in `src/config.ts`, the DSH stream wrapper in `src/agent/dsh-native.ts`, exact-prefix capture in `src/server/handle.ts`, and the prebuilt Git distribution. Keep the root package free of install-time lifecycle scripts. Publishable commits include the complete root `dist/` built with the pinned dependencies. Run `npm run build`, review the generated changes, and commit them before tagging. The build stamp identifies the source revision used to create the distribution. Keep upstream request metadata when merging the stream wrapper. Test late registration of DSH agent presets and the host’s generic registry accessor. Bump the tested host version only after actual host tests pass. Build and pack from the new commit, install that archive in a clean web profile, then pin its release and SHA-256 in the instance restore repo. The preceding [RC4 restore release](https://github.com/averyjohnkucan-arch/billion-context/releases/tag/v0.1.216-retention.3) remains available for rollback.

The [private evaluation archive](https://github.com/averyjohnkucan-arch/dsh-context-evaluations) contains the earlier SWE-bench Pro and FeatureBench comparisons. Those scores apply to the tested November versions.
