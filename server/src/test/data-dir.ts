// Loaded before every test file (server/bunfig.toml). The server makes its
// data folder when it starts (boards/tus.ts, the upload store). A test that
// uploads without the server does not, and it failed on a fresh checkout
// when it was the first file to run. Not made on an upload: a folder gone
// from a running server is a disk that is not mounted, and must be an error.
import { mkdirSync } from 'node:fs';
import { env } from '../env.ts';

mkdirSync(env.DATA_DIR, { recursive: true });
