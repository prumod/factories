/**
 * Git sets GIT_DIR, GIT_INDEX_FILE and friends for a hook, pointing at the checkout that is pushing.
 * The tests run git in temp repos: with these set they would commit "seed" into that checkout instead.
 * Vitest runs this before each test file.
 */
for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete process.env[name];
