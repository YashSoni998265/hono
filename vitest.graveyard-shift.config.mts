// Graveyard Shift's Vitest settings for github.com/YashSoni998265/hono, written by graveyard-shift (src/tools/target-ci.ts) from the
// `vitest` settings of its target file: the repo's own settings, running only the tests the crew runs. The crew's
// test command reads it (--config vitest.graveyard-shift.config.mts), and so do its Stryker and this repo's Graveyard Shift CI.
import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.ts';

const crew = { test: { project: ["main"], exclude: [...configDefaults.exclude, "build/**"] } };

export default defineConfig(async (env) => mergeConfig(typeof base === 'function' ? await base(env) : await base, crew));
