/**
 * Git sets GIT_DIR, GIT_INDEX_FILE and friends for a hook, pointing at the checkout that is pushing.
 * The tests run git in temp repos: with these set they would commit "seed" into that checkout instead.
 * Vitest runs this before each test file.
 *
 * It also points GIT_TEMPLATE_DIR at a template with no sample hooks, so each `git init` and `git clone` in a test
 * (the tests' and the core's) writes a few files instead of about twenty. The template keeps an empty `hooks`
 * directory: tests drop hooks into it.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete process.env[name];

const template = join(tmpdir(), "factory-git-template");
mkdirSync(join(template, "hooks"), { recursive: true });
process.env["GIT_TEMPLATE_DIR"] = template;
