/* global console, process */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const bridge = process.env["CASSETTE_BRIDGE"];
const cassette = process.env["DOGFOOD_CASSETTE"];
const dir = process.env["DOGFOOD_DIR"];
if (bridge === undefined || cassette === undefined || dir === undefined) {
  console.error("CASSETTE_BRIDGE, DOGFOOD_CASSETTE, and DOGFOOD_DIR are required");
  process.exit(1);
}

function textOf(result) {
  const content = result.content;
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((block) => block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

const env = {};
for (const [key, value] of Object.entries(process.env)) {
  if (typeof value === "string") {
    env[key] = value;
  }
}
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [bridge],
  env,
  stderr: "pipe",
});
const client = new Client({ name: "cassette-dogfood", version: "0.0.0" });

try {
  await client.connect(transport);
  const listed = await client.callTool({ name: "list_cassettes", arguments: { dir } });
  const inspected = await client.callTool({ name: "inspect_cassette", arguments: { path: cassette } });
  if (listed.isError === true || inspected.isError === true) {
    console.error(textOf(listed));
    console.error(textOf(inspected));
    process.exit(1);
  }
  const text = textOf(inspected);
  process.stdout.write(text, () => {
    process.exit(0);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
