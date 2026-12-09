import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readCassette } from "agent-cassette-core";
import { trajectoryOf } from "agent-cassette";

export interface ScaffoldInput {
  cassette: string;
  out?: string;
  agentModule?: string;
  exportName?: string;
}

export interface ScaffoldResult {
  name: string;
  source: string;
  lines: number;
  finalState: string | null;
  out: string | null;
  wrote: boolean;
  placement: string;
}

const NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A Vitest regression that replays one cassette. Zero-config when the test
 * file sits next to `cassettes/<name>.cassette.json`. Otherwise the test
 * points at the cassette directory with `import.meta.url`.
 */
export async function scaffoldRegressionTest(input: ScaffoldInput): Promise<ScaffoldResult> {
  const cassettePath = path.resolve(input.cassette);
  const name = cassetteName(cassettePath);
  const exportName = input.exportName ?? "runAgent";
  if (!EXPORT_PATTERN.test(exportName)) {
    throw new Error(`exportName "${exportName}" is not a JavaScript identifier.`);
  }
  const agentModule = input.agentModule ?? "./agent.js";
  if (agentModule.length === 0 || /[\r\n]/.test(agentModule)) {
    throw new Error("agentModule must be a single-line import specifier.");
  }
  const cassette = await readCassette(cassettePath);
  const finalState = trajectoryOf(cassette).finalState ?? null;
  const out = input.out === undefined ? null : path.resolve(input.out);
  const zeroConfig = out === null || isDefaultLayout(out, cassettePath, name);
  const source = renderTest({ name, exportName, agentModule, finalState, zeroConfig, out, cassettePath });
  let wrote = false;
  if (out !== null) {
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, source);
    wrote = true;
  }
  return {
    name,
    source,
    lines: source.trimEnd().split("\n").length,
    finalState,
    out,
    wrote,
    placement: zeroConfig
      ? `Put this file next to cassettes/${name}.cassette.json. withCassette finds that path with no dir option.`
      : `The test loads the cassette from ${path.dirname(cassettePath)}.`,
  };
}

function cassetteName(file: string): string {
  const base = path.basename(file);
  const suffix = ".cassette.json";
  if (!base.endsWith(suffix)) {
    throw new Error(`Expected a .cassette.json file. Received "${file}".`);
  }
  const name = base.slice(0, -suffix.length);
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Cassette name "${name}" must use letters, numbers, dots, underscores, or hyphens.`);
  }
  return name;
}

function isDefaultLayout(testFile: string, cassetteFile: string, name: string): boolean {
  const expected = path.join(path.dirname(testFile), "cassettes", `${name}.cassette.json`);
  return path.resolve(expected) === path.resolve(cassetteFile);
}

function renderTest(input: {
  name: string;
  exportName: string;
  agentModule: string;
  finalState: string | null;
  zeroConfig: boolean;
  out: string | null;
  cassettePath: string;
}): string {
  const imports = [
    ...(input.zeroConfig ? [] : ['import { fileURLToPath } from "node:url";']),
    'import { expect, test } from "vitest";',
    'import { withCassette } from "agent-cassette-vitest";',
    `import { ${input.exportName} } from ${JSON.stringify(input.agentModule)};`,
  ];
  const options = input.zeroConfig
    ? ""
    : `, {\n    dir: fileURLToPath(new URL(${JSON.stringify(relativeDir(input.out, input.cassettePath))}, import.meta.url)),\n  }`;
  const body =
    input.finalState === null
      ? `  const result = await withCassette(${JSON.stringify(input.name)}, () => ${input.exportName}()${options});\n  expect(result).toBeDefined();`
      : `  const { answer } = await withCassette(${JSON.stringify(input.name)}, () => ${input.exportName}()${options});\n  expect(answer).toBe(${JSON.stringify(input.finalState)});`;
  return `${imports.join("\n")}\n\ntest(${JSON.stringify(`regression: ${input.name}`)}, async () => {\n${body}\n});\n`;
}

function relativeDir(testFile: string | null, cassetteFile: string): string {
  if (testFile === null) {
    return "./cassettes";
  }
  const relative = path.relative(path.dirname(testFile), path.dirname(cassetteFile));
  const portable = (relative.length === 0 ? "." : relative).split(path.sep).join("/");
  return portable.startsWith(".") ? portable : `./${portable}`;
}
