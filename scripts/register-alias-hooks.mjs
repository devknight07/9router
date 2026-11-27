// Register the alias-resolution hooks for test runs.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

register("./test-alias-loader.mjs", pathToFileURL(path.join(here, "register-alias-hooks.mjs")));
