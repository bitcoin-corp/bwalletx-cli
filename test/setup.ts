/** Every test file starts with its own empty BWALLETX_HOME, so no test can ever read or write a real ~/.bwalletx. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-test-home-'));
for (const k of ['BWALLETX_PASSPHRASE', 'BWALLETX_YES', 'BWALLETX_UNDER_MCP', 'BWALLETX_MCP_MAX_USD', 'BWALLETX_STORE_API']) delete process.env[k];
