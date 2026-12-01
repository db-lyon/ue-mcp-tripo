/**
 * Package entry for ue-mcp-tripo.
 *
 * ue-mcp loads task classes by `class_path` from the manifest, so this file is
 * not on the load path. It gives consumers a typed import surface.
 */
export { default as Generate, makeArgs, chainFor } from "./tasks/Generate.js";
export { default as PrepareImages } from "./tasks/PrepareImages.js";
export { default as Loadouts } from "./tasks/Loadouts.js";
export { resolveOptions, loadoutsFrom } from "./shared/loadouts.js";
export { prepareViews } from "./shared/images.js";
export { default as Cli } from "./tasks/Cli.js";
export { cliPath, cliVersion, runCli, withAddedFlags, ADDED_FLAGS } from "./shared/cli.js";
