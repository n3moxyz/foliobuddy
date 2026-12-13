/**
 * One-time setup: registers FolioBuddy at Tiger as a public OAuth client for the read-only
 * device login, and prints the client id. The id is not a secret. Tiger shows the client
 * name on its consent screen.
 *
 * Run from packages/backend: npx tsx scripts/register-tiger-client.ts ["Client name"]
 * Then set TIGER_OAUTH_CLIENT_ID to the printed id (see DEPLOYMENT.md).
 * Each run creates a new client at Tiger, so run it once per deployment.
 */
import { registerTigerClient } from '../src/services/brokers/tigerAuth.js';

const name = process.argv[2] ?? 'FolioBuddy';
if (!/^[\w .-]{3,60}$/.test(name)) {
  process.stderr.write(
    'The client name must be 3 to 60 letters, digits, spaces, dots or dashes.\n'
  );
  process.exit(1);
}

try {
  process.stdout.write(`${await registerTigerClient(name)}\n`);
} catch (error) {
  // Fixed text from the Tiger login module, or the error class. Never a reply.
  process.stderr.write(
    `Registration failed: ${error instanceof Error ? error.message : 'unknown error'}\n`
  );
  process.exit(1);
}
