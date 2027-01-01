import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Inspect the checked-in block format without executing shell from a pull request.
function source(path: string) {
  return readFileSync(new URL("../" + path, import.meta.url), "utf8")
    .replace(/^[ \t]*#.*$/gm, "").replace(/[ \t]+# .*/g, "");
}
const workflow = source(".github/workflows/publish.yml");
function job(name: string) {
  const block = workflow.split("\njobs:\n")[1]?.split("  " + name + ":\n")[1];
  if (!block) throw new Error("Missing publish workflow job " + name);
  return block.split(/^  [\w-]+:/m)[0];
}
function inOrder(text: string, ...parts: RegExp[]) {
  for (const part of parts) {
    const match = part.exec(text);
    expect(match, "Missing or out-of-order " + part.source).not.toBeNull();
    text = text.slice(match!.index + match![0].length);
  }
}

// Resolve the workflow's whole-step YAML anchors so checks also cover
// commands inherited by the privileged job.
const steps = new Map([...workflow.matchAll(/^      - &([\w-]+)\n((?: {8}.*\n)+)/gm)]
  .map(([, name, body]) => [name, body]));
function expand(text: string) {
  return text.replace(/^      - \*([\w-]+)$/gm, (_, name: string) => {
    const step = steps.get(name);
    if (!step) throw new Error("Unresolved workflow step " + name);
    return step;
  });
}
const build = job("build");
const verify = expand(job("verify"));
const publish = expand(job("publish"));

describe("publish.yml", () => {
  it("keeps the release gate and manual rehearsal outside the OIDC job", () => {
    expect(workflow.match(/id-token:/g)).toHaveLength(1);
    expect(publish).toContain("id-token: write");
    expect(workflow.match(/[\w-]+: write\b|write-all/g)).toEqual(["id-token: write"]);
    expect(build).toContain("persist-credentials: false");
    expect(build + verify).not.toMatch(/npm publish|mcp-publisher (?:login|publish)/);
    expect(publish).not.toMatch(/actions\/checkout|\bnpm (?:ci|run|pack|test|exec|install|i)\b|\bnpx |vitest|\.\/\.github\/actions\/|node scripts\//);
  });

  it("defaults manual runs to dry run and permits publication only on stable tags", () => {
    expect(workflow).toMatch(/workflow_dispatch:\s+inputs:\s+dry_run:[\s\S]*?type: boolean\s+(?:required: true\s+)?default: true/);
    expect(verify).toMatch(/^    if: github.event_name == 'workflow_dispatch' && inputs.dry_run$/m);
    expect(publish.match(/^    if: (.+)$/m)?.[1]).toBe(
      "startsWith(github.ref, 'refs/tags/v') && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && !inputs.dry_run))");
    expect(build).toContain('"$DRY_RUN" == true && "$REF" == refs/heads/*');
    expect(build).toContain('^refs/tags/v([0-9]+\\.[0-9]+\\.[0-9]+)$');
    expect(build).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
  });

  it("pins action revisions, Node.js and the bundled npm version", () => {
    const local = source(".github/actions/prepare-tessdata/action.yml");
    for (const [, ref] of (workflow + "\n" + local).matchAll(/\buses:\s*(\S+)/g)) {
      if (ref !== "./.github/actions/prepare-tessdata") expect(ref).toMatch(/@[a-f0-9]{40}$/);
    }
    expect(workflow).not.toMatch(/npm install -g|npm@/);
    for (const lane of [build, verify, publish]) {
      expect(lane).toMatch(/node-version: ["']?\d+\.\d+\.\d+["']?$/m);
      expect(lane).toMatch(/test "\$\(npm --version\)" = "\d+\.\d+\.\d+"$/m);
    }
  });

  it("checks the exact build artifact and both file digests in rehearsal and publication", () => {
    inOrder(build, /npm ci/, /npm run release:check/, /npm pack --ignore-scripts/,
      /tarball_sha256=\$\(sha256sum package\.tgz/, /server_sha256=\$\(sha256sum server\.json/,
      /actions\/upload-artifact@/, /github.run_attempt/, /path: \|\s+package\.tgz\s+server\.json/);
    expect(build).toMatch(/artifact_id: .*steps\.upload\.outputs\.artifact-id/);
    for (const consumer of [verify, publish]) {
      inOrder(consumer, /needs: build/, /actions\/download-artifact@/, /artifact-ids: .*needs\.build\.outputs\.artifact_id/,
        /TARBALL_SHA256: .*needs\.build\.outputs\.tarball_sha256/, /SERVER_SHA256: .*needs\.build\.outputs\.server_sha256/,
        /test "\$REF" = "refs\/tags\/v\$VERSION"/,
        /release\/package\.tgz.*release\/server\.json.*"\$TARBALL_SHA256" "\$SERVER_SHA256" \| sha256sum -c -/,
        /tar -xOzf release\/package\.tgz package\/package\.json/, /\.publishConfig == null/,
        /package\/server\.json \| cmp - release\/server\.json/);
    }
  });

  it("publishes the verified tarball only on npm absence and tolerates a partial rerun", () => {
    expect(publish.match(/npm publish\b/g)).toHaveLength(1);
    inOrder(publish, /cmp - release\/server\.json/, /if out=\$\(npm view/, /skipping/, /elif .*E404/,
      /npm publish \.\/release\/package\.tgz --ignore-scripts --provenance/, /else\s+.*lookup failed/, /exit 1/,
      /npm view --prefer-online/, /\[ "\$served" = "\$VERSION" \]/,
      /MCP_PUBLISHER_SHA256.*sha256sum -c -/, /200\).*skipping/, /404\).*cd release .*mcp-publisher login github-oidc .*mcp-publisher publish/,
      /\*\).*exit 1/);
  });
});
