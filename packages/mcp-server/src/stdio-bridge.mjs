/* global console, process */
import net from "node:net";

const port = process.env["CASSETTE_MCP_STDIO_PORT"];
if (port === undefined || !/^\d+$/.test(port)) {
  console.error("CASSETTE_MCP_STDIO_PORT is not set");
  process.exit(1);
}

const socket = net.connect(Number(port), "127.0.0.1");
socket.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close", () => {
  process.exit(0);
});
