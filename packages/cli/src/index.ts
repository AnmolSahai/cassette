import { CASSETTE_MODES } from "cassette-core";

export { CASSETTE_MODES };

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const HELP = `cassette — record and replay AI agent runs

Phase 1 ships the .cassette.json format in cassette-core.
The record, replay, and proxy commands are not implemented yet.

Usage:
  cassette --help
  cassette record -- <command>
  cassette replay -- <command>
  cassette proxy [--port <port>]
`;

export function runCli(argv: readonly string[]): CliResult {
  const command = argv[0];
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    return { exitCode: 0, stdout: HELP, stderr: "" };
  }
  if (command === "record" || command === "replay" || command === "proxy") {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `cassette ${command} is not implemented yet. Phase 1 provides the cassette format in cassette-core.\n`,
    };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown command "${command}". Run cassette --help.\n`,
  };
}
