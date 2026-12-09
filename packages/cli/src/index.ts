export { CASSETTE_MODES } from "agent-cassette-core";
export type { CassetteMode } from "agent-cassette-core";

export { resolveCassettePath } from "./paths.js";
export { runCli } from "./cli.js";
export type { CliOptions, CliResult } from "./cli.js";
export { modeFromEnv, pushProcessEnv } from "./env.js";
export { openSession } from "./session.js";
export type { CassetteSession, SessionOptions, SessionResult } from "./session.js";
export { diffCassettes, diffTrajectories, recordedUpstreamMs, trajectoryOf } from "./trajectory.js";
export type { HybridReplayOptions, ToolStep, Trajectory, TrajectoryDiff } from "./trajectory.js";
