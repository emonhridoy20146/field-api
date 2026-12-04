/** `pnpm seed:mf` — staging seed for Ashar Alo (2 branches, 4 fake users). Needs MF_SEED_PASSWORD in the environment (not in the repo). */
import { loadConfig } from '../src/core/config/index.js';
import { buildApp } from '../src/app/build-app.js';
import { seedMfStaging } from '../src/modules/microfinance/index.js';

const password = process.env.MF_SEED_PASSWORD;
if (!password || password.length < 8) throw new Error('Set MF_SEED_PASSWORD (min 8 characters) in the environment');
const { app } = await buildApp({ config: loadConfig(), migrate: true });
console.log(JSON.stringify(await seedMfStaging(password)));
await app.close();
process.exit(0);
